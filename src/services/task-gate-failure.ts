import { parseBlockedBy } from "./task-dependencies.js";
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import type { projects, sessions } from "../db/schema.js";
import { tasks } from "../db/schema.js";
import { commitHostWipChanges, resolveHostBranches, resolveHostGitStatus } from "./host-git.js";
import { resolveGitIdentity } from "./git-identity.js";
import { getStoredSettings } from "./settings.js";
import { killSession } from "./session-lifecycle.js";
import { removeCheckoutIfClean } from "./checkout-removal.js";
import type { RemoveIfCleanResult } from "./git-worktree.js";
import { deleteTaskBranch } from "./task-branch-delete.js";
import { resolveCleanupTarget } from "./task-cleanup.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import type { SessionBackend } from "./session-backend.js";
import type { SessionInfo } from "./pty-manager.js";
import type { SessionStatus } from "./session-status.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { nudgeInsteadOfFailing, nudgeShellTailWorker } from "./task-nudge.js";
import { isShellTailNudgeDue } from "./task-turn-signals.js";
import { connectionRetriesThisSpell, hasUnansweredLostConnection } from "./task-connection-lost.js";
import { recordTaskTransition } from "./task-state.js";
import { LOCAL_HOST_ID } from "../shared/constants.js";
import {
  collectRecentEvents,
  collectRenderedScrollbackTail,
  collectScrollbackTail,
  formatFailureDiagnostics,
  type DiagnosticParts,
} from "./task-failure-diagnostics.js";

/** Upper bound on the diagnostics read before a worker is killed. */
export const KILL_DIAGNOSTICS_TIMEOUT_MS = 5_000;

/** Git status for a failure snapshot, plus HEAD's hash when readable so the
 * no-commits infrastructure-failure path can verify the branch really sits at
 * `baseSha` rather than trusting the wording alone (a rate-limited seeded round
 * compares against `roundStartHeadSha`, #3807). A missing worktree was never
 * asked (`not-collected`); a read that failed or returned nothing is
 * `unreachable`. Never throws — diagnostics must not block the failure they
 * describe. */
async function readDiagnosticGitStatus(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
): Promise<{
  diag: Pick<DiagnosticParts, "gitStatus" | "gitStatusUnavailableReason">;
  headHash: string | null;
}> {
  if (!task.worktreePath) {
    return {
      diag: { gitStatus: null, gitStatusUnavailableReason: "not-collected" },
      headHash: null,
    };
  }
  try {
    const status = await resolveHostGitStatus(
      app,
      resolveTaskWorkerHost(app, task),
      task.worktreePath,
    );
    if (status.ok && status.value.status) {
      return {
        diag: {
          gitStatus: {
            files: status.value.status.files.map((f) => ({ path: f.path, status: f.status })),
          },
        },
        headHash: status.value.status.hash,
      };
    }
    // `unsupported` is an old agent, `busy` is a full channel, and a path that
    // is not a repo comes back `ok` with a null status. None of those is a
    // proven network failure; the copy stays "unreachable" and the log says
    // which one it was.
    app.log.warn(
      {
        taskId: task.id,
        worktreePath: task.worktreePath,
        reason: status.ok ? "empty" : status.reason,
      },
      "task reconcile: git status unavailable for failure diagnostics",
    );
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, worktreePath: task.worktreePath },
      "task reconcile: git status unavailable for failure diagnostics",
    );
  }
  return {
    diag: { gitStatus: null, gitStatusUnavailableReason: "unreachable" },
    headHash: null,
  };
}

/**
 * Diagnostic snapshot for a task about to be failed WITH its live session
 * killed (budget exceeded): the scrollback dies with the PTY, so it is read
 * first. Strictly best-effort — a scrollback error, or a timeout before that
 * tail is in hand, yields `null` (logged at warn) and must never stop the
 * caller from failing the task or killing the session. A git-status read that
 * outlasts whatever budget is left is dropped; the tail is still returned.
 */
export async function killDiags(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  session: typeof sessions.$inferSelect,
  backend: SessionBackend,
  now: Date,
  timeoutMs: number = KILL_DIAGNOSTICS_TIMEOUT_MS,
): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  const started = Date.now();
  // Started alongside the scrollback so a slow status read spends the same
  // budget instead of running after it. A git read that outlasts the budget
  // degrades to "unreachable"; it must not discard the scrollback already in
  // hand — that tail dies with the PTY the caller is about to kill.
  const gitPromise = readDiagnosticGitStatus(app, task);
  try {
    const prelude = (async () => {
      const scrollback = await collectRenderedScrollbackTail(backend, session.id);
      const events = collectRecentEvents(app, session.id);
      return { scrollback, events };
    })();
    // A late rejection after the timeout wins the race must not go unhandled.
    prelude.catch(() => {});
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`diagnostics read timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    const { scrollback, events } = await Promise.race([prelude, timeout]);
    clearTimeout(timer);
    timer = undefined;
    const remaining = timeoutMs - (Date.now() - started);
    const unreachable = {
      gitStatus: null,
      gitStatusUnavailableReason: "unreachable" as const,
    };
    const git =
      remaining <= 0
        ? unreachable
        : await Promise.race([
            gitPromise.then((res) => res.diag),
            new Promise<typeof unreachable>((resolve) => {
              timer = setTimeout(() => resolve(unreachable), remaining);
            }),
          ]);
    return formatFailureDiagnostics(task, { scrollback, events, salvage: null, ...git }, now);
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, sessionId: session.id },
      "task reconcile: failure diagnostics unavailable before kill",
    );
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Best-effort removal of a failed task's worktree (and its browsers, via
 * `removeCheckoutIfClean`); a dirty tree stays for inspection. */
export async function removeFailedTaskWorktree(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  hostId: string,
  after: string,
): Promise<RemoveIfCleanResult | null> {
  if (!task.worktreePath) return null;
  // Issue #3193 — the worktree is on the worker's host, so the project root
  // passed as the parent cwd must be that host's path (`projects.hostCwds`),
  // not the primary's `project.cwd`. When the project has no path on that
  // host there is nothing to remove — skip with a warning rather than send a
  // path the agent there will reject (as retryTask already does).
  const target = resolveCleanupTarget(app, task, project, hostId);
  if (!target) return null;
  return removeCheckoutIfClean(app, {
    projectId: project.id,
    hostId: target.hostId,
    worktreePath: task.worktreePath,
    parentCwd: target.cwdOnHost,
  }).catch((err) => {
    app.log.warn(
      { err, taskId: task.id, worktreePath: task.worktreePath },
      `task reconcile: removeWorktreeIfClean threw after ${after}`,
    );
    return null;
  });
}

/**
 * Executes the #722 "no commits ahead of base" failure found by
 * `checkReviewingGate`: probes `commitHostWipChanges` FIRST (issue #1100),
 * THEN — only if that probe succeeds — claims the task via the same CAS
 * `.where(status = fromStatus)` every other automatic transition in this
 * file uses, then cleans up exactly like the budget-exceeded branch above:
 * terminate the session, sync the failure to GitHub, remove the worktree if
 * (now) clean. This is what makes Retry able to recover the work — before
 * this, a dirty leftover worktree at the deterministic path permanently
 * blocked `resumeTaskWorktree`'s own `git worktree add`.
 *
 * `commitHostWipChanges` (host-git.ts) IS the capability probe here — no
 * separate probe/capability-check endpoint exists or is needed. It's
 * idempotent for this purpose: a clean tree returns `{ committed: false }`,
 * a no-op; a dirty tree does the useful salvage work anyway. `ok: false`
 * (`"unsupported"` — an agent build predating that route — or
 * `"unreachable"`) means this host can't even be asked, so this function
 * logs a warning naming the reason and returns WITHOUT touching the task's
 * status — the same fail-open posture `checkReviewingGate` used to apply
 * unconditionally to every remote host, now correctly scoped to only the
 * version-skew/unreachable case.
 *
 * Salvage BEFORE the CAS, reversing PR #726's own fix (which moved the CAS
 * before the salvage commit specifically so a task that lost a race with a
 * concurrent transition — e.g. a human Reject landing mid-flight — couldn't
 * still get a stray wip commit pushed onto a branch this function no longer
 * owned). That race is real, but narrower than the harm of keeping CAS
 * first here: CAS-first means an `"unsupported"`/`"unreachable"` remote
 * host's task gets marked "failed" BEFORE the salvage is even attempted,
 * and that transition can never be backed out — the session is killed and
 * `removeWorktreeIfClean` then refuses (dirty is its one real refusal
 * condition), permanently stranding the task exactly like the harm the
 * original local-only guards existed to avoid. Probing first accepts the
 * rare concurrent-transition race in exchange for not stranding a task
 * behind a remote host's version skew ON THIS PATH SPECIFICALLY — the
 * unconditional budget-exceeded check earlier in the reconcile loop fails a
 * task with no salvage attempt at all, host-independent and pre-existing,
 * so a remote host stuck behind version skew can still eventually strand
 * once/if its task budget expires (same as a local host today). This
 * function's own guard only ever protected the no-commits-gate path.
 */
export async function failReviewingGate(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  session: typeof sessions.$inferSelect,
  project: typeof projects.$inferSelect,
  backend: SessionBackend,
  fromStatus: "claimed" | "in_progress",
  failureReason: string,
  now: Date,
  info: SessionInfo | null = null,
  // #3234 — extra columns written with the failure (a rate-limit give-up sets
  // its needs-human reason and the reset).
  extraFields: Partial<typeof tasks.$inferInsert> = {},
): Promise<void> {
  // A worker that ended its turn with nothing committed gets a continuation
  // before the task fails (task-nudge.ts); only an unattended in_progress spell.
  if (fromStatus === "in_progress" && (await nudgeInsteadOfFailing(app, task, info, now))) return;
  // Diagnostic snapshot — gathered BEFORE the salvage commit (which would
  // empty `git status`) and before the session/worktree are cleaned up.
  // Best-effort: every piece swallows its own error, and the whole thing is
  // guarded again so it can never change the failure transition below.
  const parts: DiagnosticParts = { scrollback: null, events: null, gitStatus: null, salvage: null };
  const workerHostId = resolveTaskWorkerHost(app, task);
  // Issue #3156 — the tracker's last reading of the worker host's environment
  // (a remote host only; the primary's own is not what an agent host ran).
  if (workerHostId !== LOCAL_HOST_ID) {
    parts.sessionEnv = app.hostAgentTracker?.get(workerHostId)?.sessionEnv ?? null;
  }
  try {
    parts.scrollback = await collectScrollbackTail(app, backend, session.id);
    parts.events = collectRecentEvents(app, session.id);
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "task reconcile: failure diagnostics collection failed");
  }
  const { diag: gitDiag, headHash } = await readDiagnosticGitStatus(app, task);
  Object.assign(parts, gitDiag);

  let salvagedWip = false;
  let salvageFailed = false;
  if (task.worktreePath) {
    // Issue #1724 — the worktree is on the WORKER's host, so the commit
    // happens there too.
    const commitResult = await commitHostWipChanges(
      app,
      workerHostId,
      task.worktreePath,
      undefined,
      resolveGitIdentity(project.gitIdentity, getStoredSettings(app.db).sessions.gitIdentity),
      !getStoredSettings(app.db).taskMaster.signCommits,
    );
    if (!commitResult.ok) {
      app.log.warn(
        {
          taskId: task.id,
          hostId: workerHostId,
          worktreePath: task.worktreePath,
          reason: commitResult.reason,
          ...(commitResult.reason === "unreachable" || commitResult.reason === "outcome-unknown"
            ? { detail: commitResult.detail }
            : {}),
        },
        commitResult.reason === "unsupported"
          ? "task reconcile: WIP salvage skipped — this host's agent build doesn't support committing WIP changes yet (see issue #1100), failing the reviewing gate open"
          : commitResult.reason === "outcome-unknown"
            ? "task reconcile: WIP salvage outcome unknown — failing the reviewing gate open"
            : "task reconcile: WIP salvage skipped — host unreachable, failing the reviewing gate open",
      );
      return;
    }
    if (commitResult.value.error) {
      app.log.warn(
        { taskId: task.id, worktreePath: task.worktreePath, error: commitResult.value.error },
        "task reconcile: WIP salvage commit failed",
      );
      parts.salvage = `failed (${commitResult.value.error})`;
      salvageFailed = true;
    } else if (commitResult.value.committed) {
      app.log.info({ taskId: task.id }, "task reconcile: committed a WIP salvage commit");
      parts.salvage = "committed a WIP commit";
      salvagedWip = true;
    } else {
      parts.salvage = "nothing to commit";
    }
  }

  if (salvagedWip && hasUnansweredLostConnection(task)) {
    failureReason = `${failureReason} — the work so far is saved on the branch, Retry continues it`;
  }

  let failureDiagnostics: string | null = null;
  try {
    failureDiagnostics = formatFailureDiagnostics(
      task,
      parts,
      info?.lastTurnEndedAt ? new Date(info.lastTurnEndedAt) : now,
    );
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "task reconcile: failure diagnostics formatting failed");
  }

  // An infrastructure failure with no commits past `baseSha` (verified from
  // HEAD, not just the wording — a rate-limited seeded round compares against
  // `roundStartHeadSha`, #3807), no PR, and no salvage commit/error takes the
  // branchless-failed path in enqueueRetry (reset to `ready`), mirroring
  // placement-refusal's clear (docs/tasks-internals.md). Wait to clear
  // branchName/worktreePath until the worktree AND its empty branch ref are
  // actually gone, so a preserved ref never makes clearOrphanedTaskWorktree
  // refuse the next claim as a stale branch.
  const atBaseSha = Boolean(task.baseSha && headHash && task.baseSha.startsWith(headHash));
  const shouldClearEmptyBranch =
    failureReason.startsWith(INFRASTRUCTURE_FAILURE_PREFIX) &&
    !salvagedWip &&
    !salvageFailed &&
    !task.prNumber &&
    Boolean(task.worktreePath) &&
    Boolean(task.branchName) &&
    atBaseSha;

  const updated = app.db
    .update(tasks)
    .set({
      status: "failed",
      failureReason,
      failureDiagnostics,
      completedAt: now,
      ...extraFields,
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, fromStatus)))
    .run();
  if (updated.changes === 0) return;

  recordTaskTransition(app, {
    taskId: task.id,
    projectId: project.id,
    from: fromStatus,
    to: "failed",
    via: "reconcile",
    context: { sessionId: session.id, reason: failureReason },
  });
  // killSession, not a bare backend.terminate — this task just left
  // claimed/in_progress for good, and nothing else will ever flip this
  // session's row to "killed." A bare terminate leaves it "active" until
  // the 30s exited-session reconciler notices and marks it "exited" —
  // never "killed", the one status the sidebar and the Unified Board's
  // ad-hoc lane don't already filter out of view.
  await killSession(app, session.id).catch((err) => {
    app.log.warn(
      { err, taskId: task.id, sessionId: session.id },
      "task reconcile: failed to kill session after the no-commits gate failure",
    );
  });
  // Re-read status right before every destructive step so a Retry clicked
  // during killSession or cleanup never loses its worktree/branch, and run
  // syncTaskTransition after cleanup so a retrying GitHub call cannot hold
  // the retry-visible failed window open for ~15s.
  const stillFailed = () =>
    app.db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, task.id)).get()
      ?.status === "failed";

  if (stillFailed()) {
    const removeResult = task.worktreePath
      ? await removeFailedTaskWorktree(
          app,
          task,
          project,
          workerHostId,
          "the no-commits gate failure",
        )
      : null;
    if (
      shouldClearEmptyBranch &&
      task.branchName &&
      task.baseSha &&
      (removeResult?.removed || removeResult?.reason === "not-a-repo") &&
      stillFailed()
    ) {
      const target = resolveCleanupTarget(app, task, project, workerHostId);
      if (target) {
        const branchesRes = await resolveHostBranches(app, target.hostId, target.cwdOnHost).catch(
          (err) => {
            app.log.warn(
              { err, taskId: task.id, branchName: task.branchName },
              "task reconcile: could not inspect branch tip after infrastructure failure",
            );
            return null;
          },
        );
        const branchEntry = branchesRes?.ok
          ? branchesRes.value.find((b) => b.name === task.branchName)
          : undefined;
        if (!branchesRes?.ok) {
          app.log.warn(
            { taskId: task.id, branchName: task.branchName, baseSha: task.baseSha },
            "task reconcile: could not verify branch tip after infrastructure failure — keeping branch reference for retry",
          );
        } else if (!branchEntry) {
          if (stillFailed()) {
            app.db
              .update(tasks)
              .set({ branchName: null, worktreePath: null })
              .where(and(eq(tasks.id, task.id), eq(tasks.status, "failed")))
              .run();
          }
        } else if (branchEntry.sha !== task.baseSha) {
          app.log.warn(
            {
              taskId: task.id,
              branchName: task.branchName,
              branchTip: branchEntry.sha,
              baseSha: task.baseSha,
            },
            "task reconcile: branch tip is not confirmed at baseSha after infrastructure failure — keeping branch reference for retry",
          );
        } else if (stillFailed()) {
          const deleted = await deleteTaskBranch(
            app,
            { hostId: target.hostId, cwd: target.cwdOnHost },
            task.branchName,
          );
          if (deleted.deleted || deleted.reason === "no-such-branch") {
            app.db
              .update(tasks)
              .set({ branchName: null, worktreePath: null })
              .where(and(eq(tasks.id, task.id), eq(tasks.status, "failed")))
              .run();
          } else {
            app.log.warn(
              { taskId: task.id, branchName: task.branchName, reason: deleted.reason },
              "task reconcile: could not delete empty branch after infrastructure failure — keeping branch reference for retry",
            );
          }
        }
      }
    }
  }
  if (stillFailed()) {
    await syncTaskTransition(
      app,
      {
        ...task,
        ...extraFields,
        status: "failed",
        failureReason,
        failureDiagnostics,
        completedAt: now,
      },
      project,
      "failed",
    );
  }
}

const ERROR_DETAIL_MAX_CHARS = 48;
const MAX_GRACE_MIN = 1440;
const GITHUB_UNREACHABLE_MARKER = "Could not reach GitHub";
export const INFRASTRUCTURE_FAILURE_PREFIX = "infrastructure failure:";

/**
 * Formats the failure reason when `checkReviewingGate` sees no commits past
 * `baseSha`. A transient GitHub transport failure recorded on the task or as
 * the session's `api_error` is reported as an infrastructure failure; a plain
 * no-commits turn keeps the existing wording (including rate-limit/blocker notes).
 */
export function formatNoCommitsFailureReason(
  task: typeof tasks.$inferSelect,
  info: SessionInfo | null,
): string {
  const rawDetail = info?.errorState === "api_error" ? info.errorDetail : null;
  const ghMatched = task.githubSyncError?.includes(GITHUB_UNREACHABLE_MARKER)
    ? task.githubSyncError
    : rawDetail?.includes(GITHUB_UNREACHABLE_MARKER)
      ? rawDetail
      : null;
  if (ghMatched !== null) {
    const truncatedGh =
      ghMatched.length <= ERROR_DETAIL_MAX_CHARS
        ? ghMatched
        : `${ghMatched.slice(0, ERROR_DETAIL_MAX_CHARS)}…`;
    return `${INFRASTRUCTURE_FAILURE_PREFIX} ${truncatedGh} (no commits on ${task.branchName})`;
  }
  // Still set only when a lost connection went unanswered (task-connection-lost.ts).
  if (hasUnansweredLostConnection(task)) {
    const attempts = connectionRetriesThisSpell(task);
    return `lost the connection to the model provider (${task.connectionLostDetail?.slice(0, ERROR_DETAIL_MAX_CHARS)}) after ${attempts} attempts to continue`;
  }
  const truncatedDetail =
    rawDetail === null
      ? null
      : rawDetail.length <= ERROR_DETAIL_MAX_CHARS
        ? rawDetail
        : `${rawDetail.slice(0, ERROR_DETAIL_MAX_CHARS)}…`;
  const detail = truncatedDetail !== null ? ` (${truncatedDetail})` : "";
  const liveRateLimit = info?.errorState === "api_error" && info?.errorDetail === "rate_limit";
  const persistedRateLimit =
    task.lastRateLimitAt !== null &&
    Date.now() - task.lastRateLimitAt.getTime() < MAX_GRACE_MIN * 60_000;
  const rateLimitPrefix =
    liveRateLimit || persistedRateLimit ? "rate_limit quota exhausted — " : "";
  const openBlockers = (parseBlockedBy(task.blockedBy) ?? []).filter((b) => b.number > 0);
  const blockedNote =
    openBlockers.length > 0
      ? ` — blocked by ${openBlockers.map((b) => `#${b.number}`).join(", ")}`
      : "";
  return `${rateLimitPrefix}agent ended its turn with no commits on ${task.branchName}${detail}${blockedNote}`;
}

/**
 * Handles a failed `checkReviewingGate` on an `in_progress` task: when the
 * worker's turn ended behind a shell-only tail, keeps waiting (nudging once
 * `SHELL_TAIL_NUDGE_MS` has elapsed); otherwise runs `failReviewingGate`.
 */
export async function gateFailOrNudge(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  session: typeof sessions.$inferSelect,
  project: typeof projects.$inferSelect,
  backend: SessionBackend,
  failureReason: string,
  now: Date,
  info: SessionInfo | null,
  shellTail: boolean,
  derivedStatus: SessionStatus,
): Promise<void> {
  if (shellTail) {
    if (isShellTailNudgeDue(derivedStatus, info, task, now.getTime()))
      await nudgeShellTailWorker(app, task, info, now);
    return;
  }
  await failReviewingGate(
    app,
    task,
    session,
    project,
    backend,
    "in_progress",
    failureReason,
    now,
    info,
  );
}

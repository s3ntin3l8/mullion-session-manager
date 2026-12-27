// Pushes a finished auto-rebase for a worker that did not call
// `mullion task push` (#2143). The rebase worker is told to push through
// Mullion, but an older CLI or an agent that ignored the prompt just ends its
// turn, and the correct rebase would age out unpushed. This sweep pushes it
// through the same gated path the route uses (`openDraftPRForTask`), never a
// raw `git push`. A finished rebase stays eligible after its attempt window
// (#4260): the attempt's record is `rebaseSpawnHeadSha`, and every push here is
// leased so it can never overwrite a pull request head that moved.
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, sessions, tasks } from "../db/schema.js";
import { resolveBackend } from "./session-backend.js";
import { onTaskHost, resolveSessionHostId, resolveTaskWorkerHost } from "./session-live-info.js";
import { getStoredSettings } from "./settings.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { compareHostBranchToCommit, resolveRepoRef } from "./host-git.js";
import { compareBranchToCommit } from "./git-diff.js";
import type { ComparedPush } from "./git-push.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getPullRequestByNumber } from "./github-write.js";
import {
  defaultDeriveStatusInfo,
  deriveSessionStatus,
  turnEndedOnApiError,
} from "./session-status.js";
import {
  CLOCK_SKEW_TOLERANCE_MS,
  REBASE_ATTEMPT_STALE_MS,
  rebaseWorkerFinished,
} from "./task-auto-rebase.js";
import { isAheadHeld } from "./task-ahead-hold.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { openDraftPRForTask } from "./task-promote.js";
import { recordRebasePushAncestry } from "./task-rebase-ancestry.js";
import {
  readBaseBranchHead,
  readTip,
  registerRebasePusher,
  unfinishedRebaseReason,
} from "./task-rebase-tip.js";
import { recordMergeError } from "./task-merge-human.js";
import {
  isWorkerHostUnreachable,
  noteRebaseOutage,
  noteRebaseOutageError,
} from "./task-rebase-outage.js";
import { promptLiveTaskWorker } from "./task-reseed.js";
import { runTaskStep } from "./task-slow-work.js";
import { clearUnpushedHoldState, isUnpushedHoldSyncError } from "./task-unpushed-hold.js";
import { readPrHeadSha } from "./worker-rapid-exit.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

/** What this process has done for a task's current rebase attempt. */
interface AttemptState {
  /** Spawn head and worker session: stable while the attempt's window is ended early. */
  key: string;
  /** Set once the push landed (or the PR already carried the head) or can only be fixed by an operator. */
  settled: boolean;
  /**
   * Non-null once the worker was handed a failed push (at most one prompt per
   * attempt): the worker's `workFinishedAt` (host clock) at that moment. A retry
   * needs a strictly later one. One field, so a prompt cannot exist without it.
   */
  promptedAtTurnEnd: number | null;
  /** Earliest next push attempt after an outcome that is neither settled nor prompted. */
  retryAfter: number;
  /** The last skip or failure reason logged, so each is logged once per change. */
  loggedReason: string | null;
}
// Memory only: a restart forgets `settled` and `promptedAtTurnEnd`, so the one-prompt
// guarantee is per process, not per attempt (a restart inside the 30-minute
// window can repeat the prompt).
const RETRY_BACKOFF_MS = 5 * 60_000;
const attempts = new Map<number, AttemptState>();

/** Test hook: forget every attempt. */
export function resetRebasePushState(): void {
  attempts.clear();
}

// Failures only the operator can fix: recorded on the card, never prompted.
const OPERATOR_ONLY = new Set([
  "workflow-approval-required",
  "push-forbidden",
  "no-token",
  "no-repo",
]);

function buildPushFailedPrompt(detail: string | undefined): string {
  return (
    `Mullion's push of your rebase failed: ${detail ?? "unknown error"}; ` +
    "fix it, then run `mullion task push`"
  );
}

function logOnce(app: FastifyInstance, taskId: number, state: AttemptState, reason: string): void {
  if (state.loggedReason === reason) return;
  state.loggedReason = reason;
  app.log.info({ taskId, reason }, "task rebase push: the rebase was not pushed");
}

/**
 * Why the task's worker may still be running a turn in the worktree, or null.
 * Used only past the attempt window, where an exited session is expected.
 */
async function workerBusyReason(app: FastifyInstance, task: TaskRow): Promise<string | null> {
  if (task.sessionId === null) return null;
  const [session] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
  if (session === undefined || session.status !== "active") return null;
  const id = String(session.id);
  try {
    const backend = resolveBackend(app, resolveSessionHostId(app, session));
    const idleMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
    const info = (await backend.liveStatus([id], idleMs))[id];
    if (info) {
      const derived = deriveSessionStatus({
        dbStatus: session.status,
        info: defaultDeriveStatusInfo(info),
      });
      if (derived.status === "exited") return null;
      const floor = task.rebaseStartedAt ?? new Date(0);
      const finished = rebaseWorkerFinished(
        info,
        { rebaseStartedAt: floor },
        { apiError: turnEndedOnApiError(derived.status) },
      );
      if (finished && info.agentTurnInFlight !== true) return null;
    }
    // No signal, or no finished turn: only a session that is surely gone is safe.
    if ((await backend.liveness([id]))[id] === "dead") return null;
  } catch {
    return "the worker's host cannot be reached";
  }
  return "the worker may still be running a turn";
}

/** The open pull request's head; null when unreadable, "ended" when closed or merged. */
async function readOpenPrHead(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<{ headSha: string; baseRef: string } | "ended" | null> {
  if (task.prNumber === null) return null;
  try {
    const repoRef = await resolveRepoRef(app, project);
    const token = repoRef ? await resolveGitHubToken(app, repoRef, "read") : null;
    if (!repoRef || !token) return null;
    const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
    if (pr.merged || pr.state === "closed") return "ended";
    return { headSha: pr.headSha, baseRef: pr.baseRef };
  } catch {
    return null;
  }
}

/** Whether the task branch is strictly ahead of `sha` (and still at `tip`). */
async function branchContains(
  app: FastifyInstance,
  task: TaskRow,
  hostId: string,
  sha: string,
  tip: string,
): Promise<boolean> {
  const cwd = task.worktreePath!;
  const branch = task.branchName!;
  if (hostId === LOCAL_HOST_ID) {
    const local = await compareBranchToCommit(cwd, branch, sha);
    return local.ahead && local.tip === tip;
  }
  const res = await compareHostBranchToCommit(app, hostId, cwd, branch, sha);
  return res.ok && res.value.ahead && res.value.tip === tip;
}

/** A pushed head ends the park the unpushed rebase caused. */
function clearDivergedPark(app: FastifyInstance, taskId: number): void {
  const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  if (row === undefined) return;
  app.db
    .update(tasks)
    .set({
      headDivergence: null,
      // The head moved, so no outage on record can give this attempt back.
      rebaseInterruptedBy: null,
      ...(row.needsHumanReason === "head-diverged" ? { needsHumanReason: null } : {}),
      ...(isUnpushedHoldSyncError(row.githubSyncError) ? { githubSyncError: null } : {}),
    })
    .where(eq(tasks.id, taskId))
    .run();
  clearUnpushedHoldState(taskId);
}

/** True when this call pushed the rebased branch. */
async function sweepTask(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<boolean> {
  const startedAt = task.rebaseStartedAt;
  const spawnHead = task.rebaseSpawnHeadSha;
  if (spawnHead === null) return false;
  const key = `${spawnHead}:${task.sessionId}`;
  let state = attempts.get(task.id);
  if (state === undefined || state.key !== key) {
    state = { key, settled: false, promptedAtTurnEnd: null, retryAfter: 0, loggedReason: null };
    attempts.set(task.id, state);
  }
  if (state.settled) return false;
  // Past its window (or ended early) the attempt's worker need not be alive,
  // and the push is held to the stricter conditions below.
  const late = startedAt === null || Date.now() - startedAt.getTime() >= REBASE_ATTEMPT_STALE_MS;
  const skip = (reason: string): false => {
    logOnce(app, task.id, state, reason);
    return false;
  };
  // A skip that will not change by itself is re-checked on the backoff, not
  // every tick: the record is kept, so it would be re-read for good.
  const skipForNow = (reason: string): false => {
    if (late) state.retryAfter = Date.now() + RETRY_BACKOFF_MS;
    return skip(reason);
  };
  // #4285 — while the pause lasts no read below is even attempted.
  if (await isProjectGitHubPaused(app, project)) {
    noteRebaseOutage(app, task, "github-rate-limit");
    return skipForNow("GitHub's rate limit is in effect");
  }
  if (Date.now() < state.retryAfter) return false;
  if (!task.worktreePath || !task.branchName) {
    return skipForNow("the task has no worktree or branch on record");
  }

  // Guards before any push, and before the session lookup (so a worker that
  // has not moved HEAD costs no live-status read): a detached HEAD or a
  // stopped rebase/merge is a half-finished rebase.
  const hostId = resolveTaskWorkerHost(app, task);
  const tip = await readTip(app, task, hostId);
  if (tip === null) {
    if (await isWorkerHostUnreachable(app, hostId)) {
      noteRebaseOutage(app, task, "host-unreachable");
    }
    return skip("the worktree cannot be read");
  }
  if (tip === "unsupported") {
    return skipForNow("the worker's host agent cannot report the worktree");
  }
  const unfinished = unfinishedRebaseReason(tip, spawnHead);
  if (unfinished !== null) {
    return tip.headSha === spawnHead ? skipForNow(unfinished) : skip(unfinished);
  }
  const tipSha = tip.headSha!;

  let turnEnd: number | null = null;
  if (late) {
    const busy = await workerBusyReason(app, task);
    if (busy !== null) return skip(busy);
  } else {
    if (task.sessionId === null) return skip("the task has no worker session");
    const [session] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
    if (session === undefined) return skip("the worker session is gone");
    const idleMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
    const info = (
      await resolveBackend(app, resolveSessionHostId(app, session)).liveStatus(
        [String(session.id)],
        idleMs,
      )
    )[String(session.id)];
    // The worker's work must have finished since the rebase began (the same
    // comparison as turnFinishedSinceClaim, tolerating clock skew: a remote host
    // stamps its own). After a prompt, a new turn is a strictly later host stamp,
    // compared host to host so skew in either direction cannot admit the old turn.
    const waiting = "the worker has not finished its turn";
    if (!info || info.workFinishedAt === null) return skip(waiting);
    if (state.promptedAtTurnEnd !== null) {
      if (info.workFinishedAt <= state.promptedAtTurnEnd) return skip(waiting);
    } else if (info.workFinishedAt < startedAt.getTime() - CLOCK_SKEW_TOLERANCE_MS) {
      return skip(waiting);
    }
    turnEnd = info.workFinishedAt;
  }

  let compared: ComparedPush = { expectedRemoteSha: spawnHead, sourceSha: tipSha };
  if (late) {
    const pr = await readOpenPrHead(app, task, project);
    if (pr === null) return skip("the pull request head cannot be read");
    if (pr === "ended") return skipForNow("the pull request is closed or merged");
    if (pr.headSha === tipSha) {
      state.settled = true;
      return false;
    }
    if (pr.headSha !== spawnHead) {
      return skipForNow("the pull request head moved since the attempt started");
    }
    // A row with no base recorded must contain the base branch's current tip,
    // which is stricter.
    const base = task.rebaseSpawnBaseSha ?? (await readBaseBranchHead(app, project, pr.baseRef));
    if (base === null) return skip("the base commit cannot be read");
    if (!(await branchContains(app, task, hostId, base, tipSha))) {
      return skipForNow("the branch does not contain the base commit it was to be rebased onto");
    }
  } else {
    const prHead = await readPrHeadSha(app, task, project, (err) =>
      noteRebaseOutageError(app, task, err),
    );
    // The worker (or an earlier tick) already pushed this head.
    if (prHead === tipSha) {
      state.settled = true;
      return false;
    }
    // A moved head is only ever fast-forwarded; an unreadable one is covered
    // by the lease on the head the attempt started from.
    if (prHead !== null && prHead !== spawnHead) {
      if (!(await branchContains(app, task, hostId, prHead, tipSha))) {
        return skip("the pull request head moved since the attempt started");
      }
      compared = { expectedRemoteSha: prHead, sourceSha: tipSha };
    }
  }

  const outcome = await openDraftPRForTask(app, task, project, hostId, compared);
  if (outcome.ok) {
    await recordRebasePushAncestry(app, task, hostId);
    clearDivergedPark(app, task.id);
    state.settled = true;
    app.log.info({ taskId: task.id, headSha: tipSha, late }, "task rebase push: pushed");
    return true;
  }
  const detail = outcome.detail ? `: ${outcome.detail}` : "";
  logOnce(app, task.id, state, `push failed (${outcome.reason})${detail}`);
  // The push reports a failure rather than throwing: ask what is down now.
  if (await isWorkerHostUnreachable(app, hostId)) {
    noteRebaseOutage(app, task, "host-unreachable");
  }
  // Every outcome below that does not settle or prompt (dirty tree, no
  // worktree, approval pending, ...) retries on a backoff, not every tick.
  state.retryAfter = Date.now() + RETRY_BACKOFF_MS;
  if (OPERATOR_ONLY.has(outcome.reason)) {
    recordMergeError(
      app,
      task.id,
      `Auto-rebase push needs an operator (${outcome.reason})${detail}`,
    );
    // An approval can still arrive; the rest cannot be fixed by retrying.
    if (outcome.reason !== "workflow-approval-required") state.settled = true;
    return false;
  }
  if (outcome.reason !== "push-failed") return false;
  if (late) {
    // Nobody to hand it to: record it and keep retrying on the backoff.
    recordMergeError(app, task.id, `Auto-rebase push failed${detail}`);
    return false;
  }
  state.retryAfter = 0;
  if (state.promptedAtTurnEnd !== null) {
    recordMergeError(app, task.id, `Auto-rebase push failed again${detail}`);
    state.settled = true;
    return false;
  }
  const typed = await promptLiveTaskWorker(
    app,
    task,
    buildPushFailedPrompt(outcome.detail),
    "task rebase push",
  );
  if (typed === "typed") state.promptedAtTurnEnd = turnEnd;
  else recordMergeError(app, task.id, `Auto-rebase push failed${detail}`);
  return false;
}

/**
 * Pushes one task's finished rebase before a new attempt replaces it. False
 * when nothing was pushed, and never throws.
 */
async function pushFinishedRebase(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<boolean> {
  try {
    // Issue #4351 — a push is a changing step: not on a held host, and counted.
    return (await onTaskHost(app, task, () => sweepTask(app, task, project))) ?? false;
  } catch (err) {
    noteRebaseOutageError(app, task, err);
    app.log.warn({ err, taskId: task.id }, "task rebase push: sweep failed");
    return false;
  }
}

registerRebasePusher(pushFinishedRebase);

/**
 * Pushes the rebased branch of every unmerged `reviewing`/`done` task with an
 * attempt on record whose worker is not running and did not push. Each task
 * fails open and alone: one unreadable host never stalls the others.
 */
export async function pushFinishedRebases(app: FastifyInstance): Promise<void> {
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        inArray(tasks.status, ["reviewing", "done"]),
        isNotNull(tasks.rebaseSpawnHeadSha),
        isNull(tasks.mergedAt),
      ),
    )
    .all();
  const live = new Set(rows.map((r) => r.task.id));
  for (const id of attempts.keys()) if (!live.has(id)) attempts.delete(id);
  await Promise.all(
    rows.map(({ task, project }) =>
      // Skips a task whose slow work is still running.
      runTaskStep(app, task.id, "rebasePush", async () => {
        if (!isAheadHeld(task)) await pushFinishedRebase(app, task, project);
      }),
    ),
  );
}

// Shared re-seed mechanism (6.7/#220, hoisted for the review-feedback loop
// added alongside this file) — spawns a fresh worker session in a task's
// SAME worktree (never a new one — the branch and its commits are exactly
// what should be built on). Originally reject's own local closure in
// routes/tasks.ts; now shared with task-reconciler.ts's review-feedback
// auto-return, so the two paths can't drift into two different re-seed
// behaviors — but they DO differ on one thing (see `opts.force` below),
// because reject and review-feedback have fundamentally different audiences.
import { claimHostStep, withHostSteps } from "./host-holds.js";
import { runTaskStep } from "./task-slow-work.js";
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { sessions, tasks } from "../db/schema.js";
import type { projects } from "../db/schema.js";
import { commandSupportsSeed, resolveSeedDelivered } from "./task-agent-resolve.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { resolveWorkerSpawnModels, type WorkerRoundReason } from "./task-model-resolve.js";
import { resolveBackend } from "./session-backend.js";
import { reattachBeforeRound } from "./task-off-branch.js";
import { ensureTaskWorktree, type EnsuredWorktree } from "./task-worktree-repair.js";
import { isHostTransientError } from "./remote-host-errors.js";
import { refreshSessionUsage } from "./task-usage.js";
// createSessionRecord is pure business logic filed under services/
// (session-lifecycle.ts) precisely so a service can reuse it directly.
import { createSessionRecord, killSession } from "./session-lifecycle.js";
// Not killSession() here (see the doc comment at its call site below) — but
// killSession's OTHER two side effects (this one and cleanupPreviewWorktree)
// still need to happen on a confirmed-successful terminate, or they silently
// never run for this call site (fresh subagent review, PR #773 follow-up).
// cleanupPreviewWorktree is a no-op here regardless — a task worker session
// is never registered in the preview-worktree map — so only this one matters.
import { closeSessionBrowserBindings } from "./session-browsers.js";
import {
  readSessionLiveInfo,
  resolveSessionHostId,
  resolveTaskWorkerHost,
  taskWorkerSessionName,
  withLiveInfo,
  isTaskHostHeld,
} from "./session-live-info.js";
import { getStoredSettings } from "./settings.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

/** What `promptLiveTaskWorker` did, so the caller can tell "try something else" from "leave it". */
export type LiveWorkerPrompt =
  /** The prompt was typed and submitted. */
  | "typed"
  /** The worker could not take it right now (blocked, busy, gone, or the write failed). */
  | "declined"
  /** It never will: the agent takes no typed prompt (501). Otherwise the same as "declined". */
  | "unsupported"
  /** The worker's host did not answer, so nothing is known about the session. */
  | "unreachable";

/** Where a task's worker stands, as far as typing into it is concerned. */
export type LiveWorkerState =
  /** No session that is still running (none recorded, exited, or gone). */
  | { kind: "none" }
  /** The worker's host did not answer, so nothing is known about the session. */
  | { kind: "unreachable" }
  /** Blocked on a dialog: Enter would answer it. */
  | { kind: "blocked"; status: string }
  /**
   * Can be typed into, on the host that owns it. That includes a worker that is
   * "busy": a stale background shell job (the state the reconciler hands tasks
   * to review in, `isShellTailHandoff`) never settles, and a typed prompt just
   * queues in the TUI — refusing would leave Reject permanently unavailable.
   */
  | { kind: "quiet"; hostId: string };

/**
 * Reads the task's worker session fresh, from the host that owns it, and says
 * whether it can be typed into. Never throws: a read that fails is
 * `"unreachable"`.
 */
export async function readLiveWorkerState(
  app: FastifyInstance,
  task: Pick<TaskRow, "sessionId">,
): Promise<LiveWorkerState> {
  if (!task.sessionId) return { kind: "none" };
  const [row] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
  if (!row || row.status !== "active") return { kind: "none" };
  const hostId = resolveSessionHostId(app, row);
  const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  try {
    const { info, hostReachable, hostRefusedStatus } = await readSessionLiveInfo(
      app,
      row,
      idleThresholdMs,
      hostId,
      { fresh: true },
    );
    if (!hostReachable) return { kind: "unreachable" };
    const { sessionStatus, sessionStatusSeverity } = withLiveInfo(app, row, info, hostId, {
      hostReachable,
      hostRefusedStatus,
    });
    if (sessionStatusSeverity === "gone") return { kind: "none" };
    if (sessionStatusSeverity === "blocked") return { kind: "blocked", status: sessionStatus };
    return { kind: "quiet", hostId };
  } catch {
    return { kind: "unreachable" };
  }
}

/**
 * Types `prompt` into the task's still-running worker and submits it — the
 * reject path's way of getting a human's feedback to an agent that is idle at
 * its prompt (the normal state of a worker whose task is in review). Unlike
 * `force` below it keeps the session, its context and its scrollback.
 *
 * `"declined"` and `"unsupported"` are never errors: the session is blocked on a
 * dialog (Enter would answer it), gone, or its agent takes no typed prompt — the
 * caller falls back to re-seeding (`force: true`). `"unreachable"` is the
 * opposite: a host that does not answer (a sleeping laptop, issue #1727) says
 * nothing about the session, which may be perfectly healthy, so the caller
 * must NOT terminate it — terminating through that host would fail anyway.
 *
 * The state is read fresh right before typing, and the prompt goes through
 * the backend of the host that owns the PTY (local or remote). Unlike the
 * control socket's prompt it does not re-check between typing and Enter on the
 * LOCAL backend (a remote agent host does re-check, in its own
 * `/internal/sessions/:id/prompt`). That leaves a
 * `submitDelayMs` window in which a dialog could appear and the Enter would
 * answer it; for a worker that was idle a moment ago the likelier cost is one
 * extra review round.
 */
export async function promptLiveTaskWorker(
  app: FastifyInstance,
  task: Pick<TaskRow, "id" | "sessionId">,
  prompt: string,
  logContext: string,
  // The caller's own read of the worker, when it just made one (the reject
  // route checks before it changes anything): one proxied round trip, not two.
  known?: LiveWorkerState,
): Promise<LiveWorkerPrompt> {
  const state = known ?? (await readLiveWorkerState(app, task));
  if (state.kind === "unreachable") {
    app.log.info(
      { taskId: task.id, sessionId: task.sessionId },
      `${logContext}: the worker's host did not answer, leaving the session alone`,
    );
    return "unreachable";
  }
  if (state.kind !== "quiet") {
    app.log.info(
      { taskId: task.id, sessionId: task.sessionId, state },
      `${logContext}: worker cannot be typed into, not typing into it`,
    );
    return "declined";
  }
  try {
    const outcome = await resolveBackend(app, state.hostId).prompt(String(task.sessionId), {
      text: prompt,
      submit: true,
    });
    if (!outcome.ok) {
      app.log.warn(
        { taskId: task.id, sessionId: task.sessionId, status: outcome.status },
        `${logContext}: the live worker did not take the prompt (${outcome.error})`,
      );
      return outcome.status === 501 ? "unsupported" : "declined";
    }
    return "typed";
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, sessionId: task.sessionId },
      `${logContext}: failed to prompt the live worker`,
    );
    return "declined";
  }
}

/**
 * `prompt` is built by the caller (buildRejectPrompt/buildRepairPrompt
 * in task-prompt.ts) — this function only decides WHETHER to spawn and
 * applies the result, never what to say. `logContext` prefixes every log
 * line (e.g. `"task reject"` / `"task review-feedback"`) so the two callers'
 * log lines stay distinguishable without this function needing to know
 * which caller it is.
 *
 * `opts.force` (default `false`) — when the previous session is still
 * "active," do nothing at all, leaving the worktree and session untouched
 * (the caller owns it). Both callers pass `force: true` for a live session:
 * reject once `promptLiveTaskWorker` above could not type the feedback into
 * it, and task-reconciler.ts's review-feedback auto-return straight away —
 * it has no human watching, and the worker's own prompt
 * (task-prompt.ts's buildTaskMasterPreamble) explicitly tells it to "End your
 * turn and stay running", so the common case is a still-"active" but
 * genuinely idle session that would otherwise wait forever for input nobody
 * will ever send. `force: true` terminates that survivor first, then always
 * spawns fresh via the same reliable argv-prompt mechanism every other Task
 * Master spawn uses (claim/retry/review) — this function itself never
 * injects keystrokes into a live TUI, which would depend on guessing that
 * CLI's current, possibly-mid-tool-call UI state (`promptLiveTaskWorker`
 * only does so after reading its derived status).
 *
 * `opts.endReviewSessionId` — a reviewer still running in this worktree. It is
 * terminated before the worker is touched; if that fails, nothing is re-seeded.
 *
 * Returns whether it actually re-seeded (assigned a new `sessionId`) —
 * `false` covers every early-return below (no-op, terminate failure, spawn
 * failure, lost CAS race). Callers that spend a limited resource on the
 * assumption a re-seed happens (task-reconciler.ts's review-feedback
 * auto-return burns the task's one round) use this to roll that back when
 * it turns out nothing was actually re-seeded.
 */
export async function reseedTaskIfSessionExited(
  ...args: Parameters<typeof reseedTask>
): Promise<boolean> {
  const [app, task] = args;
  return withHostSteps(async () => {
    // Issue #4351 — one step: the old worker is never ended on a host that
    // would then refuse the new one.
    const hostId = resolveTaskWorkerHost(app, task);
    if (!claimHostStep(hostId, `restarting the agent of task #${task.issueNumber ?? task.id}`)) {
      return false;
    }
    return reseedTask(...args);
  });
}

async function reseedTask(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  prompt: string,
  logContext: string,
  opts: {
    force?: boolean;
    endReviewSessionId?: number | null;
    /** The auto-return reason, for `taskMaster.roundModels`; absent for Reject. */
    roundReason?: WorkerRoundReason;
    /** The caller's own `ensureTaskWorktree` result, when it just made one. */
    worktree?: EnsuredWorktree;
    /** Told why nothing was re-seeded, when a terminate or a spawn failed, or
     * the worktree is off the task's branch or broken (`offBranch`, the note). */
    onFailure?: (failure: { hostTransient: boolean; offBranch?: string }) => void;
  } = {},
): Promise<boolean> {
  if (!task.sessionId || !task.worktreePath || !task.agentCommand) return false;
  const readSession = () =>
    app.db.select().from(sessions).where(eq(sessions.id, task.sessionId!)).all()[0];
  if (readSession()?.status === "active" && !opts.force) return false;
  // #4379 — first: a broken worktree would answer git for the main checkout.
  const worktree = opts.worktree ?? (await ensureTaskWorktree(app, task, project, logContext));
  if (worktree.outcome !== "ready") {
    app.log.warn({ taskId: task.id, worktree }, `${logContext}: not re-seeding`);
    opts.onFailure?.(
      worktree.outcome === "unknown"
        ? { hostTransient: true }
        : { hostTransient: false, offBranch: worktree.note },
    );
    return false;
  }
  // Read after: a repair ends a session that ran in the broken folder.
  const session = readSession();
  const wasActive = session?.status === "active";
  // #4523 — before anything is ended: the next round starts on the branch.
  const { note } = await reattachBeforeRound(app, task, {
    conflictRound: opts.roundReason === "conflict",
  });
  if (note !== null) {
    opts.onFailure?.({ hostTransient: false, offBranch: note });
    return false;
  }
  // #4161 — a reviewer still in this worktree ends first: never two agents
  // there. Before the worker is touched, so a failure leaves both as they were.
  if (
    opts.endReviewSessionId != null &&
    !(await endInFlightReviewSession(app, task.id, opts.endReviewSessionId, logContext))
  ) {
    return false;
  }
  if (session && wasActive) {
    // Issue #988's investigation: `terminate()` below awaits `stopScope()`
    // (session-process.ts), which awaits `systemctl --user stop` — this can
    // take up to systemd's own `DefaultTimeoutStopSec` (90s in the incident
    // that motivated this) if the prior session's process doesn't respond
    // to SIGTERM promptly. For that ENTIRE window, marking "killed" only on
    // confirmed success (the previous shape here) left the row reading
    // "active" — squarely in reconcileExitedSessions's own candidate query
    // (session-reconciler.ts selects `status = "active"`), so a concurrent
    // reconcile tick could independently decide this session had "exited on
    // its own", flip the TASK to "failed" with a misleading reason, and
    // delete the worktree this re-seed is about to spawn into (issue #973's
    // incident). Flipping to "killed" BEFORE awaiting terminate — CAS'd on
    // "active" so a losing race here costs nothing — takes this session out
    // of that candidate query's reach for the whole window, not just after
    // it. Restored back to "active" in the catch below if terminate throws,
    // since termination is then NOT confirmed and the normal 30s reconciler
    // must be free to notice this session for real (whether it actually
    // died or is still running).
    const claimedKilled = app.db
      .update(sessions)
      .set({ status: "killed" })
      .where(and(eq(sessions.id, task.sessionId), eq(sessions.status, "active")))
      .run();
    if (claimedKilled.changes === 0) {
      // Lost a race with something else that already moved this session
      // off "active" (a concurrent kill, or it genuinely exited on its own
      // between the read above and this write) — nothing left to
      // terminate, and no live session left to spawn a second agent
      // alongside.
      app.log.warn(
        { taskId: task.id, sessionId: task.sessionId },
        `${logContext}: lost a race marking the still-active session killed before force re-seeding, leaving it as-is`,
      );
      return false;
    }
    // #4176 — before terminate drops the transcript's path.
    await refreshSessionUsage(app, task.sessionId);
    try {
      // Issue #1722 / roadmap 8.8 — the SESSION's host: this terminates
      // the task's session, and a session placed on a host of its own runs
      // there. The row was read above.
      await resolveBackend(app, resolveSessionHostId(app, session)).terminate(
        String(task.sessionId),
      );
      closeSessionBrowserBindings(app, task.sessionId);
    } catch (err) {
      // Do NOT fall through to spawning anyway — a terminate failure means
      // the old session might still be alive and still writing to this
      // exact worktree; spawning a second agent into it concurrently would
      // be far worse than leaving the task as-is for a later pass to retry.
      app.db
        .update(sessions)
        .set({ status: "active" })
        .where(and(eq(sessions.id, task.sessionId), eq(sessions.status, "killed")))
        .run();
      app.log.warn(
        { err, taskId: task.id, sessionId: task.sessionId },
        `${logContext}: failed to terminate the still-active session before force re-seeding, leaving it as-is`,
      );
      opts.onFailure?.({ hostTransient: isHostTransientError(err) });
      return false;
    }
  }

  // Delivered as argv, not stashSeed — SessionStart's `additionalContext`
  // (stashSeed's only consumer) injects context but never submits a turn,
  // and every caller of this function re-seeds a session exactly as
  // unattended as an autonomous claim.
  const seedCapable = commandSupportsSeed(task.agentCommand);
  const taskMasterConfig = resolveTaskMasterConfig(app);
  // Issue #1724 — the re-seed runs on the host that holds the task's worktree, so
  // that is the host the spawn joins AND the host whose version skew decides
  // whether the seed's delivery can be trusted. One value for all three uses.
  const workerHostId = resolveTaskWorkerHost(app, task);
  const result = await createSessionRecord(app, {
    projectId: project.id,
    command: task.agentCommand,
    cwd: task.worktreePath,
    initialPrompt: seedCapable ? prompt : undefined,
    skipPermissions: taskMasterConfig.skipPermissions,
    // Named like every other worker spawn site (task-claim.ts), so the re-seeded
    // worker reads as task #N's worker in the UI.
    name: taskWorkerSessionName(task.id),
    nameLocked: true,
    // Mark this session as an unattended Task Master worker so the
    // opencode and codex adapters deny brainstorming / writing-plans /
    // finishing-a-development-branch — same marker every other Task
    // Master spawn site sets, see task-claim.ts's own worker-spawn
    // comments. The re-seed worker is every bit as unattended as a fresh
    // claim, and could hit the same failure mode (branchdam-mobile
    // tasks #66 / #67) if the brainstorming skill gates on a clarifying
    // question the worker can't answer.
    taskId: task.id,
    // Only Reject passes no reason, and that is a human's review.
    roundReason: opts.roundReason ?? "review",
    // Issue #1724 — the re-seed reuses the task's EXISTING worktree
    // (`cwd: task.worktreePath`), which lives on the host the worker was
    // placed on, so the re-seed joins that host.
    unattended: true,
    hostId: workerHostId,
    // The re-seed is the same worker, so it keeps the model the claim chose
    // unless `roundModels` names one for this round; without this the CLI falls
    // back to its own default (agy: Argon).
    ...resolveWorkerSpawnModels(app, task.agentCommand, task, opts.roundReason),
  });
  if (!result.ok && result.reason === "killed-during-launch") {
    // #4436 — bind the task to the killed row, as if it was killed just after
    // the spawn: a reported failure would re-seed it again.
    app.db
      .update(tasks)
      .set({ sessionId: result.sessionId, seedDelivered: false })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "in_progress")))
      .run();
    return true;
  }
  if (!result.ok && result.reason === "outcome-unknown" && result.sessionId !== undefined) {
    // #2637 — the spawn may have landed: createSessionRecord kept the row. Bind
    // the task to it (seedDelivered unknown, so false) rather than report a
    // failure, which would leave the task on the old killed session and let the
    // next tick re-seed a second worker into this worktree. If the agent never
    // started, the ordinary dead-session handling picks the kept row up.
    const adopted = app.db
      .update(tasks)
      .set({ sessionId: result.sessionId, seedDelivered: false })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "in_progress")))
      .run();
    if (adopted.changes === 0) {
      app.log.warn(
        { taskId: task.id, sessionId: result.sessionId },
        `${logContext}: task changed while its re-seed was spawning — killing the orphaned session`,
      );
      await killSession(app, result.sessionId);
      return false;
    }
    pendingAdoptedSeeds.set(task.id, {
      sessionId: result.sessionId,
      prompt,
      adoptedAt: Date.now(),
      logContext,
      // No applied-echo exists after an unknown outcome, so only the local host
      // (same build) makes delivery certain.
      seedCertain: resolveSeedDelivered(seedCapable, workerHostId, undefined),
    });
    app.log.warn(
      { taskId: task.id, previousSessionId: task.sessionId, newSessionId: result.sessionId },
      `${logContext}: re-seed spawn outcome unknown — adopted the kept session instead of spawning again`,
    );
    return true;
  }
  if (!result.ok) {
    app.log.warn(
      {
        taskId: task.id,
        reason: result.reason,
        detail: "detail" in result ? result.detail : undefined,
      },
      `${logContext}: re-seed spawn failed, worktree left as-is for a manual claim/retry`,
    );
    opts.onFailure?.({
      hostTransient: result.reason === "spawn-failed" && result.hostTransient === true,
    });
    return false;
  }
  // Same version-skew guard as task-claim.ts's own — see
  // resolveSeedDelivered's doc comment.
  const seedDelivered = resolveSeedDelivered(
    seedCapable,
    workerHostId,
    result.initialPromptApplied,
  );
  if (!seedDelivered) {
    app.log.warn(
      {
        taskId: task.id,
        newSessionId: result.row.id,
        command: task.agentCommand,
        hostId: workerHostId,
        seedCapable,
      },
      seedCapable
        ? `${logContext}: sent an initial prompt to a remote host but it wasn't confirmed applied — possible version skew`
        : `${logContext}: re-seeded agent's adapter can't receive an initial prompt — spawning with no instructions`,
    );
  }
  // Hermes review, PR #580 — no status guard here previously, and
  // `force: true`'s new caller (the auto-return path) makes the window
  // between that CAS (status: reviewing -> in_progress) and THIS write
  // reachable in a way reject's own path never was: reject's session was
  // already confirmed exited (or, on the force path, already terminated
  // just above) before this runs, but a concurrent reconcileTasks tick can
  // still observe the task as in_progress before this write lands and race
  // it. CAS on `status = "in_progress"` (the status every caller transitions
  // to just before calling this) so a losing race leaves the freshly-spawned
  // session orphaned rather than clobbering whatever a concurrent
  // approve/reject/give-up/reviewing-transition already decided.
  const updated = app.db
    .update(tasks)
    .set({ sessionId: result.row.id, seedDelivered })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "in_progress")))
    .run();
  if (updated.changes === 0) {
    app.log.warn(
      { taskId: task.id, newSessionId: result.row.id },
      `${logContext}: lost a race with a concurrent transition — killing the freshly re-seeded session, nothing points at it`,
    );
    // Nothing links it, so no later tick would find it: it would stay live and
    // promptable (#2804). Same as the auto-rebase and review-spawn lost-CAS paths.
    await killSession(app, result.row.id).catch((err) => {
      app.log.warn(
        { err, taskId: task.id, newSessionId: result.row.id },
        `${logContext}: failed to kill the orphaned re-seeded session`,
      );
    });
    return false;
  }
  app.log.info(
    { taskId: task.id, previousSessionId: task.sessionId, newSessionId: result.row.id },
    wasActive
      ? `${logContext}: force-terminated the still-active session and re-seeded a fresh one in the same worktree`
      : `${logContext}: re-seeded a fresh session in the same worktree (previous session had exited)`,
  );
  return true;
}

/**
 * Terminates a task's still-running review session and drops the task's handle
 * to it, so a later pass spawns a fresh reviewer even if the re-seed that
 * follows fails. Returns false when the terminate was not confirmed: the
 * reviewer may still be writing, so nothing else may start in the worktree.
 * Flips the row to "killed" before the await, like the worker path below.
 */
async function endInFlightReviewSession(
  app: FastifyInstance,
  taskId: number,
  reviewSessionId: number,
  logContext: string,
): Promise<boolean> {
  const [session] = app.db.select().from(sessions).where(eq(sessions.id, reviewSessionId)).all();
  const claimedKilled = app.db
    .update(sessions)
    .set({ status: "killed" })
    .where(and(eq(sessions.id, reviewSessionId), eq(sessions.status, "active")))
    .run();
  if (session && claimedKilled.changes > 0) {
    try {
      await resolveBackend(app, resolveSessionHostId(app, session)).terminate(
        String(reviewSessionId),
      );
      closeSessionBrowserBindings(app, reviewSessionId);
    } catch (err) {
      app.db
        .update(sessions)
        .set({ status: "active" })
        .where(and(eq(sessions.id, reviewSessionId), eq(sessions.status, "killed")))
        .run();
      app.log.warn(
        { err, taskId, reviewSessionId },
        `${logContext}: failed to terminate the in-flight review session, not re-seeding`,
      );
      return false;
    }
  }
  app.db
    .update(tasks)
    .set({
      reviewSessionId: null,
      reviewSeedDelivered: null,
      reviewSpawnClaimedAt: null,
      reviewProviderLimitedSessionId: null,
    })
    .where(and(eq(tasks.id, taskId), eq(tasks.reviewSessionId, reviewSessionId)))
    .run();
  return true;
}

/**
 * #2637 follow-up — a re-seed whose spawn outcome was unknown adopts the kept
 * session with `seedDelivered: false`. If the agent did start but without its
 * seed (the prompt rides on argv, and the request that carried it may be the
 * one that was lost), nothing else would ever send it. Remembered here, in
 * memory only: a restart forgets the entry and the task falls back to the
 * ordinary dead/idle-session handling, which is the safe direction.
 *
 * Typing the seed again is the dangerous move (the worker does the task twice),
 * so where delivery was certain (`seedCertain`) it needs positive evidence the
 * seed is absent: a transcript that answered, about a seed it can measure, and
 * holds no matching user turn. A screen that does not show it (a collapsed
 * "pasted text" placeholder, a scrolled-off line), a transcript that cannot
 * answer, or a seed too terse to look for is not that evidence. Where delivery
 * was not certain (a remote host, whose old agent build may have dropped the
 * argv, and whose 404/501 transcript is the same old build) "cannot say" falls
 * back to the screen's verdict and the seed is typed.
 */
interface PendingAdoptedSeed {
  sessionId: number;
  prompt: string;
  adoptedAt: number;
  logContext: string;
  /** Delivery of the seed by the spawn itself was guaranteed: a seed-capable
   * agent on the LOCAL host, where this build is the one that attached it as
   * argv. Not merely "capable": a remote agent build too old for `initialPrompt`
   * strips it silently (#538), and with the outcome unknown there is no
   * `initialPromptApplied` to tell (`resolveSeedDelivered`). A live, quiet
   * session started by a request that certainly carried the seed has it,
   * whatever its screen shows. */
  seedCertain: boolean;
}
const pendingAdoptedSeeds = new Map<number, PendingAdoptedSeed>();

/** An agent still booting reads its argv prompt on its own; do not type over it. */
export const ADOPTED_SEED_GRACE_MS = 30_000;
/** Stop re-checking a session that never became typeable. */
const ADOPTED_SEED_MAX_AGE_MS = 30 * 60_000;

/** Letters and digits only, lower-cased: a TUI that wraps a line, indents it,
 * or draws a border/prompt marker inside it changes only whitespace and
 * punctuation, so comparing in this form survives all of them. */
const alnum = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const FRAGMENT_LINES = 3;
const FRAGMENT_CHARS = 30;
const FRAGMENT_MIN_CHARS = 12;

/**
 * Short distinctive fragments of the seed's first lines, to look for in the
 * session's own output. Several, from different lines, so one line the TUI
 * folded oddly does not decide the answer alone.
 */
function seedFragments(prompt: string): string[] {
  const fragments: string[] = [];
  for (const line of prompt.split("\n")) {
    const fragment = alnum(line).slice(0, FRAGMENT_CHARS);
    if (fragment.length < FRAGMENT_MIN_CHARS) continue;
    fragments.push(fragment);
    if (fragments.length === FRAGMENT_LINES) break;
  }
  return fragments;
}

/** Does the rendered output show the seed? A majority of its fragments must be present. */
function screenShowsSeed(screen: string, prompt: string): boolean {
  const fragments = seedFragments(prompt);
  if (fragments.length === 0) return false;
  const haystack = alnum(screen);
  const found = fragments.filter((f) => haystack.includes(f)).length;
  return found >= Math.ceil(fragments.length / 2);
}

/** Pages of the session's transcript read when looking for the seed (500 entries each). */
const TRANSCRIPT_SEED_PAGES = 4;

/**
 * Issue #2703 — is the seed in the session's own conversation record? The
 * screen is the first look, but a multi-line seed the TUI collapsed to a
 * "pasted text" placeholder, or one that scrolled off, is NOT on it even though
 * the agent received it; typing it then would deliver it twice. The user
 * messages of the transcript (an agent that keeps one) answer that.
 *
 * `null` when the transcript cannot answer (no transcript for this agent, the
 * agent predates the route, the host did not answer): the caller then falls back
 * to the screen's verdict.
 */
async function transcriptShowsSeed(
  app: FastifyInstance,
  hostId: string,
  sessionId: number,
  prompt: string,
): Promise<boolean | null> {
  const backend = resolveBackend(app, hostId);
  let afterSeq = 0;
  let userText = "";
  for (let page = 0; page < TRANSCRIPT_SEED_PAGES; page++) {
    const result = await backend.getTranscript(String(sessionId), {
      afterSeq,
      limit: 500,
      fullTools: false,
    });
    if (!result.ok) return null;
    for (const entry of result.entries) if (entry.role === "user") userText += `\n${entry.text}`;
    if (!result.more) return screenShowsSeed(userText, prompt);
    afterSeq = result.nextSeq;
  }
  return screenShowsSeed(userText, prompt);
}

/** Test seam: forget every remembered adoption. */
export function resetPendingAdoptedSeeds(): void {
  pendingAdoptedSeeds.clear();
}

/**
 * Runs once per reconcile tick. For each adopted re-seed session that is still
 * the task's worker and still flagged `seedDelivered: false`: once the grace
 * window has passed and the session can be typed into, look for the seed in its
 * output; if it is absent, type it into THIS session. Never spawns a session —
 * the one adopted is the only one there is.
 */
export async function recheckAdoptedSeeds(app: FastifyInstance, now = Date.now()): Promise<void> {
  try {
    await recheckEach(app, now);
  } catch (err) {
    app.log.warn({ err }, "task reconcile: re-checking adopted re-seed sessions failed");
  }
}

async function recheckEach(app: FastifyInstance, now: number): Promise<void> {
  for (const [taskId, pending] of [...pendingAdoptedSeeds]) {
    await runTaskStep(app, taskId, "adoptedSeeds", async () => {
      const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
      if (
        !task ||
        task.status !== "in_progress" ||
        task.sessionId !== pending.sessionId ||
        task.seedDelivered !== false ||
        now - pending.adoptedAt > ADOPTED_SEED_MAX_AGE_MS
      ) {
        pendingAdoptedSeeds.delete(taskId);
        return;
      }
      if (now - pending.adoptedAt < ADOPTED_SEED_GRACE_MS) return;
      if (isTaskHostHeld(app, task)) return;

      const state = await readLiveWorkerState(app, task);
      // Gone: the ordinary dead-session handling owns it. Unreachable or blocked:
      // say nothing about whether it has the seed, so look again next tick.
      if (state.kind === "none") {
        pendingAdoptedSeeds.delete(taskId);
        return;
      }
      if (state.kind !== "quiet") return;

      let hasSeed: boolean;
      let absenceShown: boolean;
      try {
        const screen = await resolveBackend(app, state.hostId).getRenderedScrollback(
          String(task.sessionId),
        );
        // true: the seed is there. false: the transcript answered, about a seed it
        // can measure, and it is not there. null: nothing here can say.
        let verdict: boolean | null = screenShowsSeed(screen, pending.prompt) ? true : null;
        if (verdict === null) {
          const fromTranscript = await transcriptShowsSeed(
            app,
            state.hostId,
            task.sessionId!,
            pending.prompt,
          ).catch(() => null);
          // A prompt too terse to yield a fragment shows up nowhere, so "absent"
          // would be a guess: it is cannot-say, not false.
          const measurable = seedFragments(pending.prompt).length > 0;
          verdict =
            fromTranscript === true ? true : fromTranscript === false && measurable ? false : null;
        }
        hasSeed = verdict ?? pending.seedCertain;
        // Typed because absence was shown, or only because delivery could not be
        // confirmed: the log says which.
        absenceShown = verdict === false;
        if (verdict === null && pending.seedCertain) {
          app.log.info(
            { taskId, sessionId: task.sessionId },
            `${pending.logContext}: nothing shows the seed on the adopted session and nothing can say it is missing; not typing it again (the spawn certainly carried it)`,
          );
        }
      } catch (err) {
        app.log.warn(
          { err, taskId, sessionId: task.sessionId },
          `${pending.logContext}: could not read the adopted session's output, will check again`,
        );
        return;
      }
      if (!hasSeed) {
        const outcome = await promptLiveTaskWorker(
          app,
          task,
          pending.prompt,
          pending.logContext,
          state,
        );
        if (outcome !== "typed") return;
        app.log.warn(
          { taskId, sessionId: task.sessionId },
          absenceShown
            ? `${pending.logContext}: the adopted re-seed session had no seed — typed it`
            : `${pending.logContext}: could not confirm the seed reached the adopted re-seed session (delivery was not certain) — typed it`,
        );
      }
      app.db
        .update(tasks)
        .set({ seedDelivered: true })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.sessionId, pending.sessionId),
            eq(tasks.status, "in_progress"),
          ),
        )
        .run();
      pendingAdoptedSeeds.delete(taskId);
    });
  }
}

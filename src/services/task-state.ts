import type { FastifyInstance } from "fastify";
import { and, eq, isNotNull, ne } from "drizzle-orm";
import { TASK_STATUSES, tasks, type TaskStatus } from "../db/schema.js";
import { broadcastTaskEvent } from "./task-events.js";

export { TASK_STATUSES, type TaskStatus };

/**
 * The statuses in which Task Master still owns a task's session, worktree and
 * pull request: past `ready`, short of `done`/`failed`/`cancelled`. One list, because the
 * places that need it (the issue watcher's in-flight check, the boot-time
 * worktree sweep, the review relay's refusal) each had a private copy, and a
 * status added to the lifecycle would have to be remembered in all of them.
 */
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ["claimed", "in_progress", "reviewing"];

/**
 * Phase 6 Task Master (6.2/#215) — the legal transition table for a task's
 * lifecycle. Assigning this object literal directly to a
 * `Record<TaskStatus, ...>`-typed const (same pattern as session-status.ts's
 * SEVERITY_BY_STATUS) means TypeScript itself rejects a `TaskStatus` added
 * to the schema.ts union without a matching row here — a missing case is a
 * `make typecheck` failure, not a runtime surprise.
 *
 * backlog     -> ready, failed, cancelled (drag-to-ready / user-marked abandoned /
 *                                       issue closed or unlabelled)
 * ready       -> claimed, backlog, failed, cancelled
 * claimed     -> in_progress, reviewing, failed, ready  (unclaim, task-unclaim.ts)
 * in_progress -> reviewing, failed, ready  (turn ended / session died / rate-limit park)
 * reviewing   -> done, in_progress, failed  (approve / reject / give up)
 * done        -> reviewing            (a non-required check first red after approve,
 *                                       task-post-approve-ci-fix.ts)
 * cancelled   -> backlog, ready, claimed  (Retry, or the label coming back)
 * failed      -> backlog, ready       (explicit human retry, or an
 *                                       automatic relabel-resurrection —
 *                                       see upsertIssueTask, task-watcher.ts)
 *
 * `claimed -> reviewing` (skipping `in_progress`) was once a real, reachable
 * edge for exactly this reason: a task whose agent finished its very first
 * turn between two poll ticks was observed going straight from "claimed" to
 * "finished," with no tick in between where it was ever seen "in_progress."
 * Stale as of task-claim queueing (the rate-limit-storm fix): dispatch now
 * flips "claimed" -> "in_progress" synchronously, inside its own reservation
 * transaction, so a "claimed" row never holds a live session and this edge
 * is unreachable via that path today (see task-reconciler.ts's own comment
 * at its former call site for the detail). Kept legal here anyway — removing
 * it is a behavior change to the type system's own guarantee, not a doc
 * fix, and belongs in its own change if ever wanted.
 *
 * Deliberately NOT `reviewing -> failed` via session death: a `reviewing`
 * task's session exiting doesn't fail it — the turn is already over and the
 * work is committed on its branch, still promotable. Only `claimed`/
 * `in_progress` are session-liveness-dependent (see #282's hook in
 * session-reconciler.ts). `reviewing -> failed` above is reachable only via
 * an explicit human "give up" action, not automatically.
 */
const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  backlog: ["ready", "failed", "cancelled"],
  ready: ["claimed", "in_progress", "backlog", "failed", "cancelled"],
  claimed: ["in_progress", "reviewing", "failed", "ready"],
  in_progress: ["reviewing", "failed", "ready"],
  reviewing: ["done", "in_progress", "failed"],
  done: ["reviewing"],
  // claimed: Retry queues a resume of the preserved branch (task-retry.ts).
  failed: ["backlog", "ready", "claimed"],
  // Retry, or the label coming back (task-watcher.ts). claimed: as for failed,
  // a Retry resumes a preserved branch.
  cancelled: ["backlog", "ready", "claimed"],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

/**
 * Task-claim queueing (rate-limit-storm fix) — a generic transition-listener
 * registry, so task-dispatch.ts can react to "a slot may have just freed, or
 * a task just joined the queue" without this module importing anything
 * FROM task-dispatch.ts/task-claim.ts. Those two modules both already import
 * FROM this one (recordTaskTransition, CONCURRENCY_CAPPED_STATUSES); an
 * import the other way would be a cycle. task-dispatch.ts instead registers
 * itself here at its own module load time (a top-level side-effecting
 * `registerTaskTransitionListener(...)` call), which app.ts's plugin
 * registration guarantees has run before any request is served.
 *
 * `app` is passed to every listener at CALL time, not captured at
 * registration time — this module-level list is shared across every
 * `FastifyInstance` a process creates (each test file's own `buildApp()`
 * included), so a listener must never assume it closes over "the" app.
 *
 * Best-effort: a throwing listener must never break the transition it's
 * reacting to (the DB write already committed by the time this runs) — each
 * is wrapped and logged individually, same posture as syncTaskTransition's
 * own "never propagate a side-effect failure back to the caller" rule.
 */
type TaskTransitionListener = (
  app: FastifyInstance,
  params: { taskId: number; projectId: number; from: TaskStatus; to: TaskStatus; via: string },
) => void;

const transitionListeners: TaskTransitionListener[] = [];

export function registerTaskTransitionListener(listener: TaskTransitionListener): void {
  transitionListeners.push(listener);
}

/**
 * #488 — the single chokepoint every task status write should call through:
 * logs the transition (structured, matching the shape each call site used
 * individually before this existed) and broadcasts it on the `/ws/tasks`
 * live channel (task-events.ts) in one place, so neither can drift out of
 * sync with the other. Unlike `canTransition`, which is purely advisory and
 * bypassed in several places (routes/tasks.ts's approve/reject, every
 * reconciler write), this function doesn't gate anything — it's called
 * *after* a transition has already been committed to the DB, purely to
 * record and announce it. `via` is a short, greppable tag identifying which
 * code path drove the transition (e.g. "claim", "reconcile", "approve"),
 * distinguishing otherwise-identical from/to pairs reached different ways.
 */
export function recordTaskTransition(
  app: FastifyInstance,
  params: {
    taskId: number;
    projectId: number;
    from: TaskStatus;
    to: TaskStatus;
    via: string;
    context?: Record<string, unknown>;
  },
): void {
  app.log.info(
    { taskId: params.taskId, from: params.from, to: params.to, via: params.via, ...params.context },
    "task transition",
  );
  // Issue #4016 — leaving `in_progress` frees the host slot the task held
  // (`tasks.workerHostId`). Guarded on the row NOT being in_progress again, so a
  // transition recorded late can never wipe the slot of a newer spell. The
  // per-host count only reads in_progress rows, so a row that leaves by a path
  // that skips this call still frees its slot; this keeps the column honest.
  if (params.from === "in_progress" && params.to !== "in_progress") {
    app.db
      .update(tasks)
      .set({ workerHostId: null })
      .where(
        and(
          eq(tasks.id, params.taskId),
          ne(tasks.status, "in_progress"),
          isNotNull(tasks.workerHostId),
        ),
      )
      .run();
  }
  broadcastTaskEvent({
    taskId: params.taskId,
    projectId: params.projectId,
    kind: "transition",
    from: params.from,
    to: params.to,
    ts: Date.now(),
  });
  for (const listener of transitionListeners) {
    try {
      listener(app, params);
    } catch (err) {
      app.log.error({ err, taskId: params.taskId }, "task transition listener threw");
    }
  }
}

/** Statuses that hold a live worker session and therefore consume a slot in
 * the MULLION_TASK_MAX_CONCURRENT cap and the reconciler's own polling
 * filter (task-reconciler.ts's SELECT). `claimed` is deliberately EXCLUDED
 * (task-claim queueing, rate-limit-storm fix) even though it can hold real
 * resources once dispatched-and-then-released-back — a "claimed" row is, by
 * construction, either freshly queued (no session at all) or a brief
 * mid-dispatch window; either way it must never reject a human's claim
 * click with a 429, which is the whole point of the queue existing.
 * `reviewing` is excluded for a different reason: a review awaiting manual
 * approval must not hold a slot indefinitely, and an in-flight review agent
 * has no enforceable cap anyway — its spawn (task-reconciler.ts's
 * maybeSpawnReviewAgent) is fire-and-forget off an already-committed
 * transition, so refusing to spawn it would just strand it, never actually
 * bound anything. Backlog/ready haven't spawned anything yet either way. */
export const CONCURRENCY_CAPPED_STATUSES: readonly TaskStatus[] = ["in_progress"];

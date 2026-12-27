// #4610 — a reviewer that runs as a local agent session and stops on its
// provider's usage limit is held until the reset instead of being recorded as
// inconclusive. The Hermes half is in task-reconciler-hermes.ts; the two share
// `reviewProviderResetAt`, `reviewProviderRetriedResetAt` and the retry rule.
//
// `tasks.reviewProviderLimitedSessionId` names the held review session:
//  - equal to `reviewSessionId`: this task's own review is held;
//  - set while the task has no review at all: it waits for another task's held
//    review with the same agent on the same host, and starts by itself.
import { and, eq, gt, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { sessions, tasks } from "../db/schema.js";
import { commandAgentBin } from "./hook-adapters/index.js";
import type { SessionInfo } from "./pty-manager.js";
import { readSessionRateLimitReset } from "./rate-limit-reset.js";
import { PROVIDER_RETRY_MARGIN_MS, providerRetryDue } from "./review-provider-limit.js";
import { resolveBackend } from "./session-backend.js";
import { resolveSessionHostId } from "./session-host.js";
import { killSession } from "./session-lifecycle.js";
import { isTaskHostHeld, resolveTaskWorkerHost } from "./session-live-info.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { CLEARED_REVIEW_RUN } from "./task-review-handle.js";
import { runTaskStep } from "./task-slow-work.js";

type TaskRow = typeof tasks.$inferSelect;
type SessionRow = typeof sessions.$inferSelect;

/** Tasks a human asked a new review for while another task holds the same
 * reviewer: the request wins over the wait. In memory, as it lives for one tick. */
const releasedByHuman = new Set<number>();

const REVIEWER_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex" };

const reviewerKey = (command: string): string => commandAgentBin(command) ?? command;

/** The reviewer's name for the card, from the held session's command. */
export function reviewerDisplayName(command: string): string {
  const bin = commandAgentBin(command);
  return bin === null ? "Reviewer" : (REVIEWER_NAMES[bin] ?? bin);
}

const beyondParkCap = (app: FastifyInstance, reset: Date, now: number): boolean =>
  reset.getTime() - now > resolveTaskMasterConfig(app).rateLimitMaxParkHours * 3_600_000;

/** Flags a reset too far out to wait for, and drops that flag once it is not. */
function parkFlagPatch(app: FastifyInstance, task: TaskRow, reset: Date, now: number) {
  if (beyondParkCap(app, reset, now)) {
    return task.needsHumanReason === null ? { needsHumanReason: "rate-limited" as const } : {};
  }
  return task.needsHumanReason === "rate-limited" ? CLEARED_NEEDS_HUMAN : {};
}

/**
 * Called for a review session that has written no findings file. Holds the
 * review when the session stopped on a usage limit with a known, future reset.
 * True while the review is held: the caller records no verdict.
 */
export async function holdLimitedReviewSession(
  app: FastifyInstance,
  input: {
    task: TaskRow;
    session: SessionRow;
    info: SessionInfo | null;
    status: string;
    now: number;
  },
): Promise<boolean> {
  const { task, session, info, status, now } = input;
  const held = task.reviewProviderLimitedSessionId === session.id;
  // The live error state expires (`staleErrorSeconds`) and dies with the
  // process; the task's own stamp, if this session set it, does not.
  const stopped =
    (info?.errorState === "api_error" && info.errorDetail === "rate_limit") ||
    ((status === "idle" || status === "exited") &&
      task.lastRateLimitAt !== null &&
      task.lastRateLimitAt >= session.createdAt);
  if (!stopped) return held;
  app.flushSessionEvents();
  const { reset } = await readSessionRateLimitReset(app, session);
  if (reset === null) return held;
  // Stored in whole seconds.
  const resetAt = new Date(Math.floor(reset.getTime() / 1000) * 1000);
  // The park cap is judged again: time passes, and a human can raise it.
  const flag = parkFlagPatch(app, task, resetAt, now);
  if (
    held &&
    task.reviewProviderResetAt?.getTime() === resetAt.getTime() &&
    Object.keys(flag).length === 0
  ) {
    return true;
  }
  const updated = app.db
    .update(tasks)
    .set({
      reviewProviderLimitedSessionId: session.id,
      reviewProviderResetAt: resetAt,
      ...flag,
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        eq(tasks.reviewSessionId, session.id),
        or(
          isNull(tasks.reviewFindingsIngestedSessionId),
          ne(tasks.reviewFindingsIngestedSessionId, session.id),
        ),
      ),
    )
    .run();
  if (updated.changes === 0) return held;
  app.log.warn(
    { taskId: task.id, reviewSessionId: session.id, resetAt: resetAt.toISOString() },
    "task reconcile: the reviewer is at its usage limit — review held, not ingested",
  );
  return true;
}

/** The held review with the latest reset for this agent on this host, if any
 * is still waiting for it. */
function findReviewerLimit(
  app: FastifyInstance,
  command: string,
  hostId: string,
  now: number,
): { sessionId: number; resetAt: Date } | null {
  const rows = app.db
    .select({ task: tasks, session: sessions })
    .from(tasks)
    .innerJoin(sessions, eq(tasks.reviewSessionId, sessions.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        eq(tasks.reviewProviderLimitedSessionId, tasks.reviewSessionId),
        gt(tasks.reviewProviderResetAt, new Date(now - PROVIDER_RETRY_MARGIN_MS)),
      ),
    )
    .all();
  const key = reviewerKey(command);
  let latest: { sessionId: number; resetAt: Date } | null = null;
  for (const { task, session } of rows) {
    if (reviewerKey(session.command) !== key) continue;
    if (resolveSessionHostId(app, session) !== hostId) continue;
    const resetAt = task.reviewProviderResetAt!;
    if (latest === null || resetAt > latest.resetAt) latest = { sessionId: session.id, resetAt };
  }
  return latest;
}

const unreviewed = (taskId: number) =>
  and(
    eq(tasks.id, taskId),
    eq(tasks.status, "reviewing"),
    isNull(tasks.reviewSessionId),
    isNull(tasks.reviewRunId),
  );

/** Ends a task's wait for another task's held review. */
export function clearReviewerWait(app: FastifyInstance, task: TaskRow): void {
  if (task.reviewProviderLimitedSessionId === null) return;
  app.db
    .update(tasks)
    .set({
      reviewProviderLimitedSessionId: null,
      ...(task.needsHumanReason === "rate-limited" ? CLEARED_NEEDS_HUMAN : {}),
    })
    .where(unreviewed(task.id))
    .run();
}

/**
 * Asked before a review session is started. True when the same agent on the
 * same host is at its usage limit: the task waits, with the same card line.
 */
export function waitForLimitedReviewer(
  app: FastifyInstance,
  task: TaskRow,
  command: string,
  now: number,
): boolean {
  const limit = releasedByHuman.has(task.id)
    ? null
    : findReviewerLimit(app, command, resolveTaskWorkerHost(app, task), now);
  if (limit === null) {
    clearReviewerWait(app, task);
    return false;
  }
  const flag = parkFlagPatch(app, task, limit.resetAt, now);
  if (
    task.reviewProviderLimitedSessionId !== limit.sessionId ||
    task.reviewProviderResetAt?.getTime() !== limit.resetAt.getTime() ||
    Object.keys(flag).length > 0
  ) {
    app.db
      .update(tasks)
      .set({
        reviewProviderLimitedSessionId: limit.sessionId,
        reviewProviderResetAt: limit.resetAt,
        ...flag,
      })
      .where(unreviewed(task.id))
      .run();
  }
  return true;
}

/** Forgets a human's release once the review it asked for has been started. */
export function settleReviewerRelease(taskId: number): void {
  releasedByHuman.delete(taskId);
}

/** Stops the held session. False leaves it in place: its worktree must not get
 * a second reviewer while the first may still be running. */
async function endHeldSession(app: FastifyInstance, sessionId: number): Promise<boolean> {
  const session = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
  if (!session) return true;
  try {
    if (session.status === "active") {
      await resolveBackend(app, resolveSessionHostId(app, session)).terminate(String(sessionId));
    }
    await killSession(app, sessionId);
  } catch (err) {
    app.log.warn({ err, sessionId }, "task review: could not end the held review session");
    return false;
  }
  return true;
}

/** Clears the held review so the spawn pass starts a fresh one. A compare-and-set
 * on the held session still being the task's current review. */
function clearHeldReview(
  app: FastifyInstance,
  task: TaskRow,
  sessionId: number,
  patch: Partial<typeof tasks.$inferInsert>,
): TaskRow | undefined {
  const [updated] = app.db
    .update(tasks)
    .set({
      reviewSessionId: null,
      reviewSeedDelivered: null,
      reviewSpawnClaimedAt: null,
      ...CLEARED_REVIEW_RUN,
      ...(task.needsHumanReason === "rate-limited" ? CLEARED_NEEDS_HUMAN : {}),
      ...patch,
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        eq(tasks.reviewSessionId, sessionId),
        eq(tasks.reviewProviderLimitedSessionId, sessionId),
      ),
    )
    .returning()
    .all();
  return updated;
}

/**
 * A human's re-review of a held or waiting review, with whatever reviewer the
 * task now names. Undefined when the held session could not be ended, or the
 * review changed in the meantime.
 */
export async function releaseLimitedReviewSession(
  app: FastifyInstance,
  task: TaskRow,
): Promise<TaskRow | undefined> {
  const sessionId = task.reviewSessionId;
  if (sessionId === null) {
    releasedByHuman.add(task.id);
    clearReviewerWait(app, task);
    return app.db.select().from(tasks).where(eq(tasks.id, task.id)).get();
  }
  if (!(await endHeldSession(app, sessionId))) return undefined;
  const cleared = clearHeldReview(app, task, sessionId, { reviewFindingsIngestedSessionId: null });
  if (cleared) releasedByHuman.add(task.id);
  return cleared;
}

/** The automatic retry: once the reset (plus the margin) has passed, at most
 * once per reset window, end the held session so a fresh review starts. */
export async function retryHeldReviewSessions(app: FastifyInstance, now: number): Promise<void> {
  if (!resolveTaskMasterConfig(app).reviewProviderAutoRetry) return;
  const rows = app.db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.status, "reviewing"),
        isNotNull(tasks.reviewSessionId),
        eq(tasks.reviewProviderLimitedSessionId, tasks.reviewSessionId),
      ),
    )
    .all();
  for (const task of rows) {
    await runTaskStep(app, task.id, "reviewSessionHolds", async () => {
      const sessionId = task.reviewSessionId!;
      // A reset beyond the park cap was handed to a human.
      if (task.needsHumanReason === "rate-limited") return;
      if (!providerRetryDue(task, now) || isTaskHostHeld(app, task)) return;
      if (!(await endHeldSession(app, sessionId))) return;
      const cleared = clearHeldReview(app, task, sessionId, {
        reviewProviderRetriedResetAt: task.reviewProviderResetAt,
      });
      if (cleared) {
        app.log.info(
          { taskId: task.id, reviewSessionId: sessionId },
          "task reconcile: the reviewer's usage limit has reset — starting a fresh review",
        );
      }
    });
  }
}

// Issue #4176 — keeps a task session's `session_usage` row current. The row is
// inserted by createSessionRecord; this re-reads the transcript when a turn
// ends and before the session is torn down (the transcript's path is only known
// to the live Session, so that last read has to come before terminate).
import type { FastifyInstance } from "fastify";
import { asc, eq } from "drizzle-orm";
import { sessions, sessionUsage, taskParts, tasks } from "../db/schema.js";
import type { NotificationEvent } from "./pty-manager.js";
import { createKeyedLock } from "./keyed-lock.js";
import { resolveBackend } from "./session-backend.js";
import { resolveSessionHostId } from "./session-live-info.js";
import { addUsage, usageTotals, type UsageState, type UsageTotals } from "./session-usage.js";
import type { TaskExternalReview, TaskUsage, UsageRoundReason } from "../shared/api-types/tasks.js";

/** A slow host must not hold up a kill for longer than this. */
export const USAGE_READ_TIMEOUT_MS = 5_000;

// One read per session at a time: two from the same offset would both be written.
const locked = createKeyedLock();

async function refresh(app: FastifyInstance, sessionId: number): Promise<void> {
  const row = app.db.select().from(sessionUsage).where(eq(sessionUsage.sessionId, sessionId)).get();
  if (!row) return;
  const session = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
  if (!session) return;
  const prior = row.cursor === null ? null : (JSON.parse(row.cursor) as UsageState);
  const backend = resolveBackend(app, resolveSessionHostId(app, session));
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("usage read timed out")), USAGE_READ_TIMEOUT_MS);
  });
  const result = await Promise.race([backend.getUsage(String(sessionId), prior), timeout]).finally(
    () => clearTimeout(timer),
  );
  if (!result.ok) {
    app.log.debug({ sessionId, error: result.error }, "session usage not updated");
    return;
  }
  app.db
    .update(sessionUsage)
    .set({
      ...usageTotals(result.state),
      model: result.state.model ?? row.model,
      cursor: JSON.stringify(result.state),
      updatedAt: new Date(),
    })
    .where(eq(sessionUsage.sessionId, sessionId))
    .run();
}

/** Never throws: it sits on the turn-end and teardown paths. */
export async function refreshSessionUsage(app: FastifyInstance, sessionId: number): Promise<void> {
  try {
    await locked(String(sessionId), () => refresh(app, sessionId));
  } catch (err) {
    app.log.debug({ err, sessionId }, "session usage not updated");
  }
}

/** The event-driven producer. Never awaited: the emitter must not wait on a read. */
export function refreshUsageForEvent(app: FastifyInstance, event: NotificationEvent): void {
  if (isUsageTrigger(event)) void refreshSessionUsage(app, Number(event.sessionId));
}

/** Whether an event means a session's turn ended or the session exited. */
function isUsageTrigger(event: NotificationEvent): boolean {
  if (event.kind === "session_end") return true;
  if (event.kind !== "status_change") return false;
  // A remote host's frame is validated without its payload, and a throw here
  // would reach the process from the subscriber's message handler.
  if (typeof event.payload !== "object" || event.payload === null) return false;
  const payload = event.payload as { turnCompleted?: unknown; reason?: unknown };
  return payload.turnCompleted === true || payload.reason === "exited";
}

/** A task's usage, per session and totalled by what spawned each one. */
export function getTaskUsage(app: FastifyInstance, taskId: number): TaskUsage {
  const rows = app.db
    .select({ usage: sessionUsage, startedAt: sessions.createdAt, partTitle: taskParts.title })
    .from(sessionUsage)
    .innerJoin(sessions, eq(sessions.id, sessionUsage.sessionId))
    .leftJoin(taskParts, eq(taskParts.id, sessionUsage.partId))
    .where(eq(sessionUsage.taskId, taskId))
    .orderBy(asc(sessionUsage.sessionId))
    .all()
    .map(({ usage, ...joined }) => ({ ...usage, ...joined }));
  const byRoundReason: Partial<Record<UsageRoundReason, UsageTotals>> = {};
  for (const row of rows) {
    const sum = byRoundReason[row.roundReason];
    const own: UsageTotals = {
      inputTokens: row.inputTokens,
      cacheCreationInputTokens: row.cacheCreationInputTokens,
      cacheReadInputTokens: row.cacheReadInputTokens,
      outputTokens: row.outputTokens,
    };
    byRoundReason[row.roundReason] = sum ? addUsage(sum, own) : own;
  }
  return {
    sessions: rows.map(
      ({ cursor: _cursor, partId: _part, updatedAt, startedAt, endedAt, ...row }) => ({
        ...row,
        updatedAt: updatedAt?.toISOString() ?? null,
        startedAt: startedAt.toISOString(),
        endedAt: endedAt?.toISOString() ?? null,
      }),
    ),
    externalReviews: externalReviews(app, taskId),
    byRoundReason,
  };
}

/** The task's Hermes run, if it was sent: the only external review whose time is stored. */
function externalReviews(app: FastifyInstance, taskId: number): TaskExternalReview[] {
  const task = app.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
  if (!task?.reviewRunId || task.reviewRunId.startsWith("unsent:")) return [];
  const started = task.reviewRunDispatchedAt;
  if (!started) return [];
  const landed = task.reviewRunIngestedId === task.reviewRunId;
  // A verdict older than the run belongs to an earlier review.
  const verdictAt = landed ? task.lastReviewVerdictAt : null;
  return [
    {
      startedAt: started.toISOString(),
      endedAt: verdictAt && verdictAt >= started ? verdictAt.toISOString() : null,
      running: !landed && task.status === "reviewing",
    },
  ];
}

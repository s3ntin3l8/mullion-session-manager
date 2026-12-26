// Issue #3985 — continue an interactive (non-task) session after its usage limit resets.
//
// When `settings.sessions.autoResumeAfterRateLimit` is on (default off) and a non-task
// session records a `rate_limit` `stop_failure` with a future reset within 7 days, this
// queues ONE durable `system` message ("The usage limit has reset. Continue where you
// left off.") with `notBefore` one minute after the reset.
//
// Safety and loop guards:
// - At most one pending auto-resume message per session.
// - No reset time (soft limit, mcode, opencode) or a reset > 7 days ahead: do nothing.
// - Cancelled if the session makes progress (`thinking`/`generating`/`done`/`tool_done`),
//   receives genuine human input, or exits (`exited`/`session_end`).
// - Re-checked before delivery (via `cancelAutoResumeIfStale` in control-socket-support.ts):
//   if the setting was turned off, the session is gone or became a task session, or the
//   human typed after scheduling (even after `staleErrorSeconds` cleared `errorState`),
//   the message is cancelled instead of delivered.
// - After 3 consecutive automatic continues delivered with no completed turn (or genuine
//   human input) in between, stop scheduling for that session. The streak is persisted on
//   `sessions.auto_resume_attempts`, so it survives a server restart and the message
//   queue's 1-hour finished-row pruning.
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { sessions } from "../db/schema.js";
import type { NotificationEvent } from "../shared/types.js";
import { getAdapterPromptFraming } from "./hook-adapters/index.js";
import {
  parseStopFailureReset,
  readRateLimitReset,
  readStopFailureMessage,
  readStopFailureResetAt,
} from "./rate-limit-reset.js";
import type { QueuedMessage, SessionMessageQueue } from "./session-message-queue.js";
import { getStoredSettings } from "./settings.js";

/** Fixed text queued for a rate-limit auto-resume (also identifies the message across restarts). */
export const AUTO_RESUME_PROMPT = "The usage limit has reset. Continue where you left off.";
/** Delay added after the parsed provider reset time before delivery is attempted. */
export const AUTO_RESUME_BUFFER_MS = 60_000;
/** Resets further ahead than this are ignored. */
export const AUTO_RESUME_MAX_AHEAD_MS = 7 * 24 * 60 * 60_000;
/** Consecutive delivered auto-resumes with no completed turn before scheduling stops. */
export const AUTO_RESUME_MAX_ATTEMPTS = 3;
/** How long the message may wait for the target to become ready once `notBefore` arrives. */
export const AUTO_RESUME_TTL_MS = 2 * 60 * 60_000;

function isAutoResumeMessage(
  message: Pick<QueuedMessage, "source" | "fromSessionId" | "text">,
): boolean {
  return (
    message.source === "system" &&
    message.fromSessionId === null &&
    message.text === AUTO_RESUME_PROMPT
  );
}

export interface RateLimitAutoResume {
  stop(): void;
}

export interface RateLimitAutoResumeDeps {
  queue: Pick<SessionMessageQueue, "enqueue" | "queuedFor" | "cancel">;
  /** Clock for testing; defaults to Date.now. */
  now?: () => number;
}

export type AutoResumeState = "scheduled" | "off" | "exhausted";

/**
 * Whether Mullion will continue a rate-limited session itself (#4198). Undefined when
 * the setting is on but nothing is queued and attempts remain (no stated reset, a task
 * or remote session, ...), so whoever is waiting has to resume it.
 */
export function readAutoResumeState(
  app: FastifyInstance,
  queue: Pick<SessionMessageQueue, "queuedFor">,
  sessionId: number,
): AutoResumeState | undefined {
  if (!getStoredSettings(app.db).sessions.autoResumeAfterRateLimit) return "off";
  if (queue.queuedFor(sessionId).some(isAutoResumeMessage)) return "scheduled";
  const row = getSessionRow(app, sessionId);
  return row && row.autoResumeAttempts >= AUTO_RESUME_MAX_ATTEMPTS ? "exhausted" : undefined;
}

function getSessionRow(app: FastifyInstance, sessionId: number) {
  return app.db
    .select({
      id: sessions.id,
      status: sessions.status,
      taskId: sessions.taskId,
      command: sessions.command,
      autoResumeAttempts: sessions.autoResumeAttempts,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get();
}

function cancelPending(
  queue: Pick<SessionMessageQueue, "queuedFor" | "cancel">,
  sessionId: number,
): void {
  for (const msg of queue.queuedFor(sessionId)) {
    if (isAutoResumeMessage(msg)) queue.cancel(msg.id);
  }
}

function resetAttempts(app: FastifyInstance, sessionId: number): void {
  app.db
    .update(sessions)
    .set({ autoResumeAttempts: 0 })
    .where(and(eq(sessions.id, sessionId), sql`${sessions.autoResumeAttempts} > 0`))
    .run();
}

/**
 * Called by the message queue's `onChange` hook when a message reaches a final status.
 * Increments the persisted streak only when an auto-resume message is actually delivered.
 */
export function noteAutoResumeDelivered(
  app: FastifyInstance,
  message: Pick<QueuedMessage, "source" | "fromSessionId" | "text" | "status" | "targetSessionId">,
): void {
  if (message.status !== "delivered" || !isAutoResumeMessage(message)) return;
  app.db
    .update(sessions)
    .set({ autoResumeAttempts: sql`${sessions.autoResumeAttempts} + 1` })
    .where(eq(sessions.id, message.targetSessionId))
    .run();
}

/**
 * Called from the message queue's `check` callback right before delivery. Cancels a queued
 * auto-resume message if the feature was turned off, the session is no longer an active
 * non-task session, or the human typed in the terminal after it was scheduled. Returns
 * `true` when the message was cancelled and must not be delivered.
 */
export function cancelAutoResumeIfStale(
  app: FastifyInstance,
  queue: Pick<SessionMessageQueue, "cancel">,
  message: QueuedMessage,
): boolean {
  if (!isAutoResumeMessage(message)) return false;
  if (!getStoredSettings(app.db).sessions.autoResumeAfterRateLimit) {
    queue.cancel(message.id);
    return true;
  }
  const row = getSessionRow(app, message.targetSessionId);
  if (!row || row.status !== "active" || row.taskId !== null) {
    queue.cancel(message.id);
    return true;
  }
  const liveInputAt = app.pty.get(String(message.targetSessionId))?.lastGenuineUserInputAt;
  if (liveInputAt !== null && liveInputAt !== undefined && liveInputAt > message.createdAt) {
    queue.cancel(message.id);
    return true;
  }
  return false;
}

export function startRateLimitAutoResume(
  app: FastifyInstance,
  deps: RateLimitAutoResumeDeps,
): RateLimitAutoResume {
  const { queue } = deps;
  const now = deps.now ?? Date.now;

  const handleStopFailure = (event: NotificationEvent): void => {
    if (!getStoredSettings(app.db).sessions.autoResumeAfterRateLimit) return;
    const sessionId = event.sessionId;
    const live = app.pty.get(String(sessionId));
    if (live?.error.errorDetail !== "rate_limit") return;

    const row = getSessionRow(app, sessionId);
    if (!row || row.status !== "active" || row.taskId !== null) return;
    if (row.autoResumeAttempts >= AUTO_RESUME_MAX_ATTEMPTS) return;
    if (getAdapterPromptFraming(row.command, "x", { bracketedPaste: false }) === null) return;

    // At most one pending auto-resume per session.
    if (queue.queuedFor(sessionId).some(isAutoResumeMessage)) return;

    const currentTime = now();
    // Parse directly from the event payload first: event-store.ts debounces writes to
    // session_events by 5s, so readRateLimitReset alone would miss the event that just fired.
    const reset =
      parseStopFailureReset({
        message: readStopFailureMessage(event.payload),
        resetAt: readStopFailureResetAt(event.payload),
        at: event.ts,
      }) ?? readRateLimitReset(app, sessionId, currentTime).reset;

    if (reset === null) return;
    const deltaMs = reset.getTime() - currentTime;
    if (deltaMs <= 0 || deltaMs > AUTO_RESUME_MAX_AHEAD_MS) return;

    queue.enqueue({
      source: "system",
      fromSessionId: null,
      targetSessionId: sessionId,
      text: AUTO_RESUME_PROMPT,
      ttlMs: AUTO_RESUME_TTL_MS,
      notBefore: reset.getTime() + AUTO_RESUME_BUFFER_MS,
    });
  };

  const unsubscribe = app.pty.onEvent((event: NotificationEvent) => {
    try {
      if (event.kind === "stop_failure") {
        handleStopFailure(event);
        return;
      }
      if (event.kind === "session_end") {
        cancelPending(queue, event.sessionId);
        return;
      }
      if (event.kind === "status_change") {
        const phase = event.payload.phase;
        const reason = event.payload.reason;
        // Only a real completed turn (progress: done without terminatedByError)
        // resets the consecutive-resume streak; git_branch/cwd_changed also emit
        // status_change { phase: "done" }, and agy bundles progress: done ahead
        // of stop_failure on error stops.
        if (event.payload.turnCompleted === true) {
          cancelPending(queue, event.sessionId);
          resetAttempts(app, event.sessionId);
          return;
        }
        if (reason === "genuine_user_input") {
          cancelPending(queue, event.sessionId);
          resetAttempts(app, event.sessionId);
          return;
        }
        if (
          phase === "thinking" ||
          phase === "generating" ||
          reason === "tool_done" ||
          reason === "exited"
        ) {
          cancelPending(queue, event.sessionId);
        }
      }
    } catch (err) {
      app.log.error({ err, sessionId: event.sessionId }, "rate-limit auto-resume listener failed");
    }
  });

  return {
    stop() {
      unsubscribe();
    },
  };
}

// When a rate-limited session's provider quota returns, read from what the
// session itself recorded. A leaf module: the worker-stage park
// (task-rate-limit-park.ts) and the auto-rebase hold (task-auto-rebase.ts)
// both read it, and neither may import the other (an import cycle).
import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { readCodexRateLimitSignal } from "../hooks/codex-rollout.mjs";
import { sessionEvents } from "../db/schema.js";
import { parseCodexResetTime } from "./codex-reset-time.js";
import { parseRelativeResetDuration } from "./relative-reset-duration.js";

/** The session's latest persisted `stop_failure` event: the hook's own `error`
 * text and when it fired. agy states its reset there ("Resets in 102h16m12s",
 * relative to `at`); every CLI's text is what the card quotes. Read from
 * `session_events`, which outlives the session's in-memory error state. */
function readStopFailure(
  app: FastifyInstance,
  sessionId: number,
): { message: string | null; at: number } | null {
  const event = app.db
    .select()
    .from(sessionEvents)
    .where(and(eq(sessionEvents.sessionId, sessionId), eq(sessionEvents.kind, "stop_failure")))
    .orderBy(desc(sessionEvents.id))
    .limit(1)
    .get();
  if (!event) return null;
  try {
    const error = (JSON.parse(event.payload ?? "{}") as { error?: unknown }).error;
    return { message: typeof error === "string" && error ? error : null, at: event.ts };
  } catch {
    return { message: null, at: event.ts };
  }
}

export function formatResetUtc(reset: Date): string {
  return reset.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * When the session's provider quota returns, if it said so: a future reset
 * parsed from its latest stop_failure event (Codex's "try again at …",
 * anchored to the event's own time; agy's "Resets in …"), else from the live
 * Codex rollout. `reset` is null when there is none, or it is already past.
 * Read from `session_events`, so it outlives the session's in-memory error
 * state (which `staleErrorSeconds` clears) — the auto-rebase hold depends on
 * that (task-auto-rebase.ts).
 */
export function readRateLimitReset(
  app: FastifyInstance,
  sessionId: number,
): {
  reset: Date | null;
  /** A reset was stated and has already passed: rate-limited, but the quota is back. */
  expired: boolean;
  failure: { message: string | null; at: number } | null;
} {
  const failure = readStopFailure(app, sessionId);
  const at = failure ? new Date(failure.at) : null;
  const reset =
    (at
      ? (parseCodexResetTime(failure!.message, at) ??
        parseRelativeResetDuration(failure!.message, at))
      : null) ?? readRolloutReset(app, sessionId);
  const ahead = reset !== null && reset.getTime() > Date.now();
  return { reset: ahead ? reset : null, expired: reset !== null && !ahead, failure };
}

function readRolloutReset(app: FastifyInstance, sessionId: number): Date | null {
  let transcriptSessions: Array<{ id: string; transcriptPath: string; codexHome: string }>;
  try {
    transcriptSessions = app.pty.codexTranscriptPathSessions();
  } catch {
    return null;
  }
  const found = transcriptSessions.find((session) => session.id === String(sessionId));
  if (!found) return null;
  let signal;
  try {
    signal = readCodexRateLimitSignal(found.transcriptPath, { codexHome: found.codexHome });
  } catch {
    return null;
  }
  if (!signal?.rateLimited || signal.message === null) return null;
  // Anchored to the failed turn's own completion (seconds), for the same
  // reason the stop_failure read is: a time-only reset read later rolls a day.
  const at =
    typeof signal.completedAt === "number" ? new Date(signal.completedAt * 1000) : undefined;
  return parseCodexResetTime(signal.message, at);
}

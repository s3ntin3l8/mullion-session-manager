// When a rate-limited session's provider quota returns: read from what the
// session itself recorded, or for a MiniMax Token Plan quota asked of MiniMax
// (#3726, minimax-plan-reset.ts). The worker-stage park
// (task-rate-limit-park.ts) and the auto-rebase hold (task-auto-rebase.ts)
// both read it, and neither may import the other (an import cycle), so this
// module imports neither nor anything that does.
import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { readCodexRateLimitSignal } from "../hooks/codex-rollout.mjs";
import { sessionEvents } from "../db/schema.js";
import { parseClaudeCodeResetTime } from "./claude-reset-time.js";
import { parseCodexResetTime } from "./codex-reset-time.js";
import { parseRelativeResetDuration } from "./relative-reset-duration.js";
import { commandIsMcode, commandIsOpencode } from "./hook-adapters/index.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { isMinimaxPlanQuota, minimaxPlanResetReader } from "./minimax-plan-reset.js";
import { resolveSessionHostId } from "./session-host.js";

/** A CLI's short, stable failure classification (Claude Code's `"rate_limit"`,
 * `"429"`, `"overloaded"`, ...), as opposed to a human-readable sentence. */
const CLASSIFICATION_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * The human-readable text of a persisted `stop_failure` payload.
 *
 * Claude Code sends the classification in `error` and the sentence with the
 * reset in `errorDetails` (forwarder-core.mjs's `mapClaudeCodeStopFailure`) —
 * e.g. `{ error: "rate_limit", errorDetails: "You've hit your 5-hour limit ·
 * resets 1:40pm (Europe/Berlin)" }`. Asking the reset parsers to read the
 * literal `"rate_limit"` is how a Claude quota went unparked (#3806).
 *
 * The fallback to `error` is deliberate: Codex's synthesized event
 * (`codex-rate-limit.ts`) and agy put the sentence in `error` itself, and a
 * human sentence is not a classification token.
 */
function readStopFailureMessage(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { error, errorDetails } = payload as { error?: unknown; errorDetails?: unknown };
  const detail = typeof errorDetails === "string" && errorDetails ? errorDetails : null;
  const text = typeof error === "string" && error ? error : null;
  if (detail !== null && text !== null && CLASSIFICATION_TOKEN.test(text)) return detail;
  return text ?? detail;
}

/** The session's latest persisted `stop_failure` event: its human-readable
 * text and when it fired. agy states its reset there ("Resets in 102h16m12s",
 * relative to `at`); every CLI's text is what the card quotes. Read from
 * `session_events`, which outlives the session's in-memory error state. */
export function readStopFailure(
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
    return { message: readStopFailureMessage(JSON.parse(event.payload ?? "{}")), at: event.ts };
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
 * anchored to the event's own time; agy's "Resets in …"; Claude Code's
 * "resets 1:40pm (Europe/Berlin)"), else from the live Codex rollout. `reset`
 * is null when there is none, or it is already past.
 * Read from `session_events`, so it outlives the session's in-memory error
 * state (which `staleErrorSeconds` clears) — the auto-rebase hold depends on
 * that (task-auto-rebase.ts).
 */
/** What a reset read found. */
export interface RateLimitResetRead {
  reset: Date | null;
  /** A reset was stated and has already passed: rate-limited, but the quota is back. */
  expired: boolean;
  failure: { message: string | null; at: number } | null;
}

export function readRateLimitReset(app: FastifyInstance, sessionId: number): RateLimitResetRead {
  const failure = readStopFailure(app, sessionId);
  const at = failure ? new Date(failure.at) : null;
  const reset =
    (at
      ? (parseCodexResetTime(failure!.message, at) ??
        parseRelativeResetDuration(failure!.message, at) ??
        parseClaudeCodeResetTime(failure!.message, at))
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

/**
 * `readRateLimitReset`, plus MiniMax's plan reset (#3726) when the session
 * stated none: a local mcode or opencode session whose latest failure is a
 * MiniMax Token Plan quota asks MiniMax when the plan's exhausted window ends
 * (minimax-plan-reset.ts). Local sessions only: the credential is this
 * host's mcode sign-in, which says nothing about a remote host's plan.
 *
 * opencode reaches MiniMax with its own API key, but the plan is read with
 * mcode's sign-in: the same account on a host that runs both, and no reset
 * (the grace window) when mcode is not signed in.
 */
export async function readSessionRateLimitReset(
  app: FastifyInstance,
  session: {
    id: number;
    projectId: number;
    hostId: string | null;
    command: string;
    model: string | null;
  },
  /** A failure older than this (epoch ms) is not this attempt's: it is
   * returned as read, and MiniMax is not asked. */
  failureSince = 0,
): Promise<RateLimitResetRead> {
  const read = readRateLimitReset(app, session.id);
  if (read.reset !== null || read.expired || read.failure === null) return read;
  if (read.failure.at < failureSince) return read;
  const quota = isMinimaxPlanQuota({
    message: read.failure.message,
    model: session.model,
    isMcode: commandIsMcode(session.command),
    isOpencode: commandIsOpencode(session.command),
  });
  if (!quota || resolveSessionHostId(app, session) !== LOCAL_HOST_ID) return read;
  const reset = await minimaxPlanResetReader(app).read();
  return reset === null ? read : { ...read, reset };
}

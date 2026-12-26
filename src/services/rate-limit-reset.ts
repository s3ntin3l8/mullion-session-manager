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
import { isIsoInstant } from "./hook-protocol.js";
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
export function readStopFailureMessage(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { error, errorDetails } = payload as { error?: unknown; errorDetails?: unknown };
  const detail = typeof errorDetails === "string" && errorDetails ? errorDetails : null;
  const text = typeof error === "string" && error ? error : null;
  if (detail !== null && text !== null && CLASSIFICATION_TOKEN.test(text)) return detail;
  return text ?? detail;
}

/** The reset instant a `stop_failure` payload states itself (`resetAt`), or
 * null. Set by the host that read the limit, in that host's zone (#4609). */
export function readStopFailureResetAt(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { resetAt } = payload as { resetAt?: unknown };
  return typeof resetAt === "string" ? resetAt : null;
}

/** A persisted `stop_failure` event: its human-readable text, its stated reset
 * instant and when it fired. */
interface StopFailureEvent {
  message: string | null;
  resetAt?: string | null;
  at: number;
}

/** How many recent `stop_failure` rows the reset read scans. A synthesized
 * soft-limit event (#3806) can be written after the hard limit's event that
 * states the reset, so the newest row alone is not enough. */
const STOP_FAILURE_SCAN_LIMIT = 20;

/** The session's persisted `stop_failure` events, newest first. agy states its
 * reset in the text ("Resets in 102h16m12s", relative to `at`); every CLI's
 * text is what the card quotes. Read from `session_events`, which outlives the
 * session's in-memory error state. */
function recentStopFailures(
  app: FastifyInstance,
  sessionId: number,
  limit: number,
): StopFailureEvent[] {
  const events = app.db
    .select()
    .from(sessionEvents)
    .where(and(eq(sessionEvents.sessionId, sessionId), eq(sessionEvents.kind, "stop_failure")))
    .orderBy(desc(sessionEvents.id))
    .limit(limit)
    .all();
  return events.map((event) => {
    try {
      const payload: unknown = JSON.parse(event.payload ?? "{}");
      const resetAt = readStopFailureResetAt(payload);
      return {
        message: readStopFailureMessage(payload),
        ...(resetAt === null ? {} : { resetAt }),
        at: event.ts,
      };
    } catch {
      return { message: null, at: event.ts };
    }
  });
}

export function formatResetUtc(reset: Date): string {
  return reset.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** What a reset read found. */
export interface RateLimitResetRead {
  reset: Date | null;
  /** The newest `stop_failure` states a reset that has already passed:
   * rate-limited, but the quota is back. */
  expired: boolean;
  /** The session's newest `stop_failure` event, whatever it says. Its `at`
   * decides whether a failure belongs to this attempt; its text is what the
   * card quotes when no event stated a reset. */
  failure: { message: string | null; at: number } | null;
  /** The newest event that states a parsable reset (and so supplies `reset`),
   * or null when none does. Kept apart from `failure` so a later reset-less
   * event neither hides the reset nor gets quoted as the park's reason. */
  resetFailure: { message: string | null; at: number } | null;
}

/**
 * When the session's provider quota returns, if it said so: a future reset
 * parsed from the newest recent stop_failure event that states one (Codex's
 * "try again at …", anchored to the event's own time; agy's "Resets in …";
 * Claude Code's "resets 1:40pm (Europe/Berlin)"), else from the live Codex
 * rollout. A newer reset-less event, such as the synthesized soft-limit
 * signal, does not hide an earlier stated reset. `reset` is null when there is
 * none, or it is already past.
 * Read from `session_events`, so it outlives the session's in-memory error
 * state (which `staleErrorSeconds` clears) — the auto-rebase hold depends on
 * that (task-auto-rebase.ts).
 */
export function readRateLimitReset(
  app: FastifyInstance,
  sessionId: number,
  now: number = Date.now(),
): RateLimitResetRead {
  // Walk newest-first for the newest event that actually states a reset. A
  // synthesized soft-limit event (#3806) is reset-less and can be written
  // after the hard-limit event that named the reset, so returning only the
  // newest row would mask the park time for the rest of the session.
  const failures = recentStopFailures(app, sessionId, STOP_FAILURE_SCAN_LIMIT);
  const latest = failures[0] ?? null;
  let resetFailure: StopFailureEvent | null = null;
  let reset: Date | null = null;
  for (const candidate of failures) {
    const parsed = parseStopFailureReset(candidate);
    if (parsed === null) continue;
    resetFailure = candidate;
    reset = parsed;
    break;
  }
  if (reset === null) reset = readRolloutReset(app, sessionId);
  const ahead = reset !== null && reset.getTime() > now;
  // `expired` describes the session's latest event only. An older event's
  // reset may have passed while the newest one (a reset-less soft-limit or
  // MiniMax quota signal) has not stated one; deriving `expired` from the
  // older row would short-circuit the MiniMax plan read (#3806 review).
  const latestReset = latest === null ? null : parseStopFailureReset(latest);
  const expired = latestReset !== null && latestReset.getTime() <= now;
  return { reset: ahead ? reset : null, expired, failure: latest, resetFailure };
}

/**
 * `readRateLimitReset`'s reset as ISO 8601, for a `rate_limited` session's status
 * (#4198). Flushes the event store first: it writes on a debounce, and a waiter
 * resolves as soon as the `stop_failure` fires.
 */
export function readRateLimitResetAt(app: FastifyInstance, sessionId: number): string | null {
  app.flushSessionEvents();
  return readRateLimitReset(app, sessionId).reset?.toISOString() ?? null;
}

/** "rate_limit, resets 14:05Z"; a reset a day or more away keeps its date. */
export function rateLimitDetail(
  detail: string | null,
  resetAt: string | null,
  now: number = Date.now(),
): string | null {
  if (resetAt === null) return detail;
  const reset = new Date(resetAt);
  const when =
    reset.getTime() - now < 24 * 60 * 60_000
      ? `${reset.toISOString().slice(11, 16)}Z`
      : formatResetUtc(reset);
  return `${detail ?? "rate_limit"}, resets ${when}`;
}

/** The reset a single event states: its `resetAt`, else parsed from its text
 * and anchored to the event's own timestamp. `resetAt` comes from another host,
 * so one that is unreadable, zoneless or not after the event is ignored. Checked
 * here too: a remote host's events skip `parseHookMessage` on this one. */
export function parseStopFailureReset(failure: StopFailureEvent): Date | null {
  const stated =
    failure.resetAt && isIsoInstant(failure.resetAt) ? Date.parse(failure.resetAt) : Number.NaN;
  if (stated > failure.at) return new Date(stated);
  if (failure.message === null) return null;
  const at = new Date(failure.at);
  return (
    parseCodexResetTime(failure.message, at) ??
    parseRelativeResetDuration(failure.message, at) ??
    parseClaudeCodeResetTime(failure.message, at)
  );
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

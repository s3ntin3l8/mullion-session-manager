// #3806 — Claude Code has a soft usage limit that fires NO hook at all.
//
// The hard limit is visible: `StopFailure` carries `error: "rate_limit"`, and
// `claude-reset-time.ts` parses the reset out of the human text. The soft
// limit ("a short grace allowance remains, then this turn is cut off without
// warning") is injected into the conversation as a USER turn in the session's
// own transcript and produces no `StopFailure`, so `lastRateLimitAt` stays
// null and Task Master's grace/round logic cannot tell the turn was cut short.
//
// This sweep reads a bounded tail of a live Claude Code session's transcript
// and reports the sentence as the SAME synthesized `stop_failure` the Codex
// sweep emits (`codex-rate-limit.ts`). It states no reset, so it buys the
// normal grace window and never a park time.
//
// The transcript path is untrusted (it arrives over the hook channel), so the
// file is opened through `openInsideRoots` (session-transcript.ts), which
// already enforces "regular file strictly inside the CLI's own project
// directory" with O_NOFOLLOW and an fstat re-check.
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { openInsideRoots, type TranscriptSource } from "./session-transcript.js";

/** The exact sentence Claude Code injects on the soft usage limit. */
export const CLAUDE_SOFT_USAGE_LIMIT_SENTENCE =
  "Usage limit reached; a short grace allowance remains, then this turn is cut off without warning.";

/** The label task-rate-limit-grace.ts keys off. Must match exactly. */
const RATE_LIMIT_ERROR_DETAIL = "rate_limit";

/** The transcript line each live session has already reported. Keyed by the
 * Session object, so a killed session's entry is collected with it. */
const reportedLine = new WeakMap<object, string>();

/** How many bytes of the transcript tail to read. The soft-limit turn is the
 * newest thing that matters, and 256 KiB is far more than the few lines it
 * needs while keeping the per-tick read cheap. */
export const DEFAULT_TAIL_BYTES = 256 * 1024;

export interface ClaudeUsageLimitSignal {
  /** Stable identity of the matched line, so it is reported exactly once. */
  identity: string;
  /** The injected sentence (the `error` and `errorDetails` of the event). */
  message: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The text of a transcript line's `message.content` (a string or blocks). */
function messageText(line: Record<string, unknown>): string | null {
  const message = line.message;
  if (!isRecord(message)) return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

/**
 * Parses a Claude Code transcript tail for the soft usage-limit sentence in a
 * user turn.
 *
 * Returns the LAST match, with a stable identity (the line's `uuid`, or a hash
 * of the line when it has none). The tail can begin mid-line; a partial first
 * line fails JSON parsing and is skipped.
 */
export function parseClaudeUsageLimitTail(tailText: string): ClaudeUsageLimitSignal | null {
  if (typeof tailText !== "string" || tailText.length === 0) return null;
  let found: ClaudeUsageLimitSignal | null = null;
  for (const raw of tailText.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) continue;
    let line: unknown;
    try {
      line = JSON.parse(trimmed);
    } catch {
      continue;
    }
    // A subagent's own turn is not the main conversation's. The injected
    // sentence itself may legitimately be `isMeta`, so that flag is NOT
    // filtered here (session-transcript.ts skips it for the readable view).
    if (!isRecord(line) || line.type !== "user" || line.isSidechain === true) continue;
    const text = messageText(line);
    if (text === null || !text.includes(CLAUDE_SOFT_USAGE_LIMIT_SENTENCE)) continue;
    const uuid = line.uuid;
    const identity =
      typeof uuid === "string" && uuid.length > 0
        ? `uuid:${uuid}`
        : `sha256:${createHash("sha256").update(trimmed).digest("hex")}`;
    found = { identity, message: CLAUDE_SOFT_USAGE_LIMIT_SENTENCE };
  }
  return found;
}

/** Reads a bounded tail of `source` and parses it for the soft-limit sentence. */
export async function readClaudeUsageLimitSignal(
  source: TranscriptSource,
  options: { tailBytes?: number } = {},
): Promise<ClaudeUsageLimitSignal | null> {
  if (source.format !== "claude-code") return null;
  const handle = await openInsideRoots(source.path, source.roots);
  if (handle === null) return null;
  try {
    const stat = await handle.stat();
    if (stat.size === 0) return null;
    const length = Math.min(stat.size, options.tailBytes ?? DEFAULT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, stat.size - length);
    return parseClaudeUsageLimitTail(buffer.subarray(0, bytesRead).toString("utf8"));
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Sweeps every live Claude Code session's transcript tail and reports a newly
 * observed soft usage-limit turn as a `stop_failure`.
 *
 * The latch is keyed by the matched line's identity (like
 * `detectCodexRateLimits` keys on codex's `turn_id`): the transcript keeps the
 * sentence, so without it every tick would re-report the same turn and restart
 * the grace window forever. A NEW soft-limit turn has a new uuid, so it is
 * reported and restarts the window.
 *
 * Never throws: an unreadable transcript or a vanished session is skipped, so
 * a failed sweep cannot take the reconcile timer down.
 */
export async function detectClaudeUsageLimits(app: FastifyInstance): Promise<void> {
  let sessions;
  try {
    sessions = app.pty.list();
  } catch {
    return;
  }

  for (const info of sessions) {
    const session = app.pty.get(info.id);
    if (session === undefined) continue;
    const source = session.getTranscriptSource();
    // Only Claude Code writes this transcript format. `getAdapterTranscriptFormat`
    // is what decides it; a codex/opencode/bash session is never scanned.
    if (source === null || source.format !== "claude-code") continue;
    let signal: ClaudeUsageLimitSignal | null;
    try {
      signal = await readClaudeUsageLimitSignal(source);
    } catch {
      continue;
    }
    if (signal === null) continue;
    if (reportedLine.get(session) === signal.identity) continue;

    try {
      // `provesHookPipeline: false` for the same reason the Codex sweep sets
      // it: this is Mullion's own reading of a file, not a delivered hook.
      app.pty.emitHookEvent(
        info.id,
        {
          kind: "stop_failure",
          error: signal.message,
          errorDetails: signal.message,
          errorType: RATE_LIMIT_ERROR_DETAIL,
        },
        // Fresh, not the transcript line's own timestamp: `lastRateLimitAt`
        // anchors the grace window and the session's error state is TTL-
        // cleared by age. The sentence states no reset, so there is nothing
        // to anchor to its original time.
        Date.now(),
        { provesHookPipeline: false },
      );
      reportedLine.set(session, signal.identity);
      app.log.info(
        { sessionId: info.id, identity: signal.identity },
        "[claude-usage-limit] reported a soft usage limit for a claude session",
      );
    } catch (err) {
      app.log.warn(
        { err, sessionId: info.id },
        "[claude-usage-limit] failed to report a soft usage limit",
      );
    }
  }
}

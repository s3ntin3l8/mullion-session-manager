// Issue #4176 — token usage summed from the agent CLI's own transcript, on the
// host that holds the file. Path safety is session-transcript.ts's: the path is
// untrusted and only opened through openInsideRoots.
//
// Claude Code writes one line per content block, and every line of one API call
// repeats that call's `message.id` and `usage`, so usage is counted per message
// id. Codex's `token_count` events carry a running total, so the latest one
// replaces the file's sum.
import { createHash } from "node:crypto";
import {
  openInsideRoots,
  type TranscriptFormat,
  type TranscriptSession,
  type TranscriptSource,
} from "./session-transcript.js";
import { getAdapterTranscriptFormat } from "./hook-adapters/index.js";

export interface UsageTotals {
  inputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  outputTokens: number;
}

/** Where the last read stopped. JSON-safe: the primary stores it and, for a
 * remote session, sends it to the agent. */
export interface UsageState {
  /** Hash of the transcript path `offset` belongs to. */
  file: string;
  /** Byte offset just past the last complete line read. */
  offset: number;
  /** Sum of earlier transcript files of this session. */
  base: UsageTotals;
  /** Sum for the current file. */
  current: UsageTotals;
  /** The last few Claude message ids and what each was counted as. */
  recent: Array<{ id: string; usage: UsageTotals }>;
  model: string | null;
}

export type UsageResult = { ok: true; state: UsageState } | { ok: false; error: string };

const MAX_LINE_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
const RECENT_IDS = 16;

const ZERO: UsageTotals = {
  inputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  outputTokens: 0,
};

export function addUsage(a: UsageTotals, b: UsageTotals): UsageTotals {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cacheCreationInputTokens: a.cacheCreationInputTokens + b.cacheCreationInputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function applyClaudeLine(state: UsageState, line: Record<string, unknown>): void {
  if (line.type !== "assistant" || !isRecord(line.message)) return;
  const { id, usage, model } = line.message;
  if (!isRecord(usage)) return;
  const next: UsageTotals = {
    inputTokens: count(usage.input_tokens),
    cacheCreationInputTokens: count(usage.cache_creation_input_tokens),
    cacheReadInputTokens: count(usage.cache_read_input_tokens),
    outputTokens: count(usage.output_tokens),
  };
  // "<synthetic>" marks a line Claude Code wrote itself, not a model reply.
  if (typeof model === "string" && model !== "<synthetic>") state.model = model;
  const seen = typeof id === "string" ? state.recent.find((r) => r.id === id) : undefined;
  if (seen) {
    // The same API call again: only what grew since it was counted.
    const grown = (key: keyof UsageTotals) => Math.max(next[key], seen.usage[key]);
    const merged: UsageTotals = {
      inputTokens: grown("inputTokens"),
      cacheCreationInputTokens: grown("cacheCreationInputTokens"),
      cacheReadInputTokens: grown("cacheReadInputTokens"),
      outputTokens: grown("outputTokens"),
    };
    state.current = addUsage(state.current, {
      inputTokens: merged.inputTokens - seen.usage.inputTokens,
      cacheCreationInputTokens:
        merged.cacheCreationInputTokens - seen.usage.cacheCreationInputTokens,
      cacheReadInputTokens: merged.cacheReadInputTokens - seen.usage.cacheReadInputTokens,
      outputTokens: merged.outputTokens - seen.usage.outputTokens,
    });
    seen.usage = merged;
    return;
  }
  state.current = addUsage(state.current, next);
  if (typeof id === "string") {
    state.recent = [...state.recent, { id, usage: next }].slice(-RECENT_IDS);
  }
}

function applyCodexLine(state: UsageState, line: Record<string, unknown>): void {
  const payload = line.payload;
  if (!isRecord(payload)) return;
  if (line.type === "turn_context") {
    if (typeof payload.model === "string") state.model = payload.model;
    return;
  }
  if (line.type !== "event_msg" || payload.type !== "token_count") return;
  const info = payload.info;
  if (!isRecord(info) || !isRecord(info.total_token_usage)) return;
  const total = info.total_token_usage;
  // Codex's input_tokens includes both cache figures; output includes reasoning.
  const cacheRead = count(total.cached_input_tokens);
  const cacheWrite = count(total.cache_write_input_tokens);
  state.current = {
    inputTokens: Math.max(0, count(total.input_tokens) - cacheRead - cacheWrite),
    cacheCreationInputTokens: cacheWrite,
    cacheReadInputTokens: cacheRead,
    outputTokens: count(total.output_tokens),
  };
}

/** Only these lines are worth the cost of a JSON.parse. */
const MARKERS: Record<TranscriptFormat, string[]> = {
  "claude-code": ['"usage"'],
  codex: ['"token_count"', '"turn_context"'],
};

function applyLine(format: TranscriptFormat, state: UsageState, line: Buffer): void {
  if (!MARKERS[format].some((marker) => line.includes(marker))) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.toString("utf8"));
  } catch {
    return;
  }
  if (!isRecord(parsed)) return;
  if (format === "claude-code") applyClaudeLine(state, parsed);
  else applyCodexLine(state, parsed);
}

export function usageTotals(state: UsageState): UsageTotals {
  return addUsage(state.base, state.current);
}

/**
 * Reads the complete lines after `prior.offset` and returns the new state. A
 * different transcript path (the agent moved on) keeps what the earlier file
 * cost and starts the new one at 0; a file shorter than the offset was
 * rewritten and is summed again.
 */
export async function readUsageFile(
  source: TranscriptSource,
  prior: UsageState | null,
): Promise<UsageResult> {
  const handle = await openInsideRoots(source.path, source.roots);
  if (handle === null) return { ok: false, error: "the transcript file is not readable" };
  try {
    const file = createHash("sha256").update(source.path).digest("hex").slice(0, 16);
    const size = (await handle.stat()).size;
    const sameFile = prior?.file === file;
    const resume = sameFile && prior.offset <= size;
    const state: UsageState = resume
      ? { ...prior, recent: prior.recent.map((r) => ({ ...r })) }
      : {
          file,
          offset: 0,
          base: !prior ? ZERO : sameFile ? prior.base : usageTotals(prior),
          current: ZERO,
          recent: prior && !sameFile ? prior.recent.map((r) => ({ ...r })) : [],
          model: prior?.model ?? null,
        };

    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let position = state.offset;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let oversized = false;
    // Up to the size seen above: a file still being appended to cannot keep this going.
    while (position < size) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(READ_CHUNK_BYTES, size - position),
        position,
      );
      if (bytesRead === 0) break;
      const view = chunk.subarray(0, bytesRead);
      let start = 0;
      for (let nl = view.indexOf(0x0a); nl !== -1; nl = view.indexOf(0x0a, start)) {
        const piece = view.subarray(start, nl);
        if (!oversized && pendingBytes + piece.length <= MAX_LINE_BYTES) {
          applyLine(
            source.format,
            state,
            pending.length > 0 ? Buffer.concat([...pending, piece]) : piece,
          );
        }
        pending = [];
        pendingBytes = 0;
        oversized = false;
        start = nl + 1;
        state.offset = position + start;
      }
      // An unterminated tail: the next chunk may complete it, else the next read.
      if (!oversized && start < bytesRead) {
        pending.push(Buffer.from(view.subarray(start)));
        pendingBytes += bytesRead - start;
        if (pendingBytes > MAX_LINE_BYTES) {
          oversized = true;
          pending = [];
          pendingBytes = 0;
        }
      }
      position += bytesRead;
    }
    return { ok: true, state };
  } catch {
    return { ok: false, error: "the transcript file is not readable" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Resolves a session still held by this host to its transcript and sums it. */
export async function readSessionUsage(
  session: TranscriptSession | undefined,
  prior: UsageState | null,
): Promise<UsageResult> {
  if (!session) return { ok: false, error: "the session is not running" };
  const source = session.getTranscriptSource();
  if (source === null || source.format !== getAdapterTranscriptFormat(session.command)) {
    return { ok: false, error: "the session has no readable transcript" };
  }
  return readUsageFile(source, prior);
}

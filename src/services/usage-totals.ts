// The shapes and sums shared by the two usage readers, session-usage.ts
// (transcripts) and session-usage-store.ts (SQLite), so neither imports the
// other for them.

export interface UsageTotals {
  inputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  outputTokens: number;
}

/** Where the last read stopped. JSON-safe: the primary stores it and, for a
 * remote session, sends it to the agent. */
export interface UsageState {
  /** Hash of the transcript path `offset` belongs to; empty for a CLI read
   * from its database, where `recent` holds one total per CLI session id. */
  file: string;
  /** Byte offset just past the last complete line read. */
  offset: number;
  /** Sum of earlier transcript files of this session. */
  base: UsageTotals;
  /** Sum for the current file. */
  current: UsageTotals;
  /** The last few Claude message ids (or every CLI session id, see `file`)
   * and what each was counted as. */
  recent: Array<{ id: string; usage: UsageTotals }>;
  model: string | null;
}

export type UsageResult = { ok: true; state: UsageState } | { ok: false; error: string };

export const ZERO_USAGE: UsageTotals = {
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

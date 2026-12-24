import type { TaskSessionUsage, TaskUsage } from "../../../src/shared/types.js";

// Issue #4177 — the pure half of the task detail's Rounds section.

/** The agents whose transcripts the backend reads (services/session-usage.ts). */
const COVERED_AGENTS = new Set(["claude", "codex"]);

export interface RoundTokens {
  /** Input plus cache writes. */
  newInput: number;
  cacheRead: number;
  output: number;
}

/** Null means "not recorded": never read, or an agent that is not covered. */
export function roundTokens(row: TaskSessionUsage): RoundTokens | null {
  if (row.updatedAt === null || !COVERED_AGENTS.has(row.agent)) return null;
  return {
    newInput: row.inputTokens + row.cacheCreationInputTokens,
    cacheRead: row.cacheReadInputTokens,
    output: row.outputTokens,
  };
}

/** The task's total over the recorded rounds, and how many rounds it leaves out. */
export function totalTokens(usage: TaskUsage): { sum: RoundTokens | null; missing: number } {
  let sum = null as RoundTokens | null;
  let missing = usage.externalReviews.length;
  for (const row of usage.sessions) {
    const own = roundTokens(row);
    if (!own) {
      missing += 1;
      continue;
    }
    sum = {
      newInput: (sum?.newInput ?? 0) + own.newInput,
      cacheRead: (sum?.cacheRead ?? 0) + own.cacheRead,
      output: (sum?.output ?? 0) + own.output,
    };
  }
  return { sum, missing };
}

/** "950", "12k", "1.8M". */
export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  const inThousands = Math.round(count / 100) / 10;
  // From 999,500 up, the whole thousands below would read "1000k".
  if (count < 999_500) {
    return `${inThousands < 10 ? inThousands : Math.round(count / 1000)}k`;
  }
  return `${Math.round(count / 100_000) / 10}M`;
}

export function tokensText(tokens: RoundTokens | null): string {
  if (!tokens) return "tokens not recorded";
  return `${formatTokens(tokens.newInput)} new input · ${formatTokens(tokens.cacheRead)} cache read · ${formatTokens(tokens.output)} output`;
}

// Issue #4484 — how the stats page words its numbers.
import type { TaskStatsSpread } from "../../../src/shared/types.js";
import { formatDuration } from "../formatDuration.js";

/** Below this a median says more about single tasks than about the factory. */
export const MIN_FOR_MEDIAN = 5;

export const tasksWord = (n: number) => `${n} ${n === 1 ? "task" : "tasks"}`;

const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});
export const formatTokens = (n: number) => compact.format(Math.round(n));

export const formatPercent = (share: number) => `${Math.round(share * 100)}%`;

/** A median, or the task count where there are too few for one. */
export function medianText(
  count: number,
  median: number | null,
  format: (n: number) => string,
): string {
  if (count === 0 || median === null) return "No data";
  return count < MIN_FOR_MEDIAN ? tasksWord(count) : format(median);
}

export function basedOn(count: number): string {
  if (count > 0 && count < MIN_FOR_MEDIAN) return "Too few for a median";
  return `Based on ${tasksWord(count)}`;
}

export function spreadDetail(spread: TaskStatsSpread): string {
  if (spread.count < MIN_FOR_MEDIAN || spread.p90 === null) return basedOn(spread.count);
  return `p90 ${formatDuration(spread.p90)} · ${basedOn(spread.count)}`;
}

/**
 * The change from the period before in words, or null where either side has no
 * median to compare.
 */
export function changeText(
  now: { count: number; median: number | null },
  before: { count: number; median: number | null },
  describe: (difference: number, before: number) => string | null,
): string | null {
  if (now.count < MIN_FOR_MEDIAN || before.count < MIN_FOR_MEDIAN) return null;
  if (now.median === null || before.median === null) return null;
  return describe(now.median - before.median, before.median);
}

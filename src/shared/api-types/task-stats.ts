// Issue #4484 — GET /api/tasks/stats. Every number carries the count of tasks
// it is based on, and a number with no data is null, never zero.
import type { UsageRoundReason } from "./tasks.js";

/** Median and 90th percentile over `count` tasks; both null when count is 0. */
export interface TaskStatsSpread {
  count: number;
  median: number | null;
  p90: number | null;
}

/** A share of `count` tasks; `share` is null when count is 0. */
export interface TaskStatsShare {
  count: number;
  share: number | null;
}

/** Tokens, kept apart. New input is input plus cache writes. */
export interface TaskStatsTokens {
  newInput: number;
  cacheRead: number;
  output: number;
}

export interface TaskStatsTokenGroup extends TaskStatsTokens {
  /** Tasks with at least one session in this group. */
  taskCount: number;
  /** This group's part of all new input plus output. */
  share: number | null;
}

export interface TaskStatsRoundGroup extends TaskStatsTokenGroup {
  roundReason: UsageRoundReason;
  role: "worker" | "reviewer";
}

export interface TaskStatsAgentGroup extends TaskStatsTokenGroup {
  agent: string;
}

export interface TaskStatsPeriod {
  /** Tasks merged in the period, archived ones included. */
  merged: number;
  /** One entry per calendar day of the period, oldest first. `date` is YYYY-MM-DD. */
  days: Array<{ date: string; merged: number }>;
  /** Queued to first session, in milliseconds. */
  waiting: TaskStatsSpread;
  /** First session to merge, in milliseconds. */
  working: TaskStatsSpread;
  /** Last review start to merge, in milliseconds. */
  reviewToMerge: TaskStatsSpread;
  /** Merged with no automatic fix round, over every merged task. */
  noFixRound: TaskStatsShare;
  /** Had a suggestions round, over tasks with a usage record. */
  suggestionsRound: TaskStatsShare;
  /** Per merged task, over tasks whose every session's usage was read. */
  tokens: {
    count: number;
    medianNewInput: number | null;
    medianCacheRead: number | null;
    medianOutput: number | null;
    /** Median of each task's new input plus output. */
    medianNewInputAndOutput: number | null;
    byRound: TaskStatsRoundGroup[];
    byAgent: TaskStatsAgentGroup[];
  };
}

export interface TaskStats {
  days: number;
  timeZone: string;
  current: TaskStatsPeriod;
  /** The same number of days just before `current`. */
  previous: TaskStatsPeriod;
}

// Issue #4484 — the factory stats, as pure functions over rows
// (task-stats-query.ts loads them). What each number leaves out is described in
// docs/tasks.md, "Factory stats".
import type { UsageRoundReason } from "../shared/api-types/tasks.js";
import type {
  TaskStats,
  TaskStatsPeriod,
  TaskStatsShare,
  TaskStatsSpread,
  TaskStatsTokens,
} from "../shared/api-types/task-stats.js";

export interface StatsTaskRow {
  id: number;
  queuedAt: Date | null;
  reviewingAt: Date | null;
  mergedAt: Date;
  autoReturnRounds: number;
}

/** One session of a task, with its usage record if it has one. */
export interface StatsSessionRow {
  taskId: number;
  startedAt: Date;
  usage: {
    role: "worker" | "reviewer" | "other";
    roundReason: UsageRoundReason;
    agent: string;
    /** False when the transcript was never read: the counts mean nothing. */
    read: boolean;
    inputTokens: number;
    cacheCreationInputTokens: number;
    cacheReadInputTokens: number;
    outputTokens: number;
  } | null;
}

/** YYYY-MM-DD in `timeZone`. */
function dayKeyFormatter(timeZone: string): (at: Date) => string {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return (at) => {
    const parts = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
}

export function isTimeZone(value: string): boolean {
  // Intl also takes a bare offset ("+01:00"), which is not an IANA name.
  if (/^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** `count` calendar days ending on `last`, oldest first. */
function daysEndingOn(last: string, count: number): string[] {
  const end = Date.parse(`${last}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) =>
    new Date(end - (count - 1 - i) * 86_400_000).toISOString().slice(0, 10),
  );
}

/** Linear interpolation between the two nearest values. */
function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low);
}

const median = (values: number[]) =>
  quantile(
    [...values].sort((a, b) => a - b),
    0.5,
  );

function spread(values: number[]): TaskStatsSpread {
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, median: quantile(sorted, 0.5), p90: quantile(sorted, 0.9) };
}

function share(part: number, count: number): TaskStatsShare {
  return { count, share: count === 0 ? null : part / count };
}

interface Group extends TaskStatsTokens {
  taskIds: Set<number>;
}

function addToGroup<K>(groups: Map<K, Group>, key: K, taskId: number, tokens: TaskStatsTokens) {
  const group = groups.get(key) ?? { taskIds: new Set(), newInput: 0, cacheRead: 0, output: 0 };
  group.taskIds.add(taskId);
  group.newInput += tokens.newInput;
  group.cacheRead += tokens.cacheRead;
  group.output += tokens.output;
  groups.set(key, group);
}

/** Largest first, with each group's share of all new input plus output. */
function groupList<K>(groups: Map<K, Group>) {
  const weight = (g: Group) => g.newInput + g.output;
  const total = [...groups.values()].reduce((sum, g) => sum + weight(g), 0);
  return [...groups.entries()]
    .sort(([, a], [, b]) => weight(b) - weight(a))
    .map(([key, { taskIds, ...tokens }]) => ({
      key,
      ...tokens,
      taskCount: taskIds.size,
      share: total === 0 ? null : weight({ taskIds, ...tokens }) / total,
    }));
}

function periodStats(
  days: string[],
  tasks: Array<StatsTaskRow & { day: string }>,
  sessionsByTask: Map<number, StatsSessionRow[]>,
): TaskStatsPeriod {
  const perDay = new Map(days.map((day) => [day, 0]));
  const waiting: number[] = [];
  const working: number[] = [];
  const reviewToMerge: number[] = [];
  const taskTokens: TaskStatsTokens[] = [];
  const byRound = new Map<string, Group>();
  const byAgent = new Map<string, Group>();
  let noFixRound = 0;
  let recorded = 0;
  let suggested = 0;

  for (const task of tasks) {
    perDay.set(task.day, perDay.get(task.day)! + 1);
    if (task.autoReturnRounds === 0) noFixRound += 1;
    const sessions = sessionsByTask.get(task.id) ?? [];
    // Not queuedAt/claimedAt alone: claimedAt is restamped on every return to a
    // worker, so only the first session says when work began.
    const firstStart = sessions.length
      ? Math.min(...sessions.map((s) => s.startedAt.getTime()))
      : null;
    const merged = task.mergedAt.getTime();
    if (firstStart !== null) {
      // A retry restamps queuedAt past the first session: left out.
      const queued = task.queuedAt?.getTime();
      if (queued !== undefined && queued <= firstStart) waiting.push(firstStart - queued);
      if (firstStart <= merged) working.push(merged - firstStart);
    }
    const reviewing = task.reviewingAt?.getTime();
    if (reviewing !== undefined && reviewing <= merged) reviewToMerge.push(merged - reviewing);

    const usages = sessions.flatMap((s) => (s.usage ? [s.usage] : []));
    if (usages.length > 0) {
      recorded += 1;
      if (usages.some((u) => u.roundReason === "suggestions")) suggested += 1;
    }
    // One unknown session makes the task's total unknown: a partial sum would
    // count that session as zero.
    if (usages.length === 0 || usages.length < sessions.length || usages.some((u) => !u.read)) {
      continue;
    }
    const total = { newInput: 0, cacheRead: 0, output: 0 };
    for (const u of usages) {
      const own = {
        newInput: u.inputTokens + u.cacheCreationInputTokens,
        cacheRead: u.cacheReadInputTokens,
        output: u.outputTokens,
      };
      total.newInput += own.newInput;
      total.cacheRead += own.cacheRead;
      total.output += own.output;
      // A reviewer's "review" is the review itself, not a fix round.
      const round = u.role === "reviewer" ? "reviewer:review" : `worker:${u.roundReason}`;
      addToGroup(byRound, round, task.id, own);
      addToGroup(byAgent, u.agent, task.id, own);
    }
    taskTokens.push(total);
  }

  return {
    merged: tasks.length,
    days: days.map((date) => ({ date, merged: perDay.get(date)! })),
    waiting: spread(waiting),
    working: spread(working),
    reviewToMerge: spread(reviewToMerge),
    noFixRound: share(noFixRound, tasks.length),
    suggestionsRound: share(suggested, recorded),
    tokens: {
      count: taskTokens.length,
      medianNewInput: median(taskTokens.map((t) => t.newInput)),
      medianCacheRead: median(taskTokens.map((t) => t.cacheRead)),
      medianOutput: median(taskTokens.map((t) => t.output)),
      medianNewInputAndOutput: median(taskTokens.map((t) => t.newInput + t.output)),
      byRound: groupList(byRound).map(({ key, ...rest }) => {
        const [role, roundReason] = key.split(":") as ["worker" | "reviewer", UsageRoundReason];
        return { role, roundReason, ...rest };
      }),
      byAgent: groupList(byAgent).map(({ key, ...rest }) => ({ agent: key, ...rest })),
    },
  };
}

/** The earliest instant either period can reach, in any time zone. */
export function statsCutoff(now: Date, days: number): Date {
  return new Date(now.getTime() - (days * 2 + 2) * 86_400_000);
}

/**
 * The last `days` calendar days in `timeZone`, today included, and the `days`
 * before them.
 */
export function computeTaskStats(
  tasks: StatsTaskRow[],
  sessions: StatsSessionRow[],
  opts: { days: number; timeZone: string; now: Date },
): TaskStats {
  const { days, timeZone, now } = opts;
  const dayKey = dayKeyFormatter(timeZone);
  const all = daysEndingOn(dayKey(now), days * 2);
  const sessionsByTask = new Map<number, StatsSessionRow[]>();
  for (const session of sessions) {
    const list = sessionsByTask.get(session.taskId);
    if (list) list.push(session);
    else sessionsByTask.set(session.taskId, [session]);
  }
  const keyed = tasks.map((task) => ({ ...task, day: dayKey(task.mergedAt) }));
  const period = (keys: string[]) => {
    const wanted = new Set(keys);
    return periodStats(
      keys,
      keyed.filter((t) => wanted.has(t.day)),
      sessionsByTask,
    );
  };
  return { days, timeZone, current: period(all.slice(days)), previous: period(all.slice(0, days)) };
}

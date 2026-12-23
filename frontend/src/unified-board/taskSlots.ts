// The worker slots behind the Tasks board's slots button and panel: who holds a
// slot, where, and what is waiting for one. Pure and React-free.
//
// Counted over the store's FULL task list, never the board's filtered one: a
// slot held by a hidden project's task is just as taken. Only `in_progress`
// tasks hold a slot, as on the server (task-worker-slots.ts).
import type { Host, Task } from "../api/index.js";
import { WORKER_SLOT_WAIT_PREFIX } from "../../../src/shared/constants.js";
import type { ResolvedTaskMasterConfig } from "../../../src/shared/types.js";
import { formatCapacityAge, formatHostCapacity } from "../hostCapacity.js";
import { orderTasksForColumn } from "../tasksBoard.js";

/** What a claimed task with no stored reason is waiting for. */
export const DEFAULT_WAIT_REASON = "Waiting for a free slot";

/** One meter: how full it is drawn, and what it says. */
export interface MeterValue {
  /** 0-100 for the bar, so it stops at full; null when the value is unknown. */
  percent: number | null;
  /** The real value ("132%", "8.2 GB free of 32.0 GB"), or "unknown". */
  text: string;
}

export interface HostSlots {
  host: Host;
  /** The host's name as the panel shows it. */
  name: string;
  used: number;
  /** Null = the host has no limit of its own. */
  limit: number | null;
  running: Task[];
  cpu: MeterValue;
  memory: MeterValue;
  /** Set when the CPU and memory reading is too old to be current: its age. */
  staleAge: string | null;
}

export interface SlotCounts {
  used: number;
  max: number;
  waiting: number;
  /** A claimed task is held because every host it may run on is full. */
  waitingForHost: boolean;
}

export interface TaskSlots extends SlotCounts {
  autoClaimPaused: boolean;
  hosts: HostSlots[];
  /** Running tasks whose host is not recorded or no longer registered. */
  unknownHost: Task[];
  waitingTasks: { task: Task; reason: string }[];
}

type SlotConfig = Pick<ResolvedTaskMasterConfig, "maxConcurrent" | "autoClaimPaused">;

const UNKNOWN: MeterValue = { percent: null, text: "unknown" };

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** Load per core. Windows reports a constant 0, which is "no reading", not "idle". */
function cpuValue(host: Host): MeterValue {
  const capacity = host.capacity;
  if (!capacity || !(capacity.logicalCores > 0)) return UNKNOWN;
  if (capacity.platform === "win32" && capacity.loadAverage1m === 0) return UNKNOWN;
  const percent = Math.round((capacity.loadAverage1m / capacity.logicalCores) * 100);
  return { percent: clampPercent(percent), text: `${percent}%` };
}

function memoryValue(host: Host, text: string | null): MeterValue {
  const memory = host.capacity?.memory;
  if (!memory || text === null || !(memory.totalBytes > 0)) return UNKNOWN;
  const used = ((memory.totalBytes - memory.freeBytes) / memory.totalBytes) * 100;
  return { percent: Math.round(clampPercent(used)), text };
}

/** The counts the button shows; they need neither the hosts nor the time. */
export function countTaskSlots(
  tasks: readonly Task[],
  config: Pick<SlotConfig, "maxConcurrent">,
): SlotCounts {
  const claimed = tasks.filter((t) => t.status === "claimed");
  return {
    used: tasks.filter((t) => t.status === "in_progress").length,
    max: config.maxConcurrent,
    waiting: claimed.length,
    waitingForHost: claimed.some(
      (t) => t.failureReason?.startsWith(WORKER_SLOT_WAIT_PREFIX) === true,
    ),
  };
}

export function computeTaskSlots(
  tasks: Task[],
  hosts: readonly Host[],
  config: SlotConfig,
  nowMs: number,
): TaskSlots {
  const running = orderTasksForColumn(tasks, "in_progress");
  const known = new Set(hosts.map((h) => h.id));
  return {
    ...countTaskSlots(tasks, config),
    autoClaimPaused: config.autoClaimPaused,
    // This machine first, then the fleet in the order the API lists it.
    hosts: [...hosts]
      .sort((a, b) => Number(b.isLocal) - Number(a.isLocal))
      .map((host) => {
        const mine = running.filter((t) => t.workerHostId === host.id);
        const capacity = formatHostCapacity(host, nowMs);
        return {
          host,
          name: host.isLocal ? "This machine" : host.name,
          used: mine.length,
          limit: host.maxConcurrentTasks ?? null,
          running: mine,
          cpu: cpuValue(host),
          memory: memoryValue(host, capacity.memory),
          staleAge:
            capacity.known && capacity.stale
              ? (formatCapacityAge(capacity.ageMs) ?? "age unknown")
              : null,
        };
      }),
    unknownHost: running.filter((t) => t.workerHostId === null || !known.has(t.workerHostId)),
    waitingTasks: orderTasksForColumn(tasks, "claimed").map((task) => ({
      task,
      reason: task.failureReason ?? DEFAULT_WAIT_REASON,
    })),
  };
}

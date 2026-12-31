// The worker slots behind the Tasks board's slots button and panel: who holds a
// slot, where, and what is waiting for one. Pure and React-free.
//
// Counted over the store's FULL task list, never the board's filtered one: a
// slot held by a hidden project's task is just as taken. Who holds one is the
// server's rule (task-slot-usage.ts): an `in_progress` task, but a feature build
// only while its orchestrator works, plus one per working child of a part.
import { isQueued } from "../taskActionRules.js";
import { isSlotWaitDetail } from "../../../src/shared/constants.js";
import type { Host, Task } from "../api/index.js";
import type { TaskWorkingPart } from "../../../src/shared/api-types/tasks.js";
import { WORKER_SLOT_WAIT_PREFIX } from "../../../src/shared/constants.js";
import type { ResolvedTaskMasterConfig } from "../../../src/shared/types.js";
import { formatCapacityAge, formatHostCapacity } from "../hostCapacity.js";
import { repairChip } from "../hostStatus.js";
import { namedHostStatus } from "../lib/hostStatusWords.js";
import { orderTasksForColumn } from "../tasksBoard.js";
import { coresText, taskShareTexts } from "./taskShares.js";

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
  /** The builds and tasks listed under this host. */
  running: Task[];
  /** Per feature build id: its working children on this host. */
  children: ReadonlyMap<number, TaskWorkingPart[]>;
  cpu: MeterValue;
  /** Load per core, shown under CPU; null where the host has no load average to add. */
  load: string | null;
  /** The host reports only a load, as older agents do, so `cpu` is load per core. */
  cpuFromLoad: boolean;
  /** CPU or load per core is high enough to warn about. */
  busy: boolean;
  memory: MeterValue;
  /** Set when the CPU and memory reading is too old to be current: its age. */
  staleAge: string | null;
  /** The cores for tasks, in words; null where the host does not report them. */
  cores: string | null;
  /** Per running task id: its use and share. */
  taskShares: ReadonlyMap<number, string>;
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
  /** Tasks holding a slot on a host that is not recorded or no longer registered. */
  unknownHost: Task[];
  /** How many slots they hold there: their own sessions plus their parts'. */
  unknownUsed: number;
  waitingTasks: { task: Task; reason: string }[];
}

type SlotConfig = Pick<ResolvedTaskMasterConfig, "maxConcurrent" | "autoClaimPaused">;

const UNKNOWN: MeterValue = { percent: null, text: "unknown" };

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** Usage from which a host is warned about. Busy cores cannot exceed 100%. */
const BUSY_CPU_PERCENT = 95;

type CpuReading = Pick<HostSlots, "cpu" | "load" | "cpuFromLoad" | "busy">;

/**
 * An older agent sends no busy cores, so its CPU is the load per core; on
 * Windows its constant 0 is "no reading", not "idle".
 */
function loadAsCpu(capacity: NonNullable<Host["capacity"]>): CpuReading {
  const reading = { load: null, cpuFromLoad: true, busy: false, cpu: UNKNOWN };
  if (capacity.platform === "win32" && capacity.loadAverage1m === 0) return reading;
  const percent = Math.round((capacity.loadAverage1m / capacity.logicalCores) * 100);
  return {
    ...reading,
    cpu: { percent: clampPercent(percent), text: `${percent}%` },
    busy: percent >= 100,
  };
}

function cpuReading(host: Host): CpuReading {
  const capacity = host.capacity;
  if (!capacity || !(capacity.logicalCores > 0)) {
    return { cpu: UNKNOWN, load: null, cpuFromLoad: true, busy: false };
  }
  const busyCores = capacity.busyCores1m;
  if (busyCores === undefined) return loadAsCpu(capacity);
  const percent =
    busyCores === null ? null : clampPercent((busyCores / capacity.logicalCores) * 100);
  const perCore =
    capacity.loadSource === "loadavg" ? capacity.loadAverage1m / capacity.logicalCores : null;
  return {
    cpu:
      percent === null
        ? UNKNOWN
        : { percent: Math.round(percent), text: `${Math.round(percent)}%` },
    load: perCore === null ? null : `${perCore.toFixed(1)} per core`,
    cpuFromLoad: false,
    busy: (percent !== null && percent >= BUSY_CPU_PERCENT) || (perCore !== null && perCore >= 1),
  };
}

function memoryValue(host: Host, text: string | null): MeterValue {
  const memory = host.capacity?.memory;
  if (!memory || text === null || !(memory.totalBytes > 0)) return UNKNOWN;
  const used = ((memory.totalBytes - memory.freeBytes) / memory.totalBytes) * 100;
  return { percent: Math.round(clampPercent(used)), text };
}

/** Whether the task's own session holds a slot. */
function holdsSlot(task: Task): boolean {
  return task.status === "in_progress" && !(task.featureMode && task.featureWorkerIdle);
}

/** Queued, or held back for a slot. */
function isWaitingToStart(task: Task): boolean {
  const reason = task.failureReason;
  return isQueued(task) || (task.status === "ready" && !!reason && isSlotWaitDetail(reason));
}

/** The counts the button shows; they need neither the hosts nor the time. */
export function countTaskSlots(
  tasks: readonly Task[],
  config: Pick<SlotConfig, "maxConcurrent">,
): SlotCounts {
  const waiting = tasks.filter(isWaitingToStart);
  return {
    used:
      tasks.filter(holdsSlot).length + tasks.reduce((n, t) => n + (t.workingParts?.length ?? 0), 0),
    max: config.maxConcurrent,
    waiting: waiting.length,
    waitingForHost: waiting.some(
      (t) => t.failureReason?.startsWith(WORKER_SLOT_WAIT_PREFIX) === true,
    ),
  };
}

/** One row per host: this machine first, then the fleet in the order the API lists it. */
export function computeHostSlots(
  running: readonly Task[],
  hosts: readonly Host[],
  nowMs: number,
  /** Every task: a child can still work after its build left `in_progress`. */
  all: readonly Task[] = running,
): HostSlots[] {
  return [...hosts]
    .sort((a, b) => Number(b.isLocal) - Number(a.isLocal))
    .map((host) => {
      const own = running.filter((t) => t.workerHostId === host.id);
      const children = new Map<number, TaskWorkingPart[]>();
      for (const task of all) {
        const here = task.workingParts?.filter((p) => p.hostId === host.id) ?? [];
        if (here.length > 0) children.set(task.id, here);
      }
      // A build with children here is listed here, wherever its own session runs.
      const mine = [...own, ...all.filter((t) => children.has(t.id) && !own.includes(t))];
      const used = own.filter(holdsSlot).length + [...children.values()].flat().length;
      const capacity = formatHostCapacity(host, nowMs);
      const resources = host.capacity?.resources;
      return {
        host,
        name: host.isLocal ? "This machine" : host.name,
        used,
        limit: host.maxConcurrentTasks ?? null,
        running: mine,
        children,
        ...cpuReading(host),
        memory: memoryValue(host, capacity.memory),
        staleAge:
          capacity.known && capacity.stale
            ? (formatCapacityAge(capacity.ageMs) ?? "age unknown")
            : null,
        cores: resources ? coresText(resources) : null,
        taskShares: resources ? taskShareTexts(resources, mine) : new Map(),
      };
    });
}

export function computeTaskSlots(
  tasks: Task[],
  hosts: readonly Host[],
  config: SlotConfig,
  nowMs: number,
): TaskSlots {
  const running = orderTasksForColumn(tasks, "in_progress");
  const known = new Set(hosts.map((h) => h.id));
  const own = running.filter(
    (t) => holdsSlot(t) && (t.workerHostId === null || !known.has(t.workerHostId)),
  );
  const strayParts = (t: Task) => t.workingParts?.filter((p) => !known.has(p.hostId)).length ?? 0;
  return {
    ...countTaskSlots(tasks, config),
    autoClaimPaused: config.autoClaimPaused,
    hosts: computeHostSlots(running, hosts, nowMs, tasks),
    unknownHost: [...own, ...tasks.filter((t) => strayParts(t) > 0 && !own.includes(t))],
    unknownUsed: tasks.reduce((n, t) => n + strayParts(t), own.length),
    waitingTasks: orderTasksForColumn(tasks.filter(isWaitingToStart), "ready").map((task) => ({
      task,
      reason: task.failureReason ?? DEFAULT_WAIT_REASON,
    })),
  };
}

/** A host's dot on the phone's host status button. */
export interface HostDot {
  id: string;
  name: string;
  burst: boolean;
  tone: "grey" | "amber" | "green";
  /** Why it is not green, in the words the accessible name uses; null when it is. */
  reason: string | null;
  offline: boolean;
  /** A current reading that warns: see `HostSlots.busy`. */
  overloaded: boolean;
}

export function hostDot(row: Pick<HostSlots, "host" | "name" | "busy" | "staleAge">): HostDot {
  const { host, name, busy, staleAge } = row;
  const { display, parked } = namedHostStatus(host);
  const offline = display?.dot === "off";
  const grey = offline || parked;
  const overloaded = !grey && staleAge === null && busy;
  let reason: string | null = null;
  if (offline) reason = "offline";
  else if (parked) reason = "parked";
  else if (repairChip(host)) reason = repairChip(host)!.text;
  else if (overloaded) reason = "overloaded";
  else if (display?.dot === "warn") reason = "connection degraded";
  else if (staleAge !== null) reason = "stale reading";
  return {
    id: host.id,
    name,
    burst: host.role === "burst",
    tone: grey ? "grey" : reason ? "amber" : "green",
    reason,
    offline,
    overloaded,
  };
}

/** The most dots the button draws; the rest are counted as "+N". */
export const MAX_HOST_DOTS = 5;

/** An always-on host that is offline, then amber, then parked or an idle burst host. */
function attentionRank(dot: HostDot): number {
  if (dot.offline && !dot.burst) return 0;
  return dot.tone === "amber" ? 1 : dot.tone === "grey" ? 2 : 3;
}

/** The dots to draw: those that most need attention, kept in the sheet's order. */
export function shownHostDots(dots: readonly HostDot[]): HostDot[] {
  const chosen = new Set(
    [...dots].sort((a, b) => attentionRank(a) - attentionRank(b)).slice(0, MAX_HOST_DOTS),
  );
  return dots.filter((d) => chosen.has(d));
}

function countedText(dots: HostDot[], word: string): string | null {
  if (dots.length === 0) return null;
  return dots.length === 1 ? `${dots[0].name} ${word}` : `${dots.length} hosts ${word}`;
}

/** The text that replaces the slots bar when something is wrong; only the first that applies. */
export function hostStatusText(
  dots: readonly HostDot[],
  state: { autoClaimPaused: boolean; waitingForHost: boolean },
): string | null {
  return (
    // A burst host is not always on, so its being offline is no news.
    countedText(
      dots.filter((d) => d.offline && !d.burst),
      "offline",
    ) ??
    (state.autoClaimPaused ? "Auto-claim paused" : null) ??
    (state.waitingForHost ? "Waiting for a host" : null) ??
    countedText(
      dots.filter((d) => d.overloaded),
      "overloaded",
    )
  );
}

/** "macbook offline", one per host that is not green: colour is not the only signal. */
export function hostReasons(dots: readonly HostDot[]): string[] {
  return dots.filter((d) => d.reason !== null).map((d) => `${d.name} ${d.reason}`);
}

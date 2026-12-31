// #4629 — who holds a worker slot. The ONE count behind every slot gate: the
// dispatch reservation, auto-claim, placement and a feature build's children.
// Database only, so it can be read inside a reservation transaction; the flags
// it reads are kept current by task-slot-refresh.ts.
//
// A plain task holds a slot while it is `in_progress`. A feature build holds one
// while its orchestrator's turn runs, plus one for each child of a part that is
// working, on the host the child runs on.
import { and, eq, gt, inArray, isNotNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { sessions, taskParts, tasks } from "../db/schema.js";
import { CONCURRENCY_CAPPED_STATUSES } from "./task-state.js";

/** How long a slot stays held for a waiting part after its orchestrator was told. */
export const SLOT_OFFER_MS = 10 * 60_000;

type Db = Pick<FastifyInstance["db"], "select">;

export interface SlotCountOptions {
  /**
   * A feature build asking for a child of its own: its orchestrator does not
   * count (it waits for that child), and neither do the slots held for its parts.
   */
  forTaskId?: number;
  /** The claim sweep's own count, read instead of the database's. */
  usage?: SlotUsage;
}

export interface SlotUsage {
  total: number;
  byHost: Map<string, number>;
  byProject: Map<number, number>;
}

interface SlotHolder {
  taskId: number;
  projectId: number;
  hostId: string | null;
}

/** The children of parts that are working now. */
export function listWorkingChildren(db: Db): (SlotHolder & { partId: number })[] {
  return db
    .select({
      partId: taskParts.id,
      taskId: tasks.id,
      projectId: tasks.projectId,
      hostId: sessions.hostId,
    })
    .from(taskParts)
    .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
    .innerJoin(sessions, eq(taskParts.sessionId, sessions.id))
    .where(and(eq(taskParts.childWorking, true), eq(sessions.status, "active")))
    .all();
}

/** The slots held for waiting parts whose orchestrator was just told. */
function listOfferedSlots(db: Db): SlotHolder[] {
  return db
    .select({ taskId: tasks.id, projectId: tasks.projectId, hostId: taskParts.slotOfferedHostId })
    .from(taskParts)
    .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
    .where(
      and(
        isNotNull(taskParts.slotOfferedAt),
        gt(taskParts.slotOfferedAt, new Date(Date.now() - SLOT_OFFER_MS)),
        inArray(tasks.status, CONCURRENCY_CAPPED_STATUSES),
      ),
    )
    .all();
}

export function countSlots(db: Db, options: SlotCountOptions = {}): SlotUsage {
  const workers = db
    .select({
      taskId: tasks.id,
      projectId: tasks.projectId,
      hostId: tasks.workerHostId,
      featureMode: tasks.featureMode,
      idle: tasks.featureWorkerIdle,
    })
    .from(tasks)
    .where(inArray(tasks.status, CONCURRENCY_CAPPED_STATUSES))
    .all()
    .filter((t) => !(t.featureMode && (t.idle || t.taskId === options.forTaskId)));
  const offered = listOfferedSlots(db).filter((o) => o.taskId !== options.forTaskId);
  const counts: SlotUsage = { total: 0, byHost: new Map(), byProject: new Map() };
  for (const holder of [...workers, ...listWorkingChildren(db), ...offered]) {
    counts.total++;
    counts.byProject.set(holder.projectId, (counts.byProject.get(holder.projectId) ?? 0) + 1);
    if (holder.hostId !== null) {
      counts.byHost.set(holder.hostId, (counts.byHost.get(holder.hostId) ?? 0) + 1);
    }
  }
  return counts;
}

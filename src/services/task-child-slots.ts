// #4629 — whether a feature build may start a child for a part, and the parts
// that wait because it could not.
import { and, eq, isNotNull, isNull, ne } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { hosts, projects, taskParts, tasks } from "../db/schema.js";
import type { SessionMessageQueue } from "./session-message-queue.js";
import { overloadedHost } from "./host-overload.js";
import {
  previewPlacement,
  resolveTargetHost,
  type LaunchNeeds,
  type PlacementTarget,
} from "./placement.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { refreshFeatureSlots } from "./task-slot-refresh.js";
import { partSpawnRefusal, type TaskPart } from "./task-parts.js";
import { countSlots, listWorkingChildren, SLOT_OFFER_MS } from "./task-slot-usage.js";

type Db = Pick<FastifyInstance["db"], "select">;
type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

const NO_SLOT_WAIT = {
  slotWaitSince: null,
  slotNeeds: null,
  slotOfferedAt: null,
  slotOfferedHostId: null,
} as const;

/**
 * One child of a feature build may always work, so a build cannot get stuck
 * behind full or overloaded hosts.
 */
export function mayAlwaysStart(db: Db, taskId: number, partId: number): boolean {
  return !listWorkingChildren(db).some((c) => c.taskId === taskId && c.partId !== partId);
}

/** Why no child of this part can start on `hostId` now, or null. */
export function childSlotRefusal(
  app: FastifyInstance,
  db: Db,
  child: { taskId: number; projectId: number; partId: number; hostId: string },
): string | null {
  const { taskId, projectId, partId, hostId } = child;
  if (mayAlwaysStart(db, taskId, partId)) return null;
  const used = countSlots(db, { forTaskId: taskId });
  const max = resolveTaskMasterConfig(app).maxConcurrent;
  if (used.total >= max) return `all ${max} worker slots are in use`;
  const [project] = db
    .select({ limit: projects.maxConcurrentTasks })
    .from(projects)
    .where(eq(projects.id, projectId))
    .all();
  if (project?.limit != null && (used.byProject.get(projectId) ?? 0) >= project.limit) {
    return `the project is at its task limit (${project.limit})`;
  }
  const [host] = db
    .select({ limit: hosts.maxConcurrentTasks, name: hosts.name })
    .from(hosts)
    .where(eq(hosts.id, hostId))
    .all();
  if (host?.limit != null && (used.byHost.get(hostId) ?? 0) >= host.limit) {
    return `host ${host.name || hostId} is at its task worker limit (${host.limit})`;
  }
  return overloadedHost(app, hostId)?.detail ?? null;
}

/** What a part's child needs of its host, as far as the refused launch said. */
export interface SlotLaunch extends Pick<
  LaunchNeeds,
  "requiredOperations" | "requiredLaunchOptions"
> {
  target?: PlacementTarget;
  requiredAgent?: string;
}

/** How long a message may wait for a busy orchestrator. */
const ORCHESTRATOR_MESSAGE_TTL_MS = 2 * 60 * 60_000;

/** Remembers that the part waits, and what its child needs. */
export function recordSlotWait(app: FastifyInstance, partId: number, launch: SlotLaunch): void {
  app.db
    .update(taskParts)
    .set({
      slotWaitSince: new Date(),
      slotNeeds: JSON.stringify(launch),
      slotOfferedAt: null,
      slotOfferedHostId: null,
    })
    .where(eq(taskParts.id, partId))
    .run();
}

/** A part of this orchestrator's build that waits and has not been told of a slot. */
export function hasPartAwaitingSlot(db: Db, orchestratorSessionId: number): boolean {
  return (
    db
      .select({ id: taskParts.id })
      .from(taskParts)
      .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
      .where(
        and(
          eq(tasks.sessionId, orchestratorSessionId),
          eq(tasks.status, "in_progress"),
          isNotNull(taskParts.slotWaitSince),
          isNull(taskParts.slotOfferedAt),
          ne(taskParts.state, "dropped"),
        ),
      )
      .get() !== undefined
  );
}

type OfferQueue = Pick<SessionMessageQueue, "enqueue">;

// Keyed by the PtyManager: every encapsulated instance of the app shares it, and
// an agent host, which registers too, has no database.
const offerQueues = new WeakMap<FastifyInstance["pty"], () => OfferQueue>();

/** The plugin layer gives the queue an orchestrator is told through. */
export function registerSlotOfferQueue(app: FastifyInstance, queue: () => OfferQueue): void {
  offerQueues.set(app.pty, queue);
}

/** Queues Mullion's own message for an orchestrator. False when it could not. */
export function tellOrchestrator(app: FastifyInstance, sessionId: number, text: string): boolean {
  const queued = offerQueues.get(app.pty)?.().enqueue({
    source: "system",
    fromSessionId: null,
    targetSessionId: sessionId,
    text,
    ttlMs: ORCHESTRATOR_MESSAGE_TTL_MS,
  });
  return Boolean(queued);
}

/** The host a child of this part could start on now, or null. */
function findFreeHost(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  part: TaskPart,
): string | null {
  const { target, ...needs } = JSON.parse(part.slotNeeds ?? "{}") as SlotLaunch;
  const respectTaskSlots = !mayAlwaysStart(app.db, task.id, part.id);
  const slots = { forTaskId: task.id };
  const launch = { ...needs, unattended: true, respectTaskSlots, slots };
  let hostId: string;
  if (target) {
    const targeted = resolveTargetHost(app, {
      project,
      target,
      ...launch,
      checkProjectFlags: true,
      announce: false,
    });
    if (!targeted.ok) return null;
    hostId = targeted.decision.hostId;
  } else {
    const decision = previewPlacement(app, { project, ...launch });
    if (decision.refusal || decision.slotsFull || decision.updating) return null;
    hostId = decision.hostId;
  }
  const child = { taskId: task.id, projectId: project.id, partId: part.id, hostId };
  return childSlotRefusal(app, app.db, child) === null ? hostId : null;
}

function offerMessage(key: string): string {
  const until = new Date(Date.now() + SLOT_OFFER_MS).toISOString().slice(11, 16);
  return (
    `A worker slot is free for part "${key}". Start its child session now ` +
    `(spawn_child_session with part "${key}"). The slot is held until ${until} UTC; ` +
    "later, the start may be refused and the part waits again."
  );
}

/** Whether a slot is still held for this part. */
function isHeld(part: TaskPart): boolean {
  return part.slotOfferedAt !== null && Date.now() - part.slotOfferedAt.getTime() < SLOT_OFFER_MS;
}

/** Reads who is working, then offers free slots: run ahead of every claim. */
export async function settleFeatureSlots(app: FastifyInstance): Promise<void> {
  try {
    await refreshFeatureSlots(app);
    offerSlotsToWaitingParts(app);
  } catch (err) {
    // The count then runs on the last reading; no sweep stops for this.
    app.log.warn({ err }, "feature slots: could not read who is working");
  }
}

/**
 * Tells each orchestrator, once, that a slot is free for a part that waits, and
 * holds the slot for it. A part nobody starts in time stops waiting.
 */
function offerSlotsToWaitingParts(app: FastifyInstance): void {
  const waiting = app.db
    .select({ part: taskParts, task: tasks, project: projects })
    .from(taskParts)
    .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(isNotNull(taskParts.slotWaitSince))
    .orderBy(taskParts.slotWaitSince, taskParts.id)
    .all();
  // One offer per build at a time: its own offers are not counted against it,
  // so a second one would hand out the same slot again.
  const offered = new Set(waiting.filter(({ part }) => isHeld(part)).map(({ task }) => task.id));
  for (const { part, task, project } of waiting) {
    const write = (set: Partial<typeof taskParts.$inferInsert>) =>
      app.db.update(taskParts).set(set).where(eq(taskParts.id, part.id)).run();
    const expired = part.slotOfferedAt !== null && !isHeld(part);
    const moot =
      task.status !== "in_progress" || !task.featureMode || partSpawnRefusal(app.db, part) !== null;
    if (expired || moot) {
      write(NO_SLOT_WAIT);
      continue;
    }
    // Told already, or the orchestrator is stopped for a person or a rate limit.
    if (part.slotOfferedAt !== null || offered.has(task.id) || task.sessionId === null) continue;
    if (task.featureStopAt !== null || task.featureLimitUntil !== null) continue;
    const hostId = findFreeHost(app, task, project, part);
    if (hostId === null) continue;
    if (!tellOrchestrator(app, task.sessionId, offerMessage(part.key))) continue;
    write({ slotOfferedAt: new Date(), slotOfferedHostId: hostId });
    offered.add(task.id);
  }
}

// #4629 — where a feature build's child for a part starts: placed like a task,
// on a host with a free worker slot, or refused and remembered as waiting.
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { taskParts, tasks } from "../db/schema.js";
import { commandRequiredBin } from "./hook-adapters/index.js";
import type { LaunchNeeds } from "./placement.js";
import { resolveSessionPlacement } from "./session-lifecycle-placement.js";
import type { CreateSessionParams, ProjectRow } from "./session-lifecycle-types.js";
import { childSlotRefusal, mayAlwaysStart, recordSlotWait } from "./task-child-slots.js";
import { refreshFeatureSlots } from "./task-slot-refresh.js";

type Db = Pick<FastifyInstance["db"], "select">;

// For the refusal at the insert, which is past the placement that knew them.
const launchNeeds = new WeakMap<CreateSessionParams, LaunchNeeds>();

function partRow(db: Db, partId: number) {
  return db
    .select({ key: taskParts.key, taskId: tasks.id, projectId: tasks.projectId })
    .from(taskParts)
    .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
    .where(eq(taskParts.id, partId))
    .get();
}

/** Why the part's child cannot start on `hostId`, read where the row is inserted
 * so two starts cannot both take the last slot. */
export function partSlotRefusal(
  app: FastifyInstance,
  db: Db,
  partId: number,
  hostId: string,
): string | null {
  const part = partRow(db, partId);
  if (!part) return null;
  return childSlotRefusal(app, db, { ...part, partId, hostId });
}

/** Records that the part waits, and words the refusal for the orchestrator. */
export function refuseForSlot(app: FastifyInstance, params: CreateSessionParams, why: string) {
  const partId = params.partId!;
  const { requiredOperations, requiredLaunchOptions } = launchNeeds.get(params) ?? {};
  recordSlotWait(app, partId, {
    target: params.target,
    requiredAgent: commandRequiredBin(params.command) ?? undefined,
    requiredOperations,
    requiredLaunchOptions,
  });
  const key = partRow(app.db, partId)?.key;
  return {
    ok: false as const,
    reason: "no-free-slot" as const,
    detail:
      `No free worker slot for part "${key}": ${why}. The part stays planned, and you ` +
      "get a message when a slot is free. Do not retry before that.",
  };
}

/** `resolveSessionPlacement` for any launch, held to the worker slots for a part. */
export async function placeSession(
  app: FastifyInstance,
  project: ProjectRow,
  params: CreateSessionParams,
  needs: LaunchNeeds,
) {
  const partId = params.partId;
  const part = partId === undefined ? undefined : partRow(app.db, partId);
  if (partId === undefined || !part) return resolveSessionPlacement(app, project, params, needs);
  launchNeeds.set(params, needs);
  await refreshFeatureSlots(app);
  const asWorker = { ...params, unattended: true };
  let result = resolveSessionPlacement(app, project, asWorker, {
    ...needs,
    respectTaskSlots: true,
    slots: { forTaskId: part.taskId },
  });
  const full = !result.ok && result.reason === "no-free-slot";
  if (full && mayAlwaysStart(app.db, part.taskId, partId)) {
    result = resolveSessionPlacement(app, project, asWorker, needs);
  }
  if (!result.ok) {
    return result.reason === "no-free-slot" ? refuseForSlot(app, params, result.detail) : result;
  }
  const why = partSlotRefusal(app, app.db, partId, result.placement.hostId);
  return why === null ? result : refuseForSlot(app, params, why);
}

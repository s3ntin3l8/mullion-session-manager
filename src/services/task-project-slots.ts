// Issue #4215 — the per-project task limit (`projects.max_concurrent_tasks`,
// null = no limit). It sits between the global `maxConcurrent` and the per-host
// one (task-worker-slots.ts): who counts is task-slot-usage.ts's rule, and the
// dispatch reservation is the authority.
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects } from "../db/schema.js";
import type { SlotUsage } from "./task-slot-usage.js";

type Db = Pick<FastifyInstance["db"], "select">;

/** The project's limit if `used` reaches it, else null. */
export function projectSlotRefusal(
  db: Db,
  projectId: number,
  used: SlotUsage,
): { limit: number } | null {
  const [project] = db
    .select({ limit: projects.maxConcurrentTasks })
    .from(projects)
    .where(eq(projects.id, projectId))
    .all();
  const limit = project?.limit ?? null;
  if (limit === null) return null;
  return (used.byProject.get(projectId) ?? 0) >= limit ? { limit } : null;
}

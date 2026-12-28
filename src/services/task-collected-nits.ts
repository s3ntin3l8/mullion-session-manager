// An approval's suggestions send nothing back to the worker: each one is stored in `collected_nits` for a later sweep instead.
// See docs/tasks.md, "Collected nits".
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { collectedNits, type tasks } from "../db/schema.js";
import { recordTaskTransition } from "./task-state.js";
import { isCollectableKind, type CollectableKind } from "./task-review-kind.js";

export interface CollectedNit {
  file: string | null;
  line: number | null;
  kind: CollectableKind;
  text: string;
}

/**
 * `suggestions` as nits to collect, or null when there are none or any one has
 * no collectable kind. The caller passes only suggestions, after any defect
 * promotion.
 */
export function collectableNits(
  suggestions: {
    file: string | null;
    line: number | null;
    kind?: string | null;
    text: string;
  }[],
): CollectedNit[] | null {
  const nits: CollectedNit[] = [];
  for (const s of suggestions) {
    if (!isCollectableKind(s.kind)) return null;
    nits.push({ file: s.file, line: s.line, kind: s.kind, text: s.text });
  }
  return nits.length > 0 ? nits : null;
}

/** The line added to the task's review history. */
export function collectedNitsNote(nits: CollectedNit[]): string {
  return `_${nits.length} suggestion(s) collected for a later sweep, not applied._`;
}

/** Stores the nits (one already stored for this task is skipped, so a re-review
 * that repeats it adds nothing) and records the event with the transitions. */
export function recordCollectedNits(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  nits: CollectedNit[],
): void {
  const stored = app.db.select().from(collectedNits).where(eq(collectedNits.taskId, task.id)).all();
  const key = (n: { file: string | null; line: number | null; text: string }) =>
    JSON.stringify([n.file, n.line, n.text]);
  const seen = new Set(stored.map(key));
  const createdAt = new Date();
  for (const nit of nits) {
    if (seen.has(key(nit))) continue;
    seen.add(key(nit));
    app.db
      .insert(collectedNits)
      .values({
        ...nit,
        projectId: task.projectId,
        taskId: task.id,
        prNumber: task.prNumber,
        prUrl: task.prUrl,
        createdAt,
      })
      .run();
  }
  recordTaskTransition(app, {
    taskId: task.id,
    projectId: task.projectId,
    from: "reviewing",
    to: "reviewing",
    via: "nits-collected",
    context: { nits: nits.length },
  });
}

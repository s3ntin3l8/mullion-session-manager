// Demo rows for the factory stats page (#4484): merged, archived tasks with
// their sessions and usage, so the page has two periods to compare while the
// board stays as it was. Demo instance only (routes/demo-fixtures.ts).
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { sessions, sessionUsage, tasks } from "../db/schema.js";
import type { UsageRoundReason } from "../shared/api-types/tasks.js";
import { mergeRecordedSet } from "./task-merge-human.js";

const MINUTE = 60_000;
/** Merged tasks per day, today first: two weeks, so the period before has data. */
const PER_DAY = [3, 5, 4, 6, 2, 5, 4, 3, 2, 4, 3, 1, 4, 2];

export function insertDemoStats(app: FastifyInstance, projectId: number, now: number): number {
  let n = 0;
  app.db.transaction((tx) => {
    for (const [daysAgo, count] of PER_DAY.entries()) {
      for (let i = 0; i < count; i += 1) {
        n += 1;
        const merged = now - daysAgo * 24 * 60 * MINUTE - (i + 1) * 5 * MINUTE;
        const reviewing = merged - (8 + (n % 7) * 6) * MINUTE;
        const start = reviewing - (25 + (n % 9) * 11) * MINUTE;
        const fixed = n % 3 === 0;
        const at = new Date(merged);
        const task = tx
          .insert(tasks)
          .values({
            projectId,
            title: `Merged demo task ${n}`,
            status: "done",
            queuedAt: new Date(start - (2 + (n % 11) * 4) * MINUTE),
            reviewingAt: new Date(reviewing),
            completedAt: at,
            autoReturnRounds: fixed ? 1 : 0,
          })
          .returning()
          .get();
        // Recorded as merged the way every real merge is.
        tx.update(tasks)
          .set(mergeRecordedSet(at, { archivedAt: at }))
          .where(eq(tasks.id, task.id))
          .run();
        const rounds: Array<{ roundReason: UsageRoundReason; reviewer?: boolean }> = [
          { roundReason: "claim" },
          { roundReason: "review", reviewer: true },
          ...(fixed ? [{ roundReason: "review" as const }] : []),
          ...(n % 2 === 0 ? [{ roundReason: "suggestions" as const }] : []),
        ];
        for (const [step, round] of rounds.entries()) {
          const agent = round.reviewer && n % 2 === 0 ? "codex" : "claude";
          const session = tx
            .insert(sessions)
            .values({
              projectId,
              command: agent,
              status: "killed",
              taskId: task.id,
              createdAt: new Date(start + step * 5 * MINUTE),
            })
            .returning()
            .get();
          // Every ninth task's transcript was never read: partial coverage.
          const read = n % 9 !== 0;
          const size = step === 0 ? 5 : 1;
          tx.insert(sessionUsage)
            .values({
              sessionId: session.id,
              taskId: task.id,
              role: round.reviewer ? "reviewer" : "worker",
              roundReason: round.roundReason,
              agent,
              inputTokens: read ? size * (4_000 + (n % 5) * 900) : 0,
              cacheCreationInputTokens: read ? size * 30_000 : 0,
              cacheReadInputTokens: read ? size * 420_000 : 0,
              outputTokens: read ? size * (7_000 + (n % 4) * 1_200) : 0,
              updatedAt: read ? at : null,
            })
            .run();
        }
      }
    }
  });
  return n;
}

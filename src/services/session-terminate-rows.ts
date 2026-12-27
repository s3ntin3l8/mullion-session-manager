// Best-effort terminate of session rows that are about to be deleted (issue
// #4432): deleting a project or a host takes the rows with it, so nothing can
// retry a stop afterwards.
import type { FastifyInstance } from "fastify";
import { resolveBackend } from "./session-backend.js";
import { resolveSessionHostId } from "./session-host.js";

/** Terminates running at once on one host: a remote channel's request slots are limited. */
const TERMINATES_PER_HOST = 3;
/** No further terminate is started on a host after this long, so a slow one
 * cannot hold the delete request open for as long as it has sessions. */
const HOST_BUDGET_MS = 90_000;

interface TerminateRow {
  id: number;
  projectId: number;
  hostId: string | null;
  status: string;
  stopPendingSince: Date | null;
}

/**
 * Terminates the rows that may still be running, each on its own host: the
 * `active` ones first, then the `killed` ones whose host never confirmed the
 * stop. Never rejects. Call it BEFORE the rows are deleted and before a host's
 * channel is closed.
 */
export async function terminateSessionRows(
  app: FastifyInstance,
  rows: TerminateRow[],
): Promise<void> {
  const running = [
    ...rows.filter((row) => row.status === "active"),
    ...rows.filter((row) => row.status === "killed" && row.stopPendingSince !== null),
  ];
  const byHost = new Map<string, number[]>();
  for (const row of running) {
    const hostId = resolveSessionHostId(app, row);
    const ids = byHost.get(hostId);
    if (ids) ids.push(row.id);
    else byHost.set(hostId, [row.id]);
  }

  await Promise.all(
    [...byHost].map(async ([hostId, ids]) => {
      const deadline = Date.now() + HOST_BUDGET_MS;
      const workers = Array.from({ length: TERMINATES_PER_HOST }, async () => {
        for (let id = ids.shift(); id !== undefined; id = ids.shift()) {
          if (Date.now() >= deadline) {
            app.log.warn(
              { hostId, sessionId: id },
              "delete: host too slow, session terminate not sent",
            );
            continue;
          }
          try {
            await resolveBackend(app, hostId).terminate(String(id));
          } catch (err) {
            app.log.warn(
              { hostId, sessionId: id, err },
              "delete: best-effort session terminate failed",
            );
          }
        }
      });
      await Promise.all(workers);
    }),
  );
}

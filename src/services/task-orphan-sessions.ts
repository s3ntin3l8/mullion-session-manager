import { isHostHeld } from "./host-holds.js";
import type { FastifyInstance } from "fastify";
import { and, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { projects, sessions, tasks } from "../db/schema.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { noteHostReachable } from "./host-warn-throttle.js";
import { resolveBackend, warnHostError } from "./session-backend.js";
import { killSession } from "./session-lifecycle.js";
import { runTaskStep } from "./task-slow-work.js";

// #2804 — a Task Master session (worker, review, rebase worker) is only ever ended
// by the paths that transition the task. A spawn path that replaces or unlinks a
// session without killing it, and every archive/merge path, leaves a live,
// promptable session behind. This sweep is the safety net for both, whatever path
// caused them. It also dismisses a replaced session that has already exited
// (#4402), which would otherwise stay listed for good.

/**
 * An unlinked session younger than this is left alone: its row is inserted `active`
 * before the spawn finishes (remote hosts included) and the task is only pointed at
 * it afterwards, so a spawn in flight reads as "linked to nothing". Same window as
 * the review-spawn claim (REVIEW_SPAWN_CLAIM_STALE_MS), the longest in-flight marker.
 */
export const TASK_ORPHAN_GRACE_MS = 10 * 60_000;

const MSG_REJECTED =
  "task orphan sweep: host rejected the liveness request (reachable but erroring), skipping its sessions";
const MSG_UNREACHABLE = "task orphan sweep: host unreachable, skipping its sessions";
const MSG_BUSY = "task orphan sweep: host busy (concurrency cap reached), retrying next tick";

type Reason = "unlinked" | "archived-task";
interface Candidate {
  sessionId: number;
  taskId: number;
  hostId: string;
  reason: Reason;
  exited: boolean;
}

let sweeping = false;

/**
 * Ends Task Master sessions that must no longer be running, and dismisses ended
 * ones that nothing uses:
 *  - `unlinked`: spawned by a task (`sessions.task_id`) but referenced by no task's
 *    `sessionId`/`reviewSessionId`, past TASK_ORPHAN_GRACE_MS. A human's session in a
 *    task worktree carries no `task_id` and is never touched. An `exited` one is
 *    marked `killed` too (nothing to terminate); a linked `exited` session stays,
 *    since its task may resume it.
 *  - `archived-task`: still linked, but the task is archived (merged or done and
 *    cleared, or a superseded copy archived while still in progress), so nothing can
 *    use the session any more. Same grace as above, so a spawn racing an archive is
 *    safe.
 *
 * A host that can't be reached is skipped (retried next tick), never treated as
 * "dead": `killSession` flips the row to `killed` even when the terminate failed,
 * which would leave an untracked process behind. Each candidate is re-read right
 * before its kill, so an unarchive or a relink that lands during the host round
 * trip keeps its session. Each kill runs as a task step (#4335), so a slow one is
 * left to finish in the background. Returns the number of sessions ended by the
 * time it returns. Never throws; one overlapping call is dropped.
 */
export async function sweepTaskSessions(app: FastifyInstance, now = Date.now()): Promise<number> {
  if (sweeping) return 0;
  sweeping = true;
  try {
    const candidates = findCandidates(app, now);
    if (candidates.length === 0) return 0;

    const byHost = new Map<string, Candidate[]>();
    for (const c of candidates) {
      const group = byHost.get(c.hostId) ?? [];
      group.push(c);
      byHost.set(c.hostId, group);
    }

    let ended = 0;
    await Promise.all(
      [...byHost.entries()].map(async ([hostId, group]) => {
        if (isHostHeld(hostId)) return; // Issue #4351 — after the release
        try {
          // A reachability probe, not a liveness gate: the result is discarded on
          // purpose. A session the host reports `dead` is still ended here, which
          // leaves it `killed` (hidden from the sidebar) instead of `exited`
          // (still listed, and no task links it to hide it).
          await resolveBackend(app, hostId).liveness(group.map((c) => String(c.sessionId)));
        } catch (err) {
          warnHostError(app.log, { hostId }, err, MSG_REJECTED, MSG_UNREACHABLE, MSG_BUSY, hostId);
          return;
        }
        noteHostReachable(app.log, hostId, MSG_UNREACHABLE, MSG_BUSY, MSG_REJECTED);
        for (const c of group) {
          await runTaskStep(app, c.taskId, "orphanSessions", async () => {
            // The candidate list predates the host round trip: an unarchive or a relink
            // may have landed since, so confirm this one is still due before killing.
            const [due] = findCandidates(app, Date.now(), c.sessionId);
            if (due === undefined) return;
            const fields = { sessionId: c.sessionId, taskId: c.taskId, hostId, reason: due.reason };
            if (due.exited) {
              app.log.info(fields, "task orphan sweep: dismissing an ended task session");
            } else {
              app.log.warn(
                fields,
                "task orphan sweep: ending a task session that should no longer be running",
              );
            }
            try {
              // null: the row is gone, nothing was ended.
              if ((await killSession(app, c.sessionId, "detach")) !== null) ended += 1;
            } catch (err) {
              app.log.warn(
                { err, sessionId: c.sessionId, taskId: c.taskId },
                "task orphan sweep: killSession threw, retrying next tick",
              );
            }
          });
        }
      }),
    );
    return ended;
  } catch (err) {
    app.log.warn({ err }, "task orphan sweep failed");
    return 0;
  } finally {
    sweeping = false;
  }
}

function findCandidates(app: FastifyInstance, now: number, onlySessionId?: number): Candidate[] {
  const host = sql<string | null>`coalesce(${sessions.hostId}, ${projects.hostId})`;
  const byId = new Map<number, Candidate>();
  const cutoff = new Date(now - TASK_ORPHAN_GRACE_MS);
  const only = onlySessionId === undefined ? undefined : eq(sessions.id, onlySessionId);

  const unlinked = app.db
    .select({ id: sessions.id, taskId: sessions.taskId, hostId: host, status: sessions.status })
    .from(sessions)
    .leftJoin(projects, eq(sessions.projectId, projects.id))
    .where(
      and(
        inArray(sessions.status, ["active", "exited"]),
        eq(sessions.kind, "terminal"),
        isNotNull(sessions.taskId),
        lt(sessions.createdAt, cutoff),
        sql`${sessions.id} NOT IN (SELECT ${tasks.sessionId} FROM ${tasks} WHERE ${tasks.sessionId} IS NOT NULL)`,
        sql`${sessions.id} NOT IN (SELECT ${tasks.reviewSessionId} FROM ${tasks} WHERE ${tasks.reviewSessionId} IS NOT NULL)`,
        only,
      ),
    )
    .all();
  for (const row of unlinked) {
    byId.set(row.id, {
      sessionId: row.id,
      // Not null: the query filters on it.
      taskId: row.taskId!,
      hostId: row.hostId ?? LOCAL_HOST_ID,
      reason: "unlinked",
      exited: row.status === "exited",
    });
  }

  // One join, not a scan of every archived task: archived tasks only accumulate.
  const archived = app.db
    .select({ id: sessions.id, taskId: tasks.id, hostId: host })
    .from(sessions)
    .innerJoin(tasks, or(eq(tasks.sessionId, sessions.id), eq(tasks.reviewSessionId, sessions.id)))
    .leftJoin(projects, eq(sessions.projectId, projects.id))
    .where(
      and(
        isNotNull(tasks.archivedAt),
        eq(sessions.status, "active"),
        lt(sessions.createdAt, cutoff),
        only,
      ),
    )
    .all();
  for (const row of archived) {
    if (byId.has(row.id)) continue;
    byId.set(row.id, {
      sessionId: row.id,
      taskId: row.taskId,
      hostId: row.hostId ?? LOCAL_HOST_ID,
      reason: "archived-task",
      exited: false,
    });
  }
  return [...byId.values()];
}

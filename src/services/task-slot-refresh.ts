// #4629 — keeps the "who is working" flags the slot count reads
// (task-slot-usage.ts) in step with the live sessions of every feature build.
// The count has to be synchronous, inside a reservation transaction, so the
// live reading happens here, ahead of it.
import { and, eq, isNotNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { sessions, taskParts, tasks } from "../db/schema.js";
import type { SessionInfo } from "./pty-manager.js";
import { resolveBackend } from "./session-backend.js";
import { resolveSessionHostId } from "./session-host.js";
import { defaultDeriveStatusInfo, deriveSessionStatus } from "./session-status.js";
import { getStoredSettings } from "./settings.js";
import { broadcastTaskEvent } from "./task-events.js";
import { isChildWorking } from "./task-feature-turn.js";

/** A session this new may not be running yet: it was counted when it started. */
const STARTING_MS = 60_000;

type SessionRow = typeof sessions.$inferSelect;

interface Watched {
  session: SessionRow;
  taskId: number;
  projectId: number;
  /** Set for a part's child; null for the orchestrator. */
  partId: number | null;
  stored: boolean;
}

function watchedSessions(app: FastifyInstance): Watched[] {
  const orchestrators = app.db
    .select({ task: tasks, session: sessions })
    .from(tasks)
    .innerJoin(sessions, eq(tasks.sessionId, sessions.id))
    .where(and(eq(tasks.featureMode, true), eq(tasks.status, "in_progress")))
    .all()
    .map(({ task, session }) => ({
      session,
      taskId: task.id,
      projectId: task.projectId,
      partId: null,
      stored: !task.featureWorkerIdle,
    }));
  const children = app.db
    .select({ part: taskParts, task: tasks, session: sessions })
    .from(taskParts)
    .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
    .innerJoin(sessions, eq(taskParts.sessionId, sessions.id))
    .where(
      and(eq(tasks.featureMode, true), eq(sessions.status, "active"), isNotNull(taskParts.branch)),
    )
    .all()
    .map(({ part, task, session }) => ({
      session,
      taskId: task.id,
      projectId: task.projectId,
      partId: part.id,
      stored: part.childWorking,
    }));
  return [...orchestrators, ...children];
}

/** Whether this session is in a turn, or null when that cannot be told. */
async function readWorking(
  app: FastifyInstance,
  hostId: string,
  rows: Watched[],
): Promise<(boolean | null)[]> {
  const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  const backend = resolveBackend(app, hostId);
  const ids = rows.map((r) => String(r.session.id));
  const live: Record<string, SessionInfo | null> = await backend.liveStatus(ids, idleThresholdMs);
  const untracked = ids.filter((id) => !live[id]);
  // Not tracked is also what a live session looks like right after a restart.
  const liveness = untracked.length > 0 ? await backend.liveness(untracked) : {};
  const now = Date.now();
  return rows.map((row) => {
    const info = live[String(row.session.id)];
    if (Math.abs(now - row.session.createdAt.getTime()) < STARTING_MS && !info) return true;
    if (!info) return liveness[String(row.session.id)] === "alive" ? null : false;
    if (info.alive === false) return false;
    const { status } = deriveSessionStatus({
      dbStatus: row.session.status,
      info: defaultDeriveStatusInfo(info),
    });
    return isChildWorking(info, status, now);
  });
}

function store(app: FastifyInstance, row: Watched, working: boolean): void {
  if (row.partId === null) {
    app.db
      .update(tasks)
      .set({ featureWorkerIdle: !working })
      .where(and(eq(tasks.id, row.taskId), eq(tasks.sessionId, row.session.id)))
      .run();
  } else {
    app.db
      .update(taskParts)
      .set({ childWorking: working })
      .where(and(eq(taskParts.id, row.partId), eq(taskParts.sessionId, row.session.id)))
      .run();
  }
  broadcastTaskEvent({
    taskId: row.taskId,
    projectId: row.projectId,
    kind: "dispatch",
    ts: Date.now(),
  });
}

/**
 * Reads every feature build's orchestrator and part children. A child on a host
 * that does not answer holds no slot; an orchestrator there keeps what it had,
 * like any running task.
 */
export async function refreshFeatureSlots(app: FastifyInstance): Promise<void> {
  const byHost = new Map<string, Watched[]>();
  for (const row of watchedSessions(app)) {
    const hostId = resolveSessionHostId(app, row.session);
    byHost.set(hostId, [...(byHost.get(hostId) ?? []), row]);
  }
  await Promise.all(
    [...byHost].map(async ([hostId, rows]) => {
      let readings: (boolean | null)[];
      try {
        readings = await readWorking(app, hostId, rows);
      } catch (err) {
        app.log.warn({ hostId, err }, "feature slots: the host did not answer");
        readings = rows.map((r) => (r.partId === null ? null : false));
      }
      rows.forEach((row, i) => {
        const working = readings[i];
        if (working !== null && working !== row.stored) store(app, row, working!);
      });
    }),
  );
}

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

/** One session's live state, and whether it is working by isChildWorking(). */
interface Turn {
  info: SessionInfo | null | undefined;
  working: boolean;
}

/**
 * Asks each host about its sessions, one promise for each host. `turns` follows
 * `items`, and is null when the host did not answer.
 */
export function readTurnsByHost<T>(
  app: FastifyInstance,
  items: T[],
  sessionOf: (item: T) => SessionRow,
  { waitForJobs = false } = {},
): Promise<{ hostId: string; items: T[]; turns: Turn[] | null }>[] {
  const byHost = new Map<string, T[]>();
  for (const item of items) {
    const hostId = resolveSessionHostId(app, sessionOf(item));
    byHost.set(hostId, [...(byHost.get(hostId) ?? []), item]);
  }
  const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  return [...byHost].map(async ([hostId, own]) => {
    const rows = own.map(sessionOf);
    let live: Record<string, SessionInfo | null>;
    try {
      live = await resolveBackend(app, hostId).liveStatus(
        rows.map((r) => String(r.id)),
        idleThresholdMs,
      );
    } catch (err) {
      app.log.warn({ hostId, err }, "feature build: a session's host did not answer");
      return { hostId, items: own, turns: null };
    }
    const turns = rows.map((row) => {
      const info = live[String(row.id)];
      const { status } = deriveSessionStatus({
        dbStatus: row.status,
        info: defaultDeriveStatusInfo(info ?? null),
      });
      return { info, working: isChildWorking(info, status, Date.now(), { waitForJobs }) };
    });
    return { hostId, items: own, turns };
  });
}

/** Whether each session holds a slot, or null when that cannot be told. */
async function slotReadings(
  app: FastifyInstance,
  hostId: string,
  rows: Watched[],
  turns: Turn[],
): Promise<(boolean | null)[]> {
  const untracked = rows.flatMap((row, i) => (turns[i]!.info ? [] : [String(row.session.id)]));
  // Not tracked is also what a live session looks like right after a restart.
  const liveness =
    untracked.length > 0 ? await resolveBackend(app, hostId).liveness(untracked) : {};
  return rows.map((row, i) => {
    const { info, working } = turns[i]!;
    if (info) return info.alive !== false && working;
    if (Math.abs(Date.now() - row.session.createdAt.getTime()) < STARTING_MS) return true;
    return liveness[String(row.session.id)] === "alive" ? null : false;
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
  const hosts = readTurnsByHost(app, watchedSessions(app), (row) => row.session);
  await Promise.all(
    hosts.map(async (host) => {
      const { hostId, items: rows, turns } = await host;
      let readings: (boolean | null)[] | undefined;
      try {
        if (turns) readings = await slotReadings(app, hostId, rows, turns);
      } catch (err) {
        app.log.warn({ hostId, err }, "feature slots: the host did not answer");
      }
      readings ??= rows.map((r) => (r.partId === null ? null : false));
      rows.forEach((row, i) => {
        const working = readings[i];
        if (working !== null && working !== row.stored) store(app, row, working!);
      });
    }),
  );
}

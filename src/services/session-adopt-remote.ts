import type { FastifyInstance } from "fastify";
import { inArray } from "drizzle-orm";
import { tasks, type projects, type sessions } from "../db/schema.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { attachParamsFromRow, healUntrackedLocalSession } from "./session-adopt.js";
import { TASK_SESSION_STATUSES } from "./task-replay-since.js";
import type { SessionBackend } from "./session-backend.js";
import type { SessionInfo } from "./pty-manager.js";

// #3175 — the remote counterpart of `healUntrackedLocalSession`. A remote
// agent that restarted mid-turn re-registers the session's hook token but its
// PtyManager does not track the session, so `liveStatus` answers `null` and
// the reconciler would fail a finished worker at the budget. The primary
// polls and heals through the agent's existing RPCs (docs/architecture.md,
// "Healing an untracked remote session"): `liveness` first, then a
// reattach-only `POST /internal/sessions`, then a fresh `liveStatus`.

/** One reattach attempt per session per this long. Three 30 s ticks. */
export const REMOTE_HEAL_BACKOFF_MS = 90_000;
/** Upper bound on remembered sessions; the oldest is dropped past it. */
const BACKOFF_CAP = 512;

interface Attempt {
  until: number;
  /** What the tick that made the attempt decided: reused while backing off. */
  skip: boolean;
}

const attempts = new WeakMap<FastifyInstance, Map<string, Attempt>>();

function attemptsFor(app: FastifyInstance): Map<string, Attempt> {
  let map = attempts.get(app);
  if (!map) {
    map = new Map();
    attempts.set(app, map);
  }
  return map;
}

function remember(app: FastifyInstance, sessionId: string, attempt: Attempt): void {
  const map = attemptsFor(app);
  map.delete(sessionId);
  if (map.size >= BACKOFF_CAP) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(sessionId, attempt);
}

/**
 * Drops the backoff of every session no task uses any more, so the map is
 * bounded by the tasks in flight and an ended task starts clean if its
 * session id were ever seen again. Runs every tick, whatever the work.
 */
export function pruneRemoteHealBackoff(app: FastifyInstance): void {
  const map = attempts.get(app);
  if (!map || map.size === 0) return;
  const rows = app.db
    .select({ sessionId: tasks.sessionId, reviewSessionId: tasks.reviewSessionId })
    .from(tasks)
    .where(inArray(tasks.status, [...TASK_SESSION_STATUSES]))
    .all();
  const active = new Set<string>();
  for (const row of rows) {
    if (row.sessionId !== null) active.add(String(row.sessionId));
    if (row.reviewSessionId !== null) active.add(String(row.reviewSessionId));
  }
  for (const id of map.keys()) if (!active.has(id)) map.delete(id);
}

/**
 * Re-tracks an untracked remote task session whose process survived.
 *
 * Returns true when this tick should skip the task: the agent could not be
 * reached or could not say, or it was reattached but has not shown the session
 * yet. A dead master returns false (today's idle/budget path runs; nothing is
 * ever launched). Unverifiable or refused answers fall through once
 * `pastDeadline`, so a host that never answers cannot hold a slot past the
 * budget. A session the reattach brought back reaches the reconciler as an
 * ordinary tracked one: a worker still mid-turn reads as working and is left
 * alone, a finished one as finished.
 *
 * `replayStopSince` is the claim (or review start) time; the agent replays a
 * codex turn end it dropped, at or after it.
 */
export async function healUntrackedRemoteSession(
  app: FastifyInstance,
  hostId: string,
  row: typeof sessions.$inferSelect,
  project: typeof projects.$inferSelect,
  liveMap: Record<string, SessionInfo | null>,
  idleThresholdMs: number,
  backend: SessionBackend,
  opts: { pastDeadline?: boolean; replayStopSince?: number | null } = {},
): Promise<boolean> {
  const sessionId = String(row.id);
  if (hostId === LOCAL_HOST_ID || liveMap[sessionId] !== null) return false;
  if (!backend.reattachSurviving) return false;

  const prior = attemptsFor(app).get(sessionId);
  if (prior && Date.now() < prior.until) return prior.skip;
  const settle = (skip: boolean): boolean => {
    remember(app, sessionId, { until: Date.now() + REMOTE_HEAL_BACKOFF_MS, skip });
    return skip;
  };
  const unsure = opts.pastDeadline !== true;

  try {
    const alive = (await backend.liveness([sessionId]))[sessionId];
    if (alive === "dead") return false;
    if (alive !== "alive") return settle(unsure);

    const outcome = await backend.reattachSurviving({
      ...attachParamsFromRow(app, row, project, { cols: 80, rows: 24 }),
      ...(opts.replayStopSince != null ? { replayStopSince: opts.replayStopSince } : {}),
    });
    if (outcome === "not-running") return settle(false);
    if (outcome === "refused") return settle(unsure);

    // Not the cached read: it can still say `null` from before the reattach.
    const again = await backend.liveStatus([sessionId], idleThresholdMs, undefined, {
      fresh: true,
    });
    const info = again[sessionId];
    if (info === undefined || info === null) return settle(unsure);
    liveMap[sessionId] = info;
    attemptsFor(app).delete(sessionId);
    return false;
  } catch (err) {
    // Unreachable, an unknown outcome, a 5xx: the agent being down must not
    // by itself fail the task. Back off so a flapping agent is not hammered.
    app.log.warn({ err, sessionId, hostId }, "task reconcile: remote session heal failed");
    return settle(true);
  }
}

/**
 * The reconciler's one call for an untracked task session: the local heal
 * (#2929) or the remote one (#3175), whichever the session's host needs.
 * True means skip the task this tick.
 */
export async function healUntrackedTaskSession(
  app: FastifyInstance,
  heal: {
    hostId: string;
    session: typeof sessions.$inferSelect;
    project: typeof projects.$inferSelect;
    liveMap: Record<string, SessionInfo | null>;
    idleThresholdMs: number;
    backend: SessionBackend;
    pastDeadline: boolean;
    /** The claim (or review start): a dropped turn end is only replayed after it. */
    since: Date | null;
  },
): Promise<boolean> {
  const { hostId, session, project, liveMap, idleThresholdMs, backend, pastDeadline } = heal;
  return (
    (await healUntrackedLocalSession(
      app,
      hostId,
      String(session.id),
      liveMap,
      idleThresholdMs,
      backend,
      { pastDeadline },
    )) ||
    (await healUntrackedRemoteSession(
      app,
      hostId,
      session,
      project,
      liveMap,
      idleThresholdMs,
      backend,
      {
        pastDeadline,
        replayStopSince: heal.since?.getTime() ?? null,
      },
    ))
  );
}

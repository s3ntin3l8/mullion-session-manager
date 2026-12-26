// A killed session whose host has not confirmed the stop (issue #4487).
// killSession marks the row (`stop_pending_since`) in the same write that sets
// "killed"; this pass, run from the reconcile tick, asks the session's own host
// and stops it again until the host confirms. There is no give-up.
import type { FastifyInstance } from "fastify";
import { and, eq, gte, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { projects, sessions } from "../db/schema.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { isHostHeld } from "./host-holds.js";
import { resolveBackend, warnHostError } from "./session-backend.js";
import type { SessionLiveness } from "./session-process.js";
import { createRetryBackoff, type RetryBackoff } from "./task-retry-backoff.js";

const RETRY_POLICY = { ttlMs: 60_000, maxTtlMs: 30 * 60_000, maxEntries: 10_000 };
/** Terminates running at once on one host. */
const TERMINATES_PER_HOST = 3;
/** Ids per liveness request in the one-time search. */
const SEARCH_BATCH = 100;
/** How far back the one-time search looks for rows killed without a marker. */
const SEARCH_WINDOW_MS = 14 * 24 * 60 * 60_000;
/** An owed stop older than this is reported in Settings → Hosts. */
const REPORT_AFTER_MS = 10 * 60_000;

const MSG_REJECTED = "owed session stop: host rejected the liveness request, retrying later";
const MSG_UNREACHABLE = "owed session stop: host unreachable, retrying later";
const MSG_BUSY = "owed session stop: host busy, retrying later";

// In memory, per app: a restart loses only the pacing and what was last seen,
// both of which the first pass rebuilds. What is owed lives on the row.
interface State {
  /** Sessions with a terminate in flight. */
  stopping: Set<number>;
  /** Sessions whose host last answered "alive". */
  seenAlive: Set<number>;
  retries: RetryBackoff<number>;
  searches: RetryBackoff<string>;
  searchedHosts: Set<string>;
  /** Rows the search already heard "dead" for, so a retry does not ask again. */
  searchedDead: Set<number>;
  busyHosts: Set<string>;
}

// Keyed by the server: every encapsulated plugin scope has its own instance.
const states = new WeakMap<FastifyInstance["server"], State>();

function stateOf(app: FastifyInstance): State {
  let state = states.get(app.server);
  if (!state) {
    state = {
      stopping: new Set(),
      seenAlive: new Set(),
      retries: createRetryBackoff(RETRY_POLICY),
      searches: createRetryBackoff(RETRY_POLICY),
      searchedHosts: new Set(),
      searchedDead: new Set(),
      busyHosts: new Set(),
    };
    states.set(app.server, state);
  }
  return state;
}

/** Keeps the pass off a session while its caller is terminating it. */
export async function whileStopping<T>(
  app: FastifyInstance,
  sessionId: number,
  stop: () => Promise<T>,
): Promise<T> {
  const { stopping } = stateOf(app);
  stopping.add(sessionId);
  try {
    return await stop();
  } finally {
    stopping.delete(sessionId);
  }
}

/** The host confirmed the session is stopped. */
export function clearStopOwed(app: FastifyInstance, sessionId: number): void {
  app.db.update(sessions).set({ stopPendingSince: null }).where(eq(sessions.id, sessionId)).run();
  const state = stateOf(app);
  state.seenAlive.delete(sessionId);
  state.retries.clear(sessionId);
}

// The SESSION's host, never just its project's (same rule as the reconciler).
const sessionHost = sql<string | null>`coalesce(${sessions.hostId}, ${projects.hostId})`;

function killedRows(app: FastifyInstance, ...where: Parameters<typeof and>) {
  return app.db
    .select({ id: sessions.id, hostId: sessionHost })
    .from(sessions)
    .leftJoin(projects, eq(sessions.projectId, projects.id))
    .where(and(eq(sessions.status, "killed"), ...where))
    .all()
    .map((row) => ({ id: row.id, hostId: row.hostId ?? LOCAL_HOST_ID }));
}

function idsByHost(rows: { id: number; hostId: string }[]): Map<string, number[]> {
  const byHost = new Map<string, number[]>();
  for (const { id, hostId } of rows) {
    const ids = byHost.get(hostId);
    if (ids) ids.push(id);
    else byHost.set(hostId, [id]);
  }
  return byHost;
}

/** Null when the host did not answer. */
async function askLiveness(
  app: FastifyInstance,
  hostId: string,
  ids: number[],
): Promise<Record<string, SessionLiveness> | null> {
  try {
    return await resolveBackend(app, hostId).liveness(ids.map(String));
  } catch (err) {
    warnHostError(app.log, { hostId }, err, MSG_REJECTED, MSG_UNREACHABLE, MSG_BUSY, hostId);
    return null;
  }
}

/**
 * Rows killed before the marker existed have none: once per host, ask about its
 * recently killed rows and mark the ones still running. False when the host did
 * not answer.
 */
async function searchLeftovers(
  app: FastifyInstance,
  hostId: string,
  ids: number[],
): Promise<boolean> {
  const state = stateOf(app);
  const now = Date.now();
  if (!state.searches.shouldAttempt(hostId, now)) return true;
  state.searches.record(hostId, now);
  let complete = true;
  // One batch at a time, so the search holds a single request slot.
  for (let at = 0; at < ids.length; at += SEARCH_BATCH) {
    const batch = ids.slice(at, at + SEARCH_BATCH);
    const liveness = await askLiveness(app, hostId, batch);
    if (!liveness) return false;
    for (const id of batch) {
      const answer = liveness[String(id)];
      if (answer === "alive") {
        app.db
          .update(sessions)
          .set({ stopPendingSince: new Date() })
          .where(
            and(
              eq(sessions.id, id),
              eq(sessions.status, "killed"),
              isNull(sessions.stopPendingSince),
            ),
          )
          .run();
        state.seenAlive.add(id);
        app.log.warn({ hostId, sessionId: id }, "a killed session is still running on its host");
      } else if (answer === "dead") {
        state.searchedDead.add(id);
      } else {
        complete = false;
      }
    }
  }
  if (complete) state.searchedHosts.add(hostId);
  return true;
}

async function stopAgain(app: FastifyInstance, hostId: string, sessionId: number): Promise<void> {
  const state = stateOf(app);
  if (state.stopping.has(sessionId)) return;
  // Re-read right before the call: only a row that is killed and still owed.
  const owed = app.db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.status, "killed"),
        isNotNull(sessions.stopPendingSince),
      ),
    )
    .get();
  if (!owed) return;
  try {
    await whileStopping(app, sessionId, () =>
      resolveBackend(app, hostId).terminate(String(sessionId)),
    );
    clearStopOwed(app, sessionId);
    app.log.info({ hostId, sessionId }, "owed session stop delivered");
  } catch (err) {
    app.log.warn({ hostId, sessionId, err }, "owed session stop failed, retrying later");
  }
}

async function retryHost(app: FastifyInstance, hostId: string, ids: number[]): Promise<void> {
  const state = stateOf(app);
  const now = Date.now();
  const due = ids.filter((id) => !state.stopping.has(id) && state.retries.shouldAttempt(id, now));
  if (due.length === 0) return;
  for (const id of due) state.retries.record(id, now);
  const liveness = await askLiveness(app, hostId, due);
  if (!liveness) return;
  const alive: number[] = [];
  for (const id of due) {
    const answer = liveness[String(id)];
    if (answer === "dead") {
      clearStopOwed(app, id);
    } else if (answer === "alive") {
      state.seenAlive.add(id);
      alive.push(id);
    }
  }
  const workers = Array.from({ length: TERMINATES_PER_HOST }, async () => {
    for (let id = alive.shift(); id !== undefined; id = alive.shift()) {
      await stopAgain(app, hostId, id);
    }
  });
  await Promise.all(workers);
}

/**
 * One pass over every host with a stop owed (or not yet searched). A host an
 * earlier pass is still working on is skipped, so a slow one delays no other.
 */
export async function retryOwedStops(app: FastifyInstance): Promise<void> {
  const state = stateOf(app);
  const since = new Date(Date.now() - SEARCH_WINDOW_MS);
  const unmarked = idsByHost(
    killedRows(
      app,
      isNull(sessions.stopPendingSince),
      // There is no killed-at column: recently created or recently attached.
      or(gte(sessions.createdAt, since), gte(sessions.lastAttachedAt, since)),
    ).filter((row) => !state.searchedHosts.has(row.hostId) && !state.searchedDead.has(row.id)),
  );
  const marked = idsByHost(killedRows(app, isNotNull(sessions.stopPendingSince)));

  await Promise.all(
    [...new Set([...unmarked.keys(), ...marked.keys()])].map(async (hostId) => {
      if (state.busyHosts.has(hostId) || isHostHeld(hostId)) return;
      state.busyHosts.add(hostId);
      try {
        const leftovers = unmarked.get(hostId);
        if (leftovers && !(await searchLeftovers(app, hostId, leftovers))) return;
        // Re-queried: the search may just have marked some.
        const owed = idsByHost(killedRows(app, isNotNull(sessions.stopPendingSince)));
        await retryHost(app, hostId, owed.get(hostId) ?? []);
      } catch (err) {
        app.log.warn({ hostId, err }, "owed session stop: pass failed for this host");
      } finally {
        state.busyHosts.delete(hostId);
      }
    }),
  );
}

/** Per host, the killed sessions seen still running after 10 minutes of owed stops. */
export function countStillRunningByHost(app: FastifyInstance): Map<string, number> {
  const { seenAlive } = stateOf(app);
  const counts = new Map<string, number>();
  if (seenAlive.size === 0) return counts;
  const overdue = killedRows(
    app,
    lte(sessions.stopPendingSince, new Date(Date.now() - REPORT_AFTER_MS)),
  );
  for (const { id, hostId } of overdue) {
    if (seenAlive.has(id)) counts.set(hostId, (counts.get(hostId) ?? 0) + 1);
  }
  return counts;
}

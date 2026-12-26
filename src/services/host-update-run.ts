// Issue #4351 — the safe update of an agent host: hold it, wait for the
// changing steps running there, update, check that every session survived,
// release. One run per host, kept in memory only, so a restart of the primary
// ends every run and its hold.
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { setTimeout as delay } from "node:timers/promises";
import { projects, sessions } from "../db/schema.js";
import type { HostUpdateRun, HostUpdateRunSession } from "../shared/api-types/hosts.js";
import { refreshHostProtocolSoon } from "./host-agents.js";
import { holdHost, releaseHost, runningHostSteps, runThroughHostHold } from "./host-holds.js";
import { getRemoteHostClient, HostRequestError } from "./remote-host-client.js";
import { hostRequestReason, isOutcomeUnknown } from "./remote-host-errors.js";
import { resolveBackend } from "./session-backend.js";
import { IN_FLIGHT_PHASES, type ApplyUpdateBody, type UpdateStatus } from "./update-apply.js";

/** Mutable so tests can shorten them. */
export const hostUpdateTimings = {
  /** How long running steps get to finish before nothing is updated. */
  stepWaitMs: 2 * 60_000,
  stepPollMs: 500,
  /** How long the agent gets to come back on the new version, counted from the
   * apply request or from the last time it reported a running update. */
  restartMs: 10 * 60_000,
  /** The most a run waits for the new version, however long the agent reports a
   * running update: a crashed updater leaves its status in flight. */
  updateMaxMs: 60 * 60_000,
  restartPollMs: 3_000,
  /** How long an unknown liveness is asked again. */
  livenessMs: 2 * 60_000,
  livenessPollMs: 3_000,
};

interface Run {
  state: HostUpdateRun;
  abort: AbortController;
  done: Promise<void>;
}

const runs = new WeakMap<FastifyInstance["db"], Map<string, Run>>();

function runsOf(app: FastifyInstance): Map<string, Run> {
  let map = runs.get(app.db);
  if (!map) runs.set(app.db, (map = new Map()));
  return map;
}

const isFinished = (state: HostUpdateRun) => state.phase === "done" || state.phase === "failed";

export function getHostUpdateRun(app: FastifyInstance, hostId: string): HostUpdateRun | null {
  const run = runsOf(app).get(hostId);
  if (!run) return null;
  return run.state.phase === "waiting"
    ? { ...run.state, waitingFor: runningHostSteps(hostId) }
    : { ...run.state };
}

export function isHostUpdateRunning(app: FastifyInstance, hostId: string): boolean {
  const run = runsOf(app).get(hostId);
  return run !== undefined && !isFinished(run.state);
}

/** What the agent last said while a run's update was under way, by run state. */
const agentStatuses = new WeakMap<HostUpdateRun, UpdateStatus>();

/** Null unless the run is updating and the agent has reported a running update.
 * Kept while it restarts and cannot be asked, so the row does not lose its step;
 * a later phase has no step, so the last one must not be shown under it. */
export function getHostUpdateAgentStatus(
  app: FastifyInstance,
  hostId: string,
): UpdateStatus | null {
  const run = runsOf(app).get(hostId);
  return (run?.state.phase === "updating" && agentStatuses.get(run.state)) || null;
}

/** Forgets a finished run's result. False while one is still running. */
export function dismissHostUpdateRun(app: FastifyInstance, hostId: string): boolean {
  if (isHostUpdateRunning(app, hostId)) return false;
  runsOf(app).delete(hostId);
  return true;
}

/** The primary is closing: every run stops and releases its hold. */
export async function abortHostUpdateRuns(app: FastifyInstance): Promise<void> {
  const active = [...runsOf(app).values()];
  for (const run of active) run.abort.abort();
  await Promise.all(active.map((run) => run.done));
}

/** Holds the host and starts the update in the background. Null when a run is
 * already under way for this host. */
export function startHostUpdateRun(
  app: FastifyInstance,
  opts: { hostId: string; hostName: string; release: ApplyUpdateBody; force: boolean },
): HostUpdateRun | null {
  const { hostId } = opts;
  if (isHostUpdateRunning(app, hostId)) return null;
  const state: HostUpdateRun = {
    phase: "waiting",
    version: opts.release.version,
    waitingFor: [],
    blocked: false,
    error: null,
    sessionCount: null,
    lost: [],
    unchecked: [],
  };
  const abort = new AbortController();
  // Held before this returns: nothing new starts between the request and the run.
  holdHost(hostId, opts.hostName);
  const done = perform(app, state, opts, abort.signal)
    .catch((err: unknown) => {
      state.phase = "failed";
      state.error = abort.signal.aborted
        ? "the server is shutting down"
        : err instanceof Error
          ? err.message
          : String(err);
      app.log.warn({ hostId, err }, "host update failed");
    })
    .finally(() => releaseHost(hostId));
  runsOf(app).set(hostId, { state, abort, done });
  return getHostUpdateRun(app, hostId);
}

async function perform(
  app: FastifyInstance,
  state: HostUpdateRun,
  opts: { hostId: string; release: ApplyUpdateBody; force: boolean },
  signal: AbortSignal,
): Promise<void> {
  const { hostId, release } = opts;
  const pause = (ms: number) => delay(ms, undefined, { signal });

  if (opts.force) {
    const steps = runningHostSteps(hostId);
    if (steps.length > 0) {
      app.log.warn({ hostId, steps }, "force-updating a host with running steps");
    }
  } else {
    const deadline = Date.now() + hostUpdateTimings.stepWaitMs;
    while (runningHostSteps(hostId).length > 0) {
      if (Date.now() >= deadline) {
        state.waitingFor = runningHostSteps(hostId);
        state.blocked = true;
        state.phase = "failed";
        state.error = "Steps were still running on the host, so nothing was updated";
        app.log.warn({ hostId, steps: state.waitingFor }, "host update not started");
        return;
      }
      await pause(hostUpdateTimings.stepPollMs);
    }
  }

  state.phase = "updating";
  const before = await aliveSessions(app, hostId);
  state.sessionCount = before.sessions.length;
  const client = getRemoteHostClient(app, hostId);
  // An earlier failure may still be on the agent's status file.
  const earlierStatusAt = (await client.config.updateStatus().catch(() => null))?.updatedAt;
  const limit = Date.now() + hostUpdateTimings.updateMaxMs;
  let deadline = Date.now() + hostUpdateTimings.restartMs;
  try {
    await runThroughHostHold(hostId, () => client.config.applyUpdate(release));
  } catch (err) {
    if (err instanceof HostRequestError) throw new Error(hostRequestReason(err), { cause: err });
    // Delivered or not is unknown: the update may be installing, so wait.
    if (!isOutcomeUnknown(err)) throw err;
    app.log.warn({ hostId, err }, "host update: the apply request's outcome is unknown");
  }
  // The agent restarts onto a new build: what it advertised is now stale.
  refreshHostProtocolSoon(app, hostId);

  for (;;) {
    if (Date.now() >= deadline) {
      throw new Error("The agent did not come back on the new version within the time limit");
    }
    await pause(hostUpdateTimings.restartPollMs);
    const version = await client.config.read().then(
      (config) => config.version,
      () => null,
    );
    if (version === release.version) break;
    const status = await client.config.updateStatus().catch(() => null);
    if (status?.phase === "failed" && status.updatedAt !== earlierStatusAt) {
      throw new Error(status.error ?? "The agent reported that its update failed");
    }
    // Not what an earlier run left in the file.
    if (status && IN_FLIGHT_PHASES.has(status.phase) && status.updatedAt !== earlierStatusAt) {
      agentStatuses.set(state, status);
      // self-update.sh's own limits add up to more than `restartMs` (#4569).
      deadline = Math.min(Date.now() + hostUpdateTimings.restartMs, limit);
    }
  }
  refreshHostProtocolSoon(app, hostId);

  state.phase = "checking";
  await checkSessions(app, state, hostId, before, pause);
  state.phase = "done";
}

async function livenessOf(app: FastifyInstance, hostId: string, ids: number[]) {
  return resolveBackend(app, hostId).liveness(ids.map(String));
}

interface Before {
  sessions: HostUpdateRunSession[];
  /** Liveness unknown already: these can be found alive, never "lost". */
  unsure: Set<number>;
}

/** The sessions, task and interactive, that may be running on the host now. */
async function aliveSessions(app: FastifyInstance, hostId: string): Promise<Before> {
  const rows = app.db
    .select({ id: sessions.id, name: sessions.name })
    .from(sessions)
    .leftJoin(projects, eq(sessions.projectId, projects.id))
    .where(
      and(
        eq(sessions.status, "active"),
        sql`coalesce(${sessions.hostId}, ${projects.hostId}) = ${hostId}`,
      ),
    )
    .all();
  if (rows.length === 0) return { sessions: [], unsure: new Set() };
  const liveness = await livenessOf(
    app,
    hostId,
    rows.map((r) => r.id),
  );
  const maybe = rows.filter((r) => liveness[String(r.id)] !== "dead");
  return {
    sessions: maybe.map((r) => ({ id: r.id, name: r.name || `session ${r.id}` })),
    unsure: new Set(maybe.filter((r) => liveness[String(r.id)] !== "alive").map((r) => r.id)),
  };
}

async function checkSessions(
  app: FastifyInstance,
  state: HostUpdateRun,
  hostId: string,
  before: Before,
  pause: (ms: number) => Promise<void>,
): Promise<void> {
  let pending = before.sessions;
  const neverSeen: HostUpdateRunSession[] = [];
  const deadline = Date.now() + hostUpdateTimings.livenessMs;
  while (pending.length > 0) {
    // A slow or failing answer says nothing about a session: it stays pending.
    const liveness = await livenessOf(
      app,
      hostId,
      pending.map((s) => s.id),
    ).catch(() => null);
    const unknown: HostUpdateRunSession[] = [];
    for (const session of pending) {
      const answer = liveness?.[String(session.id)];
      if (answer === "dead") {
        // One the user ended meanwhile was not lost to the update.
        const [row] = app.db
          .select({ status: sessions.status })
          .from(sessions)
          .where(eq(sessions.id, session.id))
          .all();
        if (row?.status === "killed") continue;
        (before.unsure.has(session.id) ? neverSeen : state.lost).push(session);
      } else if (answer !== "alive") {
        unknown.push(session);
      }
    }
    pending = unknown;
    if (pending.length === 0 || Date.now() >= deadline) break;
    await pause(hostUpdateTimings.livenessPollMs);
  }
  state.unchecked = [...neverSeen, ...pending];
  if (state.lost.length > 0) {
    app.log.warn({ hostId, sessions: state.lost }, "sessions did not survive the host update");
  }
  if (state.unchecked.length > 0) {
    app.log.warn(
      { hostId, sessions: state.unchecked },
      "sessions could not be checked after the update",
    );
  }
}

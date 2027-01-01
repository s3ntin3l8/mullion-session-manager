// "Update automatically", per host and CLI (`autoUpdateClis`). Only a release a
// day old, only while no session of the CLI is in a turn there, and at most
// twice per release. The count is in memory, as the jobs are: a restart of the
// primary allows two more tries, and nothing here restarts the primary.

import type { FastifyInstance } from "fastify";
import { hosts } from "../db/schema.js";
import { managedCli, type AgentCli } from "../shared/agent-clis.js";
import { isOlderVersion } from "../shared/agent-versions.js";
import { cliChangeBlocker, cliJobStatuses, openCliSessions, startCliJob } from "./cli-jobs.js";
import { cliRelease, latestCliVersions } from "./cli-latest-versions.js";
import { gateOperation, refreshLocalAgents } from "./host-agents.js";
import { isHostHeld } from "./host-holds.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { readHostSettings } from "./host-settings.js";
import { readSessionLiveInfo } from "./session-live-info.js";
import { defaultDeriveStatusInfo, deriveSessionStatus } from "./session-status.js";
import { getStoredSettings } from "./settings.js";

export const AUTO_UPDATE_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_TRIES = 2;

/** Statuses in which a turn has begun and not ended. */
const IN_TURN = new Set([
  "working",
  "compacting",
  "subagent",
  "awaiting_permission",
  "awaiting_plan",
  "awaiting_review_gate",
  "awaiting_promote",
  "awaiting_question",
  "awaiting_elicitation",
]);

// Keyed by the server, like cli-jobs.ts; then by "<host> <bin>".
const states = new WeakMap<
  FastifyInstance["server"],
  Map<string, { version: string; tries: number }>
>();

function triesOf(app: FastifyInstance) {
  let state = states.get(app.server);
  if (!state) states.set(app.server, (state = new Map()));
  return state;
}

/** The release this host's CLI is older than; undefined when there is none. */
function pendingRelease(app: FastifyInstance, hostId: string, bin: string) {
  const release = cliRelease(app, bin);
  const found = app.hostAgentTracker?.get(hostId)?.clis?.find((c) => c.command === bin);
  // A missing CLI has no version: it is never installed from here.
  if (!release || !found?.available || !found.version) return undefined;
  return isOlderVersion(found.version, release.version) ? release : undefined;
}

/** Per CLI of one host, whose settings are read once. */
export function autoUpdateStates(app: FastifyInstance, hostId: string) {
  const wanted = readHostSettings(app, hostId).autoUpdateClis ?? [];
  return (bin: string) => {
    const autoUpdate = wanted.includes(bin);
    const tried = triesOf(app).get(`${hostId} ${bin}`);
    const gaveUp =
      autoUpdate &&
      !!tried &&
      tried.tries >= MAX_TRIES &&
      pendingRelease(app, hostId, bin)?.version === tried.version;
    return { autoUpdate, gaveUp };
  };
}

/** Whether any session of the CLI on this host is in a turn. Unknown counts. */
async function inTurn(app: FastifyInstance, hostId: string, cli: AgentCli): Promise<boolean> {
  const idleMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  for (const row of openCliSessions(app, hostId, cli)) {
    const { info, hostReachable } = await readSessionLiveInfo(app, row, idleMs, hostId);
    if (!hostReachable || !info) return true;
    const { status } = deriveSessionStatus({
      dbStatus: row.status,
      hostReachable,
      // An older agent host leaves fields out.
      info: defaultDeriveStatusInfo(info),
    });
    if (IN_TURN.has(status) || info.agentTurnInFlight || info.toolInFlight) return true;
  }
  return false;
}

async function consider(app: FastifyInstance, hostId: string, cli: AgentCli, now: number) {
  const release = pendingRelease(app, hostId, cli.bin);
  if (!release || now - release.releasedAt.getTime() < AUTO_UPDATE_MIN_AGE_MS) return;
  const key = `${hostId} ${cli.bin}`;
  const last = triesOf(app).get(key);
  const tries = last?.version === release.version ? last.tries : 0;
  if (tries >= MAX_TRIES || isHostHeld(hostId)) return;
  if (hostId !== LOCAL_HOST_ID) {
    // An unreachable host costs no try.
    if (app.hostHeartbeatTracker?.getHealth(hostId).status === "offline") return;
    if (!(await gateOperation(app, hostId, "agent-change")).ok) return;
  }
  // Any open job on the host: behind it, this one would start at a time when
  // nobody has checked for a turn.
  const held = () =>
    Object.values(cliJobStatuses(app, hostId)).some(({ job }) => job && !job.finishedAt) ||
    !!cliChangeBlocker(app, hostId, cli);
  // Asked first, as it is cheap, and again after the `await`: the button may
  // have started a job meanwhile.
  if (held() || (await inTurn(app, hostId, cli)) || held()) return;
  triesOf(app).set(key, { version: release.version, tries: tries + 1 });
  startCliJob(app, hostId, cli, "update");
}

export async function autoUpdateClis(app: FastifyInstance, now = Date.now()): Promise<void> {
  const wanted = app.db
    .select({ id: hosts.id })
    .from(hosts)
    .all()
    .map(({ id }) => ({ id, bins: readHostSettings(app, id).autoUpdateClis ?? [] }))
    .filter(({ bins }) => bins.length > 0);
  if (wanted.length === 0) return;
  // Reads again what has expired, in the background.
  latestCliVersions(app);
  refreshLocalAgents(app);
  // Each host on its own, so a slow one holds up no other.
  await Promise.all(
    wanted.map(async ({ id, bins }) => {
      for (const bin of bins) {
        const cli = managedCli(bin);
        if (!cli) continue;
        await consider(app, id, cli, now).catch((err: unknown) => {
          app.log.warn({ err, hostId: id, cli: bin }, "automatic CLI update failed to start");
        });
      }
    }),
  );
}

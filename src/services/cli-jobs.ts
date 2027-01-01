// The primary's install and update jobs (#4994), one at a time per host. In
// memory: a restart ends every job here, so no launch can wait for a lost one.

import type { FastifyInstance } from "fastify";
import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { projects, sessions } from "../db/schema.js";
import { MANAGED_CLIS, signInSessionCommand, type AgentCli } from "../shared/agent-clis.js";
import { isOlderVersion } from "../shared/agent-versions.js";
import type { CliAction, CliChange, CliJob, CliJobStatus } from "../shared/types.js";
import { changeCli } from "./cli-change.js";
import { latestCliVersions } from "./cli-latest-versions.js";
import { commandCliBin } from "./hook-adapters/index.js";
import { opencodeUsesSharedServer } from "./hook-adapters/opencode.js";
import { unsupportedOperation } from "./host-agents.js";
import { hostUpdatingReason, startBackgroundHostStep } from "./host-holds.js";
import { LOCAL_HOST_ID, getHostRow } from "./host-registry.js";
import { getRemoteHostClient, HostRequestError } from "./remote-host-client.js";
import { HostOutcomeUnknownError, hostUnreachableText } from "./remote-host-errors.js";
import type { SessionInfo } from "./pty-manager.js";
import { resolveBackend } from "./session-backend.js";
import { defaultDeriveStatusInfo, deriveSessionStatus } from "./session-status.js";
import { getStoredSettings } from "./settings.js";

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

interface Entry {
  job: CliJob;
  ended: Promise<void>;
}
interface State {
  /** By host id, then by CLI binary. */
  jobs: Map<string, Map<string, Entry>>;
  /** The end of each host's queue. */
  tails: Map<string, Promise<void>>;
}

// Keyed by the server, which every encapsulated plugin scope of one app shares.
const states = new WeakMap<FastifyInstance["server"], State>();

function stateOf(app: FastifyInstance): State {
  let state = states.get(app.server);
  if (!state) states.set(app.server, (state = { jobs: new Map(), tails: new Map() }));
  return state;
}

/** The job of this CLI that has not ended yet. */
function openEntry(app: FastifyInstance, hostId: string, bin: string): Entry | undefined {
  const entry = stateOf(app).jobs.get(hostId)?.get(bin);
  return entry?.job.finishedAt === null ? entry : undefined;
}

export const isCliChanging = (app: FastifyInstance, hostId: string, bin: string) =>
  !!openEntry(app, hostId, bin);

const platformOf = (app: FastifyInstance, hostId: string) =>
  hostId === LOCAL_HOST_ID ? process.platform : getHostRow(app, hostId)?.platform;

/** The sessions of this CLI, sign-in ones too, whose program may be running on
 * this host. */
export function openCliSessions(app: FastifyInstance, hostId: string, cli: AgentCli) {
  const signIn = signInSessionCommand(cli);
  return app.db
    .select({ session: sessions })
    .from(sessions)
    .leftJoin(projects, eq(sessions.projectId, projects.id))
    .where(
      and(
        eq(sql`coalesce(${sessions.hostId}, ${projects.hostId}, ${LOCAL_HOST_ID})`, hostId),
        or(eq(sessions.status, "active"), isNotNull(sessions.stopPendingSince)),
      ),
    )
    .all()
    .map((row) => row.session)
    .filter((session) => session.command === signIn || commandCliBin(session.command) === cli.bin);
}

/** How many of these sessions are in a turn, and of how many that is not known.
 * One request per host; `fresh` is for a decision, not for what a screen polls. */
export async function sessionsInTurn(
  app: FastifyInstance,
  hostId: string,
  rows: ReturnType<typeof openCliSessions>,
  fresh = true,
): Promise<{ working: number; unknown: number }> {
  const found = { working: 0, unknown: 0 };
  if (rows.length === 0) return found;
  const idleMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  const ids = rows.map((row) => String(row.id));
  let live: Record<string, SessionInfo | null> = {};
  try {
    live = await resolveBackend(app, hostId).liveStatus(ids, idleMs, undefined, { fresh });
  } catch (err) {
    app.log[fresh ? "warn" : "debug"](
      { err, hostId },
      "could not ask a host whether its sessions are in a turn",
    );
  }
  for (const row of rows) {
    const info = live[String(row.id)];
    // An older agent host leaves fields out.
    const input = { dbStatus: row.status, info: defaultDeriveStatusInfo(info) };
    if (!info?.alive) found.unknown++;
    else if (
      IN_TURN.has(deriveSessionStatus(input).status) ||
      info.agentTurnInFlight ||
      info.toolInFlight ||
      info.turnMayBeOpen
    ) {
      found.working++;
    } else if (info.turnMayBeOpen === undefined) found.unknown++;
  }
  return found;
}

const counted = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** Which open sessions stand in the way of a change, for a person; null when none does. */
async function sessionsInTheWay(
  app: FastifyInstance,
  hostId: string,
  cli: AgentCli,
  fresh: boolean,
): Promise<string | null> {
  const open = openCliSessions(app, hostId, cli);
  const linuxRisk = platformOf(app, hostId) === "linux" ? cli.linuxRisk : undefined;
  if (linuxRisk === "in-turn") {
    const signIn = signInSessionCommand(cli);
    if (open.some((s) => s.command === signIn)) return "has an open sign-in session on this host";
    const { working, unknown } = await sessionsInTurn(app, hostId, open, fresh);
    if (working > 0) return `is working in ${counted(working, "session")} on this host`;
    return unknown > 0
      ? `may be working in ${counted(unknown, "session")} that can't be checked on this host`
      : null;
  }
  if (linuxRisk === "shared-server") {
    const shared = open.filter((s) => opencodeUsesSharedServer(s.command)).length;
    return shared > 0
      ? `has ${counted(shared, "open session")} on the shared server of this host`
      : null;
  }
  return open.length > 0 ? `has ${counted(open.length, "open session")} on this host` : null;
}

/** Why the CLI can't be changed on this host now, for a person; null when it can. */
export async function cliChangeBlocker(
  app: FastifyInstance,
  hostId: string,
  cli: AgentCli,
  fresh = true,
): Promise<string | null> {
  if (app.config.MULLION_DEMO) return "A demo installs nothing";
  const risk =
    cli.openSessionRisk ??
    (platformOf(app, hostId) === "linux"
      ? null
      : "only on Linux is it known that open sessions keep working through an update");
  if (risk === null) return null;
  const inTheWay = await sessionsInTheWay(app, hostId, cli, fresh);
  return inTheWay && `${cli.label} ${inTheWay}, and ${risk}`;
}

export async function cliJobStatuses(
  app: FastifyInstance,
  hostId: string,
): Promise<Record<string, CliJobStatus>> {
  const linux = platformOf(app, hostId) === "linux";
  return Object.fromEntries(
    await Promise.all(
      MANAGED_CLIS.map(async (cli) => {
        const blocked = await cliChangeBlocker(app, hostId, cli, false);
        return [
          cli.bin,
          {
            job: stateOf(app).jobs.get(hostId)?.get(cli.bin)?.job ?? null,
            blocked,
            // Seen to keep working, on Linux only (docs/multi-host.md).
            keepsSessions: linux && (!cli.openSessionRisk || cli.linuxRisk === "shared-server"),
          },
        ] as const;
      }),
    ),
  );
}

/** Null when the change ended in the version it should have. */
function changeFailure(
  cli: AgentCli,
  action: CliAction,
  { before, after, failure }: CliChange,
  latest: string | undefined,
): string | null {
  if (failure) return failure;
  if (!after) return `${cli.label} was not found with a readable version after the ${action}`;
  if (!before || isOlderVersion(before, after)) return null;
  if (latest && !isOlderVersion(after, latest)) return null;
  return (
    `${cli.label} is still version ${after} after the ${action}; ` +
    (latest ? `the newest is ${latest}` : "the newest version is not known")
  );
}

function errorReason(hostId: string, err: unknown): string {
  // Says whether the change may still finish there.
  if (err instanceof HostOutcomeUnknownError) return err.message;
  if (!(err instanceof HostRequestError)) return hostUnreachableText(hostId, err);
  // Advertised by a build that has since been rolled back.
  return err.statusCode === 404
    ? unsupportedOperation(hostId, "agent-change").message
    : err.message;
}

/**
 * Starts a job, or returns the one already open for this CLI. Never throws: a
 * failure is the job's `reason`. `blocked` is `cliChangeBlocker`'s, which is
 * asked again when the job's turn comes; `onRun` is called once it let the
 * command run. The caller has checked that the host supports the operation.
 */
export async function startCliJob(
  app: FastifyInstance,
  hostId: string,
  cli: AgentCli,
  action: CliAction,
  onRun?: () => void,
): Promise<{ job: CliJob } | { blocked: string }> {
  // Nothing to check for a job that is open; it may also open during the check.
  const blocked = isCliChanging(app, hostId, cli.bin)
    ? null
    : await cliChangeBlocker(app, hostId, cli);
  const open = openEntry(app, hostId, cli.bin);
  if (open) return open;
  if (blocked) return { blocked };
  const { jobs, tails } = stateOf(app);
  const job: CliJob = {
    hostId,
    cli: cli.bin,
    action,
    state: "queued",
    reason: null,
    version: null,
    finishedAt: null,
  };
  const hostName = () => getHostRow(app, hostId)?.name ?? hostId;
  const finish = (reason: string | null) => {
    Object.assign(job, { state: reason ? "failed" : "done", reason });
    job.finishedAt = new Date().toISOString();
  };
  const work = async () => {
    job.state = "running";
    try {
      const blockedNow = await cliChangeBlocker(app, hostId, cli);
      if (blockedNow) return finish(blockedNow);
      onRun?.();
      const epoch = app.hostAgentTracker?.epoch(hostId);
      const change = await (hostId === LOCAL_HOST_ID
        ? changeCli(cli, action)
        : getRemoteHostClient(app, hostId).config.changeCli(cli.bin, action));
      // A new credential or address: this list describes the OLD agent.
      if (app.hostAgentTracker?.epoch(hostId) === epoch) {
        app.hostAgentTracker?.recordClis(hostId, change.clis);
      }
      job.version = change.after;
      finish(changeFailure(cli, action, change, latestCliVersions(app)[cli.bin]));
    } catch (err) {
      app.log.warn({ err, hostId, cli: cli.bin, action }, "changing an agent CLI failed");
      finish(errorReason(hostId, err).replace(hostId, () => hostName()));
    }
  };
  const ended = (tails.get(hostId) ?? Promise.resolve()).then(
    () =>
      new Promise<void>((resolve) => {
        // Counted, so that an update of the host's Mullion waits for it.
        const label = `${action === "update" ? "updating" : "installing"} ${cli.label}`;
        if (startBackgroundHostStep(hostId, label, () => work().finally(resolve))) return;
        finish(hostUpdatingReason(hostName()));
        resolve();
      }),
  );
  tails.set(hostId, ended);
  const onHost = jobs.get(hostId) ?? new Map<string, Entry>();
  jobs.set(hostId, onHost.set(cli.bin, { job, ended }));
  return { job };
}

/** Holds a launch until the CLI it starts is no longer being changed, however
 * that ends. Every job has a time limit. */
export async function waitForCliJob(
  app: FastifyInstance,
  hostId: string,
  command: string,
): Promise<void> {
  const bin = commandCliBin(command);
  if (!bin) return;
  for (let entry; (entry = openEntry(app, hostId, bin));) await entry.ended;
}

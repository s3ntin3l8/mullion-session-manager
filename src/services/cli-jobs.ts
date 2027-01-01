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
import { unsupportedOperation } from "./host-agents.js";
import { hostUpdatingReason, startBackgroundHostStep } from "./host-holds.js";
import { LOCAL_HOST_ID, getHostRow } from "./host-registry.js";
import { getRemoteHostClient, HostRequestError } from "./remote-host-client.js";
import { HostOutcomeUnknownError, hostUnreachableText } from "./remote-host-errors.js";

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

/** Why the CLI can't be changed on this host now, for a person; null when it can. */
export function cliChangeBlocker(
  app: FastifyInstance,
  hostId: string,
  cli: AgentCli,
): string | null {
  if (app.config.MULLION_DEMO) return "A demo installs nothing";
  const risk =
    cli.openSessionRisk ??
    (platformOf(app, hostId) === "linux"
      ? null
      : "only on Linux is it known that open sessions keep working through an update");
  if (risk === null) return null;
  const open = openCliSessions(app, hostId, cli).length;
  if (open === 0) return null;
  return `${cli.label} has ${open} open session${open === 1 ? "" : "s"} on this host, and ${risk}`;
}

export function cliJobStatuses(app: FastifyInstance, hostId: string): Record<string, CliJobStatus> {
  const jobs = stateOf(app).jobs.get(hostId);
  return Object.fromEntries(
    MANAGED_CLIS.map((cli) => [
      cli.bin,
      {
        job: jobs?.get(cli.bin)?.job ?? null,
        blocked: cliChangeBlocker(app, hostId, cli),
        // Seen to keep working, on Linux only (docs/multi-host.md).
        keepsSessions: !cli.openSessionRisk && platformOf(app, hostId) === "linux",
      },
    ]),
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
 * failure is the job's `reason`. `blocked` is `cliChangeBlocker`'s. The caller
 * has checked that the host supports the operation.
 */
export function startCliJob(
  app: FastifyInstance,
  hostId: string,
  cli: AgentCli,
  action: CliAction,
): { job: CliJob } | { blocked: string } {
  const open = openEntry(app, hostId, cli.bin);
  if (open) return open;
  const blocked = cliChangeBlocker(app, hostId, cli);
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

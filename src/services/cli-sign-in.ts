// "Sign in": a terminal session on the host that runs the CLI's own sign-in
// command, built here from the table. The host is checked again when it ends.

import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { projects, sessions } from "../db/schema.js";
import type { AgentCli } from "../shared/agent-clis.js";
import { cliJobStatuses } from "./cli-jobs.js";
import { refreshHostClis } from "./host-agents.js";
import { parseHostCwds } from "./host-cwds.js";
import { projectCwdOnHost } from "./placement.js";
import { createSessionRecord } from "./session-lifecycle.js";

type SignIn = { sessionId: number } | { refused: string };
interface Open {
  hostId: string;
  started: Promise<SignIn>;
  sessionId?: number;
}

// Keyed by the server, like cli-jobs.ts.
const states = new WeakMap<FastifyInstance["server"], Map<string, Open>>();

function openSignIns(app: FastifyInstance): Map<string, Open> {
  let state = states.get(app.server);
  if (!state) states.set(app.server, (state = new Map()));
  return state;
}

const isActive = (app: FastifyInstance, sessionId: number) =>
  app.db.select({ status: sessions.status }).from(sessions).where(eq(sessions.id, sessionId)).get()
    ?.status === "active";

async function start(app: FastifyInstance, hostId: string, cli: AgentCli): Promise<SignIn> {
  const state = cliJobStatuses(app, hostId)[cli.bin]?.job?.state;
  if (state === "queued" || state === "running") {
    return { refused: `${cli.label} is being changed on this host` };
  }
  // A terminal session belongs to a project, so one on this host is borrowed.
  const project = app.db
    .select()
    .from(projects)
    .all()
    .find((p) => projectCwdOnHost(p, hostId, parseHostCwds(p.hostCwds)) !== null);
  if (!project) {
    return { refused: "Add a project on this host first: a terminal session belongs to one" };
  }
  const created = await createSessionRecord(app, {
    projectId: project.id,
    hostId,
    // `env` keeps the hook adapters from adding their flags to a subcommand.
    command: `env ${cli.signIn}`,
    name: `Sign in to ${cli.label}`,
    nameLocked: true,
  });
  if (created.ok) return { sessionId: created.row.id };
  return { refused: ("detail" in created && created.detail) || created.reason };
}

/** Starts the sign-in session, or returns the one already open. */
export function startCliSignIn(
  app: FastifyInstance,
  hostId: string,
  cli: AgentCli,
): Promise<SignIn> {
  const signIns = openSignIns(app);
  const key = `${hostId} ${cli.bin}`;
  const open = signIns.get(key);
  if (open && (open.sessionId === undefined || isActive(app, open.sessionId))) return open.started;
  const entry: Open = { hostId, started: start(app, hostId, cli) };
  signIns.set(key, entry);
  const forget = () => void signIns.delete(key);
  entry.started.then((result) => {
    if ("sessionId" in result) entry.sessionId = result.sessionId;
    else forget();
  }, forget);
  return entry.started;
}

/** Checks every host whose sign-in session has ended. */
export async function recheckEndedSignIns(app: FastifyInstance): Promise<void> {
  const ended = [...openSignIns(app)].filter(
    ([, { sessionId }]) => sessionId !== undefined && !isActive(app, sessionId),
  );
  await Promise.all(
    ended.map(([key, { hostId }]) => {
      openSignIns(app).delete(key);
      return refreshHostClis(app, hostId).catch((err: unknown) => {
        app.log.warn({ err, hostId }, "checking a host after a sign-in failed");
      });
    }),
  );
}

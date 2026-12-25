// Issue #2570 — session-scoped git. A git request with `?sessionId=` operates
// on that session's host and checkout (the execution-context resolver), not the
// project's; one with `?hostId=` on the project's checkout on that host (issue
// #4550). A context that cannot be resolved is a 400 (invalid), 503 (host
// unavailable), 409 (not approved) or 501 (unsupported) and never falls back to
// the project's host or cwd. Without either the explicit project default is used.
import type { FastifyInstance, FastifyReply } from "fastify";
import { eq } from "drizzle-orm";
import { projects } from "../db/schema.js";
import { executionContextErrorStatus, resolveExecutionContext } from "./execution-context.js";
import { HostRequestError } from "./remote-host-client.js";

export type ProjectRow = typeof projects.$inferSelect;

/** What a request named as its checkout: a session's, or a host's. */
export interface GitTargetRequest {
  sessionId?: string;
  hostId?: string;
}

export type ScopedProject = ProjectRow & {
  /** The request's `sessionId`, or its `hostId` when that is not the
   * project's own host; `undefined` for the project's own checkout. */
  targetId: string | undefined;
};

export const BOTH_TARGETS_MESSAGE = "Specify either hostId or sessionId, not both";

/**
 * The project row with `hostId`/`cwd` swapped for the named session's or
 * host's, so a route runs unchanged against it. Sends the error reply and
 * returns `undefined` when the project or the named target cannot be resolved.
 */
export async function loadScopedProject(
  app: FastifyInstance,
  projectId: number,
  { sessionId, hostId }: GitTargetRequest,
  reply: FastifyReply,
): Promise<ScopedProject | undefined> {
  if (sessionId !== undefined && hostId !== undefined) {
    reply.badRequest(BOTH_TARGETS_MESSAGE);
    return undefined;
  }
  // A repeated query parameter arrives as an array.
  if (hostId !== undefined && (typeof hostId !== "string" || hostId === "")) {
    reply.badRequest("Invalid hostId");
    return undefined;
  }
  const [project] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();
  if (!project) {
    reply.notFound();
    return undefined;
  }
  // Naming the project's own host is the same request as naming nothing.
  if (sessionId === undefined && (hostId === undefined || hostId === project.hostId)) {
    return { ...project, targetId: undefined };
  }
  if (sessionId !== undefined && !/^[1-9][0-9]*$/.test(sessionId)) {
    reply.badRequest("Invalid sessionId");
    return undefined;
  }
  const got = await resolveExecutionContext(
    app,
    hostId === undefined ? { projectId, sessionId: Number(sessionId) } : { projectId, hostId },
    { preloaded: { project } },
  );
  if (!got.ok) {
    const statusCode = executionContextErrorStatus(got.error.code);
    reply.code(statusCode).send({ statusCode, error: got.error.code, message: got.error.message });
    return undefined;
  }
  const { context } = got;
  return { ...project, hostId: context.hostId, cwd: context.cwd, targetId: sessionId ?? hostId };
}

/**
 * A mutation on an explicitly targeted remote checkout whose agent predates the route
 * (a 404) is `unsupported` (501), not "unreachable", and never run elsewhere.
 * Only for a session- or host-scoped request (`ScopedProject.targetId`);
 * returns whether it replied.
 */
export function replyUnsupportedOnAgent(
  err: unknown,
  targetIdRaw: string | undefined,
  hostId: string,
  reply: FastifyReply,
): boolean {
  if (targetIdRaw === undefined) return false;
  if (!(err instanceof HostRequestError) || err.statusCode !== 404) return false;
  reply.code(501).send({
    statusCode: 501,
    error: "unsupported",
    message: `Host ${hostId}'s Mullion is too old for this git operation`,
  });
  return true;
}

// The one place that answers "where does this session's work live?" — a
// (host, cwd) pair plus the path flavour of that host. Project-files and the
// session-scoped git targets used to each compute their own (and disagreed:
// the project's host for a session placed elsewhere, posix path rules for a
// Windows agent, remote sibling worktrees always refused). A session context
// never falls back to the project or default host when it cannot be resolved:
// acting on the wrong machine's files is worse than a refusal.
import path from "node:path";
import { realpathSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { projects, sessions } from "../db/schema.js";
import { LOCAL_HOST_ID, getHostRow, isHostApproved } from "./host-registry.js";
import { HOST_AWAITING_APPROVAL_MESSAGE, hostUnreachableText } from "./remote-host-errors.js";
import { parseHostCwds, projectCwdOnHost } from "./placement.js";
import { resolveSessionHostId } from "./session-host.js";
import { isSiblingWorktreeCwd } from "./session-cwd.js";
import { HostRequestError } from "./remote-host-client.js";
import { isRemoteWorktree } from "./remote-worktree-cache.js";

export type ExecutionContextRef =
  | { projectId: number; sessionId: number }
  | { projectId: number; hostId: string }
  | { projectId: number; projectDefault: true };

export type ExecutionContextErrorCode =
  "invalid_context" | "host_unavailable" | "host_awaiting_approval" | "unsupported";

export interface ExecutionContextError {
  code: ExecutionContextErrorCode;
  message: string;
}

export interface ExecutionContext {
  projectId: number;
  hostId: string;
  /** The owning host's path flavour (`hosts.platform`; local = this process). */
  platform: "win32" | "posix";
  /** Absolute directory on `hostId` the request operates in. */
  cwd: string;
  /** The project's checkout on `hostId`, or `cwd` itself for a sibling worktree. */
  checkoutRoot: string;
  /** `project-default`: no session, so the project's checkout on `hostId`
   * (its own host unless the request named one). */
  source: "session" | "project-default";
}

export type ExecutionContextResult =
  { ok: true; context: ExecutionContext } | { ok: false; error: ExecutionContextError };

const fail = (code: ExecutionContextErrorCode, message: string): ExecutionContextResult => ({
  ok: false,
  error: { code, message },
});

function pathFlavour(platform: string | null): "win32" | "posix" {
  return platform === "win32" ? "win32" : "posix";
}

/** The path rules of `hostId` (local = this process, else `hosts.platform`). */
export function hostPathRules(app: FastifyInstance, hostId: string): typeof path.posix {
  const platform =
    hostId === LOCAL_HOST_ID ? process.platform : (getHostRow(app, hostId)?.platform ?? null);
  return pathFlavour(platform) === "win32" ? path.win32 : path.posix;
}

/** `candidate` is `root` or below it, by whole segments under `p`'s rules. */
export function isPathWithin(p: typeof path.posix, root: string, candidate: string): boolean {
  const rel = p.relative(root, candidate);
  return rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

/** Symlink-aware containment on the primary's own filesystem. `null` = the
 * directory is gone or unresolvable; anything else (EACCES, ...) throws. */
function localContained(root: string, cwd: string): boolean | null {
  try {
    const real = realpathSync(cwd);
    const realRoot = realpathSync(root);
    return isPathWithin(path, realRoot, real);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return null;
    throw err;
  }
}

export interface ExecutionContextOptions {
  /** Take a session's cwd as recorded, skipping the containment check. For a
   * read-only caller that validates the directory itself (git status targets
   * run `isGitRepo` and an absolute-path guard); host, platform and
   * cross-project checks still apply. Never use it to serve file contents. */
  trustSessionCwd?: boolean;
  /** Rows the caller already loaded (a batch), so no per-row re-select. */
  preloaded?: {
    project: typeof projects.$inferSelect;
    session?: typeof sessions.$inferSelect;
  };
}

export async function resolveExecutionContext(
  app: FastifyInstance,
  ref: ExecutionContextRef,
  opts: ExecutionContextOptions = {},
): Promise<ExecutionContextResult> {
  const project =
    opts.preloaded?.project ??
    app.db.select().from(projects).where(eq(projects.id, ref.projectId)).all()[0];
  if (!project) return fail("invalid_context", "Project not found");

  let session: typeof sessions.$inferSelect | undefined;
  let hostId = project.hostId;
  if ("sessionId" in ref) {
    session =
      opts.preloaded?.session ??
      app.db.select().from(sessions).where(eq(sessions.id, ref.sessionId)).all()[0];
    if (!session || session.projectId !== project.id) {
      return fail("invalid_context", "Session not found in this project");
    }
    hostId = resolveSessionHostId(app, session);
  }

  const namedHost = "hostId" in ref;
  if (namedHost) hostId = ref.hostId;

  const host = getHostRow(app, hostId);
  const root = projectCwdOnHost(project, hostId, parseHostCwds(project.hostCwds));
  const noCheckout = () => fail("invalid_context", `The project has no checkout on host ${hostId}`);
  // A host the request named that is unknown, or holds no checkout, is a bad
  // request whatever else is true of it — never a reason to use another host.
  if (namedHost && (!host || root === null)) return noCheckout();
  if (!host || (hostId !== LOCAL_HOST_ID && !host.machineCredentialEnc)) {
    return fail("host_unavailable", `Host ${hostId} is not available`);
  }
  if (!isHostApproved(host)) {
    return fail("host_awaiting_approval", HOST_AWAITING_APPROVAL_MESSAGE);
  }
  const flavour =
    hostId === LOCAL_HOST_ID ? pathFlavour(process.platform) : pathFlavour(host.platform);
  const p = flavour === "win32" ? path.win32 : path.posix;

  if (root === null) return noCheckout();
  if (!session) {
    return {
      ok: true,
      context: {
        projectId: project.id,
        hostId,
        platform: flavour,
        cwd: root,
        checkoutRoot: root,
        source: "project-default",
      },
    };
  }

  const base = { projectId: project.id, hostId, platform: flavour, source: "session" } as const;
  if (!session.cwd) {
    return { ok: true, context: { ...base, cwd: root, checkoutRoot: root } };
  }
  if (opts.trustSessionCwd) {
    return { ok: true, context: { ...base, cwd: session.cwd, checkoutRoot: root } };
  }
  if (!p.isAbsolute(session.cwd)) {
    return fail("invalid_context", "The session's directory is not an absolute path");
  }
  const sessionCwd = p.resolve(session.cwd);
  const projectRoot = p.resolve(root);
  const inside: ExecutionContextResult = {
    ok: true,
    context: { ...base, cwd: sessionCwd, checkoutRoot: root },
  };
  const outsideMsg = "The session's directory is outside the project or no longer exists";

  if (hostId === LOCAL_HOST_ID) {
    try {
      if (isPathWithin(p, projectRoot, sessionCwd)) {
        return localContained(projectRoot, sessionCwd)
          ? inside
          : fail("invalid_context", outsideMsg);
      }
      if (await isSiblingWorktreeCwd({ cwd: root, hostId: LOCAL_HOST_ID }, sessionCwd)) {
        return { ok: true, context: { ...base, cwd: sessionCwd, checkoutRoot: sessionCwd } };
      }
      return fail("invalid_context", outsideMsg);
    } catch (err) {
      app.log.warn({ err, projectId: project.id }, "couldn't verify the session's directory");
      return fail("host_unavailable", "Couldn't verify the session's directory");
    }
  }

  // Remote: the agent re-checks every path against its PROJECTS_ROOTS, so a
  // lexically-contained cwd is accepted as is; one outside the checkout must be
  // a registered worktree of it, which only the agent can list.
  if (isPathWithin(p, projectRoot, sessionCwd)) return inside;
  try {
    // Issue #2583 — the agent's worktree list is cached briefly, so a file
    // tree asking about the same session on every request does not ask the
    // agent every request. A cwd the cached list does not mention is still
    // re-checked against the agent (the cache never answers a miss).
    const found = await isRemoteWorktree(app, host, root, (paths) =>
      paths.some((wt) => p.resolve(wt) === sessionCwd),
    );
    return found
      ? { ok: true, context: { ...base, cwd: sessionCwd, checkoutRoot: sessionCwd } }
      : fail("invalid_context", outsideMsg);
  } catch (err) {
    // The agent answered and said no: a config problem, not a connectivity one,
    // so never "unreachable" (see host-error-reply.ts). 404 = too old; 401/403 =
    // credentials (re-pair the host); other 4xx (e.g. a cwd outside its
    // PROJECTS_ROOTS) are about this session's directory.
    if (err instanceof HostRequestError) {
      if (err.statusCode === 404) {
        return fail("unsupported", `Host ${hostId}'s Mullion is too old to list worktrees`);
      }
      if (err.statusCode === 401 || err.statusCode === 403) {
        return fail(
          "host_unavailable",
          `Host ${hostId} rejected the request — re-pair it in Settings → Hosts`,
        );
      }
      return fail(
        "invalid_context",
        `Host ${hostId} rejected the worktree lookup: ${agentReason(err)}`,
      );
    }
    app.log.warn({ err, hostId }, "couldn't reach the remote host to list its worktrees");
    return fail("host_unavailable", hostUnreachableText(hostId, err));
  }
}

/** The agent's `{message}` when its body is JSON, else the error's own message. */
function agentReason(err: HostRequestError): string {
  try {
    const parsed: unknown = JSON.parse(err.body);
    const message = (parsed as { message?: unknown } | null)?.message;
    if (typeof message === "string") return message;
  } catch {
    // Not a JSON body.
  }
  return err.message;
}

export function executionContextErrorStatus(
  code: ExecutionContextErrorCode,
): 400 | 409 | 501 | 503 {
  if (code === "invalid_context") return 400;
  if (code === "host_awaiting_approval") return 409;
  if (code === "unsupported") return 501;
  return 503;
}

/** A session's recorded (host, cwd) for a read-only, self-validating caller
 * (`trustSessionCwd`). Pass the already-loaded rows when resolving a batch. */
export function resolveTrustedSessionContext(
  app: FastifyInstance,
  project: typeof projects.$inferSelect,
  session: typeof sessions.$inferSelect,
): Promise<ExecutionContextResult> {
  return resolveExecutionContext(
    app,
    { projectId: project.id, sessionId: session.id },
    { trustSessionCwd: true, preloaded: { project, session } },
  );
}

/**
 * #1570 — `files.*`: an agent session lists, reads, stats, searches and writes
 * files in its OWN project, through the same REST routes the file editor panel
 * uses (routes/project-files.ts). Every op forwards to that route, so path
 * validation, containment (lexical + realpath, O_NOFOLLOW), the size cap and
 * remote-host proxying stay in project-files; nothing here touches the disk.
 *
 *  - The project comes from `resolveTargetProjectId`: the session's own at
 *    session scope (naming another is a 403), a required `projectId` at full
 *    scope.
 *  - At session scope the route is told the caller's own session
 *    (`sessionId=<conn.sessionId>`, never a body field), so the files are the
 *    ones in that session's working directory — a worktree agent edits its
 *    worktree, not the main checkout. Full scope may pass `sessionId` to pick a
 *    session's checkout the same way the editor panel does.
 *  - Dotenv files are refused at session scope (isDotenvPath) on read, write
 *    and stat. The check is lexical on the normalized basename; a read or
 *    write whose leaf turned out to be a symlink to a dotenv file is refused
 *    too, from the route's own `symlinkTarget` (a write reads the path first).
 *    Full scope is not gated.
 *  - `files.mkdir` and `files.delete` are full scope only: destructive
 *    directory operations stay with the operator.
 */
import { extractIdField, resolveTargetProjectId } from "../services/control-session-authority.js";
import {
  bad,
  buildAuthHeaders,
  injectAndShape,
  json,
  pinned,
  routeOp,
  type OpContext,
  type OpSpec,
  type ReplyPayload,
  type Route,
} from "./control-socket-core.js";

/** Templates that carry no secrets by convention, so a session may read them. */
const DOTENV_TEMPLATES = new Set([".env.example", ".env.sample"]);

/**
 * True when `relPath` names a dotenv file (`.env`, `.env.local`,
 * `.env.production`, ...) that a session-scoped caller may not read, write or
 * stat. The basename is taken after normalizing both separators and `.`/`..`
 * segments, and compared case-insensitively, so `./.env`, `sub/../.env` and
 * `.ENV` are all caught. `.env.example` and `.env.sample` are allowed.
 */
export function isDotenvPath(relPath: string): boolean {
  const segments: string[] = [];
  for (const segment of relPath.split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  const base = (segments.at(-1) ?? "").toLowerCase();
  if (DOTENV_TEMPLATES.has(base)) return false;
  return base === ".env" || base.startsWith(".env.");
}

const DOTENV_REFUSED =
  "dotenv files (.env, .env.*) are not readable or writable at session scope; " +
  ".env.example and .env.sample are allowed";

type Target = { ok: true; projectId: string; sessionId: string | null } | ReplyPayload;

/** The project and (optional) session checkout the op acts on. */
function resolveTarget(ctx: OpContext): Target {
  const project = resolveTargetProjectId(ctx.app, ctx.conn, ctx.body);
  if (!project.ok) return project.reply;
  if (ctx.conn.scope === "session") {
    return { ok: true, projectId: project.id, sessionId: ctx.conn.sessionId };
  }
  if (ctx.body?.sessionId === undefined) {
    return { ok: true, projectId: project.id, sessionId: null };
  }
  const sessionId = extractIdField(ctx.body, "sessionId");
  if (sessionId === null) return bad(400, "'sessionId' must be a non-empty string or a number");
  return { ok: true, projectId: project.id, sessionId };
}

/** A string `field` from the body, or null when it is absent / not a string. */
function stringField(ctx: OpContext, field: string): string | null {
  const value = ctx.body?.[field];
  return typeof value === "string" ? value : null;
}

/** `path` (required unless `optional`), dotenv-gated at session scope when `gated`. */
function resolvePath(
  ctx: OpContext,
  opts: { optional?: boolean; gated?: boolean },
): { ok: true; path: string } | ReplyPayload {
  const raw = ctx.body?.path;
  if (raw === undefined && opts.optional) return { ok: true, path: "" };
  if (typeof raw !== "string" || (raw === "" && !opts.optional)) {
    return bad(400, "'path' must be a non-empty string");
  }
  if (opts.gated && ctx.conn.scope === "session" && isDotenvPath(raw)) {
    return bad(403, DOTENV_REFUSED);
  }
  return { ok: true, path: raw };
}

function url(base: string, projectId: string, query: Record<string, string | null>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== null) params.set(key, value);
  const qs = params.toString();
  return `/api/projects/${encodeURIComponent(projectId)}${base}${qs ? `?${qs}` : ""}`;
}

/** A GET/DELETE on `base` carrying `path` (and the session) in the query. */
function pathRoute(
  method: "GET" | "DELETE",
  base: string,
  opts: { optional?: boolean; gated?: boolean },
) {
  return (ctx: OpContext): Route | ReplyPayload => {
    const target = resolveTarget(ctx);
    if (!("projectId" in target)) return target;
    const p = resolvePath(ctx, opts);
    if (!("path" in p)) return p;
    return {
      method,
      url: url(base, target.projectId, { path: p.path, sessionId: target.sessionId }),
    };
  };
}

/** The REST reply for GET /file on the op's target, or the early refusal. */
async function getFile(ctx: OpContext): Promise<ReplyPayload> {
  const route = pathRoute("GET", "/file", { gated: true })(ctx);
  if (!("method" in route)) return route;
  return injectAndShape(ctx.app, {
    method: route.method,
    url: route.url,
    headers: buildAuthHeaders(ctx.app),
  });
}

/** True when a session-scoped caller got `reply` for a path whose leaf the
 * route followed (an `env -> .env.local` alias) to a dotenv file: the route
 * reports the resolved target as `symlinkTarget`. */
function isDotenvAlias(ctx: OpContext, reply: ReplyPayload): boolean {
  if (!reply.ok || ctx.conn.scope !== "session") return false;
  const target = (reply.result as { symlinkTarget?: unknown } | undefined)?.symlinkTarget;
  return typeof target === "string" && isDotenvPath(target);
}

async function readFile(ctx: OpContext): Promise<ReplyPayload> {
  const reply = await getFile(ctx);
  // Refuse the content rather than hand a dotenv file out under another name.
  return isDotenvAlias(ctx, reply) ? bad(403, DOTENV_REFUSED) : reply;
}

const writeOp = routeOp(["full", "session"], pinned(writeRoute));

/** files.write: at session scope, the route would follow a leaf symlink to a
 * dotenv file (O_NOFOLLOW guards only the resolved path), so the same path is
 * read first and the write refused when it aliases one, as files.read does.
 * Only a 200 pre-read (whose `symlinkTarget` was checked) or a 404 (nothing
 * there yet, for `create`) lets the write through: any other pre-read error
 * (403/413/415/...) means the target could not be vetted, so that reply is
 * returned as is rather than writing blind - a binary or oversized file is not
 * editable at session scope through the read path either. */
async function writeFile(ctx: OpContext): Promise<void> {
  if (ctx.conn.scope === "session" && typeof ctx.body?.path === "string") {
    const pre = await getFile(ctx);
    if (isDotenvAlias(ctx, pre)) {
      ctx.reply(bad(403, DOTENV_REFUSED));
      return;
    }
    if (!pre.ok && pre.status !== 404) {
      ctx.reply(pre);
      return;
    }
  }
  await writeOp.handler(ctx);
}

function writeRoute(ctx: OpContext): Route | ReplyPayload {
  const target = resolveTarget(ctx);
  if (!("projectId" in target)) return target;
  const p = resolvePath(ctx, { gated: true });
  if (!("path" in p)) return p;
  const content = stringField(ctx, "content");
  if (content === null) return bad(400, "'content' must be a string");
  const { create, expectedMtimeMs } = ctx.body ?? {};
  if (create !== undefined && typeof create !== "boolean") {
    return bad(400, "'create' must be a boolean");
  }
  if (expectedMtimeMs !== undefined && typeof expectedMtimeMs !== "number") {
    return bad(400, "'expectedMtimeMs' must be a number");
  }
  // The PUT body's schema types the session id as an integer.
  const sessionId = target.sessionId === null ? undefined : Number(target.sessionId);
  if (sessionId !== undefined && !Number.isInteger(sessionId)) {
    return bad(400, "'sessionId' must be an integer");
  }
  return {
    method: "PUT",
    url: url("/file", target.projectId, {}),
    payload: json({ path: p.path, content, create, expectedMtimeMs, sessionId }),
  };
}

function mkdirRoute(ctx: OpContext): Route | ReplyPayload {
  const target = resolveTarget(ctx);
  if (!("projectId" in target)) return target;
  const p = resolvePath(ctx, {});
  if (!("path" in p)) return p;
  const sessionId = target.sessionId === null ? undefined : Number(target.sessionId);
  return {
    method: "POST",
    url: url("/files/mkdir", target.projectId, {}),
    payload: json({ path: p.path, sessionId }),
  };
}

function searchRoute(ctx: OpContext): Route | ReplyPayload {
  const target = resolveTarget(ctx);
  if (!("projectId" in target)) return target;
  const q = ctx.body?.query ?? "";
  if (typeof q !== "string") return bad(400, "'query' must be a string");
  return {
    method: "GET",
    url: url("/files/search", target.projectId, { q, sessionId: target.sessionId }),
  };
}

export const fileOps: Record<string, OpSpec> = {
  "files.list": routeOp(
    ["full", "session"],
    pinned(pathRoute("GET", "/files", { optional: true })),
  ),
  // A raw OpSpec (it inspects the reply), like projects.get_dock_config: the
  // target is pinned by resolveTarget -> resolveTargetProjectId all the same.
  "files.read": {
    scopes: ["full", "session"],
    handler: async (ctx) => ctx.reply(await readFile(ctx)),
  },
  "files.stat": routeOp(
    ["full", "session"],
    pinned(pathRoute("GET", "/file/stat", { gated: true })),
  ),
  "files.search": routeOp(["full", "session"], pinned(searchRoute)),
  // A raw OpSpec around writeOp: it reads the target first (writeFile).
  "files.write": { scopes: ["full", "session"], handler: writeFile },
  "files.mkdir": routeOp(["full"], mkdirRoute),
  "files.delete": routeOp(["full"], pathRoute("DELETE", "/file", {})),
};

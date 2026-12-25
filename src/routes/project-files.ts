// Project file editor — list a project directory, read one text file, write
// one text file. Follows routes/agent-rules.ts's hostId-branching shape: a
// LOCAL_HOST_ID project is served straight off the primary's filesystem
// (services/project-files.ts), a remote-hosted one proxies through
// /internal/project-files/* on that host. Contents are secrets-adjacent
// (.env) — nothing here logs a request body or a file's content.
import { Transform, type Readable } from "node:stream";
import type { FastifyInstance, FastifyReply } from "fastify";
import { getProjectById, getSessionById } from "../services/project-records.js";
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import { getRemoteHostClient, HostRequestError } from "../services/remote-host-client.js";
import { isHostBusyError } from "../services/remote-host-errors.js";
import { forwardHostRequestError, replyHostUnreachable } from "../services/host-error-reply.js";
import { getStoredSettings } from "../services/settings.js";
import {
  executionContextErrorStatus,
  resolveExecutionContext,
  type ExecutionContextResult,
} from "../services/execution-context.js";
import { BOTH_TARGETS_MESSAGE } from "../services/session-git-scope.js";
import {
  PROJECT_FILE_BODY_LIMIT,
  ProjectFileError,
  listProjectDir,
  readProjectFile,
  readExternalFile,
  statProjectFile,
  writeProjectFile,
  makeProjectDir,
  deleteProjectPath,
  renameProjectPath,
  searchProjectFiles,
  openProjectFileReadStream,
  writeProjectFileFromStream,
} from "../services/project-files.js";

const FILES_RATE_LIMIT = { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } };
// Routes a client polls or fires as the user types (filename search; the change
// check on every open editor), so they get a higher ceiling than the editor's own.
const POLLED_RATE_LIMIT = { config: { rateLimit: { max: 240, timeWindow: "1 minute" } } };
// A folder upload is one request per file (up to the drop walker's 5000-entry
// cap, three at a time, a few ms each on loopback), so the transfer routes get
// a ceiling far above the editor's own. The client also honours Retry-After
// (useProjectUploads), so a lower app-wide ceiling slows a batch down instead
// of failing it.
const TRANSFER_RATE_LIMIT = { config: { rateLimit: { max: 6000, timeWindow: "1 minute" } } };

const idParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string" } },
};

// `hostId` (optional wherever `sessionId` is, never both) re-roots the editor at
// the project's checkout on that host (issue #4550).
// `sessionId` (optional on every route below) re-roots the editor at that
// session's own cwd instead of the project's — a worktree session's
// gitignored .env lives in its worktree, which a custom worktree baseDir can
// put outside the project root. A session row's cwd is NOT trusted on its own
// (a top-level session may carry an arbitrary cwd): it must be inside the
// project, or a registered git worktree of the project's repo on that session's
// host (the same rule createSessionRecord applies to child spawns; see
// services/execution-context.ts). A session
// of ANOTHER project is refused.
const pathQuery = {
  type: "object",
  additionalProperties: false,
  properties: {
    path: { type: "string", maxLength: 4096 },
    sessionId: { type: "string" },
    hostId: { type: "string" },
  },
};

const externalPathQuery = {
  type: "object",
  additionalProperties: false,
  properties: { path: { type: "string", maxLength: 4096 } },
};

const writeSchema = {
  params: idParams,
  body: {
    type: "object",
    required: ["path", "content"],
    additionalProperties: false,
    properties: {
      path: { type: "string", maxLength: 4096 },
      content: { type: "string" },
      expectedMtimeMs: { type: "number" },
      create: { type: "boolean" },
      sessionId: { type: "integer", minimum: 1 },
      hostId: { type: "string", minLength: 1 },
    },
  },
};

export async function projectFilesRoute(app: FastifyInstance) {
  function getProjectOr404(projectId: number) {
    const project = getProjectById(app.db, projectId);
    return project ?? null;
  }

  function localErrorReply(reply: FastifyReply, err: unknown) {
    if (err instanceof ProjectFileError)
      return reply.code(err.httpStatus).send({ message: err.message, code: err.code });
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      return reply.serviceUnavailable("Permission denied accessing the file");
    }
    // The client hung up mid-upload: nobody is left to read a reply, and the
    // half-written temp file is already gone (writeProjectFileFromStream).
    if (code === "ERR_STREAM_PREMATURE_CLOSE" || code === "ECONNRESET" || code === "ABORT_ERR") {
      return reply.code(400).send({ message: "Upload aborted" });
    }
    throw err;
  }

  function remoteErrorReply(reply: FastifyReply, hostId: string, err: unknown) {
    if (err instanceof HostRequestError) {
      // The agent replies to a ProjectFileError with a structured `code`.
      // A coded error is forwarded WITH its code (the panel keys off it); a
      // 404 WITHOUT one is an older agent that doesn't have
      // /internal/project-files/* at all -> 501. 401/403 stay folded into
      // 503 by forwardHostRequestError (a host token problem, not this edit).
      let parsed: { code?: unknown; message?: unknown } = {};
      try {
        parsed = JSON.parse(err.body) as typeof parsed;
      } catch {
        // non-JSON body — no code
      }
      const code = typeof parsed?.code === "string" ? parsed.code : undefined;
      if (err.statusCode === 404 && !code) {
        return reply
          .code(501)
          .send({ message: "This host's Mullion is too old for file editing — upgrade it" });
      }
      if (code && err.statusCode !== 401 && err.statusCode !== 403) {
        const message = typeof parsed.message === "string" ? parsed.message : err.message;
        return reply.code(err.statusCode).send({ message, code });
      }
      return forwardHostRequestError(reply, err);
    }
    if (isHostBusyError(err)) {
      // A saturated outbound channel is a retry-later, not a failure (#2674).
      app.log.warn({ hostId, err }, "host busy, project files temporarily unavailable");
      return reply
        .header("Retry-After", "1")
        .code(503)
        .send({ message: `Host ${hostId} is busy`, retryable: true });
    }
    app.log.warn({ hostId, err }, "host unreachable, project files unavailable");
    return replyHostUnreachable(reply, hostId, err, "the file operation");
  }

  interface Ctx {
    hostId: string;
    /** Absolute root this request operates in (project cwd, or a session's). */
    cwd: string;
  }

  // Resolves the project (and, when `sessionId` or `hostId` is given, that
  // session's cwd or that host's checkout) or sends the error itself and
  // returns null.
  async function resolveCtx(
    id: string,
    { sessionId: sessionIdRaw, hostId }: { sessionId?: unknown; hostId?: string },
    reply: FastifyReply,
  ): Promise<Ctx | null> {
    const projectId = Number(id);
    if (!Number.isInteger(projectId)) {
      reply.badRequest("Invalid project id");
      return null;
    }
    const project = getProjectOr404(projectId);
    if (!project) {
      reply.notFound();
      return null;
    }
    const noSession = sessionIdRaw === undefined || sessionIdRaw === null || sessionIdRaw === "";
    if (hostId !== undefined) {
      if (!noSession) {
        reply.badRequest(BOTH_TARGETS_MESSAGE);
        return null;
      }
      // An empty hostId is refused like any unknown one, never read as "none".
      return sendResolved(reply, await resolveExecutionContext(app, { projectId, hostId }));
    }
    if (noSession) {
      return sendResolved(
        reply,
        await resolveExecutionContext(app, { projectId, projectDefault: true }),
      );
    }
    const sessionId = Number(sessionIdRaw);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      reply.badRequest("Invalid session id");
      return null;
    }
    const session = getSessionById(app.db, sessionId);
    if (!session || session.projectId !== project.id) {
      reply.notFound("Session not found in this project");
      return null;
    }
    return sendResolved(reply, await resolveExecutionContext(app, { projectId, sessionId }));
  }

  function sendResolved(reply: FastifyReply, result: ExecutionContextResult): Ctx | null {
    if (result.ok) return { hostId: result.context.hostId, cwd: result.context.cwd };
    reply
      .code(executionContextErrorStatus(result.error.code))
      .send({ message: result.error.message });
    return null;
  }

  // The hostId-branching every route shares: run `local` against the
  // primary's filesystem, or `remote` against the project's host. A failure is
  // already answered (the reply is handed back so the caller can return it).
  async function attempt<T>(
    reply: FastifyReply,
    ctx: Ctx,
    local: (cwd: string) => T | Promise<T>,
    remote: (client: ReturnType<typeof getRemoteHostClient>, cwd: string) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; reply: FastifyReply }> {
    if (ctx.hostId === LOCAL_HOST_ID) {
      try {
        return { ok: true, value: await local(ctx.cwd) };
      } catch (err) {
        return { ok: false, reply: localErrorReply(reply, err) };
      }
    }
    try {
      return { ok: true, value: await remote(getRemoteHostClient(app, ctx.hostId), ctx.cwd) };
    } catch (err) {
      return { ok: false, reply: remoteErrorReply(reply, ctx.hostId, err) };
    }
  }

  // The usual shape: the result IS the response body (or the error reply).
  async function dispatch<T>(
    reply: FastifyReply,
    ctx: Ctx,
    local: (cwd: string) => T | Promise<T>,
    remote: (client: ReturnType<typeof getRemoteHostClient>, cwd: string) => Promise<T>,
  ) {
    const result = await attempt(reply, ctx, local, remote);
    return result.ok ? result.value : result.reply;
  }

  app.get<{
    Params: { id: string };
    Querystring: { path?: string; sessionId?: string; hostId?: string };
  }>(
    "/api/projects/:id/files",
    { ...FILES_RATE_LIMIT, schema: { params: idParams, querystring: pathQuery } },
    async (request, reply) => {
      const ctx = await resolveCtx(request.params.id, request.query, reply);
      if (!ctx) return;
      const relPath = request.query.path ?? "";
      return dispatch(
        reply,
        ctx,
        (cwd) => listProjectDir(cwd, relPath),
        (client, cwd) => client.files.listDir(cwd, relPath),
      );
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { path?: string; sessionId?: string; hostId?: string };
  }>(
    "/api/projects/:id/file",
    { ...FILES_RATE_LIMIT, schema: { params: idParams, querystring: pathQuery } },
    async (request, reply) => {
      const ctx = await resolveCtx(request.params.id, request.query, reply);
      if (!ctx) return;
      const relPath = request.query.path;
      if (!relPath) return reply.badRequest("path is required");
      return dispatch(
        reply,
        ctx,
        (cwd) => readProjectFile(cwd, relPath),
        (client, cwd) => client.files.read(cwd, relPath),
      );
    },
  );

  // Size + mtime only, for an open editor to notice a change on disk: polled
  // every few seconds per open panel, so it gets the search route's higher
  // ceiling rather than the editor's own.
  app.get<{
    Params: { id: string };
    Querystring: { path?: string; sessionId?: string; hostId?: string };
  }>(
    "/api/projects/:id/file/stat",
    {
      ...POLLED_RATE_LIMIT,
      schema: { params: idParams, querystring: pathQuery },
    },
    async (request, reply) => {
      const ctx = await resolveCtx(request.params.id, request.query, reply);
      if (!ctx) return;
      const relPath = request.query.path;
      if (!relPath) return reply.badRequest("path is required");
      return dispatch(
        reply,
        ctx,
        (cwd) => statProjectFile(cwd, relPath),
        (client, cwd) => client.files.stat(cwd, relPath),
      );
    },
  );

  // Read-only view of a file outside the project (an agent's plan under
  // ~/.claude/plans, ...), gated by Settings' externalReadRoots allowlist —
  // there is deliberately no write/list/rename/delete twin. Local hosts only:
  // a remote host's filesystem isn't covered by the primary's allowlist.
  // Only the project is resolved (for its host) — no `sessionId`: the path is
  // absolute, so a session's cwd is irrelevant, and resolveCtx would 400 a
  // worktree session whose cwd lies outside the project.
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    "/api/projects/:id/external-file",
    { ...FILES_RATE_LIMIT, schema: { params: idParams, querystring: externalPathQuery } },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const project = getProjectOr404(projectId);
      if (!project) return reply.notFound();
      const absPath = request.query.path;
      if (!absPath) return reply.badRequest("path is required");
      if (project.hostId !== LOCAL_HOST_ID) {
        return reply
          .code(501)
          .send({ message: "Opening files outside the project isn't supported on remote hosts" });
      }
      try {
        return readExternalFile(absPath, getStoredSettings(app.db).externalReadRoots);
      } catch (err) {
        return localErrorReply(reply, err);
      }
    },
  );

  app.put<{
    Params: { id: string };
    Body: {
      path: string;
      content: string;
      expectedMtimeMs?: number;
      create?: boolean;
      sessionId?: number;
      hostId?: string;
    };
  }>(
    "/api/projects/:id/file",
    { ...FILES_RATE_LIMIT, schema: writeSchema, bodyLimit: PROJECT_FILE_BODY_LIMIT },
    async (request, reply) => {
      const ctx = await resolveCtx(request.params.id, request.body, reply);
      if (!ctx) return;
      const { path: relPath, content, expectedMtimeMs, create } = request.body;
      return dispatch(
        reply,
        ctx,
        (cwd) => writeProjectFile(cwd, relPath, content, { expectedMtimeMs, create }),
        (client, cwd) => client.files.write(cwd, relPath, content, { expectedMtimeMs, create }),
      );
    },
  );

  const mkdirSchema = {
    params: idParams,
    body: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", maxLength: 4096 },
        sessionId: { type: "integer", minimum: 1 },
        hostId: { type: "string", minLength: 1 },
      },
    },
  };

  app.post<{ Params: { id: string }; Body: { path: string; sessionId?: number; hostId?: string } }>(
    "/api/projects/:id/files/mkdir",
    { ...FILES_RATE_LIMIT, schema: mkdirSchema },
    async (request, reply) => {
      const ctx = await resolveCtx(request.params.id, request.body, reply);
      if (!ctx) return;
      const relPath = request.body.path;
      return dispatch(
        reply,
        ctx,
        (cwd) => makeProjectDir(cwd, relPath),
        (client, cwd) => client.files.mkdir(cwd, relPath),
      );
    },
  );

  app.post<{
    Params: { id: string };
    Body: { from: string; to: string; sessionId?: number; hostId?: string };
  }>(
    "/api/projects/:id/files/rename",
    {
      ...FILES_RATE_LIMIT,
      schema: {
        params: idParams,
        body: {
          type: "object",
          required: ["from", "to"],
          additionalProperties: false,
          properties: {
            from: { type: "string", maxLength: 4096 },
            to: { type: "string", maxLength: 4096 },
            sessionId: { type: "integer", minimum: 1 },
            hostId: { type: "string", minLength: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const ctx = await resolveCtx(request.params.id, request.body, reply);
      if (!ctx) return;
      const { from, to } = request.body;
      return dispatch(
        reply,
        ctx,
        (cwd) => renameProjectPath(cwd, from, to),
        (client, cwd) => client.files.rename(cwd, from, to),
      );
    },
  );

  // DELETE with the path in the query (a DELETE body is unreliable through
  // proxies). Removes a file, a symlink (the link itself), or an EMPTY folder.
  app.delete<{
    Params: { id: string };
    Querystring: { path?: string; sessionId?: string; hostId?: string };
  }>(
    "/api/projects/:id/file",
    { ...FILES_RATE_LIMIT, schema: { params: idParams, querystring: pathQuery } },
    async (request, reply) => {
      const ctx = await resolveCtx(request.params.id, request.query, reply);
      if (!ctx) return;
      const relPath = request.query.path;
      if (!relPath) return reply.badRequest("path is required");
      return dispatch(
        reply,
        ctx,
        (cwd) => deleteProjectPath(cwd, relPath),
        (client, cwd) => client.files.delete(cwd, relPath),
      );
    },
  );

  // ---- Raw-byte transfer (streamed, never buffered) -------------------------
  // The body of an upload is the file itself. A parser that hands the request
  // stream through (instead of `parseAs: "buffer"`) keeps memory flat for any
  // size; Fastify then doesn't enforce `bodyLimit` for us, so the cap is
  // checked against Content-Length up front and against the bytes actually
  // received while writing. Scoped to this plugin's own encapsulated context.
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) => {
    done(null, payload);
  });

  const maxTransferBytes = () => app.config.FILE_TRANSFER_MAX_BYTES;

  app.post<{
    Params: { id: string };
    Querystring: { path?: string; sessionId?: string; hostId?: string; mkdirs?: string };
  }>(
    "/api/projects/:id/files/upload",
    {
      ...TRANSFER_RATE_LIMIT,
      schema: {
        params: idParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            path: { type: "string", maxLength: 4096 },
            sessionId: { type: "string" },
            hostId: { type: "string" },
            mkdirs: { type: "string", enum: ["1"] },
          },
        },
      },
    },
    async (request, reply) => {
      const ctx = await resolveCtx(request.params.id, request.query, reply);
      if (!ctx) return;
      const relPath = request.query.path;
      if (!relPath) {
        request.raw.resume();
        return reply.badRequest("path is required");
      }
      const body = request.body as Readable | undefined;
      if (!body || typeof body.pipe !== "function") {
        request.raw.resume();
        return reply.badRequest("expected a raw file body");
      }
      const max = maxTransferBytes();
      const declared = Number(request.headers["content-length"]);
      if (Number.isFinite(declared) && declared > max) {
        // Answer an over-cap upload without leaving its body unread (a reset
        // would hide the 413 from a client that is still sending).
        request.raw.resume();
        return reply.code(413).send({
          message: `"${relPath}" is over the ${max} byte transfer limit`,
          code: "too_large",
        });
      }
      const mkdirs = request.query.mkdirs === "1";
      // A body with no (or a false) Content-Length is counted as it arrives,
      // for a remote host too: the upload is cut off the moment it passes the
      // limit (nothing past it is forwarded), and the 413 names the limit.
      let overLimit = false;
      const limited = (): Readable => {
        let seen = 0;
        const counter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            seen += chunk.length;
            if (seen > max) {
              overLimit = true;
              cb(new Error("upload over the transfer limit"));
              return;
            }
            cb(null, chunk);
          },
        });
        body.on("error", (err) => counter.destroy(err));
        return body.pipe(counter);
      };
      return dispatch(
        reply,
        ctx,
        (cwd) => writeProjectFileFromStream(cwd, relPath, body, { maxBytes: max, mkdirs }),
        async (client, cwd) => {
          try {
            return await client.files.upload(cwd, relPath, limited(), {
              mkdirs,
              ...(Number.isFinite(declared) ? { declaredBytes: declared } : {}),
            });
          } catch (err) {
            if (!overLimit) throw err;
            // The rest of the client's body is discarded so the 413 reaches it.
            body.resume();
            throw new HostRequestError(
              ctx.hostId,
              413,
              JSON.stringify({
                message: `"${relPath}" is over the ${max} byte transfer limit`,
                code: "too_large",
              }),
            );
          }
        },
      );
    },
  );

  // Content-Disposition filename: an ASCII fallback plus the RFC 5987 form.
  function contentDisposition(name: string): string {
    const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    )}`;
  }

  app.get<{
    Params: { id: string };
    Querystring: { path?: string; sessionId?: string; hostId?: string };
  }>(
    "/api/projects/:id/files/download",
    { ...TRANSFER_RATE_LIMIT, schema: { params: idParams, querystring: pathQuery } },
    async (request, reply) => {
      const ctx = await resolveCtx(request.params.id, request.query, reply);
      if (!ctx) return;
      const relPath = request.query.path;
      if (!relPath) return reply.badRequest("path is required");
      const max = maxTransferBytes();
      const result = await attempt(
        reply,
        ctx,
        (cwd) => openProjectFileReadStream(cwd, relPath, max),
        (client, cwd) => client.files.download(cwd, relPath),
      );
      if (!result.ok) return result.reply;
      const dl = result.value;
      // Always an attachment with an opaque type: a project file (an .html, an
      // .svg) must never render as a same-origin document.
      reply
        .header("content-type", "application/octet-stream")
        .header("content-disposition", contentDisposition(dl.name))
        .header("x-content-type-options", "nosniff")
        .header("cache-control", "no-store");
      // A size the agent didn't report is left off (chunked) rather than sent
      // as 0, which would truncate the download.
      if (dl.size !== null) reply.header("content-length", String(dl.size));
      return reply.send(dl.stream);
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { q?: string; sessionId?: string; hostId?: string };
  }>(
    "/api/projects/:id/files/search",
    {
      ...POLLED_RATE_LIMIT,
      schema: {
        params: idParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            q: { type: "string", maxLength: 200 },
            sessionId: { type: "string" },
            hostId: { type: "string" },
          },
        },
      },
    },
    async (request, reply) => {
      const ctx = await resolveCtx(request.params.id, request.query, reply);
      if (!ctx) return;
      const q = request.query.q ?? "";
      return dispatch(
        reply,
        ctx,
        (cwd) => searchProjectFiles(cwd, q),
        (client, cwd) => client.files.search(cwd, q),
      );
    },
  );
}

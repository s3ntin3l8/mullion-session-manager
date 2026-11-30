import {
  normalizePreviewDestination,
  CONFIGURED_PREVIEW_POLICY,
} from "../services/preview-targets.js";
import { getPinnedDispatcher } from "../services/pinned-connect.js";
import type { FastifyInstance } from "fastify";
import { Readable } from "node:stream";
import { pingDevServer } from "./projects.js";
import { registerProbeRoutes } from "./internal-probes.js";
import {
  acceptAttachStream,
  acceptConfiguredPreviewStream,
  acceptEventsStream,
  acceptPreviewStream,
  acceptSshAgentStream,
  attachQueryError,
  configuredPreviewQueryError,
  parsePort,
  previewQueryError,
  pickLoopbackHost,
  resolveLoopbackPreviewUrl,
  withLoopbackHost,
} from "../services/internal-streams.js";
import { AGENT_CHANNEL_AUTH_HEADER } from "../services/agent-channel-tunnel.js";
import { acceptControlRelayConnection } from "../plugins/control-relay.js";
import {
  MAX_UPLOAD_BYTES,
  extensionForMime,
  matchesMagicBytes,
  saveSessionFileUpload,
  saveSessionUpload,
  uploadRetentionMs,
} from "../services/session-upload.js";
import { buildUpstreamRequestHeaders, relayFetchResponse } from "../services/http-proxy.js";
import { matchesChannelReplayToken } from "../services/internal-agent-auth.js";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, NONCE_HEADER } from "../services/request-signature.js";
import { registerBrowserRoutes } from "./internal-browser.js";
import { registerAvdRoutes } from "./internal-avds.js";
import { registerDeviceRoutes } from "./internal-devices.js";
export { buildAgentConfig } from "./internal-config.js";
import { registerConfigRoutes } from "./internal-config.js";
import { registerGitRoutes } from "./internal-git.js";
import { registerProjectFilesRoutes } from "./internal-project-files.js";
import { registerWorktreeRoutes } from "./internal-worktrees.js";
import { registerSessionRoutes } from "./internal-sessions.js";
import { registerDockerRoutes } from "./internal-docker.js";
import { INTERNAL_RATE_LIMIT } from "./internal-rate-limits.js";
import { requireWithinRoots } from "./internal-roots.js";

// A generous, explicit cap for a proxied request body — self-documenting
// more than load-bearing: Fastify's own bodyLimit check compares against
// "content-length", and the primary's own hop (preview-proxy.ts) always
// strips that header (see http-proxy.ts's HOP_BY_HOP_REQUEST_HEADERS) before
// forwarding here, so this route always sees chunked framing and Fastify's
// check never actually fires. A true cap would need to count bytes as the
// stream is piped through — left as a known gap, not attempted here.
const MAX_PREVIEW_BODY_BYTES = 50 * 1024 * 1024;

/**
 * The token-gated API a DB-less "agent" role (issue #26) exposes to a
 * primary: project discovery, actions/dock resolution, agent detection, and
 * PTY spawn/attach/terminate/liveness — all scoped to this host's own
 * filesystem and app.pty, with no DB anywhere in this module. Only
 * registered when MULLION_ROLE=agent (see src/app.ts).
 */
export async function internalRoutes(app: FastifyInstance) {
  // Every route below — including the /internal/ws/attach WS upgrade, since
  // onRequest fires before that upgrade completes (the same guarantee
  // terminal.ts's own preValidation relies on for session-status gating) —
  // requires the outbound channel's process-local replay token. This hook is
  // registered in this plugin's own encapsulated context (not via
  // fastify-plugin), so it stays scoped to /internal/* and never leaks onto
  // /health or anything else registered outside this file.
  //
  // Issue #3618 — the channel replay token is the ONLY credential accepted
  // here. The primary reaches an agent only over the outbound channel
  // (#3616), whose replay sets the token in-process, so the static-token and
  // session-bearer (+ HMAC signature) paths that only ever served inbound
  // requests are gone.
  //
  // CodeQL (js/missing-rate-limiting) flags this hook itself as "performs
  // authorization but isn't rate-limited" — a false positive: every route it
  // protects carries its own `config: { rateLimit: ... }`.
  app.addHook("onRequest", async (request, reply) => {
    if (!matchesChannelReplayToken(app, request)) {
      return reply.unauthorized("invalid or missing agent channel credential");
    }
  });

  registerConfigRoutes(app);

  // #2306 capabilities and the #2248 protocol handshake (inside this plugin's
  // auth hook, hence registered from here).
  registerProbeRoutes(app, INTERNAL_RATE_LIMIT);

  registerGitRoutes(app);
  registerProjectFilesRoutes(app);
  registerWorktreeRoutes(app);
  registerSessionRoutes(app);
  registerDockerRoutes(app);

  // The agent-side counterpart to POST /api/sessions/:id/uploads (issue
  // #68): writes a pasted/attached image under a session's cwd on THIS
  // host's filesystem — where the CLI reading it back by path actually
  // runs, for a remote-hosted project. cwd/mime travel as query params (a
  // raw-body POST has no room for a JSON envelope alongside the image
  // bytes); the request body is the image itself. cwd is confined to this
  // agent's own PROJECTS_ROOTS via resolveWithinRoots — the same barrier
  // /internal/actions, /internal/dock, and /internal/github-repo already
  // apply to a caller-supplied cwd. Unlike those read-only routes (and
  // unlike /internal/sessions/ws/attach's exec-only use of cwd), this route
  // actually creates a directory and writes a file, so an unrestricted cwd
  // here is a real filesystem-write sink, not just a read path — CodeQL
  // flagged exactly that (uncontrolled data in a path expression reaching
  // writeFileSync/mkdirSync in session-upload.ts). Scoped to this plugin's
  // own encapsulated context, so it never affects how any other route file
  // parses its own request bodies.
  app.addContentTypeParser(/^image\//, { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });
  // Generic-file mode (drag & drop of any file type): the body is the raw
  // file, the original name travels as the `name` query param.
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer" },
    (_req, body, done) => {
      done(null, body);
    },
  );

  app.post<{ Querystring: { cwd?: string; mime?: string; name?: string } }>(
    "/internal/uploads",
    { ...INTERNAL_RATE_LIMIT, bodyLimit: MAX_UPLOAD_BYTES },
    async (request, reply) => {
      const { cwd, mime, name } = request.query;
      if (!cwd) return reply.badRequest("cwd query param is required");
      if (mime && name) return reply.badRequest("mime and name are mutually exclusive");
      const resolvedCwd = requireWithinRoots(app, reply, cwd, "cwd");
      if (resolvedCwd === null) return;
      const retentionMs = uploadRetentionMs(app.config);
      // Same signal as POST /api/sessions/:id/uploads: generic mode is chosen
      // by Content-Type, so an image Content-Type can never reach it (and skip
      // the magic-byte check) just by adding a `name`.
      const isGenericFile =
        request.headers["content-type"]?.split(";")[0]?.trim() === "application/octet-stream";
      if (isGenericFile) {
        if (!name) return reply.badRequest("name query param is required for a generic upload");
        if (!Buffer.isBuffer(request.body)) return reply.badRequest("expected a raw file body");
        return { path: saveSessionFileUpload(resolvedCwd, request.body, name, retentionMs) };
      }
      if (!mime) return reply.badRequest("mime query param is required for an image upload");
      if (!extensionForMime(mime)) return reply.badRequest(`Unsupported image type: ${mime}`);
      if (!Buffer.isBuffer(request.body)) return reply.badRequest("expected a raw image body");
      // Content check, not just Content-Type: rejects a body whose actual
      // leading bytes don't match the claimed image format — a client can't
      // smuggle arbitrary content onto disk under an image mime type.
      if (!matchesMagicBytes(request.body, mime)) {
        return reply.badRequest("File content does not match the declared image type");
      }

      const uploadPath = saveSessionUpload(resolvedCwd, request.body, mime, retentionMs);
      return { path: uploadPath };
    },
  );

  // The DB-less counterpart to /ws/terminal (terminal.ts): the primary
  // resolves `cwd`/`command` from its own DB (a session's row, falling back
  // to its project's), then passes them straight through as query params —
  // this agent has nowhere else to get them from. Everything past that is
  // identical: attachSocketToSession's getOrCreate is the same idempotent
  // spawn-or-reattach /ws/terminal itself relies on for the post-restart
  // reattach case, so this endpoint needs no separate "attach only, don't
  // spawn" variant.
  app.get(
    "/internal/ws/attach",
    {
      websocket: true,
      config: INTERNAL_RATE_LIMIT.config,
      preValidation: async (request, reply) => {
        const error = attachQueryError(request.query as Record<string, string | undefined>);
        if (error !== null) return reply.badRequest(error);
      },
    },
    (socket, req) => {
      acceptAttachStream(app, socket, req.query as Record<string, string | undefined>);
    },
  );

  // The DB-less counterpart to /ws/events (routes/events.ts) — issue #166's
  // multi-host twin. The primary opens one of these per registered remote
  // host and relays its events into its own aggregated /ws/events stream
  // (see events.ts's own comment on that relay). Mostly no query params:
  // like the primary's own /ws/events, this is one aggregated stream
  // covering every session THIS agent tracks, not a per-session attach —
  // attachLocalEventsSocket is the exact same shared core the primary's own
  // route uses, just reused against this agent's own app.pty instead.
  //
  // Issue #1459 — the one opt-in exception: `?cursors=1`, set only by a NEW
  // primary's own relayRemoteEventsHost (routes/events.ts,
  // RemoteHostClient.streams.events's own doc comment explains why this is
  // opt-in rather than unconditional). When present, this ALSO sends this
  // agent's own `cursors` frame first and joins this agent's own
  // seenSubscribers broadcast set — attachCursorsAndSeenBroadcast is the
  // exact same helper attachAggregatedEventsSocket (routes/events.ts) uses
  // for the primary's own local browsers, reused here against THIS agent's
  // own `app` (a distinct FastifyInstance from the primary's, so the
  // broadcast set this joins is scoped to this agent's own internal
  // connections, never leaking across processes). Without the flag (an old
  // primary, or a primary not currently relaying with cursors on), behavior
  // is byte-for-byte unchanged from before this issue.
  app.get<{ Querystring: { cursors?: string } }>(
    "/internal/ws/events",
    { websocket: true, config: INTERNAL_RATE_LIMIT.config },
    (socket, req) => acceptEventsStream(app, socket, req.query),
  );

  // Issue #820 — the agent-side half of the SSH-agent bridge's fan-out
  // leg: the primary dials THIS route (mirroring /internal/ws/attach and
  // /internal/ws/events above — an agent never dials out for its own
  // sake, the primary always dials in) to carry SSH-agent-protocol
  // traffic for whatever local unix-socket connections this agent's own
  // ssh-agent.sock (plugins/ssh-agent.ts, PR5a's materializeSshAgentSocket)
  // accepts. Registered inside internalRoutes() like every other
  // /internal/ws/* route specifically to inherit its bearer+signing
  // onRequest gate (see this function's own top-of-file comment) — a
  // route registered outside that scope would be unauthenticated.
  //
  // Load-bearing invariant for whatever primary-side code eventually dials
  // this (PR5c): it must dial ONLY when a bridge is actually connected for
  // THIS agent host, and must disconnect promptly when that bridge goes
  // away. This route has no independent way to know whether a real laptop
  // helper is reachable on the other end — the sole signal a locally
  // materialized socket's `openChannel` callback (ssh-agent-socket.ts) has
  // for "no bridge reachable, close immediately" is whether ANY primary
  // connection is currently live here at all. Dialing in eagerly, for a
  // health check, or before actually confirming a bridge is live would
  // silently defeat that fail-fast behavior and hang a connecting `ssh`
  // client instead.
  app.get(
    "/internal/ws/ssh-agent",
    { websocket: true, config: INTERNAL_RATE_LIMIT.config },
    (socket) => acceptSshAgentStream(app, socket),
  );

  // Issue #1656 — the agent half of the control relay's transport: the
  // primary dials THIS route (an agent never dials out) and the mux it
  // carries is what relay.sock (plugins/control-relay.ts) opens a channel on
  // for each session connection. Inside internalRoutes() for the same reason
  // as /internal/ws/ssh-agent above: it inherits the bearer + signing gate.
  // Even parity here, odd on the primary's dial (control-relay-fanout.ts).
  app.get(
    "/internal/ws/control-relay",
    { websocket: true, config: INTERNAL_RATE_LIMIT.config },
    (socket) => acceptControlRelayConnection(app, socket),
  );

  // CodeQL alert #434 (request-forgery) dismissed as a false positive:
  // private/LAN access by the authenticated primary is intentional here.
  // URL validation + DNS pinning + manual redirects constrain that access.
  // Named project settings explicitly authorize destinations beyond loopback.
  // This is a separate authenticated transport: legacy preview routes retain
  // their literal-loopback contract. The primary resolves a saved target ID;
  // browser callers cannot supply this URL through the public preview API.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_req, payload, done) => done(null, payload));
    scope.all<{ Querystring: { url?: string } }>(
      "/internal/configured-preview",
      { ...INTERNAL_RATE_LIMIT, bodyLimit: MAX_PREVIEW_BODY_BYTES },
      async (request, reply) => {
        reply.header("x-mullion-preview-transport", "named");
        const destination = normalizePreviewDestination(request.query.url ?? "");
        if (!destination) return reply.badRequest("Invalid configured preview destination");
        const upstream = new URL(destination);
        const headers = buildUpstreamRequestHeaders(request, upstream.host, [
          "authorization",
          AGENT_CHANNEL_AUTH_HEADER,
          SIGNATURE_HEADER,
          TIMESTAMP_HEADER,
          NONCE_HEADER,
        ]);
        const body =
          request.body instanceof Readable
            ? {
                body: Readable.toWeb(request.body) as ReadableStream<Uint8Array>,
                duplex: "half" as const,
              }
            : {};
        try {
          const response = await fetch(upstream, {
            method: request.method,
            headers,
            ...body,
            redirect: "manual",
            dispatcher: getPinnedDispatcher(CONFIGURED_PREVIEW_POLICY),
            signal: AbortSignal.timeout(30_000),
          } as RequestInit & { duplex?: "half" });
          return relayFetchResponse(reply, request.method, response, null);
        } catch {
          request.raw.resume();
          return reply.badGateway("Configured preview destination is unreachable");
        }
      },
    );
  });
  app.get(
    "/internal/ws/configured-preview",
    {
      websocket: true,
      config: INTERNAL_RATE_LIMIT.config,
      preValidation: async (request, reply) => {
        const error = configuredPreviewQueryError(request.query as { url?: string });
        if (error !== null) return reply.badRequest(error);
      },
    },
    (socket, request) =>
      acceptConfiguredPreviewStream(app, socket, request.query as { url: string }),
  );

  // The two-hop preview proxy's agent-side half (issue #28 phase 6): the
  // primary's own preview-proxy.ts forwards a browser's preview request
  // here instead of dialing a remote-hosted project's dev server directly
  // (which it has no network path to) — this agent dials it instead, on
  // its own loopback only (see resolveLoopbackPreviewUrl above). `*` is
  // Fastify's wildcard, always preceded by a literal "/" — safe because
  // the primary's own upstreamUrl.pathname (preview-proxy.ts's
  // buildUpstreamUrl) always starts with "/", so the request path here
  // always has one too, even for the dev server's own root ("/internal/
  // preview/5173/").
  //
  // Registered in its own encapsulated child context, not directly on
  // `app`, specifically so it can install a raw-passthrough content-type
  // parser without disturbing how any *other* /internal/* route (JSON
  // bodies, or the image/* parser above) parses its own body — a Fastify
  // child inherits its parent's hooks/decorators (including the bearer-
  // token onRequest check registered at the top of this function) but its
  // own addContentTypeParser calls stay scoped to itself. Removing every
  // inherited parser first, then adding a single "*" one, matters: adding
  // "*" alone would leave the inherited application/json parser still
  // winning for a JSON-Content-Type body, handing this handler an already-
  // parsed object it would have to lossily re-serialize rather than the
  // exact bytes the dev server needs.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_req, payload, done) => {
      done(null, payload);
    });

    scope.all<{ Params: { port: string } }>(
      "/internal/preview/:port/*",
      { ...INTERNAL_RATE_LIMIT, bodyLimit: MAX_PREVIEW_BODY_BYTES },
      async (request, reply) => {
        const port = parsePort(request.params.port);
        if (port === null) return reply.badRequest("port must be 1-65535");

        // request.raw.url, not Fastify's own decoded wildcard param: the
        // exact bytes the primary sent (including the query string, which a
        // wildcard route param wouldn't include) are what matter here, not
        // a re-encoded reconstruction of them.
        const prefix = `/internal/preview/${request.params.port}`;
        const rawUrl = request.raw.url ?? "/";
        const rest = rawUrl.startsWith(prefix) ? rawUrl.slice(prefix.length) : "/";

        const loopbackUrl = resolveLoopbackPreviewUrl(rest || "/", port);
        if (!loopbackUrl) return reply.badRequest("invalid preview path");
        // A dev server bound to ::1 alone (Vite on macOS) refuses 127.0.0.1.
        const upstreamUrl = withLoopbackHost(loopbackUrl, await pickLoopbackHost(port));

        // Strips the caller's own "authorization" header — the bearer token
        // this same request just authenticated with — before it reaches
        // arbitrary project dev-server code (see buildUpstreamRequestHeaders'
        // own comment on why this exclusion exists).
        // Over the outbound channel the replay also carries this agent's own
        // process-local token; it must not reach a dev server either.
        const headers = buildUpstreamRequestHeaders(request, upstreamUrl.host, [
          "authorization",
          AGENT_CHANNEL_AUTH_HEADER,
        ]);
        const body =
          request.body instanceof Readable
            ? {
                body: Readable.toWeb(request.body) as ReadableStream<Uint8Array>,
                duplex: "half" as const,
              }
            : {};

        let upstreamResponse: Response;
        try {
          upstreamResponse = await fetch(upstreamUrl, {
            method: request.method,
            headers,
            ...body,
            // Never auto-follow — forward the redirect to the primary (and,
            // from there, the browser) as-is, same posture as
            // preview-proxy.ts's own local-case fetch.
            redirect: "manual",
          } as RequestInit & { duplex?: "half" });
        } catch (err) {
          request.raw.resume();
          app.log.warn({ err, port }, "internal preview proxy: upstream unreachable");
          return reply.badGateway(`dev server on port ${port} is unreachable`);
        }
        // Never rewritten here — only the primary (preview-proxy.ts) knows
        // the browser's own URL space (including a devServerUrl's base-path
        // prefix); relativizing at this hop against this agent's loopback
        // origin instead would double up that prefix once the primary later
        // relativizes again. See http-proxy.ts's relativizeUpstreamLocation.
        return relayFetchResponse(reply, request.method, upstreamResponse, null);
      },
    );
  });

  // The WS analog of /internal/preview/:port/* above, for a remote-hosted
  // project's HMR connection (issue #28 phase 6) — port and the dev
  // server's own path+query travel as query params (a WS upgrade request
  // has no body), validated and resolved against this agent's own loopback
  // by the same resolveLoopbackPreviewUrl before the handshake completes.
  app.get(
    "/internal/ws/preview",
    {
      websocket: true,
      config: INTERNAL_RATE_LIMIT.config,
      preValidation: async (request, reply) => {
        const error = previewQueryError(request.query as Record<string, string | undefined>);
        if (error !== null) return reply.badRequest(error);
      },
    },
    (socket, req) =>
      acceptPreviewStream(app, socket, req.query as Record<string, string | undefined>),
  );

  registerBrowserRoutes(app, INTERNAL_RATE_LIMIT);
  registerDeviceRoutes(app, INTERNAL_RATE_LIMIT);
  registerAvdRoutes(app, INTERNAL_RATE_LIMIT);

  // No project lookup here — dev-server-status is a live TCP/HTTP probe of
  // this agent's own loopback, not a DB read (this agent has no DB; see
  // src/app.ts's MULLION_ROLE === "agent" branch). The primary already holds
  // the project row and resolves devServerUrl into a port + scheme itself
  // (src/routes/projects.ts), forwarding only those — never the full URL or
  // host — same trust rule preview-proxy.ts's own remote dispatch follows
  // (src/db/schema.ts's projects table comment: "only the port is forwarded,
  // never the host"). A caller-supplied hostname here would turn this route
  // into a TCP-connect probe of arbitrary hosts reachable from the agent.
  app.get<{ Querystring: { port: string; scheme: string } }>(
    "/internal/dev-server-status",
    { ...INTERNAL_RATE_LIMIT },
    async (request, reply) => {
      const port = parsePort(request.query.port);
      if (port === null) return reply.badRequest("port must be 1-65535");
      const scheme = request.query.scheme;
      if (scheme !== "http" && scheme !== "https") {
        return reply.badRequest("scheme must be 'http' or 'https'");
      }

      const online = await pingDevServer(`${scheme}://${await pickLoopbackHost(port)}:${port}`);
      return { online };
    },
  );
}

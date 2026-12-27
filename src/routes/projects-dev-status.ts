// A project's dev-server URL: the shape rule its writes are validated by, and
// the liveness probe behind GET /api/projects/:id/dev-server-status, split out
// of routes/projects.ts (#3690).
import type { FastifyInstance } from "fastify";
import net from "node:net";
import { getProjectById } from "../services/project-store.js";
import { resolveDevServerHostId } from "../services/dev-server-host.js";
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import { getRemoteHostClient, HostRequestError } from "../services/remote-host-client.js";
import { portFromUrl } from "../services/preview-upstream.js";

// Issue #28's per-project dev-server field — the authoritative, manually-set
// fallback the preview proxy resolves against (auto-discovery, a later
// phase, only ever pre-fills this; it never overrides it). Accepts either a
// bare port, since "the project's dev server" is usually all a user actually
// knows, or a full URL for the uncommon case (non-default host/path). This
// only checks shape (a well-formed port/URL) — it deliberately does not
// reject a host component like "http://localhost:5173" for a remote-hosted
// project, because that host is never actually used for one: the preview
// proxy forces the connection to the owning agent's own loopback and only
// forwards the port/path from here (see schema.ts's devServerUrl comment).
const DEV_SERVER_PORT_ONLY = /^\d{1,5}$/;

/** The single shape parser both isValidDevServerUrl (write-time, below) and
 * dev-server-status's remote branch (read-time — resolving what to forward
 * to the agent) build on. Hermes review, PR #533: one implementation is what
 * stops the two from drifting apart, which is exactly what happened before
 * this PR (the write-time validator never range-checked a full URL's port;
 * the read-time need introduced here does). Accepts a bare port or a full
 * http(s) URL, range-checking the port either way; returns null for
 * anything that parses as neither shape. The host is deliberately dropped
 * from the return value: for a remote-hosted project the agent always
 * probes its own loopback, never a caller-supplied host (see
 * dev-server-status's own comment, and schema.ts's devServerUrl comment —
 * "only the port is forwarded, never the host"). */
function parseDevServerTarget(value: string): { port: number; scheme: "http" | "https" } | null {
  if (DEV_SERVER_PORT_ONLY.test(value)) {
    const port = Number(value);
    return port >= 1 && port <= 65535 ? { port, scheme: "http" } : null;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const port = portFromUrl(url);
    if (port < 1 || port > 65535) return null;
    return { port, scheme: url.protocol === "https:" ? "https" : "http" };
  } catch {
    return null;
  }
}

// Exported for routes/sessions.ts's dev-server accept route (issue #404),
// which patches this same column via the same validation rule.
export function isValidDevServerUrl(value: string): boolean {
  return parseDevServerTarget(value) !== null;
}

export async function projectsDevStatusRoute(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>(
    "/api/projects/:id/dev-server-status",
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const project = getProjectById(app, projectId);
      if (!project) return reply.notFound("Project not found");

      if (!project.devServerUrl) {
        return { online: false };
      }

      // The dev server runs where its preview control does, which a start can
      // place on another host than the project's own (#3425).
      const devServerHostId = await resolveDevServerHostId(app, project);
      if (devServerHostId !== LOCAL_HOST_ID) {
        // Only the port (+ scheme) is resolved and forwarded — never the
        // full URL or host — so a remote-hosted project can't turn this
        // route into a TCP-connect probe of arbitrary hosts reachable from
        // the agent. Same rule preview-proxy.ts already applies to remote
        // previews (portFromUrl, imported above).
        const target = parseDevServerTarget(project.devServerUrl);
        if (!target) return { online: false };
        try {
          return await getRemoteHostClient(app, devServerHostId).config.devServerStatus(
            target.port,
            target.scheme,
          );
        } catch (err) {
          // This route's whole contract is a boolean, so an unreachable
          // agent or a version-skewed one rejecting the (new) query-param
          // shape both collapse to "not online" rather than a 500 — same
          // "never propagate a proxy failure as this route's own 500"
          // posture as the currentBranch/ruleFiles remote lookups in projects.ts,
          // just returning false here instead of omitting a field, since
          // there's no partial-response shape for a single boolean. Logged
          // distinctly (Hermes review, PR #533) so "agent never responded"
          // is still distinguishable from "agent responded and rejected."
          const message =
            err instanceof HostRequestError
              ? "agent rejected dev-server-status request, reporting offline"
              : "host unreachable, reporting dev-server-status offline";
          app.log.warn({ hostId: devServerHostId, projectId, err }, message);
          return { online: false };
        }
      }

      // Local: a bare port means "this same machine" (isValidDevServerUrl's
      // own comment) — pingDevServer needs a real URL, so resolve it the
      // same way preview-upstream.ts's resolveUpstreamBase does for a local
      // target. A full URL is honored as-is, including its own host (this
      // process trusts itself, same admin-trust level as the hosts routes)
      // — only the remote branch above restricts to a bare
      // port/scheme, never a caller-supplied host.
      const localUrl = DEV_SERVER_PORT_ONLY.test(project.devServerUrl)
        ? `http://127.0.0.1:${project.devServerUrl}`
        : project.devServerUrl;
      const online = await pingDevServer(localUrl);
      return { online };
    },
  );
}

export function pingDevServer(urlStr: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const url = new URL(urlStr);
      const port = url.port ? parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80;
      // A URL keeps the brackets of an IPv6 literal; net.connect wants it bare.
      const host = url.hostname.replace(/^\[|\]$/g, "") || "localhost";
      const socket = net.connect({ host, port, timeout: timeoutMs }, () => {
        // For HTTP URLs, send a HEAD request to verify the server is
        // responding to HTTP, not just accepting TCP connections.
        // For HTTPS, TLS makes an inline request unworkable without the
        // tls module, so fall back to TCP-level only.
        if (url.protocol === "https:") {
          socket.end();
          resolve(true);
          return;
        }
        socket.write(`HEAD / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      });
      let responded = false;
      socket.on("data", (chunk: Buffer) => {
        if (responded) return;
        const text = chunk.toString("latin1");
        if (text.startsWith("HTTP/")) {
          responded = true;
          socket.end();
          resolve(true);
        }
      });
      socket.on("error", () => {
        if (!responded) resolve(false);
      });
      socket.on("close", () => {
        if (!responded) resolve(false);
      });
      socket.on("timeout", () => {
        socket.destroy();
        if (!responded) resolve(false);
      });
    } catch {
      resolve(false);
    }
  });
}

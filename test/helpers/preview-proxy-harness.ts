import http from "node:http";
import type { AddressInfo } from "node:net";
import type { buildApp } from "../../src/app.js";

/**
 * Shared harness for the preview proxy suites (test/plugins/preview-proxy*.test.ts):
 * a stub upstream dev server, and the project/preview setup requests.
 */

export const PREVIEW_BASE_HOST = "preview.test";

let stubServer: http.Server;
export let stubPort: number;

// A fixed set the /emit-location stub route selects from by `kind` — see
// that route's own comment on why this isn't just the query param's value
// forwarded straight into the Location header.
function locationForKind(kind: string | null): string {
  switch (kind) {
    case "same-origin":
      return `http://127.0.0.1:${stubPort}/en?a=1#f`;
    case "same-origin-created":
      return `http://127.0.0.1:${stubPort}/created`;
    case "same-origin-subpath":
      return `http://127.0.0.1:${stubPort}/sub/other`;
    case "external":
      return "https://example.com/x";
    case "malformed":
      return "not a valid url ::::";
    default:
      return "";
  }
}

export async function createProjectWithDevServer(
  app: Awaited<ReturnType<typeof buildApp>>,
  devServerUrl: string | null,
  // Empty by default — only the "with PREVIEW_AUTH_REQUIRED=true" describe
  // block below needs this: it also sets MULLION_AUTH_TOKEN (required by
  // app.ts's own boot invariant once PREVIEW_AUTH_REQUIRED is on), which
  // turns authPlugin's gate on for these dashboard-host setup requests too.
  headers: Record<string, string> = {},
) {
  const created = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: {
      allowDuplicate: true,
      createDir: true,
      name: "proxy-test",
      cwd: "/tmp/preview-proxy-test",
    },
    headers,
  });
  const projectId = created.json().id as number;
  if (devServerUrl !== null) {
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { devServerUrl },
      headers,
    });
  }
  return projectId;
}

export async function createProjectPreview(
  app: Awaited<ReturnType<typeof buildApp>>,
  projectId: number,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method: "POST",
    url: "/api/previews",
    payload: { kind: "project", projectId },
    headers,
  });
  return res.json().slug as string;
}

/** Starts the stub upstream dev server on a free loopback port. */
export async function startPreviewStubServer(): Promise<void> {
  stubServer = http.createServer((req, res) => {
    if (req.url === "/redirect-me") {
      res.writeHead(302, { Location: "/elsewhere" });
      res.end();
      return;
    }
    if (req.url === "/two-cookies") {
      res.writeHead(200, {
        "set-cookie": ["a=1", "b=2"],
        "content-type": "text/plain",
      });
      res.end("cookies");
      return;
    }
    // Perf audit finding A4 — a large, uncompressed upstream response,
    // well past @fastify/compress's default 1024-byte threshold, whose
    // content-length Node computed and set automatically (a real value,
    // not hand-crafted) — see the "compresses..." test below for why
    // this needs to be a real header rather than assumed.
    if (req.url === "/big-asset.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end("x".repeat(5000));
      return;
    }
    // Query-driven so tests can request an arbitrary status/Location
    // combination (absolute same-origin, absolute base-path, external,
    // malformed, non-3xx) without a dedicated stub route per case.
    // Matched by suffix, not startsWith: a devServerUrl base path (e.g.
    // "/sub") is prepended by buildUpstreamUrl before this ever sees the
    // request, so the actual incoming path is "/sub/emit-location". The
    // emitted Location is looked up from `kind` against a fixed,
    // server-side map rather than reflected straight from the query
    // string — CodeQL's js/server-side-unvalidated-url-redirection query
    // otherwise (correctly, for real server code) flags an
    // attacker-controlled value flowing into a Location header; `kind`
    // only ever selects among these constants, never becomes the header
    // value itself.
    if (req.url && new URL(req.url, "http://placeholder").pathname.endsWith("/emit-location")) {
      const params = new URL(req.url, "http://placeholder").searchParams;
      const status = Number(params.get("status") ?? "307");
      res.writeHead(status, { Location: locationForKind(params.get("kind")) });
      res.end();
      return;
    }
    // Any method other than GET/HEAD: echo back what actually arrived
    // (method, path, headers, body) instead of the default GET-only
    // {host, path} payload below — this is what the request-body-
    // streaming and forwarded-header-stripping tests inspect.
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            headers: req.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      });
      return;
    }
    res.writeHead(200, {
      "x-frame-options": "DENY",
      "content-security-policy": "frame-ancestors 'none'",
      "x-upstream-marker": "dev-server",
      "content-type": "application/json",
    });
    // JSON, not interpolated into HTML: req.headers.host/req.url are
    // attacker-influenced in a real deployment (the whole request is
    // forwarded verbatim — see buildUpstreamRequestHeaders), and
    // CodeQL correctly flags string-interpolating them into an HTML
    // response body as a reflected-XSS pattern even though this is a
    // throwaway test stub, not the app itself.
    res.end(JSON.stringify({ host: req.headers.host, path: req.url, headers: req.headers }));
  });
  await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
  stubPort = (stubServer.address() as AddressInfo).port;
}

export async function stopPreviewStubServer(): Promise<void> {
  await new Promise<void>((resolve) => stubServer.close(() => resolve()));
}

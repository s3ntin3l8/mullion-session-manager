// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" (e.g. the `node:child_process` import a
// few lines down) — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  PNG_BYTES,
  createProject,
  createSession,
  mockSpawnModule,
  opencodeTransferMock,
  setupSessionsRouteLifecycle,
} from "../helpers/sessions-routes.js";
import { GET, POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// Session creation spawns real OS processes (systemd-run, dtach) via
// PtyManager — faked here the same way as test/helpers/pty-manager-harness.ts,
// so these files exercise the route/DB layer without depending on a real
// systemd --user session existing in CI. See that file for why.
//
// Each spawned fake PTY's onData listener array is captured here (not just
// created and discarded) so a scrollback-identity test can push real,
// distinguishable output through a specific session's PTY after the fact —
// see the "returns the base64-encoded scrollback buffer" test in test/routes/sessions-read.test.ts.
// `ptyMock.spawnedPtys[n].emitData(...)` (mock-pty.ts's listener-capturing
// variant) replaces the pre-split file's hand-rolled `fakePtyListeners` array.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));

// Issue #1733 — the agent's own argv reaches the dtach MASTER's spawn (the
// child_process one), not the attach client's node-pty spawn, so the mock's
// calls have to be reachable from the test.
vi.mock("node:child_process", async (importOriginal) => mockSpawnModule(await importOriginal()));

// Issue #271 follow-up — the opencode session transfer's own subprocess
// calls would otherwise hang; see mockSpawnModule's and opencodeTransferMock's
// doc comments in test/helpers/sessions-routes.ts.
vi.mock("../../src/services/opencode-session-transfer.js", () => opencodeTransferMock());

// This suite's own database, reset between tests — no test in this file can
// see another's rows, and no mock state leaks from one test into the next
// (see test/helpers/sessions-routes.ts).
setupSessionsRouteLifecycle("uploads");

type App = Awaited<ReturnType<typeof buildTestApp>>;

const upload = (
  app: App,
  sessionId: number,
  headers: { [name: string]: string | undefined },
  payload: Buffer,
) => POST(app, `/api/sessions/${sessionId}/uploads`, payload, headers as Record<string, string>);
const PNG = { "content-type": "image/png" };
const OCTET = { "content-type": "application/octet-stream" };

/** An app with one bash session in a throwaway project at /tmp. */
async function withSession() {
  const app = await buildTestApp();
  const projectId = await createProject(app);
  return { app, sessionId: (await createSession(app, projectId)).json().id as number };
}

/**
 * An app with one bash session in a project whose cwd is a fresh temp dir
 * (removed when the test finishes). `prepare` runs on that dir before the
 * project is created.
 */
async function withSessionInTempCwd(prefix: string, prepare?: (cwd: string) => void) {
  const app = await buildTestApp();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
  prepare?.(cwd);
  const res = await POST(app, "/api/projects", {
    allowDuplicate: true,
    createDir: true,
    name: "upload-p",
    cwd,
  });
  const projectId = res.json().id as number;
  return { app, cwd, sessionId: (await createSession(app, projectId)).json().id as number };
}

describe("sessions route: uploading files to a session", () => {
  describe("POST /api/sessions/:id/uploads (issue #68)", () => {
    it("writes the image under the session's cwd and returns its absolute path", async () => {
      const { app, cwd, sessionId } = await withSessionInTempCwd("sessions-upload-");
      const buffer = PNG_BYTES;

      const res = await upload(app, sessionId, PNG, buffer);

      expect(res.statusCode).toBe(200);
      const { path: uploadPath } = res.json();
      expect(uploadPath.startsWith(path.join(cwd, ".mullion-uploads"))).toBe(true);
      expect(fs.readFileSync(uploadPath)).toEqual(buffer);
    });

    it("returns 409 (not 502) when .mullion-uploads is a symlink", async () => {
      const target = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-upload-target-"));
      onTestFinished(() => fs.rmSync(target, { recursive: true, force: true }));
      const { app, sessionId } = await withSessionInTempCwd("sessions-upload-symlink-", (cwd) =>
        fs.symlinkSync(target, path.join(cwd, ".mullion-uploads")),
      );
      const res = await upload(app, sessionId, PNG, PNG_BYTES);
      expect(res.statusCode).toBe(409);
      expect(fs.readdirSync(target)).toEqual([]);
    });

    it("accepts a Content-Type with a charset parameter (Hermes review, PR #106)", async () => {
      const { app, sessionId } = await withSessionInTempCwd("sessions-upload-charset-");

      const res = await upload(
        app,
        sessionId,
        { "content-type": "image/png; charset=binary" },
        PNG_BYTES,
      );

      expect(res.statusCode).toBe(200);
      const { path: uploadPath } = res.json();
      expect(uploadPath.endsWith(".png")).toBe(true);
    });

    it("404s for an unknown session id", async () => {
      const app = await buildTestApp();
      const res = await upload(app, 999999, PNG, Buffer.from("x"));
      expect(res.statusCode).toBe(404);
    });

    for (const { title, headers, payload, status } of [
      {
        title:
          "rejects an image type outside the allow-list (matched by the content-type parser but not extensionForMime)",
        headers: { "content-type": "image/svg+xml" },
        payload: Buffer.from("<svg/>"),
        status: 400,
      },
      {
        title:
          "rejects a body whose bytes don't match the declared mime, even with an allow-listed Content-Type",
        headers: PNG,
        payload: Buffer.from("<html><script>alert(1)</script></html>"),
        status: 400,
      },
      {
        title: "400s a generic upload with a malformed percent-encoded X-Upload-Filename",
        headers: { ...OCTET, "x-upload-filename": "%E0%A4%A" },
        payload: Buffer.from("data"),
        status: 400,
      },
      {
        title: "415s a non-image content type (no matching content-type parser)",
        headers: { "content-type": "application/pdf" },
        payload: Buffer.from("x"),
        status: 415,
      },
    ])
      it(title, async () => {
        const { app, sessionId } = await withSession();
        const res = await upload(app, sessionId, headers, payload);
        expect(res.statusCode).toBe(status);
      });

    it("saves a generic file (octet-stream + X-Upload-Filename) under the sanitized original name", async () => {
      const { app, cwd, sessionId } = await withSessionInTempCwd("sessions-upload-file-");
      const body = Buffer.from("%PDF-1.4 not really");

      const res = await upload(
        app,
        sessionId,
        { ...OCTET, "x-upload-filename": encodeURIComponent("../Q3 report (final).pdf") },
        body,
      );

      expect(res.statusCode).toBe(200);
      const { path: uploadPath } = res.json();
      expect(uploadPath.startsWith(path.join(cwd, ".mullion-uploads") + path.sep)).toBe(true);
      expect(path.basename(uploadPath)).toBe("Q3_report__final_.pdf");
      expect(fs.readFileSync(uploadPath)).toEqual(body);
    });

    for (const { title, headers } of [
      {
        title: "falls back to `file` when a generic upload has no X-Upload-Filename header",
        headers: OCTET,
      },
      {
        title: "treats a present-but-empty X-Upload-Filename like an absent one",
        headers: { ...OCTET, "x-upload-filename": "" },
      },
    ])
      it(title, async () => {
        const { app, sessionId } = await withSessionInTempCwd("sessions-upload-file-");

        const res = await upload(app, sessionId, headers, Buffer.from("data"));

        expect(res.statusCode).toBe(200);
        expect(path.basename(res.json().path)).toBe("file");
      });

    it.each([
      {
        kind: "generic file",
        headers: { "content-type": "application/octet-stream", "x-upload-filename": "a.txt" },
        payload: Buffer.from("data"),
      },
      { kind: "image", headers: { "content-type": "image/png" }, payload: PNG_BYTES },
    ])(
      "prunes stale uploads in the session's cwd when a $kind lands (primary retention wiring, issue #1637)",
      async ({ headers, payload }) => {
        const { app, cwd, sessionId } = await withSessionInTempCwd("sessions-upload-prune-");
        const stale = path.join(cwd, ".mullion-uploads", "stale-uuid");
        fs.mkdirSync(stale, { recursive: true });
        const old = new Date(Date.now() - 30 * 86_400_000);
        fs.utimesSync(stale, old, old);

        const res = await upload(app, sessionId, headers, payload);

        expect(res.statusCode).toBe(200);
        expect(fs.existsSync(stale)).toBe(false);
      },
    );

    it("400s a mismatched image with the UPLOAD_IMAGE_MISMATCH code (issue #1637)", async () => {
      const { app, sessionId } = await withSession();

      const res = await upload(app, sessionId, PNG, Buffer.from("definitely not a png"));
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "UPLOAD_IMAGE_MISMATCH" });
    });

    it("502s a generic upload with UPLOAD_AGENT_OUTDATED when the agent answers 415 (issue #1637)", async () => {
      const { app, sessionId } = await withSession();
      const sessionBackendModule = await import("../../src/services/session-backend.js");
      const { HostRequestError } = await import("../../src/services/remote-host-client.js");
      const spy = vi.spyOn(sessionBackendModule, "resolveBackend");
      const fake = (status: number) =>
        ({
          uploadFile: vi.fn().mockRejectedValue(new HostRequestError("remote", status, "nope")),
          uploadImage: vi.fn().mockRejectedValue(new HostRequestError("remote", status, "nope")),
        }) as unknown as ReturnType<typeof sessionBackendModule.resolveBackend>;

      const generic = () =>
        upload(app, sessionId, { ...OCTET, "x-upload-filename": "a.pdf" }, Buffer.from("data"));
      spy.mockReturnValue(fake(415));
      const outdated = await generic();
      expect(outdated.statusCode).toBe(502);
      expect(outdated.json()).toMatchObject({ code: "UPLOAD_AGENT_OUTDATED" });

      // A 404 is ambiguous (not necessarily an old agent) — plain 502.
      spy.mockReturnValue(fake(404));
      const notFound = await generic();
      expect(notFound.statusCode).toBe(502);
      expect(notFound.json().code).toBeUndefined();

      // An image upload hitting the same agent error stays a plain 502.
      spy.mockReturnValue(fake(415));
      const image = await upload(app, sessionId, PNG, PNG_BYTES);
      expect(image.statusCode).toBe(502);
      expect(image.json().code).toBeUndefined();

      spy.mockRestore();
    });

    it("rate-limits uploads to 120 per minute per IP, returning 429 beyond that (issue #1637)", async () => {
      const app = await buildTestApp();
      const statuses: number[] = [];
      for (let i = 0; i < 121; i++) {
        statuses.push((await upload(app, 999999, PNG, PNG_BYTES)).statusCode);
      }
      expect(statuses.slice(0, 120).every((c) => c === 404)).toBe(true);
      expect(statuses[120]).toBe(429);
      // The bucket is route-scoped: uploads must not drain the shared /api
      // budget the rest of the dashboard draws on.
      const sibling = await GET(app, "/api/projects");
      expect(sibling.statusCode).toBe(200);
      expect(sibling.headers["x-ratelimit-limit"]).toBe(String(app.config.RATE_LIMIT_MAX));
      expect(Number(sibling.headers["x-ratelimit-remaining"])).toBeGreaterThan(
        app.config.RATE_LIMIT_MAX - 10,
      );
    });
  });
});

import { describe, it, expect, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  TEST_TOKEN,
  injectedOptions,
  waitUntil,
  createRealSession,
  fullScopeSocket,
  sessionScopeSocket,
  useControlSocketApp,
  ask,
} from "../helpers/control-socket.js";
import { MullionClient } from "../../src/mcp/client.mjs";
import { applySettingsPatch } from "../../src/services/settings.js";
import { setHermesKey } from "../../src/services/hermes-integration.js";

const ptyMock = createControlSocketPtyMock();
vi.mock("../../src/services/hook-adapters/codex-trust.js", () => ({
  getCodexHookTrust: () => "pending" as const,
}));
vi.mock("../../src/services/bundle-sync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isBundleSyncedFor: () => false,
}));
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockControlSocketChildProcess(await importOriginal<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");

describe("session lifecycle ops: core session, review, triage (Phase 4, #187)", () => {
  const { start, caller, pair } = useControlSocketApp(buildApp, ptyMock);

  describe("sessions.get", () => {
    it("full scope: returns the session by explicit sessionId", async () => {
      const app = await start();
      const { sessionId } = await createRealSession(app, ptyMock);
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.get", { sessionId });
      expect(reply.ok).toBe(true);
      expect(reply.status).toBe(200);
      expect((reply.result as { id: number }).id).toBe(sessionId);
      socket.destroy();
    });

    it("full scope: 400s with no sessionId — a full-scope connection has no implicit self", async () => {
      const app = await start();
      await createRealSession(app, ptyMock);
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.get");
      expect(reply).toEqual({ id: 1, ok: false, status: 400, error: "'sessionId' is required" });
      socket.destroy();
    });

    it("full scope: 400s with an empty-string sessionId, treated the same as omitted rather than a literal target", async () => {
      const app = await start();
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.get", { sessionId: "" });
      expect(reply).toEqual({ id: 1, ok: false, status: 400, error: "'sessionId' is required" });
      socket.destroy();
    });

    it("session scope: defaults to the connection's own pinned session with no sessionId given", async () => {
      const { sessionId, socket } = await caller();

      const reply = await ask(socket, "sessions.get");
      expect(reply.ok).toBe(true);
      expect((reply.result as { id: number }).id).toBe(sessionId);
      socket.destroy();
    });

    it("session scope: an explicit sessionId matching its own pin also works", async () => {
      const { sessionId, socket } = await caller();

      const reply = await ask(socket, "sessions.get", { sessionId });
      expect(reply.ok).toBe(true);
      socket.destroy();
    });

    it("session scope: rejects targeting a DIFFERENT session id", async () => {
      const { socket, otherSessionId } = await pair();

      const reply = await ask(socket, "sessions.get", { sessionId: otherSessionId });
      expect(reply).toEqual({
        id: 1,
        ok: false,
        status: 403,
        error: "session-scoped connections may only target their own session or its children",
      });
      socket.destroy();
    });

    it("full scope: 404s for an unknown session id, same as the REST route", async () => {
      const app = await start();
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.get", { sessionId: 999999 });
      expect(reply.ok).toBe(false);
      expect(reply.status).toBe(404);
      socket.destroy();
    });
  });

  describe("sessions.scrollback", () => {
    it("mode:rendered returns the screen as plain text instead of base64 (issue #2112)", async () => {
      const app = await start();
      const { sessionId } = await createRealSession(app, ptyMock);
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.scrollback", { sessionId, mode: "rendered" });
      expect(reply.ok).toBe(true);
      const result = reply.result as { text?: string; b64?: string };
      expect(result.b64).toBeUndefined();
      expect(result.text).toContain(`scrollback-marker-${sessionId}`);
      socket.destroy();
    });

    it("full scope: returns a base64 scrollback buffer for an explicit sessionId, containing that session's own output", async () => {
      const app = await start();
      const { sessionId } = await createRealSession(app, ptyMock);
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.scrollback", { sessionId });
      expect(reply.ok).toBe(true);
      const { b64 } = reply.result as { b64: string };
      expect(typeof b64).toBe("string");
      expect(Buffer.from(b64, "base64").toString("utf8")).toContain(
        `scrollback-marker-${sessionId}`,
      );
      socket.destroy();
    });

    it("session scope: defaults to its own pinned session with no sessionId given, returning that session's own output", async () => {
      const { sessionId, socket } = await caller();

      const reply = await ask(socket, "sessions.scrollback");
      expect(reply.ok).toBe(true);
      const { b64 } = reply.result as { b64: string };
      expect(Buffer.from(b64, "base64").toString("utf8")).toContain(
        `scrollback-marker-${sessionId}`,
      );
      socket.destroy();
    });

    it("session scope: rejects targeting a different session id", async () => {
      const { socket, otherSessionId } = await pair();

      const reply = await ask(socket, "sessions.scrollback", { sessionId: otherSessionId });
      expect(reply.ok).toBe(false);
      expect(reply.status).toBe(403);
      socket.destroy();
    });
  });

  describe("sessions.transcript", () => {
    // The test sessions run `bash`, which has no transcript (not-supported), so
    // these prove routing, scope and validation; the reading itself is covered
    // in test/services/session-transcript.test.ts.
    it("session scope: defaults to its own session and reaches the route (501 for a shell)", async () => {
      const { socket } = await caller();

      const reply = await ask(socket, "sessions.transcript");
      expect(reply.ok).toBe(false);
      expect(reply.status).toBe(501);
      expect(String(reply.error)).toContain("not-supported");
      socket.destroy();
    });

    it("full scope: names the session explicitly and passes the cursor options through", async () => {
      const app = await start();
      const { sessionId } = await createRealSession(app, ptyMock);
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.transcript", {
        sessionId,
        afterSeq: 3999,
        limit: 5,
        tools: true,
      });
      // Past validation and routing: the shell has no transcript.
      expect(reply.status).toBe(501);
      socket.destroy();
    });

    it("rejects a malformed afterSeq, limit or tools with a 400", async () => {
      const { socket } = await caller();

      for (const body of [
        { afterSeq: -1 },
        { afterSeq: "x" },
        { limit: 0 },
        { limit: 501 },
        { tools: "yes" },
      ]) {
        const reply = await ask(socket, "sessions.transcript", body);
        expect(reply.status).toBe(400);
      }
      socket.destroy();
    });

    it("session scope: rejects targeting a different session id", async () => {
      const { socket, otherSessionId } = await pair();

      const reply = await ask(socket, "sessions.transcript", { sessionId: otherSessionId });
      expect(reply.ok).toBe(false);
      expect(reply.status).toBe(403);
      socket.destroy();
    });
  });

  // The test project is /tmp (no git remote), so a request that is routed
  // and pinned correctly reaches the real route and stops at its own 412
  // "no GitHub remote" (once a reviewer is configured) — enough to prove scope + pinning without GitHub or
  // Hermes. The route's own behavior is covered in
  // test/routes/review-request.test.ts.
  describe("reviews.request", () => {
    it("session scope: defaults to its own pinned session and reaches the route", async () => {
      const app = await start();
      // Past the route's reviewer-configured gate, so it reaches the
      // remote lookup this test asserts on.
      applySettingsPatch(app, {
        reviewRelay: { provider: "hermes", apiUrl: "http://192.168.2.6:8643" },
      });
      setHermesKey(app, "test-key"); // pragma: allowlist secret
      const { hookToken } = await createRealSession(app, ptyMock);
      const socket = await sessionScopeSocket(app, hookToken);

      const reply = await ask(socket, "reviews.request", {});
      expect(reply.ok).toBe(false);
      expect(reply.status).toBe(412);
      expect(String(reply.error)).toContain("GitHub remote");
      socket.destroy();
    });

    it("session scope: rejects targeting a different session id", async () => {
      const { socket, otherSessionId } = await pair();

      const reply = await ask(socket, "reviews.request", { sessionId: otherSessionId });
      expect(reply.ok).toBe(false);
      expect(reply.status).toBe(403);
      socket.destroy();
    });

    it("full scope: requires an explicit sessionId", async () => {
      const app = await start();
      await createRealSession(app, ptyMock);
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "reviews.request", {});
      expect(reply.ok).toBe(false);
      expect(reply.status).toBe(400);
      socket.destroy();
    });

    it("full scope: routes an explicit sessionId and forwards prNumber to the route", async () => {
      const app = await start();
      const { sessionId } = await createRealSession(app, ptyMock);
      const injectSpy = vi.spyOn(app, "inject");
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "reviews.request", { sessionId, prNumber: 5 });
      expect(reply.status).toBe(412);
      const forwarded = injectedOptions(injectSpy).find(
        (o) => o.url === `/api/sessions/${sessionId}/review-request`,
      );
      expect(forwarded).toBeDefined();
      expect(JSON.parse(String(forwarded!.payload))).toEqual({ prNumber: 5 });
      socket.destroy();
    });
  });

  // #2102 — a worker pushes through Mullion, pinned to its own session.
  describe("tasks.push", () => {
    it("session scope: rejects pushing another session's task", async () => {
      const { socket, otherSessionId } = await pair();

      const reply = await ask(socket, "tasks.push", { sessionId: otherSessionId });
      expect(reply.ok).toBe(false);
      expect(reply.status).toBe(403);
      socket.destroy();
    });

    it("session scope: defaults to its own session and reaches the task-push route", async () => {
      const { app, sessionId, socket } = await caller();
      const injectSpy = vi.spyOn(app, "inject");

      await ask(socket, "tasks.push", {});
      const forwarded = injectedOptions(injectSpy).find(
        (o) => o.url === `/api/sessions/${sessionId}/task-push`,
      );
      expect(forwarded).toBeDefined();
      expect(forwarded!.method).toBe("POST");
      socket.destroy();
    });

    it("full scope: requires an explicit sessionId", async () => {
      const app = await start();
      await createRealSession(app, ptyMock);
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "tasks.push", {});
      expect(reply.ok).toBe(false);
      expect(reply.status).toBe(400);
      socket.destroy();
    });
  });

  // #4620 — a feature build's orchestrator, pinned to its own session.
  describe.each([
    ["tasks.stop", "task-stop", { kind: "plan", note: "read it" }],
    ["tasks.done", "task-done", {}],
  ])("%s", (op, route, body) => {
    it("session scope: reaches its own route and refuses another session", async () => {
      const { app, sessionId, socket, otherSessionId } = await pair();
      const injectSpy = vi.spyOn(app, "inject");

      await ask(socket, op, body);
      expect(
        injectedOptions(injectSpy).find((o) => o.url === `/api/sessions/${sessionId}/${route}`),
      ).toBeDefined();

      expect((await ask(socket, op, { ...body, sessionId: otherSessionId }, 2)).status).toBe(403);
      socket.destroy();
    });
  });

  describe("repo and branch targeting", () => {
    // Each op forwards only the target fields the caller set, as the
    // route's own body/query, so the route's schema is the one validator.
    const forwardedTo = async (op: string, body: Record<string, unknown>, urlPart: string) => {
      const app = await start();
      const { sessionId } = await createRealSession(app, ptyMock);
      const injectSpy = vi.spyOn(app, "inject");
      const socket = await fullScopeSocket(app);

      await ask(socket, op, { sessionId, ...body });
      socket.destroy();
      return injectedOptions(injectSpy).find((o) =>
        o.url?.startsWith(`/api/sessions/${sessionId}/${urlPart}`),
      );
    };

    it("reviews.request forwards repo and branch with prNumber", async () => {
      const forwarded = await forwardedTo(
        "reviews.request",
        { prNumber: 7, repo: "acme/.github", branch: "feat/ci", ignored: "x" },
        "review-request",
      );
      expect(JSON.parse(String(forwarded!.payload))).toEqual({
        prNumber: 7,
        repo: "acme/.github",
        branch: "feat/ci",
      });
    });

    it("reviews.request forwards force", async () => {
      const request = await forwardedTo(
        "reviews.request",
        { prNumber: 7, force: true },
        "review-request",
      );
      expect(JSON.parse(String(request!.payload))).toEqual({ prNumber: 7, force: true });
    });

    it("reviews.status never forwards force (it is a request-only override)", async () => {
      const status = await forwardedTo(
        "reviews.status",
        { prNumber: 7, force: true },
        "review-request",
      );
      expect(status!.url).toContain("prNumber=7");
      expect(status!.url).not.toContain("force");
    });

    it("reviews.status puts the target fields in the query string, encoded", async () => {
      const forwarded = await forwardedTo(
        "reviews.status",
        { repo: "acme/.github", branch: "feat/a b" },
        "review-request",
      );
      expect(forwarded!.method).toBe("GET");
      expect(forwarded!.url).toMatch(/\?repo=acme%2F\.github&branch=feat%2Fa%20b$/);
    });

    it("reviews.status keeps a bare URL when nothing is targeted", async () => {
      const forwarded = await forwardedTo("reviews.status", {}, "review-request");
      expect(forwarded!.url).toMatch(/\/review-request$/);
    });

    it("triage.request forwards repo only", async () => {
      const request = await forwardedTo(
        "triage.request",
        { issueNumber: 5, repo: "acme/.github", branch: "dropped" },
        "triage-request",
      );
      expect(JSON.parse(String(request!.payload))).toEqual({
        issueNumber: 5,
        repo: "acme/.github",
      });
    });

    it("triage.status forwards repo only, in the query", async () => {
      const status = await forwardedTo(
        "triage.status",
        { issueNumber: 5, repo: "acme/.github", branch: "dropped" },
        "triage-request",
      );
      expect(status!.url).toMatch(/\?issueNumber=5&repo=acme%2F\.github$/);
    });
  });

  describe("reviews.status / reviews.stop", () => {
    it("session scope: status routes to its own pinned session's review-request GET", async () => {
      const app = await start();
      applySettingsPatch(app, {
        reviewRelay: { provider: "hermes", apiUrl: "http://192.168.2.6:8643" },
      });
      setHermesKey(app, "test-key"); // pragma: allowlist secret
      const { hookToken, sessionId } = await createRealSession(app, ptyMock);
      const injectSpy = vi.spyOn(app, "inject");
      const socket = await sessionScopeSocket(app, hookToken);

      const reply = await ask(socket, "reviews.status", { prNumber: 5 });
      expect(reply.status).toBe(412); // past the reviewer gate, stops at "no GitHub remote"
      const forwarded = injectedOptions(injectSpy).find((o) =>
        o.url?.startsWith(`/api/sessions/${sessionId}/review-request`),
      );
      expect(forwarded).toMatchObject({
        method: "GET",
        url: `/api/sessions/${sessionId}/review-request?prNumber=5`,
      });
      socket.destroy();
    });

    it("session scope: status without a prNumber sends no query string", async () => {
      const { app, sessionId, socket } = await caller();
      const injectSpy = vi.spyOn(app, "inject");

      await ask(socket, "reviews.status", {});
      expect(
        injectedOptions(injectSpy).some(
          (o) => o.url === `/api/sessions/${sessionId}/review-request`,
        ),
      ).toBe(true);
      socket.destroy();
    });

    it("session scope: stop requires a runId and rejects targeting another session", async () => {
      const { socket, otherSessionId } = await pair();

      expect((await ask(socket, "reviews.stop", {})).status).toBe(400);

      expect(
        (await ask(socket, "reviews.stop", { runId: "r", sessionId: otherSessionId }, 2)).status,
      ).toBe(403);
      socket.destroy();
    });

    it("session scope: stop forwards the runId for the pinned session", async () => {
      const { app, sessionId, socket } = await caller();
      const injectSpy = vi.spyOn(app, "inject");

      await ask(socket, "reviews.stop", { runId: "run_1" });
      const forwarded = injectedOptions(injectSpy).find(
        (o) => o.url === `/api/sessions/${sessionId}/review-stop`,
      );
      expect(JSON.parse(String(forwarded!.payload))).toEqual({ runId: "run_1" });
      socket.destroy();
    });
  });

  describe("triage.request / triage.status", () => {
    it("session scope: triage.request reaches the route for the pinned session", async () => {
      const app = await start();
      applySettingsPatch(app, {
        reviewRelay: { provider: "hermes", apiUrl: "http://192.168.2.6:8643" },
      });
      setHermesKey(app, "test-key"); // pragma: allowlist secret
      const { hookToken, sessionId } = await createRealSession(app, ptyMock);
      const injectSpy = vi.spyOn(app, "inject");
      const socket = await sessionScopeSocket(app, hookToken);

      const reply = await ask(socket, "triage.request", { issueNumber: 12 });
      // Past the reviewer gate, stopped by the route's own "no GitHub remote".
      expect(reply.status).toBe(412);
      const forwarded = injectedOptions(injectSpy).find(
        (o) => o.url === `/api/sessions/${sessionId}/triage-request`,
      );
      expect(forwarded).toMatchObject({ method: "POST" });
      expect(JSON.parse(String(forwarded!.payload))).toEqual({ issueNumber: 12 });
      socket.destroy();
    });

    it("session scope: triage.status forwards the issue number", async () => {
      const { app, sessionId, socket } = await caller();
      const injectSpy = vi.spyOn(app, "inject");

      await ask(socket, "triage.status", { issueNumber: 12 });
      const forwarded = injectedOptions(injectSpy).find((o) =>
        o.url?.startsWith(`/api/sessions/${sessionId}/triage-request`),
      );
      expect(forwarded).toMatchObject({
        method: "GET",
        url: `/api/sessions/${sessionId}/triage-request?issueNumber=12`,
      });
      socket.destroy();
    });

    it("session scope: requires an issueNumber", async () => {
      const { socket } = await caller();

      expect((await ask(socket, "triage.request", {})).status).toBe(400);

      expect((await ask(socket, "triage.status", { issueNumber: 0 }, 2)).status).toBe(400);
      socket.destroy();
    });

    it("session scope: rejects targeting a different session id", async () => {
      const { socket, otherSessionId } = await pair();

      expect(
        (await ask(socket, "triage.request", { issueNumber: 12, sessionId: otherSessionId }))
          .status,
      ).toBe(403);
      socket.destroy();
    });
  });

  describe("sessions.rename", () => {
    it("full scope: renames by explicit sessionId", async () => {
      const app = await start();
      const { sessionId } = await createRealSession(app, ptyMock);
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.rename", { sessionId, name: "renamed" });
      expect(reply.ok).toBe(true);
      expect((reply.result as { name: string }).name).toBe("renamed");
      socket.destroy();
    });

    it("session scope: renames its own pinned session with no sessionId given", async () => {
      const { socket } = await caller();

      const reply = await ask(socket, "sessions.rename", { name: "self" });
      expect(reply.ok).toBe(true);
      expect((reply.result as { name: string }).name).toBe("self");
      socket.destroy();
    });

    it("400s when 'name' is missing", async () => {
      const app = await start();
      const { sessionId } = await createRealSession(app, ptyMock);
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.rename", { sessionId });
      expect(reply).toEqual({ id: 1, ok: false, status: 400, error: "'name' is required" });
      socket.destroy();
    });

    it("session scope: rejects renaming a different session id", async () => {
      const { socket, otherSessionId } = await pair();

      const reply = await ask(socket, "sessions.rename", { sessionId: otherSessionId, name: "x" });
      expect(reply.ok).toBe(false);
      expect(reply.status).toBe(403);
      socket.destroy();
    });
  });

  describe("sessions.create", () => {
    it("full scope: creates a session", async () => {
      const app = await start();
      const project = await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
        payload: { allowDuplicate: true, createDir: true, name: "p2", cwd: "/tmp" },
      });
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.create", {
        projectId: project.json().id,
        command: "bash",
      });
      expect(reply.ok).toBe(true);
      expect(reply.status).toBe(201);
      socket.destroy();
    });

    it("reshapes the REST route's own validation error (missing projectId) into the socket's error envelope", async () => {
      const app = await start();
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.create", { command: "bash" });
      expect(reply.ok).toBe(false);
      expect(reply.status).toBe(400);
      expect(typeof reply.error).toBe("string");
      socket.destroy();
    });
  });

  describe("sessions.kill", () => {
    it("full scope: kills by explicit sessionId", async () => {
      const app = await start();
      const { sessionId } = await createRealSession(app, ptyMock);
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.kill", { sessionId });
      expect(reply).toEqual({ id: 1, ok: true, status: 204, result: "" });
      socket.destroy();
    });

    it("full scope: 400s with no sessionId", async () => {
      const app = await start();
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.kill");
      expect(reply).toEqual({ id: 1, ok: false, status: 400, error: "'sessionId' is required" });
      socket.destroy();
    });

    it("full scope: 400s with an empty-string sessionId, rather than reaching app.inject() with an empty path segment", async () => {
      const app = await start();
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.kill", { sessionId: "" });
      expect(reply).toEqual({ id: 1, ok: false, status: 400, error: "'sessionId' is required" });
      socket.destroy();
    });

    it("session scope: rejected — a session may not kill itself through this socket", async () => {
      const { sessionId, socket } = await caller();

      const reply = await ask(socket, "sessions.kill", { sessionId });
      expect(reply).toEqual({
        id: 1,
        ok: false,
        status: 403,
        error: "session-scoped connections may only target a child of their own session",
      });
      socket.destroy();
    });

    // Phase 5 (Track B, issue #196 5.6) — body.cascade rides through as a
    // querystring on the proxied DELETE (see control-socket.ts's own
    // comment for why: a DELETE-with-body doesn't carry through
    // app.inject() the way a querystring does).
    it("full scope: body.cascade='kill' cascades to a live child", async () => {
      const app = await start();
      const { sessionId: parentId } = await createRealSession(app, ptyMock);
      const spawnSocket = await fullScopeSocket(app);

      const spawnReply = await ask(spawnSocket, "sessions.spawn_child", {
        command: "bash",
        parentSessionId: parentId,
      });
      const childId = (spawnReply.result as { id: number }).id;
      spawnSocket.destroy();

      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.kill", { sessionId: parentId, cascade: "kill" });
      expect(reply).toEqual({ id: 1, ok: true, status: 204, result: "" });
      socket.destroy();

      const child = await app.inject({
        method: "GET",
        url: `/api/sessions/${childId}`,
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
      });
      expect(child.json().status).toBe("killed");
    });

    // Independent review, PR #426 — an invalid value used to fall through
    // silently to the REST route's own default ("detach") instead of
    // surfacing an error, unlike the identical bad input over REST
    // directly (test/routes/sessions-parent-child.test.ts's "rejects an invalid ?cascade= value").
    it("400s an invalid body.cascade value, rather than silently defaulting", async () => {
      const app = await start();
      const { sessionId } = await createRealSession(app, ptyMock);
      const socket = await fullScopeSocket(app);

      const reply = await ask(socket, "sessions.kill", { sessionId, cascade: "bogus" });
      expect(reply).toEqual({
        id: 1,
        ok: false,
        status: 400,
        error: "'cascade' must be 'detach' or 'kill'",
      });
      socket.destroy();
    });
  });

  // Hermes review, PR #1292 — MullionClient's own-session fallback
  // (issue #1291) matches the exact error strings resolveTargetSessionId/
  // resolveTargetProjectId/resolveParentSessionId produce above, hardcoded
  // a second time in src/mcp/client.mjs with nothing tying the two
  // together. Exercising the real MullionClient against this real,
  // in-process server (not a hand-typed mock) means a future reword of
  // any of those three error messages fails this test immediately,
  // instead of silently disabling the fallback with no signal.
  describe("MullionClient own-session fallback (issue #1291)", () => {
    it("getScrollback/listActions/spawnChildSession all resolve via ownSessionId when full scope has no explicit id", async () => {
      const app = await start();
      const { sessionId } = await createRealSession(app, ptyMock);
      const client = new MullionClient({
        MULLION_SOCKET_PATH: app.pty.controlSocketPath,
        MULLION_AUTH_TOKEN: TEST_TOKEN,
        MULLION_SESSION_ID: String(sessionId),
      });

      const scrollback = await client.getScrollback();
      expect(Buffer.from(scrollback.b64, "base64").toString("utf8")).toContain(
        `scrollback-marker-${sessionId}`,
      );

      const actions = await client.listActions();
      expect(Array.isArray(actions)).toBe(true);

      const before = ptyMock.spawnedPtys.length;
      const child = await client.spawnChildSession({ command: "bash" });
      expect(child.parentSessionId).toBe(sessionId);
      await waitUntil(() => ptyMock.spawnedPtys.length > before);
    });
  });
});

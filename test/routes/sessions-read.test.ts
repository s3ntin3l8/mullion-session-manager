// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" (e.g. the `node:child_process` import a
// few lines down) — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  createProject,
  createSession,
  fakeSessionBackend,
  mockSpawnModule,
  opencodeTransferMock,
  setupSessionsRouteLifecycle,
  waitForAlive,
} from "../helpers/sessions-routes.js";
import { GET, POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { describe, expect, it, vi } from "vitest";
import { sessions } from "../../src/db/schema.js";
import { seedHostResponse } from "../helpers/hosts.js";
// Session creation spawns real OS processes (systemd-run, dtach) via
// PtyManager — faked here the same way as test/helpers/pty-manager-harness.ts,
// so these files exercise the route/DB layer without depending on a real
// systemd --user session existing in CI. See that file for why.
//
// Each spawned fake PTY's onData listener array is captured here (not just
// created and discarded) so a scrollback-identity test can push real,
// distinguishable output through a specific session's PTY after the fact —
// see the "returns the base64-encoded scrollback buffer" test below.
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
setupSessionsRouteLifecycle("read");

type App = Awaited<ReturnType<typeof buildTestApp>>;

/** An app with one bash session, created through the route. */
async function withSession() {
  const app = await buildTestApp();
  const projectId = await createProject(app);
  const sessionId = (await createSession(app, projectId)).json().id as number;
  return { app, projectId, sessionId };
}

/** The same, waited on until it is alive, plus the fake PTY it spawned. */
async function withLiveSession() {
  const { app, projectId, sessionId } = await withSession();
  await waitForAlive(app, projectId);
  return { app, sessionId, pty: ptyMock.spawnedPtys[ptyMock.spawnedPtys.length - 1] };
}

/** A row inserted directly, bypassing spawn — never tracked by app.pty. */
const insertUntracked = (app: App, projectId: number) =>
  app.db.insert(sessions).values({ projectId, command: "bash" }).returning().all()[0];

describe("sessions route: reading a session's row, transcript and scrollback", () => {
  describe("GET /api/sessions/:id (Phase 4, #187)", () => {
    it("returns the row merged with live status", async () => {
      const { app, projectId, sessionId } = await withSession();

      const res = await GET(app, `/api/sessions/${sessionId}`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: sessionId, projectId, command: "bash" });
    });

    for (const { title, url, status } of [
      { title: "404s for an unknown session id", url: "/api/sessions/999999", status: 404 },
      {
        title: "400s for a non-integer session id",
        url: "/api/sessions/not-a-number",
        status: 400,
      },
    ])
      it(title, async () => {
        const app = await buildTestApp();
        expect((await GET(app, url)).statusCode).toBe(status);
      });
  });

  describe("GET /api/sessions/:id/subagents/:agentId/transcript (issue #3996)", () => {
    it("404s an unknown session and 400s a bad query", async () => {
      const app = await buildTestApp();
      expect((await GET(app, "/api/sessions/999999/subagents/a/transcript")).statusCode).toBe(404);
      expect(
        (await GET(app, "/api/sessions/999999/subagents/a/transcript?limit=9999")).statusCode,
      ).toBe(400);
    });

    it("passes the agent id and query to the host's backend and relays its answer", async () => {
      const { app, sessionId } = await withSession();
      const getSubagentTranscript = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, entries: [], nextSeq: 1999, more: false })
        .mockResolvedValueOnce({ ok: false, status: 404, error: "unknown subagent" })
        .mockRejectedValueOnce(new Error("host down"));
      const sessionBackendModule = await import("../../src/services/session-backend.js");
      const spy = vi
        .spyOn(sessionBackendModule, "resolveBackend")
        .mockReturnValue(fakeSessionBackend({ getSubagentTranscript }));

      const page = await GET(
        app,
        `/api/sessions/${sessionId}/subagents/abc/transcript?afterSeq=5&limit=7&tools=1`,
      );
      expect(page.statusCode).toBe(200);
      expect(page.json()).toEqual({ ok: true, entries: [], nextSeq: 1999, more: false });
      expect(getSubagentTranscript).toHaveBeenCalledWith(String(sessionId), "abc", {
        afterSeq: 5,
        limit: 7,
        fullTools: true,
      });
      const refused = await GET(app, `/api/sessions/${sessionId}/subagents/abc/transcript`);
      expect(refused.statusCode).toBe(404);
      expect(refused.json()).toEqual({ error: "unknown subagent" });
      const down = await GET(app, `/api/sessions/${sessionId}/subagents/abc/transcript`);
      expect(down.statusCode).toBe(503);
      spy.mockRestore();
    });
  });

  describe("GET /api/sessions/:id/transcript (issue #2268)", () => {
    it("404s an unknown session and 400s a bad query", async () => {
      const app = await buildTestApp();
      expect((await GET(app, "/api/sessions/999999/transcript")).statusCode).toBe(404);
      expect((await GET(app, "/api/sessions/999999/transcript?limit=9999")).statusCode).toBe(400);
    });

    it("says a shell session has no transcript instead of returning an empty body", async () => {
      const { app, sessionId } = await withSession();
      const res = await GET(app, `/api/sessions/${sessionId}/transcript`);
      expect(res.statusCode).toBe(501);
      expect(res.json().error).toContain("not-supported");
    });

    it("passes the query to the host's backend and relays its page or its refusal", async () => {
      const { app, sessionId } = await withSession();
      const getTranscript = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, entries: [], nextSeq: 1999, more: false })
        .mockResolvedValueOnce({ ok: false, status: 409, error: "not reported yet" })
        .mockRejectedValueOnce(new Error("host down"));
      const sessionBackendModule = await import("../../src/services/session-backend.js");
      const spy = vi
        .spyOn(sessionBackendModule, "resolveBackend")
        .mockReturnValue(fakeSessionBackend({ getTranscript }));

      const page = await GET(
        app,
        `/api/sessions/${sessionId}/transcript?afterSeq=5&limit=7&tools=1`,
      );
      expect(page.statusCode).toBe(200);
      expect(page.json()).toEqual({ ok: true, entries: [], nextSeq: 1999, more: false });
      expect(getTranscript).toHaveBeenCalledWith(String(sessionId), {
        afterSeq: 5,
        limit: 7,
        fullTools: true,
      });

      const refused = await GET(app, `/api/sessions/${sessionId}/transcript`);
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({ error: "not reported yet" });

      const down = await GET(app, `/api/sessions/${sessionId}/transcript`);
      expect(down.statusCode).toBe(503);
      spy.mockRestore();
    });
  });

  describe("GET /api/sessions/:id/transcript?tail=1 (issue #4383)", () => {
    const newest = { ok: true, entries: [], nextSeq: 1999, more: false };

    it("400s tail with afterSeq and passes tail and beforeSeq to the backend", async () => {
      const { app, sessionId } = await withSession();
      const getTranscript = vi.fn().mockResolvedValue({ ...newest, older: true });
      const sessionBackendModule = await import("../../src/services/session-backend.js");
      const spy = vi
        .spyOn(sessionBackendModule, "resolveBackend")
        .mockReturnValue(fakeSessionBackend({ getTranscript }));
      const url = `/api/sessions/${sessionId}/transcript`;

      expect((await GET(app, `${url}?tail=1&afterSeq=0`)).statusCode).toBe(400);
      expect((await GET(app, `${url}?tail=1&beforeSeq=-1`)).statusCode).toBe(400);
      expect(getTranscript).not.toHaveBeenCalled();

      const res = await GET(app, `${url}?tail=1&beforeSeq=3000&limit=7`);
      expect(res.json()).toEqual({ ...newest, older: true });
      expect(getTranscript).toHaveBeenCalledWith(String(sessionId), {
        afterSeq: 0,
        limit: 7,
        fullTools: false,
        tail: true,
        beforeSeq: 3000,
      });
      spy.mockRestore();
    });

    it("does not pass off a host that ignored tail as the newest page", async () => {
      const { app, sessionId } = await withSession();
      // What an agent from before `tail` answers: the file from its start.
      const getTranscript = vi.fn().mockResolvedValue(newest);
      const sessionBackendModule = await import("../../src/services/session-backend.js");
      const spy = vi
        .spyOn(sessionBackendModule, "resolveBackend")
        .mockReturnValue(fakeSessionBackend({ getTranscript }));
      const res = await GET(app, `/api/sessions/${sessionId}/transcript?tail=1`);
      expect(res.statusCode).toBe(501);
      expect(res.json().error).toContain("too old");
      expect((await GET(app, `/api/sessions/${sessionId}/transcript`)).statusCode).toBe(200);
      spy.mockRestore();
    });

    it("says on the session which agents write a transcript", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app);
      const flag = async (command: string) => {
        const [row] = app.db.insert(sessions).values({ projectId, command }).returning().all();
        return (await GET(app, `/api/sessions/${row.id}`)).json().hasTranscript;
      };
      expect(await flag("claude")).toBe(true);
      expect(await flag("codex")).toBe(true);
      expect(await flag("bash")).toBe(false);
    });
  });

  describe("GET /api/sessions/:id/scrollback (Phase 4, #187)", () => {
    it("returns the base64-encoded scrollback buffer for a tracked session, containing that session's own output", async () => {
      const { app, sessionId, pty } = await withLiveSession();

      // Push real, distinguishable output through this specific session's
      // FakePty (captured by ptyMock.spawnedPtys at spawn time — see this
      // file's node-pty mock) so this test verifies actual scrollback
      // *content*, not just that some non-empty base64 string comes back
      // (which the preamble alone would already satisfy — see
      // pty-manager.ts's getScrollback doc comment).
      const marker = `scrollback-marker-${sessionId}`;
      pty.emitData(`${marker}\r\n`);

      const res = await GET(app, `/api/sessions/${sessionId}/scrollback`);
      expect(res.statusCode).toBe(200);
      const { b64 } = res.json();
      expect(typeof b64).toBe("string");
      expect(Buffer.from(b64, "base64").toString("utf8")).toContain(marker);
    });

    it("?mode=rendered returns the screen as plain text, with repaints resolved (issue #2112)", async () => {
      const { app, sessionId, pty } = await withLiveSession();
      pty.emitData("\r\x1b[2K| thinking");
      pty.emitData("\r\x1b[2K/ thinking");
      pty.emitData("\r\x1b[2Kfinal answer\r\n");

      const res = await GET(app, `/api/sessions/${sessionId}/scrollback?mode=rendered`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ text: "final answer" });
    });

    it("?mode=rendered keeps the whole history for a session that is LIVE on the alternate screen (issue #2112)", async () => {
      const { app, sessionId, pty } = await withLiveSession();
      // Shell output, then a TUI that enters the alternate screen and stays there:
      // getScrollback()'s preamble now opens with ESC[?1049h, which would put the
      // whole replay into the (scrollback-less) alternate buffer.
      pty.emitData(`${Array.from({ length: 60 }, (_, i) => `shell line ${i}`).join("\r\n")}\r\n`);
      pty.emitData("\x1b[?1049h\x1b[HTUI screen\r\n");

      const res = await GET(app, `/api/sessions/${sessionId}/scrollback?mode=rendered`);
      const { text } = res.json() as { text: string };
      expect(text).toContain("shell line 0");
      expect(text).toContain("shell line 59");
      expect(text).toContain("--- alternate screen ---\n(a full-screen program keeps no history;");
      expect(text.endsWith("TUI screen")).toBe(true);
    });

    it("?mode=rendered answers an empty text for an untracked session, and 400s an unknown mode", async () => {
      const app = await buildTestApp();
      const row = insertUntracked(app, await createProject(app));
      const rendered = await GET(app, `/api/sessions/${row.id}/scrollback?mode=rendered`);
      expect(rendered.json()).toEqual({ text: "" });
      const bad = await GET(app, `/api/sessions/${row.id}/scrollback?mode=pretty`);
      expect(bad.statusCode).toBe(400);
    });

    it("returns an empty buffer, not 404, for a session not currently tracked in memory", async () => {
      const app = await buildTestApp();
      const row = insertUntracked(app, await createProject(app));

      const res = await GET(app, `/api/sessions/${row.id}/scrollback`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ b64: "" });
    });

    for (const { title, url, status } of [
      {
        title: "404s for an unknown session id",
        url: "/api/sessions/999999/scrollback",
        status: 404,
      },
      {
        title: "400s for a non-integer session id",
        url: "/api/sessions/not-a-number/scrollback",
        status: 400,
      },
    ])
      it(title, async () => {
        const app = await buildTestApp();
        expect((await GET(app, url)).statusCode).toBe(status);
      });

    it("reports an empty buffer instead of 500ing when the session's remote host is unreachable", async () => {
      const app = await buildTestApp();

      const badHost = await seedHostResponse(app, {
        name: "goes-down-scrollback",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const remoteProject = await POST(app, "/api/projects", {
        allowDuplicate: true,
        name: "remote-scrollback",
        cwd: "/x",
        hostId: badHost.json().id,
      });
      const orphan = insertUntracked(app, remoteProject.json().id);

      const res = await GET(app, `/api/sessions/${orphan.id}/scrollback`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ b64: "" });
    });
  });
});

// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" (e.g. the `node:child_process` import a
// few lines down) — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  createBashSession,
  openHookSocket,
  mockSpawnModule,
  opencodeTransferMock,
  setupSessionsRouteLifecycle,
  waitUntil,
} from "../helpers/sessions-routes.js";
import { GET, POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { describe, expect, it, vi } from "vitest";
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
setupSessionsRouteLifecycle("review-gate");

type App = Awaited<ReturnType<typeof buildTestApp>>;

const decide = (app: App, id: number | string, payload: object) =>
  POST(app, `/api/sessions/${id}/review-gate`, payload);

describe("sessions route: the review gate", () => {
  describe("POST /api/sessions/:id/review-gate (issue #178)", () => {
    /** Opens a real socket against app.pty.hookSocketPath, handshakes, and
     * sends a `review_gate: waiting` message — the same round-trip
     * forwarder.mjs's runGate() does — then waits for it to actually land
     * (session.gateState flips to "waiting") before returning the raw
     * socket, so the route under test has a real pending gate to resolve.
     * Also returns the first reply the gate connection receives. */
    async function openPendingGate(app_: App, sessionId: number, prompt: string) {
      const { socket, session, send } = await openHookSocket(app_, sessionId);
      send({ kind: "review_gate", state: "waiting", prompt });
      await waitUntil(() => session.toInfo().gateState === "waiting");
      const reply = new Promise<string>((resolve) => {
        socket.on("data", (chunk: Buffer) => resolve(chunk.toString("utf8").trim()));
      });
      return { socket, reply };
    }

    for (const { title, id, status } of [
      { title: "400s an invalid session id", id: "not-a-number", status: 400 },
      { title: "404s an unknown session id", id: "999999", status: 404 },
    ])
      it(title, async () => {
        const app = await buildTestApp();
        expect((await decide(app, id, { decision: "approved" })).statusCode).toBe(status);
      });

    it("409s when no review is currently pending for a real session", async () => {
      const app = await buildTestApp();
      const { sessionId } = await createBashSession(app);
      expect((await decide(app, sessionId, { decision: "approved" })).statusCode).toBe(409);
    });

    it("delivers an approve decision to the pending gate connection and flips gateState", async () => {
      const app = await buildTestApp();
      const { projectId, sessionId } = await createBashSession(app);

      const { socket, reply } = await openPendingGate(app, sessionId, "rm -rf /tmp/scratch");

      expect((await decide(app, sessionId, { decision: "approved" })).statusCode).toBe(204);

      expect(JSON.parse(await reply)).toEqual({ decision: "approved" });
      const list = await GET(app, `/api/sessions?projectId=${projectId}`);
      expect(list.json()).toEqual([
        expect.objectContaining({ id: sessionId, gateState: "approved", gatePrompt: null }),
      ]);

      socket.destroy();
    });

    it("delivers a deny decision with a reason", async () => {
      const app = await buildTestApp();
      const { sessionId } = await createBashSession(app);

      const { socket, reply } = await openPendingGate(app, sessionId, "curl http://evil.example");

      const res = await decide(app, sessionId, { decision: "denied", reason: "looks unsafe" });
      expect(res.statusCode).toBe(204);
      expect(JSON.parse(await reply)).toEqual({
        decision: "denied",
        reason: "looks unsafe",
      });

      socket.destroy();
    });

    it("400s an unrecognized decision value", async () => {
      const app = await buildTestApp();
      const { sessionId } = await createBashSession(app);
      expect((await decide(app, sessionId, { decision: "maybe" })).statusCode).toBe(400);
    });
  });
});

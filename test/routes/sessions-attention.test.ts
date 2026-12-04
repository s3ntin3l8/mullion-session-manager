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
import { POST } from "../helpers/inject.js";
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
setupSessionsRouteLifecycle("attention");

type App = Awaited<ReturnType<typeof buildTestApp>>;

const ack = (app: App, id: number | string) => POST(app, `/api/sessions/${id}/attention/ack`);

/** A live bash session with its hook socket open. */
async function liveSessionWithHookSocket(app: App) {
  const { sessionId } = await createBashSession(app);
  await waitUntil(() => app.pty.get(String(sessionId))?.isAlive === true);
  return { sessionId, ...(await openHookSocket(app, sessionId)) };
}

describe("sessions route: acknowledging attention", () => {
  describe("POST /api/sessions/:id/attention/ack (issue #1430)", () => {
    /** Same round-trip as review-gate's own openPendingGate helper above —
     * opens a real socket against app.pty.hookSocketPath, handshakes, and
     * sends a review_gate:waiting message, then waits for the attention
     * machine to actually confirm it (zero-debounce — see
     * ATTENTION_CONFIRM_MS.reviewGate) before returning. */
    async function openPendingGate(app_: App, sessionId: number, prompt: string) {
      const { socket, session, send } = await openHookSocket(app_, sessionId);
      send({ kind: "review_gate", state: "waiting", prompt });
      await waitUntil(() => session.toInfo().attentionKind === "reviewGate");
      return socket;
    }

    for (const { title, id, status } of [
      { title: "400s an invalid session id", id: "not-a-number", status: 400 },
      { title: "404s an unknown session id", id: "999999", status: 404 },
    ])
      it(title, async () => {
        const app = await buildTestApp();
        expect((await ack(app, id)).statusCode).toBe(status);
      });

    it("204s (a harmless no-op) for a session with nothing to acknowledge", async () => {
      const app = await buildTestApp();
      const { sessionId } = await createBashSession(app);
      expect((await ack(app, sessionId)).statusCode).toBe(204);
    });

    it("409s while a blocking kind (a pending review gate) is confirmed, and leaves it untouched", async () => {
      const app = await buildTestApp();
      const { sessionId } = await createBashSession(app);
      await waitUntil(() => app.pty.get(String(sessionId))?.isAlive === true);
      const socket = await openPendingGate(app, sessionId, "Deploy?");

      const res = await ack(app, sessionId);

      expect(res.statusCode).toBe(409);
      const info = app.pty.get(String(sessionId))?.toInfo();
      expect(info?.gateState).toBe("waiting");
      expect(info?.attentionKind).toBe("reviewGate");
      socket.destroy();
    });

    it("clears the finished latch too, not just the attention flag — countAttentionRequired stops counting this session", async () => {
      // Issue #1430 — the ack route must clear BOTH latches session-
      // status.ts's deriveSessionStatus can key an "attention required"
      // status off of. A hook `progress: done` message with no outstanding
      // background tasks is the real, hook-confirmed path to a `finished`
      // SessionInfo.lastTurnEndedAt (see attention-tracker.ts's own
      // resolveDeferredTurnEnd doc comment) — driven the same
      // hook-socket way as openPendingGate above, distinct message kind.
      const app = await buildTestApp();
      const { sessionId, socket, session, send } = await liveSessionWithHookSocket(app);
      send({ kind: "progress", phase: "done" });
      await waitUntil(() => session.toInfo().lastTurnEndedAt !== null);

      const res = await ack(app, sessionId);

      expect(res.statusCode).toBe(204);
      expect(session.toInfo().lastTurnEndedAt).toBeNull();
      socket.destroy();
    });

    it("409s (and does NOT silently discard) a permission request still settling in the deferred queue, even while a DIFFERENT, non-blocking kind (hookNotification) is the currently confirmed one", async () => {
      // Self-review regression test — the exact race the original
      // implementation missed: Session.acknowledgeAttention's own
      // per-decision-latch check (permissionState === "pending") is what
      // catches this, NOT AttentionTracker's confirmedKind-based check
      // alone (confirmedKind is "hookNotification" here, which isn't in
      // ACK_BLOCKING_KINDS). Real Claude Code fires a generic
      // Notification hook alongside PermissionRequest for the same
      // decision (hasRecentStructuredAsk's own doc comment,
      // hook-handlers.ts) — this reproduces that ordering.
      const app = await buildTestApp();
      const { sessionId, socket, session, send } = await liveSessionWithHookSocket(app);

      // 1. A generic notification confirms immediately — NOT a blocking
      // kind, so a confirmedKind-only check would wrongly allow ack.
      send({ kind: "notification", title: "heads up", body: "" });
      await waitUntil(() => session.toInfo().attentionKind === "hookNotification");

      // 2. A permission request arrives right behind it — permissionState
      // flips to "pending" SYNCHRONOUSLY (hook-handlers.ts's own doc
      // comment), but the attention machine itself only DEFERS this one
      // (ATTENTION_SETTLE_MS.permissionRequest = 2000ms) rather than
      // confirming it — confirmedKind stays "hookNotification".
      send({ kind: "permission_request", tool: "Bash", summary: "rm -rf /tmp/x" });
      await waitUntil(() => session.toInfo().permissionState === "pending");
      expect(session.toInfo().attentionKind).toBe("hookNotification");

      // 3. Ack, right inside the still-settling window — must refuse,
      // not silently clear the deferred permission request.
      expect((await ack(app, sessionId)).statusCode).toBe(409);

      // 4. The deferred permission request must still land once its
      // settle window elapses (ATTENTION_SETTLE_MS.permissionRequest =
      // 2000ms; ATTENTION_EVAL_INTERVAL_MS's real 500ms tick is what
      // actually drains it) — proving ack did NOT drop it. A real-time
      // wait, not waitUntil's own near-instant setImmediate polling —
      // nothing accelerates this window in a real listening-server test.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(session.toInfo().attentionKind).toBe("permissionRequest");
      const events = app.pty.listEvents();
      expect(events.some((e) => e.kind === "permission_request")).toBe(true);

      socket.destroy();
    }, 10_000);
  });
});

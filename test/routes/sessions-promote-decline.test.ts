// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" (e.g. the `node:child_process` import a
// few lines down) — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  appWithGitProject,
  createSessionId,
  mockSpawnModule,
  openHookSocket,
  opencodeTransferMock,
  setupSessionsRouteLifecycle,
  waitUntil,
} from "../helpers/sessions-routes.js";
import { GET, POST } from "../helpers/inject.js";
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
setupSessionsRouteLifecycle("promote-decline");

describe("sessions route: declining a promote", () => {
  describe("POST /:id/promote/decline", () => {
    it("resolves a pending promote_request as declined and unblocks the model's tool call", async () => {
      const { app, projectId } = await appWithGitProject();
      const sourceId = await createSessionId(app, { projectId, command: "bash" });
      const { socket, session, send } = await openHookSocket(app, sourceId);
      send({ kind: "promote_request", summary: "start work" });
      await waitUntil(() => session.toInfo().promoteState === "pending");

      const res = await POST(app, `/api/sessions/${sourceId}/promote/decline`, {
        reason: "not yet",
      });
      expect(res.statusCode).toBe(204);
      expect(session.toInfo().promoteState).toBe("declined");

      // The source session is untouched — declining doesn't kill it.
      const list = await GET(app, `/api/sessions?projectId=${projectId}`);
      expect(list.json().find((s: { id: number }) => s.id === sourceId).status).toBe("active");

      socket.destroy();
    });

    it("409s when nothing is pending", async () => {
      const { app, projectId } = await appWithGitProject();
      const sourceId = await createSessionId(app, { projectId, command: "bash" });

      const res = await POST(app, `/api/sessions/${sourceId}/promote/decline`, {});
      expect(res.statusCode).toBe(409);
    });
  });
});

// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" (e.g. the `node:child_process` import a
// few lines down) — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  PNG_BYTES,
  createProject,
  insertSessionRow,
  mockSpawnModule,
  opencodeTransferMock,
  remoteHostProject,
  setupSessionsRouteLifecycle,
  useBackend,
  waitForAlive,
  waitUntil,
  type SessionsRouteApp,
} from "../helpers/sessions-routes.js";
import { GET, POST, DELETE } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { sessions } from "../../src/db/schema.js";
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

const sessionBackendModule = await import("../../src/services/session-backend.js");
const { HostRequestError, HostUnreachableError } =
  await import("../../src/services/remote-host-client.js");

// This suite's own database, reset between tests — no test in this file can
// see another's rows, and no mock state leaks from one test into the next
// (see test/helpers/sessions-routes.ts).
setupSessionsRouteLifecycle("multi-host");

describe("sessions route: multi-host", () => {
  describe("multi-host (issue #26)", () => {
    const listFor = (app: SessionsRouteApp, projectId: number) =>
      GET(app, `/api/sessions?projectId=${projectId}`);
    /** A test app, a project on an unreachable host, and a session row on it (no spawn). */
    async function orphanOnUnreachableHost(
      hostName = "unreachable",
      projectName = "remote-p",
      cwd = "/remote/path",
    ) {
      const app = await buildTestApp();
      const { projectId } = await remoteHostProject(app, hostName, projectName, cwd);
      const orphan = await insertSessionRow(app, { projectId });
      return { app, projectId, orphan };
    }

    it("rolls back the session row when spawning on an unreachable remote host fails", async () => {
      const app = await buildTestApp();
      const { projectId } = await remoteHostProject(app, "unreachable", "remote-p", "/remote/path");

      const res = await POST(app, "/api/sessions", { projectId, command: "bash" });
      expect(res.statusCode).toBe(502);

      const list = await listFor(app, projectId);
      expect(list.json()).toEqual([]);
    });

    it("reports default live status for a session whose host is unreachable, without 500ing", async () => {
      const app = await buildTestApp();

      const projectId = await createProject(app);
      const created = await POST(app, "/api/sessions", { projectId, command: "bash" });
      const sessionId = created.json().id;

      const remote = await remoteHostProject(app, "goes-down", "remote-list", "/x");
      // Insert a session row directly (bypassing POST /api/sessions' spawn
      // step, which would fail/rollback for this unreachable host — see
      // the rollback test above) to exercise "list a session whose host is
      // currently unreachable" in isolation.
      const orphan = await insertSessionRow(app, { projectId: remote.projectId });

      const listRes = await listFor(app, remote.projectId);
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json()).toEqual([
        expect.objectContaining({ id: orphan.id, alive: false, activity: "idle" }),
      ]);

      // The original local session is unaffected by the other host's
      // unreachability.
      const localList = await listFor(app, projectId);
      expect(localList.json()).toEqual([expect.objectContaining({ id: sessionId })]);
    });

    it("marks a session killed instead of 500ing when its host's terminate call fails (Hermes review, PR #34)", async () => {
      const { app, projectId, orphan } = await orphanOnUnreachableHost(
        "goes-down-2",
        "remote-delete",
        "/x",
      );

      const deleted = await DELETE(app, `/api/sessions/${orphan.id}`);
      expect(deleted.statusCode).toBe(204);

      const list = await listFor(app, projectId);
      expect(list.json()).toEqual([expect.objectContaining({ id: orphan.id, status: "killed" })]);
    });

    // A9 — kill/attach TOCTOU: the row must read non-"active" BEFORE this
    // route awaits the host-side terminate() call, not only after it
    // resolves. Before the fix, a `/ws/terminal` upgrade landing in that
    // window would still see "active" (preValidation and the attach
    // re-check in terminal.ts both just read that column) and spawn a
    // brand-new systemd-run scope for a session this same request is in the
    // middle of tearing down — orphaning it the moment this request then
    // flips the row to "killed" underneath it. See
    // test/routes/terminal.test.ts's existing preValidation-rejects-
    // non-active coverage for the other half of this invariant (a
    // non-"active" row is refused reattachment) — this test proves the row
    // reaches that state before terminate() settles, closing the window
    // between the two.
    it("flips the row to killed BEFORE the host-side terminate() call resolves, not after (A9)", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app);
      const created = await POST(app, "/api/sessions", { projectId, command: "bash" });
      const sessionId = created.json().id as number;
      await waitForAlive(app, projectId);

      const realResolveBackend = sessionBackendModule.resolveBackend;
      let resolveTerminate!: () => void;
      const terminatePromise = new Promise<void>((resolve) => {
        resolveTerminate = resolve;
      });
      vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((appArg, hostId) => {
        const real = realResolveBackend(appArg, hostId);
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (prop === "terminate") return () => terminatePromise;
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      });

      const deletePromise = DELETE(app, `/api/sessions/${sessionId}`);
      const rowStatus = () =>
        app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all()[0]?.status;

      await waitUntil(() => rowStatus() === "killed");

      // The terminate() call is still pending (deliberately never resolved
      // yet) — proving the row already reads "killed" WHILE it's in flight,
      // not only once it settles.
      expect(rowStatus()).toBe("killed");

      resolveTerminate();
      const deleted = await deletePromise;
      expect(deleted.statusCode).toBe(204);
    });

    it("502s an image upload for a session whose remote host is unreachable (issue #68)", async () => {
      const { app, orphan } = await orphanOnUnreachableHost();

      const res = await POST(app, `/api/sessions/${orphan.id}/uploads`, PNG_BYTES, {
        "content-type": "image/png",
      });
      expect(res.statusCode).toBe(502);
    });

    it("502s a review-gate decision for a session whose remote host is unreachable (issue #178)", async () => {
      const { app, orphan } = await orphanOnUnreachableHost();

      const res = await POST(app, `/api/sessions/${orphan.id}/review-gate`, {
        decision: "approved",
      });
      expect(res.statusCode).toBe(502);
    });

    it("502s an attention ack for a session whose remote host is unreachable (issue #1472)", async () => {
      const { app, orphan } = await orphanOnUnreachableHost();

      const res = await POST(app, `/api/sessions/${orphan.id}/attention/ack`);
      expect(res.statusCode).toBe(502);
    });

    // Issue #1472 — routes a remote-hosted session's attention/ack through
    // resolveBackend/SessionBackend, the same way review-gate/promote
    // already do; mocks resolveBackend (rather than a real host) to
    // exercise the route's own ok:true/ok:false/thrown-error branches
    // directly, mirroring option 2's own makeFakeBackend pattern above.
    describe("POST /api/sessions/:id/attention/ack (issue #1472)", () => {
      /** A session on a remote host whose backend's acknowledgeAttention is this mock. */
      async function setup(acknowledgeAttention: ReturnType<typeof vi.fn>) {
        const { app, orphan } = await orphanOnUnreachableHost(
          "attention-ack-remote",
          "remote-attention-ack-p",
          "/remote/project",
        );
        const fakeBackend = await useBackend({ acknowledgeAttention });
        const res = await POST(app, `/api/sessions/${orphan.id}/attention/ack`);
        return { res, fakeBackend, sessionId: orphan.id };
      }

      it("204s when the owning host reports ok: true", async () => {
        const { res, fakeBackend, sessionId } = await setup(vi.fn().mockResolvedValue(true));
        expect(res.statusCode).toBe(204);
        expect(fakeBackend.acknowledgeAttention).toHaveBeenCalledWith(String(sessionId));
      });

      it("409s when the owning host reports ok: false (still blocked, or not tracked there either)", async () => {
        const { res } = await setup(vi.fn().mockResolvedValue(false));
        expect(res.statusCode).toBe(409);
      });

      it("502s when delivering the ack throws (HostRequestError, e.g. a 404 from an agent build that predates this route)", async () => {
        const { res } = await setup(
          vi.fn().mockRejectedValue(new HostRequestError("attention-ack-remote", 404, "not found")),
        );
        expect(res.statusCode).toBe(502);
      });

      it("502s when delivering the ack throws (HostUnreachableError)", async () => {
        const { res } = await setup(
          vi.fn().mockRejectedValue(new HostUnreachableError("attention-ack-remote", "refused")),
        );
        expect(res.statusCode).toBe(502);
      });
    });
  });
});

// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" (e.g. the `node:child_process` import a
// few lines down) — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  createProject,
  insertSessionRow,
  mockSpawnModule,
  opencodeTransferMock,
  setupSessionsRouteLifecycle,
  type SessionsRouteApp,
} from "../helpers/sessions-routes.js";
import { GET, POST, DELETE } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { eq } from "drizzle-orm";
import { projects, sessions } from "../../src/db/schema.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";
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

// This suite's own database, reset between tests — no test in this file can
// see another's rows, and no mock state leaks from one test into the next
// (see test/helpers/sessions-routes.ts).
setupSessionsRouteLifecycle("host-routing");

describe("sessions route: which host owns a session operation", () => {
  const listFor = (app: SessionsRouteApp, projectId: number) =>
    GET(app, `/api/sessions?projectId=${projectId}`);
  /** An unreachable remote host; asserts it registered. */
  async function addHost(app: SessionsRouteApp, name: string, baseUrl = "http://127.0.0.1:1") {
    const res = await seedHostResponse(app, { name, baseUrl, token: "t" });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  // Issue #1727 / roadmap 8.13 — a session on a host that does not answer.
  describe("a session whose host is unreachable (issue #1727)", () => {
    it("reports it as SUSPENDED — not exited, and not the idle fallback", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app);
      // A registered host that cannot be reached: the bulk live-status call
      // to it throws, which IS the "the host did not answer" case.
      const hostId = await addHost(app, "sleepy-laptop");
      // The session row is inserted directly: spawning a session ON a remote
      // host needs that host to be alive, which is exactly what it is not.
      const row = await insertSessionRow(app, { projectId, status: "active", hostId });

      const list = await listFor(app, projectId);
      const session = list.json().find((s: { id: number }) => s.id === row.id);
      expect(session).toBeDefined();
      expect(session.sessionStatus).toBe("suspended");
      // "dormant", not "gone" — the work may still be running there.
      expect(session.sessionStatusSeverity).toBe("dormant");
      // The raw column stays null-ish/raw: the EFFECTIVE host is what the
      // badge shows.
      expect(session.resolvedHostId).toBe(hostId);
    });

    it("says a host that ANSWERED with an error rejected the request, not that it is unreachable (issue #2010)", async () => {
      // One host that is up and refuses (its INTERNAL_RATE_LIMIT answers 429)
      // and one that is down, in the SAME app: each row must be told apart.
      const Fastify = (await import("fastify")).default;
      const refusing = Fastify();
      refusing.setNotFoundHandler((_req, reply) => reply.code(429).send("Too Many Requests"));
      await refusing.ready();
      onTestFinished(() => refusing.close());
      const app = await buildTestApp();
      const projectId = await createProject(app);
      const refusingHostId = await addHost(app, "rate-limited");
      connectTestChannel(app, refusing, refusingHostId);
      const downHostId = await addHost(app, "sleepy-laptop", "http://127.0.0.1:2");
      const refusedRow = await insertSessionRow(app, {
        projectId,
        status: "active",
        hostId: refusingHostId,
      });
      const downRow = await insertSessionRow(app, {
        projectId,
        status: "active",
        hostId: downHostId,
      });

      const list = await listFor(app, projectId);
      const byId = new Map<number, { sessionStatus: string; sessionStatusDetail: string }>(
        list.json().map((s: { id: number }) => [s.id, s]),
      );
      expect(byId.get(refusedRow.id)?.sessionStatus).toBe("suspended");
      expect(byId.get(refusedRow.id)?.sessionStatusDetail).toBe(
        "host rejected the request (HTTP 429)",
      );
      expect(byId.get(downRow.id)?.sessionStatusDetail).toBe(
        "host unreachable — may still be running",
      );
    });

    it("does NOT suspend a LOCAL session because ANOTHER host is unreachable", async () => {
      // The guard is per-HOST: one dead machine must not make another
      // machine's rows look suspended. With a single host in the app, code
      // that suspended every row on any host failure would still pass —
      // so this case puts a dead remote host AND a live local session in the
      // SAME app.
      const app = await buildTestApp();
      const projectId = await createProject(app);
      const host = await seedHostResponse(app, {
        name: "sleepy-laptop",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const hostId = host.json().id as string;
      const remote = await insertSessionRow(app, { projectId, status: "active", hostId });
      const local = await insertSessionRow(app, { projectId, status: "active" });

      const list = await listFor(app, projectId);
      const byId = new Map<number, { sessionStatus: string; resolvedHostId: string }>(
        list.json().map((s: { id: number }) => [s.id, s]),
      );
      expect(byId.get(remote.id)?.sessionStatus).toBe("suspended");
      expect(byId.get(local.id)?.sessionStatus).not.toBe("suspended");
      expect(byId.get(local.id)?.resolvedHostId).toBe("local");
    });

    it("leaves a session on a HEALTHY host alone", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app);
      const created = await POST(app, "/api/sessions", { projectId, command: "bash" });
      const sessionId = created.json().id;

      const list = await listFor(app, projectId);
      const session = list.json().find((s: { id: number }) => s.id === sessionId);
      expect(session.sessionStatus).not.toBe("suspended");
      // A local session's effective host is this machine.
      expect(session.resolvedHostId).toBe("local");
    });
  });

  // Issue #1722 / roadmap 8.8 — a session operation goes to the SESSION's
  // host, not its project's. The route resolves the host BEFORE it talks
  // to any backend, so the assertion is on resolveBackend's own argument:
  // that is the host the operation was routed to.
  // Issue #3721 — `sessions.host_id` is not a real foreign key, so a session
  // placed on a host from another project keeps naming it after the host is
  // deleted. That host is gone, not unreachable.
  describe("a session whose host was deleted (issue #3721)", () => {
    const deletedHostId = "d4a91365-0000-4000-8000-000000000000";

    it("is reported as not live, without a client and without an unreachable warning", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app);
      const row = await insertSessionRow(app, {
        projectId,
        status: "killed",
        hostId: deletedHostId,
      });
      // An ACTIVE row too: the host is gone, not unreachable, so it is not
      // "suspended" either (it reads as not live until the reconciler
      // settles it).
      const activeRow = await insertSessionRow(app, {
        projectId,
        status: "active",
        hostId: deletedHostId,
      });
      const warn = vi.spyOn(app.log, "warn");

      const list = await listFor(app, projectId);
      expect(list.statusCode).toBe(200);
      const session = list.json().find((s: { id: number }) => s.id === row.id);
      expect(session).toBeDefined();
      expect(session.sessionStatus).not.toBe("suspended");
      expect(session.resolvedHostId).toBe(deletedHostId);
      const active = list.json().find((s: { id: number }) => s.id === activeRow.id);
      expect(active).toBeDefined();
      expect(active.sessionStatus).not.toBe("suspended");
      const messages = warn.mock.calls.map((call) => String(call.at(-1)));
      expect(messages.some((m) => m.includes("host unreachable"))).toBe(false);
    });

    it("answers liveStatus with null and liveness with dead, never building a client", async () => {
      const app = await buildTestApp();
      await app.ready();
      const backend = new sessionBackendModule.RemoteBackend(app, "no-such-host");
      await expect(backend.liveStatus(["1", "2"], 1000)).resolves.toEqual({
        "1": null,
        "2": null,
      });
      await expect(backend.liveness(["1"])).resolves.toEqual({ "1": "dead" });
    });

    it("DELETE /api/hosts/:id marks the active sessions placed on it killed and keeps the rows", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app);
      const host = await seedHostResponse(app, { name: "placed-on", token: "t" });
      const hostId = host.json().id as string;
      const active = await insertSessionRow(app, { projectId, status: "active", hostId });
      const exited = await insertSessionRow(app, { projectId, status: "exited", hostId });
      const elsewhere = await insertSessionRow(app, { projectId, status: "active" });

      const res = await DELETE(app, `/api/hosts/${hostId}`);
      expect(res.statusCode).toBeLessThan(300);

      const statusOf = (id: number) =>
        app.db.select().from(sessions).where(eq(sessions.id, id)).get()?.status;
      expect(statusOf(active.id)).toBe("killed");
      expect(statusOf(exited.id)).toBe("exited");
      expect(statusOf(elsewhere.id)).toBe("active");
    });
  });

  describe("the session's own host decides where a session operation goes (issue #1722)", () => {
    /** A remote host row (unreachable — the backend is faked below). */
    async function createRemoteHost(app: SessionsRouteApp, name: string): Promise<string> {
      const res = await seedHostResponse(app, { name, baseUrl: "http://127.0.0.1:1", token: "t" });
      return res.json().id as string;
    }
    /** Fake `resolveBackend` with these members; returns the spy (its calls name the host). */
    const spyBackend = (backend: object) =>
      vi
        .spyOn(sessionBackendModule, "resolveBackend")
        .mockReturnValue(
          backend as unknown as ReturnType<typeof sessionBackendModule.resolveBackend>,
        );
    const scrollbackBackend = (text: string) => ({
      getScrollback: vi.fn().mockResolvedValue(Buffer.from(text)),
      getRenderedScrollback: vi.fn().mockResolvedValue(""),
      getTranscript: vi.fn().mockResolvedValue({ ok: false, status: 404, error: "not running" }),
    });
    // The HOSTS the operation was routed to. (Not `toHaveBeenCalledWith`:
    // comparing the Fastify instance itself would deep-walk it, and its
    // `origin` getter reads an address this inject-only app never had.)
    const routedHosts = (spy: ReturnType<typeof spyBackend>) =>
      spy.mock.calls.map((call) => call[1]);

    it("routes a PLACED session's scrollback to the session's host", async () => {
      const app = await buildTestApp();
      const remoteHostId = await createRemoteHost(app, "placed-scrollback");
      const projectId = await createProject(app);
      const placed = await insertSessionRow(app, { projectId, hostId: remoteHostId });
      const spy = spyBackend(scrollbackBackend("remote"));

      const res = await GET(app, `/api/sessions/${placed.id}/scrollback`);
      expect(res.statusCode).toBe(200);
      expect(routedHosts(spy)).toContain(remoteHostId);
    });

    it("routes an INHERITING session's scrollback to its project's host", async () => {
      // Every pre-existing row is NULL here, and must keep resolving
      // exactly as it did before the column existed.
      const app = await buildTestApp();
      const projectId = await createProject(app);
      const inheriting = await insertSessionRow(app, { projectId });
      const spy = spyBackend(scrollbackBackend("local"));

      const res = await GET(app, `/api/sessions/${inheriting.id}/scrollback`);
      expect(res.statusCode).toBe(200);
      expect(routedHosts(spy)).toContain("local");
    });

    it("routes a PLACED session's file upload to the session's host", async () => {
      // The upload writes into the SESSION's cwd, and that path is on the
      // host the session runs on.
      const app = await buildTestApp();
      const remoteHostId = await createRemoteHost(app, "placed-upload");
      const projectId = await createProject(app);
      // A placed session's directory is the project's checkout ON that host.
      app.db
        .update(projects)
        .set({ hostCwds: JSON.stringify({ [remoteHostId]: "/srv/remote/checkout" }) })
        .where(eq(projects.id, projectId))
        .run();
      const placed = await insertSessionRow(app, { projectId, hostId: remoteHostId });
      const spy = spyBackend({ uploadFile: vi.fn().mockResolvedValue(undefined) });

      const res = await POST(app, `/api/sessions/${placed.id}/uploads`, Buffer.from("data"), {
        "content-type": "application/octet-stream",
        "x-upload-filename": "a.pdf",
      });
      expect(res.statusCode).toBe(200);
      expect(routedHosts(spy)).toContain(remoteHostId);
    });

    it("records the host a NEW session was created on (issue #1722)", async () => {
      // The insert is what makes the column meaningful: the row records the
      // host the session was spawned on, written ONCE, so every
      // session-scoped operation can find it again.
      const app = await buildTestApp();
      const projectId = await createProject(app);
      const created = await POST(app, "/api/sessions", { projectId, command: "bash" });

      const [row] = app.db.select().from(sessions).where(eq(sessions.id, created.json().id)).all();
      expect(row?.hostId).toBe("local");
    });

    it("routes the LIST's live-status call to the session's host too", async () => {
      // The list batches by host — one bulk liveStatus call per distinct
      // host — so the grouping itself has to follow the session's host.
      const app = await buildTestApp();
      const remoteHostId = await createRemoteHost(app, "placed-list");
      const projectId = await createProject(app);
      const placed = await insertSessionRow(app, {
        projectId,
        status: "active",
        hostId: remoteHostId,
      });

      // Which host was asked for WHICH session ids — the list's batching is
      // per host, so the placement of ONE session has to show up in the
      // right group.
      const idsByHost = new Map<string, string[]>();
      const spy = vi.spyOn(sessionBackendModule, "resolveBackend");
      spy.mockImplementation((_app, hostId: string) => {
        const liveStatus = vi.fn(async (ids: string[]) => {
          idsByHost.set(hostId, ids);
          return {};
        });
        return { liveStatus } as unknown as ReturnType<typeof sessionBackendModule.resolveBackend>;
      });

      const res = await GET(app, "/api/sessions");
      expect(res.statusCode).toBe(200);
      // The placed session was asked for on ITS host...
      expect(idsByHost.get(remoteHostId)).toContain(String(placed.id));
      // ...and NOT on its project's host, which is where the old
      // project-derived grouping would have put it.
      expect(idsByHost.get("local") ?? []).not.toContain(String(placed.id));
      // ...and the placed session is still listed (its live status came
      // from its own host).
      const listed = (res.json() as Array<{ id: number }>).map((row) => row.id);
      expect(listed).toContain(placed.id);
    });
  });
});

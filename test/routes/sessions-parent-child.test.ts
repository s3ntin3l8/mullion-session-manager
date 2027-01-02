// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" (e.g. the `node:child_process` import a
// few lines down) — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  createProject,
  createSession,
  mockSpawnModule,
  opencodeTransferMock,
  setupSessionsRouteLifecycle,
} from "../helpers/sessions-routes.js";
import { GET, PATCH, DELETE } from "../helpers/inject.js";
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

// This suite's own database, reset between tests — no test in this file can
// see another's rows, and no mock state leaks from one test into the next
// (see test/helpers/sessions-routes.ts).
setupSessionsRouteLifecycle("parent-child");

type App = Awaited<ReturnType<typeof buildTestApp>>;

async function createActiveSession(
  app: App,
  projectId: number,
  overrides: Record<string, unknown> = {},
) {
  const created = await createSession(app, projectId, overrides);
  expect(created.statusCode).toBe(201);
  return created.json().id as number;
}

async function setup() {
  const app = await buildTestApp();
  return { app, projectId: await createProject(app) };
}

/** Two projects, one flagged as a coordinator (projects.allowCrossProjectSpawn). */
async function coordinatorSetup() {
  const app = await buildTestApp();
  return { app, coordinator: await createProject(app), target: await createProject(app) };
}
const flagCoordinator = (app: App, id: number) =>
  PATCH(app, `/api/projects/${id}`, { allowCrossProjectSpawn: true });
const setMaxChildren = (app: App, n: number) =>
  PATCH(app, "/api/settings", { sessions: { maxChildSessionsPerParent: n } });

const SONNET = "openrouter/anthropic/claude-sonnet-4-5";
const HAIKU = "openrouter/anthropic/claude-haiku-3.5";

describe("sessions route: parent and child sessions", () => {
  // Phase 5 (Track B, issue #193 5.3b) — parentSessionId validation and the
  // sessions.spawn_child guardrails, exercised at the REST layer
  // (createSessionRecord is shared by POST /api/sessions and the socket op;
  // control-socket.test.ts covers the op-specific resolution/stamping).
  describe("parentSessionId (Phase 5, issue #193 5.3b)", () => {
    it("spawns a child with parentSessionId set and returns it in the response", async () => {
      const { app, projectId } = await setup();
      const parentId = await createActiveSession(app, projectId);

      const res = await createSession(app, projectId, { parentSessionId: parentId });

      expect(res.statusCode).toBe(201);
      expect(res.json().parentSessionId).toBe(parentId);
    });

    it("stores the advisory open hint on a child and returns it (issue #1624)", async () => {
      const { app, projectId } = await setup();
      const parentId = await createActiveSession(app, projectId);

      const res = await createSession(app, projectId, { parentSessionId: parentId, open: "below" });
      expect(res.statusCode).toBe(201);
      expect(res.json().openHint).toBe("below");

      // Reaches the list the frontend polls, via the row spread.
      const list = await GET(app, "/api/sessions");
      const listed = list.json().find((s: { id: number }) => s.id === res.json().id);
      expect(listed.openHint).toBe("below");
    });

    it("ignores `open` on a session with no parent, and rejects an invalid value", async () => {
      const { app, projectId } = await setup();

      const noParent = await createSession(app, projectId, { open: "right" });
      expect(noParent.statusCode).toBe(201);
      expect(noParent.json().openHint).toBeNull();

      expect((await createSession(app, projectId, { open: "left" })).statusCode).toBe(400);
    });

    it("400s an unknown parentSessionId", async () => {
      const { app, projectId } = await setup();
      const res = await createSession(app, projectId, { parentSessionId: 999_999 });
      expect(res.statusCode).toBe(400);
    });

    it("400s a parentSessionId belonging to a different project", async () => {
      const app = await buildTestApp();
      const projectA = await createProject(app);
      const projectB = await createProject(app);
      const parentInB = await createActiveSession(app, projectB);

      const res = await createSession(app, projectA, { parentSessionId: parentInB });

      expect(res.statusCode).toBe(400);
    });

    // Issue #2110 — the one exception to "same project": a parent whose project
    // is a coordinator (projects.allowCrossProjectSpawn). The rule lives in the
    // lifecycle, so a direct POST /api/sessions is bound by it too.
    it("accepts a parentSessionId from a different project when that project is a coordinator (#2110)", async () => {
      const { app, coordinator, target } = await coordinatorSetup();
      const parent = await createActiveSession(app, coordinator);
      expect((await flagCoordinator(app, coordinator)).statusCode).toBe(200);

      const res = await createSession(app, target, { parentSessionId: parent });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ projectId: target, parentSessionId: parent });
    });

    it("the coordinator flag belongs to the PARENT's project, not the target's (#2110)", async () => {
      const { app, coordinator, target } = await coordinatorSetup();
      const parentInTarget = await createActiveSession(app, target);
      await flagCoordinator(app, coordinator);

      // The flag is on `coordinator`, but the parent lives in `target`.
      const res = await createSession(app, coordinator, { parentSessionId: parentInTarget });

      expect(res.statusCode).toBe(400);
    });

    it("still 400s a cross-project parent that is itself a child, even for a coordinator (#2110)", async () => {
      const { app, coordinator, target } = await coordinatorSetup();
      const grandparent = await createActiveSession(app, coordinator);
      const parent = await createActiveSession(app, coordinator, { parentSessionId: grandparent });
      await flagCoordinator(app, coordinator);

      const res = await createSession(app, target, { parentSessionId: parent });

      expect(res.statusCode).toBe(400);
    });

    it("400s spawning a child of a session that is ITSELF a child — one level of nesting only", async () => {
      const { app, projectId } = await setup();
      const grandparentId = await createActiveSession(app, projectId);
      const parentId = await createActiveSession(app, projectId, {
        parentSessionId: grandparentId,
      });

      const res = await createSession(app, projectId, { parentSessionId: parentId });

      expect(res.statusCode).toBe(400);
    });

    it("400s a child spawn whose cwd resolves outside the project directory", async () => {
      const { app, projectId } = await setup();
      const parentId = await createActiveSession(app, projectId);

      const res = await createSession(app, projectId, {
        parentSessionId: parentId,
        cwd: "/etc/passwd-adjacent-escape",
      });

      expect(res.statusCode).toBe(400);
    });

    it("429s once a parent's LIVE child count reaches maxChildSessionsPerParent", async () => {
      const app = await buildTestApp();
      await setMaxChildren(app, 2);
      const projectId = await createProject(app);
      const parentId = await createActiveSession(app, projectId);

      await createActiveSession(app, projectId, { parentSessionId: parentId });
      await createActiveSession(app, projectId, { parentSessionId: parentId });

      const res = await createSession(app, projectId, { parentSessionId: parentId });

      expect(res.statusCode).toBe(429);
    });

    it("does not count a killed child against the live cap", async () => {
      const app = await buildTestApp();
      await setMaxChildren(app, 1);
      const projectId = await createProject(app);
      const parentId = await createActiveSession(app, projectId);
      const firstChildId = await createActiveSession(app, projectId, {
        parentSessionId: parentId,
      });

      await DELETE(app, `/api/sessions/${firstChildId}`);

      const res = await createSession(app, projectId, { parentSessionId: parentId });

      expect(res.statusCode).toBe(201);
    });

    // Issue #1337 — when parentSessionId is set and model/smallModel are
    // not explicitly supplied by the caller, the child inherits the parent
    // session's model/smallModel before falling through to install-wide
    // defaults.
    async function childOf(parent: Record<string, unknown>, child: Record<string, unknown>) {
      const { app, projectId } = await setup();
      const parentId = await createActiveSession(app, projectId, {
        command: "opencode",
        ...parent,
      });
      const res = await createSession(app, projectId, { parentSessionId: parentId, ...child });
      expect(res.statusCode).toBe(201);
      return res.json();
    }

    it("inherits parent's model when child omits it", async () => {
      const child = await childOf({ model: SONNET, smallModel: HAIKU }, { command: "opencode" });
      expect(child.model).toBe(SONNET);
      expect(child.smallModel).toBe(HAIKU);
    });

    it("does not inherit parent's model when child supplies its own", async () => {
      const child = await childOf(
        { model: SONNET, smallModel: HAIKU },
        { command: "opencode", model: "openrouter/minimax-m3" },
      );
      expect(child.model).toBe("openrouter/minimax-m3");
      // smallModel is still inherited since it was not explicitly set
      expect(child.smallModel).toBe(HAIKU);
    });

    it("does not inherit parent's model for non-opencode commands", async () => {
      const child = await childOf({ model: SONNET }, {});
      // Non-opencode commands don't get model stamping at all
      expect(child.model).toBeNull();
    });

    it("does not inherit when parent has no model", async () => {
      const child = await childOf({}, { command: "opencode" });
      // No parent model, so it falls through to install-wide default (or null)
      expect(child.model).toBeNull();
    });
  });

  // Phase 5 (Track B, issue #196 5.6) — killSession's cascade parameter,
  // exercised via the DELETE route's own ?cascade= querystring.
  describe("cascade kill (Phase 5, issue #196 5.6)", () => {
    async function parentWithChild() {
      const { app, projectId } = await setup();
      const parentId = await createActiveSession(app, projectId);
      const childId = await createActiveSession(app, projectId, { parentSessionId: parentId });
      return { app, parentId, childId };
    }

    it("defaults to detach: a killed parent's live children survive, re-parented to none", async () => {
      const { app, parentId, childId } = await parentWithChild();

      expect((await DELETE(app, `/api/sessions/${parentId}`)).statusCode).toBe(204);

      const child = await GET(app, `/api/sessions/${childId}`);
      expect(child.json().status).toBe("active");
      expect(child.json().parentSessionId).toBe(null);
    });

    it("PATCH parentSessionId: null detaches a child, but not a task worker's", async () => {
      const { app, parentId, childId } = await parentWithChild();
      const detach = () => PATCH(app, `/api/sessions/${childId}`, { parentSessionId: null });
      const role = (githubRole: "worker" | "manual") =>
        app.db.update(sessions).set({ githubRole }).where(eq(sessions.id, childId)).run();

      role("worker");
      expect((await detach()).statusCode).toBe(409);
      role("manual");
      expect((await detach()).json()).toMatchObject({ status: "active", parentSessionId: null });
      const again = await PATCH(app, `/api/sessions/${childId}`, { parentSessionId: parentId });
      expect(again.statusCode).toBe(400);
    });

    it("?cascade=kill kills live children too", async () => {
      const { app, parentId, childId } = await parentWithChild();

      expect((await DELETE(app, `/api/sessions/${parentId}?cascade=kill`)).statusCode).toBe(204);

      const child = await GET(app, `/api/sessions/${childId}`);
      expect(child.json().status).toBe("killed");
    });

    it("rejects an invalid ?cascade= value", async () => {
      const { app, projectId } = await setup();
      const sessionId = await createActiveSession(app, projectId);

      const res = await DELETE(app, `/api/sessions/${sessionId}?cascade=bogus`);
      expect(res.statusCode).toBe(400);
    });
  });
});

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
  waitForAlive,
} from "../helpers/sessions-routes.js";
import { GET, PATCH, DELETE } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { sessions } from "../../src/db/schema.js";
import type * as PrWatchNotifierModule from "../../src/services/pr-watch-notifier.js";
import { cancelPrWatch } from "../../src/services/pr-watch-notifier.js";
import {
  CONTROL_SOCKET_VIA_HEADER,
  CONTROL_SOCKET_VIA_TOKEN,
} from "../../src/services/internal-request.js";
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

// Pass-through spy: lets a test see that turning the watch off cancels a queued wake (#3982).
vi.mock("../../src/services/pr-watch-notifier.js", async (importOriginal) => {
  const actual = await importOriginal<typeof PrWatchNotifierModule>();
  return { ...actual, cancelPrWatch: vi.fn(actual.cancelPrWatch) };
});

// This suite's own database, reset between tests — no test in this file can
// see another's rows, and no mock state leaks from one test into the next
// (see test/helpers/sessions-routes.ts).
setupSessionsRouteLifecycle("delete-rename");

type App = Awaited<ReturnType<typeof buildTestApp>>;

async function setup() {
  const app = await buildTestApp();
  return { app, projectId: await createProject(app) };
}

const insertExited = (app: App, projectId: number) =>
  app.db
    .insert(sessions)
    .values({ projectId, command: "bash", status: "exited" })
    .returning()
    .get();

const rename = (app: App, id: number, name: string) => PATCH(app, `/api/sessions/${id}`, { name });

const createDockStack = (app: App, projectId: number) =>
  createSession(app, projectId, {
    command: "docker compose up",
    kind: "dock",
    name: "docker-stack:demo",
  });

describe("sessions route: deleting and renaming a session", () => {
  describe("DELETE /api/sessions/:id audit log", () => {
    async function withInfoSpy(
      run: (app: App, info: ReturnType<typeof vi.spyOn>) => Promise<void>,
    ) {
      const app = await buildTestApp();
      const info = vi.spyOn(app.log, "info");
      try {
        await run(app, info);
      } finally {
        info.mockRestore();
      }
    }

    it("records the caller before and the outcome after the kill", async () => {
      await withInfoSpy(async (app, info) => {
        const row = insertExited(app, await createProject(app));
        const res = await DELETE(app, `/api/sessions/${row.id}`, undefined, {
          "user-agent": "vitest-ua",
          referer: "http://x/ui",
        });
        expect(res.statusCode).toBe(204);
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: row.id,
            cascade: "detach",
            via: "http",
            userAgent: "vitest-ua",
            referer: "http://x/ui",
          }),
          "session delete requested",
        );
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: row.id, found: true }),
          "session delete finished",
        );
      });
    });

    it("does not let a forged x-mullion-via header pass as the control socket", async () => {
      await withInfoSpy(async (app, info) => {
        // Same length as the real token, so the timingSafeEqual branch runs.
        const forgedToken = "0".repeat(CONTROL_SOCKET_VIA_TOKEN.length);
        for (const forged of ["control-socket", forgedToken]) {
          const res = await DELETE(app, "/api/sessions/999998", undefined, {
            [CONTROL_SOCKET_VIA_HEADER]: forged,
          });
          expect(res.statusCode).toBe(404);
        }
        expect(info).not.toHaveBeenCalledWith(
          expect.objectContaining({ via: "control-socket" }),
          expect.anything(),
        );
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 999998, via: "http" }),
          "session delete requested",
        );
      });
    });

    it("tags a request carrying the real token and records a miss as found:false", async () => {
      await withInfoSpy(async (app, info) => {
        const res = await DELETE(app, "/api/sessions/999999", undefined, {
          [CONTROL_SOCKET_VIA_HEADER]: CONTROL_SOCKET_VIA_TOKEN,
        });
        expect(res.statusCode).toBe(404);
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 999999, found: false, via: "control-socket" }),
          "session delete finished",
        );
      });
    });
  });

  it("DELETE on an exited session dismisses it (status becomes killed)", async () => {
    const { app, projectId } = await setup();
    const row = insertExited(app, projectId);

    expect((await DELETE(app, `/api/sessions/${row.id}`)).statusCode).toBe(204);
    const after = app.db.select().from(sessions).where(eq(sessions.id, row.id)).get();
    expect(after?.status).toBe("killed");
  });

  it("rejects an invalid status querystring value", async () => {
    const app = await buildTestApp();
    expect((await GET(app, "/api/sessions?status=bogus")).statusCode).toBe(400);
  });

  it("rejects an invalid kind in the create body", async () => {
    const { app, projectId } = await setup();
    expect((await createSession(app, projectId, { kind: "bogus" })).statusCode).toBe(400);
  });

  it("defaults cwd to null (falls back to the project's cwd) when omitted", async () => {
    const { app, projectId } = await setup();
    expect((await createSession(app, projectId)).json().cwd).toBeNull();
  });

  it("rejects creating a session for an unknown project", async () => {
    const app = await buildTestApp();
    expect((await createSession(app, 999999)).statusCode).toBe(400);
  });

  it("renames a session and locks the name against live OSC title updates (issue #69)", async () => {
    const { app, projectId } = await setup();
    const created = await createSession(app, projectId);
    expect(created.json().nameLocked).toBe(false);

    const renamed = await rename(app, created.json().id, "my shell");
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().name).toBe("my shell");
    expect(renamed.json().nameLocked).toBe(true);
  });

  it("leaves nameLocked false for a launch-time name (e.g. CommandPalette's name pattern), unlike an explicit rename (issue #69)", async () => {
    const { app, projectId } = await setup();
    const created = await createSession(app, projectId, {
      command: "claude",
      name: "claude · my-project",
    });
    expect(created.json()).toMatchObject({ name: "claude · my-project", nameLocked: false });
  });

  // #9 — settable at creation time, not just via a later PATCH: a caller
  // that wants a name to survive a live OSC title update (issue #69) needs
  // it pinned from the very first spawn, before the agent's own process
  // (and therefore its first title-changing escape sequence) can even
  // start. Task Master's own worker/review spawns are the first real
  // caller of this (task-claim.ts/task-reconciler.ts).
  it("persists nameLocked: true when explicitly passed at creation", async () => {
    const { app, projectId } = await setup();
    const created = await createSession(app, projectId, {
      name: "Task #7 · worker",
      nameLocked: true,
    });
    expect(created.json()).toMatchObject({ name: "Task #7 · worker", nameLocked: true });
  });

  it("404s renaming an unknown session", async () => {
    const app = await buildTestApp();
    expect((await rename(app, 999999, "x")).statusCode).toBe(404);
  });

  // Issue #1255 — #1223's sessions_stack_identity_unique index
  // (`(projectId, name) WHERE kind = 'dock' AND status = 'active' AND name
  // LIKE 'docker-stack:%'`) guards every INSERT-side caller, but this
  // route's raw UPDATE wasn't in #1223's own scope. Renaming an active
  // `kind: "dock"` session onto an already-active `docker-stack:<x>` name
  // in the SAME project must return a clean 409, not an uncaught
  // SqliteError surfacing as a generic 500. The index is scoped per
  // `projectId`, so this deliberately keeps both sessions in one project —
  // a cross-project rename onto the same name is an ordinary, unrelated
  // 200.
  it("409s renaming an active dock session onto an already-active docker-stack:<x> name in the same project (#1255)", async () => {
    const { app, projectId } = await setup();

    expect((await createDockStack(app, projectId)).statusCode).toBe(201);

    const other = await createSession(app, projectId, {
      command: "docker compose logs -f api",
      kind: "dock",
      name: "docker-logs:api",
    });
    const otherId = other.json().id as number;

    expect((await rename(app, otherId, "docker-stack:demo")).statusCode).toBe(409);

    // Neither row was corrupted by the failed rename.
    const list = await GET(app, `/api/sessions?projectId=${projectId}`);
    const rows = list.json() as Array<{ id: number; name: string; nameLocked: boolean }>;
    const otherRow = rows.find((s) => s.id === otherId);
    expect(otherRow?.name).toBe("docker-logs:api");
    expect(otherRow?.nameLocked).toBe(false);
    expect(rows.filter((s) => s.name === "docker-stack:demo")).toHaveLength(1);
  });

  it("leaves watchPr untouched when the same PATCH's rename 409s (#3982)", async () => {
    const { app, projectId } = await setup();
    expect((await createDockStack(app, projectId)).statusCode).toBe(201);
    const other = await createSession(app, projectId, {
      command: "docker compose logs -f api",
      kind: "dock",
      name: "docker-logs:api",
    });
    const otherId = other.json().id as number;
    const res = await PATCH(app, `/api/sessions/${otherId}`, {
      name: "docker-stack:demo",
      watchPr: true,
    });
    expect(res.statusCode).toBe(409);
    const row = app.db.select().from(sessions).where(eq(sessions.id, otherId)).get();
    expect(row?.watchPr).toBe(false);
  });

  it("cancels a queued PR-watch wake only when the PATCH turns the watch off (#3982)", async () => {
    const { app, projectId } = await setup();
    const id = (await createSession(app, projectId)).json().id as number;
    vi.mocked(cancelPrWatch).mockClear();
    expect((await PATCH(app, `/api/sessions/${id}`, { watchPr: true })).statusCode).toBe(200);
    expect(cancelPrWatch).not.toHaveBeenCalled();
    expect((await PATCH(app, `/api/sessions/${id}`, { watchPr: false })).statusCode).toBe(200);
    expect(cancelPrWatch).toHaveBeenCalledWith(expect.anything(), id);
  });

  // Same collision, but the second session isn't `kind: "dock"` at all —
  // the index's own WHERE clause only ever matches a dock session, so this
  // must succeed as an ordinary rename; the catch must not over-trigger on
  // an unrelated session kind.
  it("an ordinary rename that happens to collide only by name, on a non-dock session, still succeeds", async () => {
    const { app, projectId } = await setup();

    await createDockStack(app, projectId);
    const terminalId = (await createSession(app, projectId)).json().id as number;

    const renamed = await rename(app, terminalId, "docker-stack:demo");
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().name).toBe("docker-stack:demo");
  });

  it("kills a session: marks it killed and stops reporting alive", async () => {
    const { app, projectId } = await setup();
    const sessionId = (await createSession(app, projectId)).json().id;
    await waitForAlive(app, projectId);

    expect((await DELETE(app, `/api/sessions/${sessionId}`)).statusCode).toBe(204);

    const list = await GET(app, `/api/sessions?projectId=${projectId}`);
    expect(list.json()).toEqual([
      expect.objectContaining({ id: sessionId, status: "killed", alive: false }),
    ]);
  });
});

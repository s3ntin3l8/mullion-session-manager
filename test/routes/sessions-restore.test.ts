import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";

// Same fakes as test/services/session-reconciler.test.ts: session creation
// spawns real OS processes (systemd-run, dtach) through PtyManager.
vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      ee.stdout = new EventEmitter();
      setImmediate(() => {
        ee.emit("exit", 0);
        setImmediate(() => ee.emit("close", 0));
      });
      return ee;
    }),
  };
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { reconcileExitedSessions } = await import("../../src/services/session-reconciler.js");
const { resetHostBootIdForTest } = await import("../../src/services/host-boot-id.js");
const { sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

type App = Awaited<ReturnType<typeof buildApp>>;

const tmpDb = path.join(os.tmpdir(), `sessions-restore-test-${process.pid}.db`);
const NOW_BOOT = "boot-now";
const OLD_BOOT = "boot-before-the-reboot";

function sessionRow(app: App, id: number) {
  return app.db.select().from(sessions).where(eq(sessions.id, id)).get();
}

describe("session restore after a host reboot", () => {
  let openApp: App | undefined;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });
  beforeEach(() => resetHostBootIdForTest(NOW_BOOT));
  afterEach(async () => {
    await openApp?.close();
    openApp = undefined;
    vi.restoreAllMocks();
    resetHostBootIdForTest(undefined);
  });

  async function openTestApp() {
    openApp = await buildApp();
    return openApp;
  }

  /** An old-enough active session whose state file records `state`. */
  async function createSession(
    app: App,
    opts: { command?: string; state?: Record<string, unknown> | null; cwd?: string } = {},
  ) {
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: {
        projectId: project.json().id,
        command: opts.command ?? "bash",
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
      },
    });
    const id = created.json().id as number;
    app.db
      .update(sessions)
      .set({ createdAt: new Date(Date.now() - 60_000) })
      .where(eq(sessions.id, id))
      .run();
    if (opts.state !== null) {
      fs.writeFileSync(
        path.join(app.config.SESSIONS_DIR, `${id}.state.json`),
        JSON.stringify({ v: 1, launchedAtVersion: "x", state: opts.state ?? {} }),
      );
    }
    return id;
  }

  /** Every id answers "dead": the reboot took the scope with it. */
  function allDead(app: App) {
    vi.spyOn(app.pty, "isMasterAliveStateBatch").mockImplementation(async (ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, "dead" as const])),
    );
  }

  describe("the reconciler", () => {
    it("marks a session interrupted when the host's boot id changed, keeping its agent id", async () => {
      const app = await openTestApp();
      const id = await createSession(app, {
        state: { hostBootId: OLD_BOOT, agentSessionId: "conv-1" },
      });
      allDead(app);

      await reconcileExitedSessions(app);

      const row = sessionRow(app, id);
      expect(row?.status).toBe("exited");
      expect(row?.interruptedAt).toBeInstanceOf(Date);
      expect(row?.restoreAgentSessionId).toBe("conv-1");
    });

    it.each<[string, Record<string, unknown> | null]>([
      ["the boot id is unchanged", { hostBootId: NOW_BOOT, agentSessionId: "conv-1" }],
      ["no boot id was ever recorded", { agentSessionId: "conv-1" }],
      ["there is no state file at all", null],
    ])("is a plain exit when %s", async (_title, state) => {
      const app = await openTestApp();
      const id = await createSession(app, { state });
      allDead(app);

      await reconcileExitedSessions(app);

      const row = sessionRow(app, id);
      expect(row?.status).toBe("exited");
      expect(row?.interruptedAt).toBeNull();
      expect(row?.restoreAgentSessionId).toBeNull();
    });

    it("is a plain exit when the current host boot id is unknown", async () => {
      resetHostBootIdForTest(null);
      const app = await openTestApp();
      const id = await createSession(app, { state: { hostBootId: OLD_BOOT } });
      allDead(app);

      await reconcileExitedSessions(app);

      expect(sessionRow(app, id)?.interruptedAt).toBeNull();
    });

    it("is a plain exit for a dock control, which has its own start control", async () => {
      const app = await openTestApp();
      const id = await createSession(app, { state: { hostBootId: OLD_BOOT } });
      app.db.update(sessions).set({ kind: "dock" }).where(eq(sessions.id, id)).run();
      allDead(app);

      await reconcileExitedSessions(app);

      expect(sessionRow(app, id)?.interruptedAt).toBeNull();
    });

    it("is a plain exit for a Task Master session, whose lifecycle the task reconciler owns", async () => {
      const app = await openTestApp();
      const id = await createSession(app, { state: { hostBootId: OLD_BOOT } });
      app.db.update(sessions).set({ taskId: 999_001 }).where(eq(sessions.id, id)).run();
      allDead(app);

      await reconcileExitedSessions(app);

      expect(sessionRow(app, id)?.interruptedAt).toBeNull();
    });
  });

  describe("POST /api/sessions/:id/restore", () => {
    async function interrupted(app: App, command = "bash", agentSessionId = "conv-1") {
      const id = await createSession(app, {
        command,
        state: { hostBootId: OLD_BOOT, agentSessionId },
      });
      allDead(app);
      await reconcileExitedSessions(app);
      expect(sessionRow(app, id)?.interruptedAt).not.toBeNull();
      return id;
    }

    it("404s an unknown session and 400s a bad id", async () => {
      const app = await openTestApp();
      expect(
        (await app.inject({ method: "POST", url: "/api/sessions/987654/restore" })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: "POST", url: "/api/sessions/abc/restore" })).statusCode,
      ).toBe(400);
    });

    it("refuses a session that was not interrupted by a reboot", async () => {
      const app = await openTestApp();
      const id = await createSession(app);

      const res = await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });

      expect(res.statusCode).toBe(409);
      expect(sessionRow(app, id)?.status).toBe("active");
    });

    it("relaunches an interrupted session as a replacement and dismisses the old row", async () => {
      const app = await openTestApp();
      const id = await interrupted(app);

      const res = await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });

      expect(res.statusCode).toBe(201);
      const body = res.json() as { id: number; restoredFrom: number; resumed: boolean };
      expect(body.id).not.toBe(id);
      expect(body.restoredFrom).toBe(id);
      // A plain shell has no conversation to reopen.
      expect(body.resumed).toBe(false);
      const old = sessionRow(app, id);
      expect(old?.status).toBe("killed");
      expect(old?.interruptedAt).toBeNull();
      expect(sessionRow(app, body.id)).toMatchObject({ status: "active", command: "bash" });
    });

    it("resumes the agent's conversation for a CLI that can", async () => {
      const app = await openTestApp();
      const id = await interrupted(app, "claude", "conv-abc");
      const getOrCreate = vi.spyOn(app.pty, "getOrCreate");

      const res = await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });

      expect(res.statusCode).toBe(201);
      expect(res.json().resumed).toBe(true);
      expect(getOrCreate).toHaveBeenCalledWith(
        expect.objectContaining({ resumeAgentSessionId: "conv-abc" }),
      );
    });

    it("refuses a second restore of the same row", async () => {
      const app = await openTestApp();
      const id = await interrupted(app);
      expect(
        (await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` })).statusCode,
      ).toBe(201);

      const again = await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });

      expect(again.statusCode).toBe(409);
    });

    it("refuses when the session's working directory is gone", async () => {
      const app = await openTestApp();
      const id = await interrupted(app);
      const gone = path.join(os.tmpdir(), `restore-gone-${process.pid}`);
      app.db.update(sessions).set({ cwd: gone }).where(eq(sessions.id, id)).run();

      const res = await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });

      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain(gone);
      expect(sessionRow(app, id)?.interruptedAt).not.toBeNull();
    });

    it("refuses when the working directory is a file, not a directory", async () => {
      const app = await openTestApp();
      const id = await interrupted(app);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-file-"));
      const file = path.join(dir, "not-a-dir");
      fs.writeFileSync(file, "x");
      try {
        app.db.update(sessions).set({ cwd: file }).where(eq(sessions.id, id)).run();
        const res = await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });
        expect(res.statusCode).toBe(409);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("refuses a session that lives on another host", async () => {
      const app = await openTestApp();
      const id = await interrupted(app);
      app.db.update(sessions).set({ hostId: "some-remote-host" }).where(eq(sessions.id, id)).run();

      const res = await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });

      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain("local host");
    });

    it("does not resume with an id that a CLI would read as an option", async () => {
      const app = await openTestApp();
      const id = await interrupted(app, "claude", "--evil");

      const res = await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });

      expect(res.statusCode).toBe(201);
      expect(res.json().resumed).toBe(false);
    });

    it("clears the dismissed row's restore offer along with the dismissal", async () => {
      const app = await openTestApp();
      const id = await interrupted(app, "claude", "conv-9");

      await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });

      expect(sessionRow(app, id)).toMatchObject({
        status: "killed",
        interruptedAt: null,
        restoreAgentSessionId: null,
      });
    });

    it("makes no second claim on the worktree when the old row was already dismissed", async () => {
      const app = await openTestApp();
      const id = await interrupted(app);
      app.db
        .update(sessions)
        .set({ worktreeBranch: "mullion/x", worktreeRepoCwd: "/tmp" })
        .where(eq(sessions.id, id))
        .run();
      const replacement = await createSession(app);
      // A concurrent DELETE dismissed the old row before the handover ran.
      app.db.update(sessions).set({ status: "killed" }).where(eq(sessions.id, id)).run();

      const { handOverRestoredSession } = await import("../../src/services/session-store.js");
      handOverRestoredSession(app.db, id, replacement);

      expect(sessionRow(app, replacement)).toMatchObject({
        worktreeBranch: null,
        worktreeRepoCwd: null,
      });
    });

    it("hands the old row's owned worktree to the replacement", async () => {
      const app = await openTestApp();
      const id = await interrupted(app);
      app.db
        .update(sessions)
        .set({ worktreeBranch: "mullion/x", worktreeRepoCwd: "/tmp" })
        .where(eq(sessions.id, id))
        .run();

      const res = await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });

      expect(res.statusCode).toBe(201);
      expect(sessionRow(app, id)).toMatchObject({ worktreeBranch: null, worktreeRepoCwd: null });
      expect(sessionRow(app, res.json().id)).toMatchObject({
        worktreeBranch: "mullion/x",
        worktreeRepoCwd: "/tmp",
      });
    });
  });
});

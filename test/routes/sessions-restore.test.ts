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

const { spawn: spawnProcess } = await import("node:child_process");
const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { reconcileExitedSessions } = await import("../../src/services/session-reconciler.js");
const { resetHostBootIdForTest } = await import("../../src/services/host-boot-id.js");
const { sessionEvents, sessions } = await import("../../src/db/schema.js");
const { localProtocolInfo } = await import("../../src/shared/agent-protocol.js");
const { connectTestChannel, seedHostResponse } = await import("../helpers/hosts.js");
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
    vi.unstubAllEnvs();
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

  it("keeps promptsOn on the replacement session (#2211)", async () => {
    const app = await openTestApp();
    const id = await interrupted(app);
    app.db.update(sessions).set({ promptsOn: true }).where(eq(sessions.id, id)).run();

    const res = await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });

    expect(res.statusCode).toBeLessThan(300);
    expect(sessionRow(app, res.json().id)?.promptsOn).toBe(true);
  });

  describe("the reconciler", () => {
    const MAC_BOOT = "EEEF1A6B-228F-4CB6-8F22-4084022DA947";
    it.each([NOW_BOOT, MAC_BOOT])("marks a session interrupted on boot %s", async (bootId) => {
      resetHostBootIdForTest(bootId);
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
      ["the recorded boot id is null", { hostBootId: null }],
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
      const title = { sessionId: id, seq: 1, kind: "title_change", ts: 1 };
      app.db
        .insert(sessionEvents)
        .values({ ...title, payload: '{"title":"✳ Chart tools"}' })
        .run();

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
      expect(old?.restoredAsSessionId).toBe(body.id);
      expect(sessionRow(app, body.id)).toMatchObject({
        status: "active",
        command: "bash",
        name: "Chart tools",
        nameLocked: false,
      });
    });

    it.each([
      ["claude", "conv-c", true],
      ["claude", "--evil", false],
      ["codex", "conv-c", true],
      ["agy", "conv-c", true],
      ["codex", "", false],
      ["codex exec 'run the tests'", "conv-c", false],
    ])("launches %j with stored id %j: resumed %s", async (command, agentId, resumed) => {
      // The hook adapter writes into CODEX_HOME at spawn; HOME is already a throwaway.
      vi.stubEnv("CODEX_HOME", path.join(os.homedir(), ".codex"));
      const app = await openTestApp();
      const id = await interrupted(app, command, agentId);
      vi.mocked(spawnProcess).mockClear();
      const res = await app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });
      expect(res.json().resumed).toBe(resumed);
      const argv = () => vi.mocked(spawnProcess).mock.calls.flatMap(([, args]) => args as string[]);
      const launched = () => argv().find((arg) => arg.startsWith(`${command} --`));
      await vi.waitFor(() => expect(launched()).toBeDefined());
      expect(/(resume|conversation) 'conv-c'$/.test(launched()!)).toBe(resumed);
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

  describe("a session on a remote host", () => {
    type Answers = {
      /** The restore-info entry for every asked id; "404" for an agent without the route, "500" for a failing one. */
      info: unknown;
      launchOptions?: string[];
      cwdGone?: boolean;
    };

    /** A fake agent on a new host, with one old-enough active claude session on it. */
    async function remote(app: App, answers: Answers) {
      const spawned: Record<string, unknown>[] = [];
      const asked: string[][] = [];
      const agent = (await import("fastify")).default();
      agent.get("/internal/protocol", async () => ({
        ...localProtocolInfo(),
        ...(answers.launchOptions ? { launchOptions: answers.launchOptions } : {}),
      }));
      agent.post("/internal/sessions/liveness", async (req) => {
        const { ids } = req.body as { ids: string[] };
        return Object.fromEntries(ids.map((id) => [id, false]));
      });
      if (answers.info !== "404") {
        agent.post("/internal/sessions/restore-info", async (req, reply) => {
          if (answers.info === "500") return reply.code(500).send({ message: "boom" });
          const { ids } = req.body as { ids: string[] };
          asked.push(ids);
          return Object.fromEntries(ids.map((id) => [id, answers.info]));
        });
      }
      agent.get("/internal/fs/dirs", async (req, reply) =>
        answers.cwdGone
          ? reply.code(404).send({ message: "Directory does not exist." })
          : { path: "/srv/app", parent: "/srv", directories: [], truncated: false },
      );
      agent.post("/internal/sessions", async (req, reply) => {
        spawned.push(req.body as Record<string, unknown>);
        return reply.code(201).send({ ok: true });
      });
      await agent.ready();
      const host = await seedHostResponse(app, { name: "remote", token: "t" });
      const hostId = host.json().id as string;
      connectTestChannel(app, agent, hostId);
      const project = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name: "remote-p", cwd: "/srv/app", hostId },
      });
      const createdAt = new Date(Date.now() - 60_000);
      const rows = app.db
        .insert(sessions)
        .values(
          [1, 2].map(() => ({
            projectId: project.json().id as number,
            command: "claude",
            cwd: "/srv/app",
            createdAt,
          })),
        )
        .returning()
        .all();
      return { hostId, id: rows[0]!.id, otherId: rows[1]!.id, spawned, asked };
    }

    const restore = (app: App, id: number) =>
      app.inject({ method: "POST", url: `/api/sessions/${id}/restore` });

    it("marks rebooted sessions interrupted, asking the host once, and resumes there", async () => {
      const app = await openTestApp();
      allDead(app);
      const host = await remote(app, { info: { rebooted: true, agentSessionId: "conv-r" } });

      await reconcileExitedSessions(app);

      expect(host.asked).toEqual([[String(host.id), String(host.otherId)]]);
      for (const id of [host.id, host.otherId]) {
        expect(sessionRow(app, id)).toMatchObject({
          status: "exited",
          restoreAgentSessionId: "conv-r",
        });
        expect(sessionRow(app, id)?.interruptedAt).toBeInstanceOf(Date);
      }

      const res = await restore(app, host.id);

      expect(res.statusCode).toBe(201);
      expect(res.json().resumed).toBe(true);
      expect(host.spawned).toHaveLength(1);
      expect(host.spawned[0]).toMatchObject({
        id: String(res.json().id),
        cwd: "/srv/app",
        command: "claude",
        resumeAgentSessionId: "conv-r",
      });
      expect(sessionRow(app, res.json().id)?.hostId).toBe(host.hostId);
    });

    it.each<[string, unknown]>([
      ["the host did not reboot", { rebooted: false, agentSessionId: "conv-r" }],
      ["the host does not know", null],
      ["the answer is partial", { rebooted: true }],
      ["the answer is malformed", { rebooted: "yes", agentSessionId: "conv-r" }],
      ["the agent has no such route", "404"],
      ["the agent fails to answer", "500"],
    ])("is a plain exit for every session when %s", async (_title, info) => {
      const app = await openTestApp();
      allDead(app);
      const host = await remote(app, { info });

      await reconcileExitedSessions(app);

      for (const id of [host.id, host.otherId]) {
        expect(sessionRow(app, id)).toMatchObject({
          status: "exited",
          interruptedAt: null,
          restoreAgentSessionId: null,
        });
      }
    });

    it("refuses when the host says the working directory is gone", async () => {
      const app = await openTestApp();
      allDead(app);
      const host = await remote(app, {
        info: { rebooted: true, agentSessionId: "conv-r" },
        cwdGone: true,
      });
      await reconcileExitedSessions(app);

      const res = await restore(app, host.id);

      expect(res.statusCode).toBe(409);
      expect(res.json().message).toBe("The session's working directory is gone: /srv/app");
      expect(host.spawned).toEqual([]);
    });

    it("refuses an agent that would drop the conversation id", async () => {
      // Read the fake agent's own handshake, not the suite-wide default.
      vi.stubEnv("MULLION_TEST_REAL_PROTOCOL", "1");
      const app = await openTestApp();
      allDead(app);
      const host = await remote(app, {
        info: { rebooted: true, agentSessionId: "conv-r" },
        launchOptions: localProtocolInfo().launchOptions.filter(
          (option) => option !== "resumeAgentSessionId",
        ),
      });
      await reconcileExitedSessions(app);

      const res = await restore(app, host.id);

      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain("resumeAgentSessionId");
      expect(host.spawned).toEqual([]);
      expect(sessionRow(app, host.id)?.interruptedAt).not.toBeNull();
    });

    it("answers 502 when the session's host cannot be asked", async () => {
      const app = await openTestApp();
      const id = await interrupted(app);
      app.db.update(sessions).set({ hostId: "some-remote-host" }).where(eq(sessions.id, id)).run();

      const res = await restore(app, id);

      expect(res.statusCode).toBe(502);
      expect(sessionRow(app, id)?.interruptedAt).not.toBeNull();
    });
  });
});

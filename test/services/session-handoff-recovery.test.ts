import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import {
  HostOutcomeUnknownError,
  HostRequestError,
} from "../../src/services/remote-host-errors.js";
import type { App } from "../helpers/handoff-transfer.js";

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
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args: string[], options: ChildProcess.SpawnOptions) => {
      if (command === "git" || (command === "sh" && args[1] === "printf setup > setup-marker"))
        return actual.spawn(command, args, options);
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
const { projects, sessionHandoffs, sessions } = await import("../../src/db/schema.js");
const { reconcileHandoffs } = await import("../../src/services/session-handoff-recovery.js");
const { reconcileExitedSessions } = await import("../../src/services/session-reconciler.js");
const { resolveAndAttach } = await import("../../src/routes/terminal.js");
const { adoptHost } = await import("../../src/services/host-registry.js");
const { seedHost } = await import("../helpers/hosts.js");
const { git, removeTransferRoots, setupTransfer } = await import("../helpers/handoff-transfer.js");

const tmpDb = path.join(os.tmpdir(), `session-handoff-recovery-test-${process.pid}.db`);

describe("handoff recovery after a disconnect (issue #4152)", () => {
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
  afterEach(async () => {
    await openApp?.close();
    openApp = undefined;
    vi.restoreAllMocks();
    removeTransferRoots();
  });

  async function openTransfer(remoteSource = false) {
    const transfer = await setupTransfer(remoteSource);
    openApp = transfer.app;
    return transfer;
  }

  type Transfer = Awaited<ReturnType<typeof setupTransfer>>;
  const lost = (t: Transfer) =>
    new HostOutcomeUnknownError(t.targetHostId, new Error("channel closed"));
  const records = (app: App) => app.db.select().from(sessionHandoffs).all();
  const settleNow = (app: App) => app.db.update(sessionHandoffs).set({ settleAt: 0 }).run();
  const targetGit = (t: Transfer) => ({
    branches: git(t.targetCwd, "branch", "--list"),
    worktrees: git(t.targetCwd, "worktree", "list", "--porcelain"),
  });
  /** A pre-existing branch and worktree that no cleanup may touch. */
  function seedOwnWorktree(t: Transfer) {
    git(t.targetCwd, "worktree", "add", "-q", "-b", "mine", `${t.targetCwd}-mine`);
    return targetGit(t);
  }
  async function restart(t: Transfer): Promise<App> {
    await t.app.close();
    return (openApp = await buildApp());
  }

  it("cleans up a completed import once the host is back, after a restart", async () => {
    const t = await openTransfer();
    const before = seedOwnWorktree(t);
    const realImport = t.targetBackend.importWorktreeState.getMockImplementation()!;
    t.targetBackend.importWorktreeState.mockImplementationOnce(async (opts) => {
      await realImport(opts);
      t.targetBackend.listWorktrees.mockRejectedValueOnce(lost(t));
      t.targetBackend.deleteBranch.mockRejectedValueOnce(lost(t));
      throw lost(t);
    });
    expect((await t.handoff()).statusCode).toBe(503);
    expect(records(t.app)).toMatchObject([{ state: "aborting", hostId: t.targetHostId }]);
    expect(targetGit(t)).not.toEqual(before);

    const app = await restart(t);
    await reconcileHandoffs(app);
    expect(targetGit(t)).toEqual(before);
    // Kept until the import can no longer be running.
    expect(records(app)).toHaveLength(1);
    settleNow(app);
    await reconcileHandoffs(app);
    await reconcileHandoffs(app);
    expect(records(app)).toEqual([]);
    expect(targetGit(t)).toEqual(before);
  });

  it("removes an import that finishes after the request gave up", async () => {
    const t = await openTransfer();
    const before = seedOwnWorktree(t);
    const realImport = t.targetBackend.importWorktreeState.getMockImplementation()!;
    let finish: (() => Promise<unknown>) | undefined;
    t.targetBackend.importWorktreeState.mockImplementationOnce(async (opts) => {
      finish = () => realImport(opts);
      throw lost(t);
    });
    expect((await t.handoff()).statusCode).toBe(503);
    await reconcileHandoffs(t.app);
    expect(records(t.app)).toHaveLength(1);
    await finish!();
    expect(targetGit(t)).not.toEqual(before);
    settleNow(t.app);
    await reconcileHandoffs(t.app);
    expect(targetGit(t)).toEqual(before);
    expect(records(t.app)).toEqual([]);
  });

  it("leaves a request's own record alone while it is running", async () => {
    const t = await openTransfer();
    const realImport = t.targetBackend.importWorktreeState.getMockImplementation()!;
    t.targetBackend.importWorktreeState.mockImplementationOnce(async (opts) => {
      const result = await realImport(opts);
      settleNow(t.app);
      await reconcileHandoffs(t.app);
      expect(records(t.app)).toMatchObject([{ state: "pending" }]);
      return result;
    });
    expect((await t.handoff()).statusCode).toBe(201);
    expect(records(t.app)).toEqual([]);
  });

  async function loseSpawn(remoteSource = false) {
    const t = await openTransfer(remoteSource);
    const before = seedOwnWorktree(t);
    t.targetBackend.spawn.mockRejectedValueOnce(lost(t));
    const res = await t.handoff();
    expect(res.statusCode, res.body).toBe(503);
    const id = res.json().sessionId as number;
    const row = () => t.app.db.select().from(sessions).where(eq(sessions.id, id)).get();
    expect(records(t.app)).toMatchObject([{ sessionId: id, state: "pending" }]);
    expect(t.targetBackend.removeWorktree).not.toHaveBeenCalled();
    return { t, before, id, row };
  }

  it("confirms a session whose spawn response was lost", async () => {
    // Target local, so the recipe below really runs.
    const { t, id, row } = await loseSpawn(true);
    t.app.db
      .update(projects)
      .set({ setupRecipe: "printf setup > setup-marker" })
      .where(eq(projects.id, t.project.id))
      .run();
    // Old enough for the exit reconciler, which must still leave it alone.
    t.app.db
      .update(sessions)
      .set({ createdAt: new Date(0) })
      .where(eq(sessions.id, id))
      .run();
    await reconcileExitedSessions(t.app);
    expect(row()?.status).toBe("active");
    // No attach may bootstrap an unseeded program while it is unconfirmed.
    expect(
      resolveAndAttach(t.app, {} as never, { sessionId: id, cols: 80, rows: 24 }),
    ).toMatchObject({ ok: false, status: 409 });
    const upgrade = await t.app.inject({ url: `/ws/terminal?sessionId=${id}` });
    expect(upgrade.statusCode).toBe(409);

    t.targetBackend.liveness.mockRejectedValueOnce(lost(t));
    await reconcileHandoffs(t.app);
    expect(records(t.app)).toHaveLength(1);

    const app = await restart(t);
    t.targetBackend.liveness.mockResolvedValue({ [String(id)]: "alive" });
    await reconcileHandoffs(app);
    await reconcileHandoffs(app);
    expect(records(app)).toEqual([]);
    const session = app.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
    expect(session.status).toBe("active");
    expect(fs.existsSync(session.cwd!)).toBe(true);
    await vi.waitFor(() => expect(fs.existsSync(`${session.cwd}/setup-marker`)).toBe(true));
    expect(t.targetBackend.removeWorktree).not.toHaveBeenCalled();
    expect(t.targetBackend.terminate).not.toHaveBeenCalled();
  });

  it.each([
    { name: "the session was killed", set: { status: "killed" as const }, recipe: "printf x" },
    { name: "the project's recipe was removed", set: { status: "active" as const }, recipe: null },
  ])("does not leave the setup running when $name", async ({ set, recipe }) => {
    const t = await openTransfer();
    t.app.db
      .update(projects)
      .set({ setupRecipe: "printf x" })
      .where(eq(projects.id, t.project.id))
      .run();
    t.targetBackend.spawn.mockRejectedValueOnce(lost(t));
    const res = await t.handoff();
    const { sessionId } = res.json();
    const read = () => t.app.db.select().from(sessions).where(eq(sessions.id, sessionId)).get()!;
    // Kept through the unknown outcome: recovery may still start the recipe.
    expect(read().setupStatus).toBe("running");

    t.app.db.update(sessions).set(set).where(eq(sessions.id, sessionId)).run();
    t.app.db
      .update(projects)
      .set({ setupRecipe: recipe })
      .where(eq(projects.id, t.project.id))
      .run();
    t.targetBackend.liveness.mockResolvedValueOnce({ [String(sessionId)]: "alive" });
    await reconcileHandoffs(t.app);
    expect(records(t.app)).toEqual([]);
    expect(read().setupStatus).toBeNull();
  });

  it("keeps a session that started and ended before the host was reached", async () => {
    const { t, id, row } = await loseSpawn();
    settleNow(t.app);
    t.targetBackend.liveStatus.mockResolvedValue({ [String(id)]: { alive: false } });
    await reconcileHandoffs(t.app);
    expect(records(t.app)).toEqual([]);
    expect(row()).toBeDefined();
    expect(fs.existsSync(row()!.cwd!)).toBe(true);
    expect(t.targetBackend.removeWorktree).not.toHaveBeenCalled();
  });

  /** Points the project below the repository root, which lists nothing there. */
  function useSubdirectory(t: Transfer): string {
    const sub = `${t.targetCwd}/sub`;
    fs.mkdirSync(sub);
    t.app.db
      .update(projects)
      .set({ hostCwds: JSON.stringify({ [t.targetHostId]: sub }) })
      .where(eq(projects.id, t.project.id))
      .run();
    return sub;
  }

  it("cleans up below the repository root, where the project path lists nothing", async () => {
    const t = await openTransfer();
    const before = seedOwnWorktree(t);
    useSubdirectory(t);
    t.targetBackend.spawn.mockRejectedValueOnce(new Error("spawn failed"));
    // The branch delete fails once, after the checkout has already gone.
    t.targetBackend.deleteBranch.mockRejectedValueOnce(lost(t));
    expect((await t.handoff()).statusCode).toBe(502);
    expect(records(t.app)).toHaveLength(1);
    await reconcileHandoffs(t.app);
    expect(records(t.app)).toEqual([]);
    expect(targetGit(t)).toEqual(before);
  });

  it("removes a branch left without its checkout below the repository root", async () => {
    const t = await openTransfer();
    const before = seedOwnWorktree(t);
    const sub = useSubdirectory(t);
    const realImport = t.targetBackend.importWorktreeState.getMockImplementation()!;
    t.targetBackend.importWorktreeState.mockImplementationOnce(async (opts) => {
      const result = await realImport(opts);
      if (result.ok) git(t.targetCwd, "worktree", "remove", "--force", result.path);
      t.targetBackend.deleteBranch.mockRejectedValueOnce(lost(t));
      throw lost(t);
    });
    expect((await t.handoff()).statusCode).toBe(503);
    expect(records(t.app)).toMatchObject([{ repoCwd: fs.realpathSync(t.targetCwd) }]);
    expect(sub).not.toBe(records(t.app)[0].repoCwd);
    expect(targetGit(t)).not.toEqual(before);
    settleNow(t.app);
    await reconcileHandoffs(t.app);
    expect(records(t.app)).toEqual([]);
    expect(targetGit(t)).toEqual(before);
  });

  it("deletes the branch the import created, not the one it was expected to", async () => {
    const t = await openTransfer();
    const realImport = t.targetBackend.importWorktreeState.getMockImplementation()!;
    let taken = "";
    t.targetBackend.importWorktreeState.mockImplementationOnce(async (opts) => {
      taken = `mullion/${opts.seed}`;
      git(t.targetCwd, "branch", taken);
      return realImport(opts);
    });
    t.targetBackend.spawn.mockRejectedValueOnce(new Error("spawn failed"));
    expect((await t.handoff()).statusCode).toBe(502);
    expect(git(t.targetCwd, "branch", "--list", "--format=%(refname:short)").split("\n")).toEqual([
      "main",
      taken,
    ]);
  });

  it("deletes the created branch when the import response was lost", async () => {
    const t = await openTransfer();
    const realImport = t.targetBackend.importWorktreeState.getMockImplementation()!;
    let taken = "";
    t.targetBackend.importWorktreeState.mockImplementationOnce(async (opts) => {
      taken = `mullion/${opts.seed}`;
      git(t.targetCwd, "branch", taken);
      await realImport(opts);
      throw lost(t);
    });
    expect((await t.handoff()).statusCode).toBe(503);
    settleNow(t.app);
    await reconcileHandoffs(t.app);
    expect(records(t.app)).toEqual([]);
    expect(git(t.targetCwd, "branch", "--list", "--format=%(refname:short)").split("\n")).toEqual([
      "main",
      taken,
    ]);
  });

  /** Like the agent's route: a path outside its roots is a 400. */
  function confineToRoots(t: Transfer, roots: string[]) {
    const real = t.targetBackend.listWorktrees.getMockImplementation()!;
    t.targetBackend.listWorktrees.mockImplementation(async (dir, opts) => {
      if (!roots.some((r) => dir === r || dir.startsWith(`${r}/`)))
        throw new HostRequestError(t.targetHostId, 400, "outside roots");
      return real(dir, opts);
    });
  }

  it("drops the record of a deleted repository despite the agent's roots", async () => {
    const t = await openTransfer();
    const root = fs.realpathSync(t.targetCwd);
    confineToRoots(t, [path.dirname(root)]);
    t.targetBackend.spawn.mockRejectedValueOnce(new Error("spawn failed"));
    t.targetBackend.deleteBranch.mockRejectedValueOnce(lost(t));
    expect((await t.handoff()).statusCode).toBe(502);
    fs.rmSync(root, { recursive: true, force: true });
    await reconcileHandoffs(t.app);
    expect(records(t.app)).toEqual([]);
  });

  it("hands off a project below its repository root when the agent's roots stop there", async () => {
    const t = await openTransfer();
    const sub = useSubdirectory(t);
    confineToRoots(t, [sub]);
    expect((await t.handoff()).statusCode).toBe(201);
    expect(records(t.app)).toEqual([]);
  });

  it("cleans up through the project path when the agent's roots stop there", async () => {
    const t = await openTransfer();
    const before = seedOwnWorktree(t);
    const sub = useSubdirectory(t);
    confineToRoots(t, [sub]);
    t.targetBackend.spawn.mockRejectedValueOnce(new Error("spawn failed"));
    t.targetBackend.deleteBranch.mockRejectedValueOnce(lost(t));
    expect((await t.handoff()).statusCode).toBe(502);
    expect(records(t.app)).toMatchObject([{ repoCwd: sub }]);
    await reconcileHandoffs(t.app);
    expect(records(t.app)).toEqual([]);
    expect(targetGit(t)).toEqual(before);
    expect(t.targetBackend.deleteBranch).toHaveBeenLastCalledWith(sub, expect.any(String), {
      force: true,
      fromSubdirectory: true,
    });
  });

  it.each(["unreachable", "not found"])("sends nothing when the repository is %s", async (why) => {
    const t = await openTransfer();
    if (why === "unreachable") t.targetBackend.listWorktrees.mockRejectedValueOnce(lost(t));
    else t.targetBackend.listWorktrees.mockResolvedValue(null);
    expect((await t.handoff()).statusCode).not.toBe(201);
    expect(t.targetBackend.importWorktreeState).not.toHaveBeenCalled();
    expect(records(t.app)).toEqual([]);
  });

  it("follows an adopted host to its new id", async () => {
    const t = await openTransfer();
    t.targetBackend.spawn.mockRejectedValueOnce(new Error("spawn failed"));
    t.targetBackend.removeWorktree.mockResolvedValueOnce(false);
    await t.handoff();
    const { id: newId } = await seedHost(t.app, { name: "Rebuilt", token: "test2" });
    adoptHost(
      t.app,
      newId,
      t.targetHostId,
      new Map([[newId, [{ id: t.targetHostId, reason: "hostname" }]]]),
    );
    expect(records(t.app)).toMatchObject([{ hostId: newId }]);
  });

  it("removes everything once a lost spawn is known not to have started", async () => {
    const { t, before, id, row } = await loseSpawn();
    await reconcileHandoffs(t.app);
    expect(row()).toBeDefined();
    settleNow(t.app);
    await reconcileHandoffs(t.app);
    expect(row()).toBeUndefined();
    expect(records(t.app)).toEqual([]);
    expect(targetGit(t)).toEqual(before);
    expect(t.targetBackend.terminate).toHaveBeenCalledWith(String(id));
    expect(t.sourceBackend.terminate).not.toHaveBeenCalled();
    expect(t.projectSessions()).toHaveLength(1);
  });

  it.each(["terminate", "removeWorktree", "deleteBranch"] as const)(
    "retries a failed launch's cleanup when %s is interrupted",
    async (step) => {
      const t = await openTransfer();
      const before = seedOwnWorktree(t);
      t.targetBackend.spawn.mockRejectedValueOnce(new Error("spawn failed"));
      t.targetBackend[step].mockRejectedValueOnce(lost(t));
      expect((await t.handoff()).statusCode).toBe(502);
      expect(t.projectSessions()).toHaveLength(1);
      expect(records(t.app)).toMatchObject([{ state: "aborting" }]);
      await reconcileHandoffs(t.app);
      expect(records(t.app)).toEqual([]);
      expect(targetGit(t)).toEqual(before);
    },
  );

  it("keeps the record while the worktree cannot be removed", async () => {
    const t = await openTransfer();
    t.targetBackend.spawn.mockRejectedValueOnce(new Error("spawn failed"));
    t.targetBackend.removeWorktree.mockResolvedValueOnce(false);
    await t.handoff();
    expect(records(t.app)).toHaveLength(1);
  });

  it("drops the record of a host that was removed", async () => {
    const { t, row } = await loseSpawn();
    t.app.db.update(sessionHandoffs).set({ hostId: "gone" }).run();
    await reconcileHandoffs(t.app);
    expect(records(t.app)).toEqual([]);
    expect(row()).toBeUndefined();
  });
});

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import type { FastifyInstance } from "fastify";
import { gitEnv } from "../../src/services/git-env.js";
import { buildTestApp } from "../helpers/app.js";

// The sweep itself (#283, #484, #2220): which hosts and folders it goes to and
// what it leaves. When it runs is test/plugins/task-watcher.test.ts's subject.
const { closeDb } = await import("../../src/db/client.js");
const { hosts, projects, sessions, tasks } = await import("../../src/db/schema.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { HostUnreachableError, HostRequestError } =
  await import("../../src/services/remote-host-client.js");
const { createTaskWorktreeSweep } = await import("../../src/services/task-worktree-sweep.js");
const { whileSweepRemoves, whileTaskRebases } =
  await import("../../src/services/task-worktree-busy.js");
const { holdHost, resetHostHoldsForTests } = await import("../../src/services/host-holds.js");
const { createWorktree, checkoutBranchWorktree, isCheckoutFailure } =
  await import("../../src/services/git-worktree.js");

const tmpDb = path.join(os.tmpdir(), `task-worktree-sweep-test-${process.pid}.db`);
const repos: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString();
}

function createGitRepo(): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-worktree-sweep-repo-"));
  repos.push(cwd);
  git(cwd, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(cwd, "a.txt"), "a");
  fs.writeFileSync(path.join(cwd, "b.txt"), "b");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "initial", "--no-verify"]);
  return cwd;
}

async function worktree(cwd: string, seed: string): Promise<string> {
  const created = await createWorktree({ cwd, baseRef: "main", seed });
  return created!.path!;
}

type Project = typeof projects.$inferInsert;
type Task = Partial<typeof tasks.$inferInsert>;

function addProject(app: FastifyInstance, values: Omit<Project, "name">): number {
  return app.db
    .insert(projects)
    .values({ name: `sweep-${Math.random()}`, ...values })
    .returning()
    .get().id;
}

function addTask(app: FastifyInstance, projectId: number, values: Task): number {
  return app.db
    .insert(tasks)
    .values({ projectId, title: "t", ...values })
    .returning()
    .get().id;
}

function addHost(app: FastifyInstance, id: string): void {
  app.db.insert(hosts).values({ id, name: id }).onConflictDoNothing().run();
}

/** An agent host that reports `dirs` and removes whatever it is asked to. */
function agentBackend(dirs: string[] = []) {
  return {
    listTaskWorktreeDirs: vi.fn().mockResolvedValue(dirs),
    pruneWorktrees: vi.fn(async (_cwd: string, paths: string[]) => ({
      removed: paths,
      skipped: [] as { path: string; reason: string }[],
    })),
    compareWorktreePaths: vi.fn(async (_target: string, candidates: unknown[]) =>
      candidates.map((): "outside" | "unknown" => "outside"),
    ),
    liveness: vi.fn().mockResolvedValue({}),
  };
}

function useBackends(byHost: Record<string, object>): void {
  const real = sessionBackendModule.resolveBackend;
  vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation(
    (app, hostId) => (byHost[hostId] as never) ?? real(app, hostId),
  );
}

describe("task worktree sweep", () => {
  let app: FastifyInstance;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_ROLE = "primary";
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    for (const repo of repos) fs.rmSync(repo, { recursive: true, force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_ROLE;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  beforeEach(async () => {
    app = await buildTestApp();
    await app.ready();
  });

  afterEach(() => {
    app.db.delete(tasks).run();
    app.db.delete(sessions).run();
    app.db.delete(projects).run();
    app.db.delete(hosts).run();
    vi.restoreAllMocks();
    resetHostHoldsForTests();
  });

  const sweep = () => createTaskWorktreeSweep(app)();

  it("removes an orphan folder, keeps one an active task or a queued retry records, and never a dock preview", async () => {
    const cwd = createGitRepo();
    const orphan = await worktree(cwd, "mullion/task-orphan");
    const active = await worktree(cwd, "mullion/task-active");
    const retry = await worktree(cwd, "mullion/task-retry");
    const preview = await checkoutBranchWorktree(cwd, "main");
    if (isCheckoutFailure(preview)) throw new Error(preview.detail);
    const projectId = addProject(app, { cwd });
    addTask(app, projectId, { status: "in_progress", worktreePath: active });
    addTask(app, projectId, { status: "ready", resumeQueued: true, worktreePath: retry });

    await sweep();

    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(active)).toBe(true);
    expect(fs.existsSync(retry)).toBe(true);
    expect(fs.existsSync(preview.path)).toBe(true);
  });

  it("keeps a done task's worktree inside its rebase window and reaps it after", async () => {
    const cwd = createGitRepo();
    const fresh = await worktree(cwd, "mullion/task-fresh");
    const stale = await worktree(cwd, "mullion/task-stale");
    const projectId = addProject(app, { cwd });
    addTask(app, projectId, { status: "done", worktreePath: fresh, rebaseStartedAt: new Date() });
    addTask(app, projectId, {
      status: "done",
      worktreePath: stale,
      rebaseStartedAt: new Date(Date.now() - 31 * 60_000),
    });

    await sweep();

    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
  });

  it("removes a finished task's worktree through the mapped host's backend, with that host's path", async () => {
    addHost(app, "agent-1");
    const dir = "/agent/repo/.mullion-worktrees/mullion-task-1-x";
    const agent = agentBackend([dir]);
    useBackends({ "agent-1": agent });
    const projectId = addProject(app, {
      cwd: createGitRepo(),
      hostCwds: JSON.stringify({ "agent-1": "/agent/repo", gone: "/gone/repo" }),
    });
    addTask(app, projectId, { id: 1, status: "failed" });

    await sweep();

    expect(agent.listTaskWorktreeDirs).toHaveBeenCalledWith("/agent/repo");
    expect(agent.pruneWorktrees).toHaveBeenCalledWith("/agent/repo", [dir]);
    // The unregistered "gone" host is skipped, not asked.
    expect(sessionBackendModule.resolveBackend).not.toHaveBeenCalledWith(app, "gone");
  });

  it("leaves a starting task's folder on the agent host alone while its row has the primary's path", async () => {
    addHost(app, "agent-1");
    const cwd = createGitRepo();
    const agent = agentBackend(["/agent/repo/.mullion-worktrees/mullion-task-7-x"]);
    useBackends({ "agent-1": agent });
    const projectId = addProject(app, {
      cwd,
      hostCwds: JSON.stringify({ "agent-1": "/agent/repo" }),
    });
    addTask(app, projectId, {
      id: 7,
      status: "in_progress",
      worktreePath: path.join(cwd, ".mullion-worktrees", "mullion-task-7-x"),
    });

    await sweep();

    expect(agent.pruneWorktrees).not.toHaveBeenCalled();
  });

  it("reads Windows paths from an agent as they are", async () => {
    addHost(app, "win");
    const kept = "D:\\repo\\.mullion-worktrees\\mullion-task-7-x";
    const merged = "D:\\repo\\.mullion-worktrees\\mullion-task-8-y";
    const agent = agentBackend([kept, merged]);
    useBackends({ win: agent });
    const projectId = addProject(app, {
      cwd: createGitRepo(),
      hostCwds: JSON.stringify({ win: "D:\\repo" }),
    });
    addTask(app, projectId, { id: 7, status: "in_progress" });
    addTask(app, projectId, { id: 8, status: "done", mergedAt: new Date() });

    await sweep();

    expect(agent.pruneWorktrees.mock.calls).toEqual([["D:\\repo", [merged], [merged]]]);
  });

  it("sweeps a host that was unreachable in a later pass, without affecting the others", async () => {
    addHost(app, "up");
    addHost(app, "down");
    const up = agentBackend(["/up/.mullion-worktrees/mullion-task-orphan"]);
    const down = agentBackend(["/down/.mullion-worktrees/mullion-task-orphan"]);
    down.listTaskWorktreeDirs.mockRejectedValueOnce(
      new HostUnreachableError("down", new Error("ECONNREFUSED")),
    );
    useBackends({ up, down });
    addProject(app, { cwd: "/up", hostId: "up" });
    addProject(app, { cwd: "/down", hostId: "down" });
    addProject(app, { cwd: "/down2", hostId: "down" });
    const run = createTaskWorktreeSweep(app);

    await run();
    // The first failure ends that host's pass: its second project is not tried.
    expect(down.listTaskWorktreeDirs).toHaveBeenCalledTimes(1);
    expect(down.pruneWorktrees).not.toHaveBeenCalled();
    expect(up.pruneWorktrees).toHaveBeenCalledTimes(1);

    await run();
    expect(down.pruneWorktrees).toHaveBeenCalledWith("/down", [
      "/down/.mullion-worktrees/mullion-task-orphan",
    ]);
  });

  it.each([
    ["a 404 ends the host's pass", new HostRequestError("h", 404, "no route"), 1],
    ["any other error skips only that project", new HostRequestError("h", 400, "bad"), 2],
  ])("%s", async (_name, error, calls) => {
    addHost(app, "h");
    const agent = agentBackend();
    agent.listTaskWorktreeDirs.mockRejectedValue(error);
    useBackends({ h: agent });
    addProject(app, { cwd: "/one", hostId: "h" });
    addProject(app, { cwd: "/two", hostId: "h" });

    await sweep();

    expect(agent.listTaskWorktreeDirs).toHaveBeenCalledTimes(calls);
  });

  it("runs one pass at a time, and takes no step on a host held for an update", async () => {
    addHost(app, "h");
    const agent = agentBackend(["/one/.mullion-worktrees/mullion-task-orphan"]);
    useBackends({ h: agent });
    addProject(app, { cwd: "/one", hostId: "h" });
    const run = createTaskWorktreeSweep(app);

    await Promise.all([run(), run()]);
    expect(agent.listTaskWorktreeDirs).toHaveBeenCalledTimes(1);

    holdHost("h", "h");
    await run();
    expect(agent.listTaskWorktreeDirs).toHaveBeenCalledTimes(1);
  });

  it("keeps the folder when the host is held between the list and the removal", async () => {
    addHost(app, "h");
    const agent = agentBackend([]);
    agent.listTaskWorktreeDirs.mockImplementation(async () => {
      holdHost("h", "h");
      return ["/one/.mullion-worktrees/mullion-task-orphan"];
    });
    useBackends({ h: agent });
    addProject(app, { cwd: "/one", hostId: "h" });

    await sweep();

    expect(agent.pruneWorktrees).not.toHaveBeenCalled();
  });

  it("keeps a folder a session may still use, and one whose usage cannot be checked", async () => {
    addHost(app, "h");
    const agent = agentBackend(["/one/.mullion-worktrees/mullion-task-3-x"]);
    agent.compareWorktreePaths.mockImplementation(async (_t, candidates) =>
      candidates.map(() => "unknown"),
    );
    useBackends({ h: agent });
    const projectId = addProject(app, { cwd: "/one", hostId: "h" });
    app.db.insert(sessions).values({ projectId, command: "bash", status: "active" }).run();

    await sweep();
    expect(agent.pruneWorktrees).not.toHaveBeenCalled();

    // A database error inside the check is not permission to delete.
    agent.compareWorktreePaths.mockImplementation(() => {
      throw new Error("boom");
    });
    await sweep();
    expect(agent.pruneWorktrees).not.toHaveBeenCalled();
  });

  it("keeps a local worktree an ended session that is still alive sits in", async () => {
    const cwd = createGitRepo();
    const dir = await worktree(cwd, "mullion/task-3-x");
    const projectId = addProject(app, { cwd });
    app.db
      .insert(sessions)
      .values({ projectId, command: "bash", status: "killed", cwd: dir })
      .run();
    const local = sessionBackendModule.resolveBackend(app, "local");
    vi.spyOn(local, "liveness").mockImplementation(async (ids) =>
      Object.fromEntries(ids.map((id) => [id, "alive" as const])),
    );
    useBackends({ local });

    await sweep();

    expect(fs.existsSync(dir)).toBe(true);
  });

  it("keeps the folder of a task whose rebase is running, and marks a task while removing its folder", async () => {
    addHost(app, "h");
    const dir = "/one/.mullion-worktrees/mullion-task-5-x";
    const agent = agentBackend([dir]);
    useBackends({ h: agent });
    addProject(app, { cwd: "/one", hostId: "h" });
    const { isSweepRemovingTaskWorktree } =
      await import("../../src/services/task-worktree-busy.js");
    const { dispatchClaimedTask } = await import("../../src/services/task-claim-dispatch.js");
    const { dispatchQueuedRetry } = await import("../../src/services/task-claim-retry.js");

    await whileTaskRebases(5, sweep);
    expect(agent.pruneWorktrees).not.toHaveBeenCalled();

    let marked = false;
    agent.pruneWorktrees.mockImplementation(async (_cwd, paths) => {
      marked = isSweepRemovingTaskWorktree(5);
      return { removed: paths, skipped: [] };
    });
    await sweep();
    expect(marked).toBe(true);
    expect(isSweepRemovingTaskWorktree(5)).toBe(false);

    await whileSweepRemoves(5, async () => {
      expect(await dispatchClaimedTask(app, 5)).toEqual({ ok: false, reason: "not-queued" });
      expect(await dispatchQueuedRetry(app, 5)).toEqual({ ok: false, reason: "not-queued" });
    });
  });

  it("keeps the folder of a task held as off-branch", async () => {
    const cwd = createGitRepo();
    const dir = await worktree(cwd, "mullion/task-held");
    const projectId = addProject(app, { cwd });
    addTask(app, projectId, {
      status: "done",
      needsHumanReason: "off-branch",
      worktreePath: dir,
    });

    await sweep();

    expect(fs.existsSync(dir)).toBe(true);
  });

  it("does not reopen a task while removing its folder, and leaves a reopened one alone", async () => {
    addHost(app, "h");
    const agent = agentBackend(["/one/.mullion-worktrees/mullion-task-9-x"]);
    useBackends({ h: agent });
    const projectId = addProject(app, { cwd: "/one", hostId: "h" });
    addTask(app, projectId, { id: 9, status: "done" });
    const { recreateDoneTaskWorktree } = await import("../../src/services/task-reopen-worktree.js");
    const task = app.db.select().from(tasks).get()!;
    const project = app.db.select().from(projects).get()!;

    await whileSweepRemoves(9, async () => {
      expect(await recreateDoneTaskWorktree(app, task, project, "t")).toEqual({
        ok: false,
        reason: "The task's old worktree is being removed, try again shortly",
      });
    });
    // The backend here has no worktree check, so the reopen itself fails; the
    // hold it took before that is what the sweep reads.
    await recreateDoneTaskWorktree(app, task, project, "t").catch(() => {});
    await sweep();

    expect(agent.pruneWorktrees).not.toHaveBeenCalled();
  });

  it("logs at info when something was removed or the kept set changed, else at debug", async () => {
    addHost(app, "h");
    const dir = "/one/.mullion-worktrees/mullion-task-orphan";
    const agent = agentBackend([dir]);
    agent.pruneWorktrees.mockResolvedValue({
      removed: [],
      skipped: [{ path: dir, reason: "dirty" }],
    });
    useBackends({ h: agent });
    const projectId = addProject(app, { cwd: "/one", hostId: "h" });
    const info = vi.spyOn(app.log, "info");
    const debug = vi.spyOn(app.log, "debug");
    const run = createTaskWorktreeSweep(app);

    await run();
    expect(info).toHaveBeenCalledWith(
      { projectId, hostId: "h", removed: [], kept: [{ path: dir, reason: "dirty" }] },
      "task worktree sweep",
    );
    info.mockClear();

    await run();
    expect(info).not.toHaveBeenCalledWith(expect.anything(), "task worktree sweep");
    expect(debug).toHaveBeenCalledWith(expect.anything(), "task worktree sweep");
  });

  // #2220 — a removal cut off halfway leaves only deleted tracked files.
  describe("cut-off removal", () => {
    async function cutOff(task: Task, damage: (dir: string) => void = () => {}) {
      const cwd = createGitRepo();
      const projectId = addProject(app, { cwd });
      const id = addTask(app, projectId, task);
      const dir = await worktree(cwd, `mullion/task-${id}-x`);
      fs.rmSync(path.join(dir, "a.txt"));
      const branch = git(dir, ["branch", "--show-current"]).trim();
      damage(dir);
      await sweep();
      return { cwd, dir, branch };
    }
    const merged: Task = { status: "done", mergedAt: new Date() };

    it("removes a merged task's worktree and keeps its branch", async () => {
      const { cwd, dir, branch } = await cutOff(merged);
      expect(fs.existsSync(dir)).toBe(false);
      expect(git(cwd, ["branch", "--list", branch])).toContain(branch);
    });

    it.each([
      ["a modified file", (dir: string) => fs.writeFileSync(path.join(dir, "b.txt"), "edit")],
      ["an untracked file", (dir: string) => fs.writeFileSync(path.join(dir, "new.txt"), "n")],
      [
        "a staged file",
        (dir: string) => {
          fs.writeFileSync(path.join(dir, "new.txt"), "n");
          git(dir, ["add", "new.txt"]);
        },
      ],
      ["a staged deletion", (dir: string) => git(dir, ["rm", "-q", "b.txt"])],
    ])("keeps one that also has %s", async (_name, damage) => {
      const { dir } = await cutOff(merged, damage);
      expect(fs.existsSync(dir)).toBe(true);
    });

    it.each([
      ["failed", { status: "failed", mergedAt: null }],
      ["not merged", { status: "done", mergedAt: null }],
    ])("keeps the worktree of a task that is %s", async (_name, task) => {
      const { dir } = await cutOff(task);
      expect(fs.existsSync(dir)).toBe(true);
    });
  });
});

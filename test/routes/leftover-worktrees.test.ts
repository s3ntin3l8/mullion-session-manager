import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitEnv } from "../../src/services/git-env.js";
import { buildTestApp } from "../helpers/app.js";
import { uniqueDir } from "../helpers/tmpdir.js";

const { hosts, projects, sessionHandoffs, sessions, tasks } =
  await import("../../src/db/schema.js");
const backends = await import("../../src/services/session-backend.js");
const { HostUnreachableError, HostRequestError } =
  await import("../../src/services/remote-host-client.js");

const busy = await import("../../src/services/task-worktree-busy.js");
const { dockCheckoutsInSetup } = await import("../../src/services/dock-setup.js");
const { trackPreviewWorktree, deletePreviewWorktree } =
  await import("../../src/services/git-worktree.js");

const made: string[] = [];
let app: FastifyInstance;

beforeEach(async () => {
  app = await buildTestApp();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const table of [sessionHandoffs, tasks, sessions, projects, hosts]) {
    app.db.delete(table).run();
  }
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function repo(): string {
  const cwd = fs.realpathSync(uniqueDir("leftover-route-"));
  made.push(cwd);
  execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "pipe", env: gitEnv() });
  return cwd;
}

function leftover(cwd: string, name: string): string {
  const dir = path.join(cwd, ".mullion-worktrees", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "f"), "x");
  return dir;
}

function addProject(values: Omit<typeof projects.$inferInsert, "name">): number {
  return app.db
    .insert(projects)
    .values({ name: `p-${Math.random()}`, ...values })
    .returning()
    .get().id;
}

const list = async () =>
  (await app.inject({ method: "GET", url: "/api/storage/leftover-worktrees" })).json()
    .checkouts as Array<{ hostId: string; status: string; folders: Array<{ name: string }> }>;

const remove = async (projectId: number, name: string, extra: object = {}) =>
  app.inject({
    method: "POST",
    url: "/api/storage/leftover-worktrees/remove",
    payload: { projectId, hostId: "local", name, ...extra },
  });

/** An agent host that reports one folder without `.git`. */
function agent(overrides: object = {}) {
  return {
    listLeftoverWorktrees: vi.fn().mockResolvedValue([
      {
        name: "old",
        path: "D:\\repo\\.mullion-worktrees\\old",
        modifiedAt: 1,
        kind: "no-git",
      },
    ]),
    removeLeftoverWorktree: vi.fn().mockResolvedValue({ removed: true }),
    compareWorktreePaths: vi.fn(async (_t: string, c: unknown[]) => c.map(() => "outside")),
    liveness: vi.fn().mockResolvedValue({}),
    ...overrides,
  };
}

function useBackends(byHost: Record<string, object>): void {
  const real = backends.resolveBackend;
  for (const id of Object.keys(byHost)) app.db.insert(hosts).values({ id, name: id }).run();
  vi.spyOn(backends, "resolveBackend").mockImplementation(
    (instance, hostId) => (byHost[hostId] as never) ?? real(instance, hostId),
  );
}

describe("GET /api/storage/leftover-worktrees", () => {
  it("lists local and remote hosts, and says which did not answer", async () => {
    const cwd = repo();
    leftover(cwd, "old");
    useBackends({
      win: agent(),
      down: agent({
        listLeftoverWorktrees: vi.fn().mockRejectedValue(new HostUnreachableError("down", "x")),
      }),
      stale: agent({
        listLeftoverWorktrees: vi.fn().mockRejectedValue(new HostRequestError("stale", 404, "")),
      }),
      broke: agent({
        listLeftoverWorktrees: vi.fn().mockRejectedValue(new Error("boom")),
      }),
    });
    const hostCwds = { win: "D:\\repo", down: "/d", stale: "/s", broke: "/b" };
    addProject({ cwd, hostCwds: JSON.stringify(hostCwds) });

    const checkouts = await list();
    expect(
      Object.fromEntries(
        checkouts.map((c) => [c.hostId, [c.status, c.folders.map((f) => f.name)]]),
      ),
    ).toEqual({
      local: ["ok", ["old"]],
      win: ["ok", ["old"]],
      down: ["unreachable", []],
      stale: ["outdated", []],
      broke: ["error", []],
    });
  });

  it("leaves out a checkout with nothing to show", async () => {
    addProject({ cwd: repo() });
    expect(await list()).toEqual([]);
  });
});

describe("POST /api/storage/leftover-worktrees/remove", () => {
  it("removes a local folder", async () => {
    const cwd = repo();
    const dir = leftover(cwd, "old");
    const projectId = addProject({ cwd });
    expect((await remove(projectId, "old")).json()).toEqual({ removed: true });
    expect(fs.existsSync(dir)).toBe(false);
    expect((await remove(projectId, "old")).json()).toEqual({
      removed: false,
      reason: "not-found",
    });
    expect((await remove(999, "old")).statusCode).toBe(404);
  });

  it("asks the remote host that owns the folder", async () => {
    const host = agent();
    useBackends({ win: host });
    const projectId = addProject({ cwd: repo(), hostCwds: JSON.stringify({ win: "D:\\repo" }) });
    const res = await remove(projectId, "old", { hostId: "win", force: true });
    expect(res.json()).toEqual({ removed: true });
    expect(host.removeLeftoverWorktree).toHaveBeenCalledWith("D:\\repo", "old", true);
  });

  const owners: Array<[string, (projectId: number, dir: string) => void]> = [
    [
      "a task, by path",
      (projectId, dir) =>
        app.db
          .insert(tasks)
          .values({ projectId, title: "t", status: "in_progress", worktreePath: dir })
          .run(),
    ],
    [
      "an unreclaimed session worktree",
      (projectId, dir) =>
        app.db
          .insert(sessions)
          .values({ projectId, command: "x", status: "killed", cwd: dir, worktreeBranch: "b" })
          .run(),
    ],
    [
      "an active session",
      (projectId, dir) =>
        app.db
          .insert(sessions)
          .values({ projectId, command: "x", status: "active", cwd: dir })
          .run(),
    ],
    [
      "an open handoff",
      (projectId, dir) =>
        app.db
          .insert(sessionHandoffs)
          .values({
            id: "h",
            projectId,
            hostId: "local",
            repoCwd: "/r",
            branch: "b",
            worktreePath: dir,
            settleAt: 0,
          })
          .run(),
    ],
  ];

  it.each(owners)(
    "refuses, also with force, a folder %s took since the listing",
    async (_, own) => {
      const cwd = repo();
      const dir = leftover(cwd, "old");
      const projectId = addProject({ cwd });
      expect(await list()).toHaveLength(1);
      own(projectId, dir);
      expect((await remove(projectId, "old", { force: true })).json()).toEqual({
        removed: false,
        reason: "owned",
      });
      expect(fs.existsSync(dir)).toBe(true);
      expect(await list()).toEqual([]);
    },
  );

  it("counts a dock checkout still running its setup recipe as owned", async () => {
    const cwd = repo();
    const dir = leftover(cwd, "dock-preview-x");
    const projectId = addProject({ cwd });
    dockCheckoutsInSetup.add(dir);
    try {
      expect(await list()).toEqual([]);
      expect((await remove(projectId, "dock-preview-x", { force: true })).json()).toEqual({
        removed: false,
        reason: "owned",
      });
    } finally {
      dockCheckoutsInSetup.delete(dir);
    }
  });

  it("counts a tracked dock preview and a task id in the folder name as owned", async () => {
    const cwd = repo();
    const preview = leftover(cwd, "preview-x");
    leftover(cwd, "mullion-task-7");
    const projectId = addProject({ cwd });
    app.db
      .insert(tasks)
      .values({ id: 7, projectId, title: "t", status: "in_progress", worktreePath: null })
      .run();
    trackPreviewWorktree(1, { worktreePath: preview } as never);
    try {
      expect(await list()).toEqual([]);
      for (const name of ["preview-x", "mullion-task-7"]) {
        expect((await remove(projectId, name, { force: true })).json()).toEqual({
          removed: false,
          reason: "owned",
        });
      }
    } finally {
      deletePreviewWorktree(1);
    }
  });

  it("counts a live project setup preview as owned", async () => {
    const cwd = repo();
    execFileSync("git", ["commit", "--allow-empty", "-m", "init"], {
      cwd,
      stdio: "pipe",
      env: {
        ...gitEnv(),
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    });
    const projectId = addProject({ cwd });
    const preview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    expect(preview.statusCode).toBe(200);
    expect(fs.existsSync(path.join(cwd, ".mullion-worktrees", "setup-demo"))).toBe(true);
    expect(await list()).toEqual([]);
    expect((await remove(projectId, "setup-demo", { force: true })).json()).toEqual({
      removed: false,
      reason: "owned",
    });
  });

  it("keeps a task's folder that was taken back after the ownership check", async () => {
    const cwd = repo();
    const dir = leftover(cwd, "mullion-task-4242");
    const projectId = addProject({ cwd });
    vi.spyOn(busy, "whileSweepRemoves").mockImplementationOnce((taskId, work) => {
      busy.holdReopenedTaskWorktree(taskId);
      return work();
    });
    expect((await remove(projectId, "mullion-task-4242", { force: true })).json()).toEqual({
      removed: false,
      reason: "owned",
    });
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("treats a folder as owned when ownership cannot be told", async () => {
    const host = agent({
      compareWorktreePaths: vi.fn().mockRejectedValue(new Error("no")),
      liveness: vi.fn().mockRejectedValue(new Error("no")),
    });
    useBackends({ win: host });
    const projectId = addProject({ cwd: repo(), hostCwds: JSON.stringify({ win: "D:\\repo" }) });
    app.db
      .insert(sessions)
      .values({ projectId, hostId: "win", command: "x", status: "active", cwd: "D:\\repo" })
      .run();
    const res = await remove(projectId, "old", { hostId: "win" });
    expect(res.json()).toEqual({ removed: false, reason: "owned" });
    expect(host.removeLeftoverWorktree).not.toHaveBeenCalled();
  });

  it("reports an agent without the route and an unreachable host", async () => {
    useBackends({
      stale: agent({
        listLeftoverWorktrees: vi.fn().mockRejectedValue(new HostRequestError("stale", 404, "")),
      }),
      down: agent({
        removeLeftoverWorktree: vi.fn().mockRejectedValue(new HostUnreachableError("down", "x")),
      }),
    });
    const projectId = addProject({
      cwd: repo(),
      hostCwds: JSON.stringify({ stale: "/s", down: "/d" }),
    });
    expect((await remove(projectId, "old", { hostId: "stale" })).json()).toEqual({
      removed: false,
      reason: "outdated",
    });
    expect((await remove(projectId, "old", { hostId: "down" })).json()).toEqual({
      removed: false,
      reason: "unreachable",
    });
  });
});

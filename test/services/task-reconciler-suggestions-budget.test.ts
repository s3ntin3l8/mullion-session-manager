// A suggestions round that overruns its budget falls back to the approved
// head instead of failing the task (#3552). Real git: the side branch and
// the reset are the behavior under test.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync, spawnSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerTaskTransitionListener } from "../../src/services/task-state.js";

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
    spawn: vi.fn((file: string, args: string[] = [], options?: unknown) => {
      if (file === "git") return actual.spawn(file, args, options as ChildProcess.SpawnOptions);
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      setImmediate(() => {
        ee.emit("exit", 0);
        ee.stdout = new EventEmitter();
        setImmediate(() => ee.emit("close", 0));
      });
      return ee;
    }),
  };
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-suggestions-budget-${process.pid}.db`);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "suggestions-budget-"));

function git(cwd: string, args: string[]): string {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_CONFIG_COUNT;
  return execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();
}

function initRepo(): { work: string; branch: string } {
  const bare = path.join(root, `bare-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const work = path.join(root, `work-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const branch = "mullion/task-suggestions";
  execFileSync("git", ["init", "--bare", "-q", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  git(work, ["config", "user.email", "test@example.com"]);
  git(work, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(work, "README.md"), "approved\n");
  git(work, ["add", "README.md"]);
  git(work, ["commit", "-q", "-m", "approved head"]);
  git(work, ["remote", "add", "origin", bare]);
  git(work, ["checkout", "-q", "-b", branch]);
  git(work, ["push", "-q", "-u", "origin", branch]);
  return { work, branch };
}

function workingInfo() {
  return {
    activity: "working",
    attention: false,
    attentionKind: null,
    permissionState: "idle",
    planState: "idle",
    gateState: "idle",
    gatePrompt: null,
    promoteState: "idle",
    promoteSummary: null,
    elicitationState: "idle",
    elicitationServer: null,
    questionState: "idle",
    questionHeader: null,
    errorState: "idle",
    errorDetail: null,
    endedReason: null,
    exitCode: null,
    compactState: "idle",
    subagentCount: 0,
    lastTurnEndedAt: null,
    workFinishedAt: null,
    outstandingBackgroundTasks: [],
  };
}

describe("suggestions-round budget overrun (#3552)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_BUDGET_MINUTES = "1";
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_BUDGET_MINUTES;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setup(fields: Record<string, unknown> = {}) {
    const app = await buildApp();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const session = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId: project.json().id, command: "bash" },
    });
    const sessionId = session.json().id as number;
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId: project.json().id,
        title: "t",
        status: "in_progress",
        sessionId,
        claimedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        ...fields,
      })
      .returning()
      .all();
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    vi.spyOn(app.pty, "isMasterAliveStateBatch").mockImplementation(async (ids: string[]) => {
      const out: Record<string, "dead"> = {};
      for (const id of ids) out[id] = "dead";
      return out;
    });
    vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: workingInfo,
      getRenderableScrollback: () => Buffer.from("raw"),
      size: { cols: 80, rows: 24 },
    } as never);
    const transitions: Array<{
      taskId: number;
      to: string;
      via: string;
      context?: { wipBranch?: string | null };
    }> = [];
    registerTaskTransitionListener((_app, p) => {
      transitions.push(p as (typeof transitions)[number]);
    });
    return { app, taskId: row.id, sessionId, transitions };
  }

  const getTask = (app: Awaited<ReturnType<typeof buildApp>>, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  it("keeps a dirty suggestions round's edits on a side branch and returns to reviewing", async () => {
    const { work, branch } = initRepo();
    fs.writeFileSync(path.join(work, "nit.txt"), "optional\n");
    const { app, taskId, sessionId, transitions } = await setup({
      branchName: branch,
      worktreePath: work,
      lastAutoReturnReason: "suggestions",
      lastReviewVerdict: "approved-with-suggestions",
    });

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.lastReviewVerdict).toBe("approved-with-suggestions");
    expect(git(work, ["status", "--porcelain"])).toBe("");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(git(work, ["rev-parse", `origin/${branch}`]));
    const wip = `${branch}-suggestions-wip`;
    expect(git(work, ["show", `${wip}:nit.txt`])).toBe("optional");
    expect(git(work, ["ls-remote", "origin", `refs/heads/${wip}`])).toBe("");
    expect(transitions).toContainEqual(
      expect.objectContaining({
        taskId,
        to: "reviewing",
        via: "suggestions-budget",
        context: expect.objectContaining({ sessionId, wipBranch: wip }),
      }),
    );
    const [s] = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all();
    expect(s.status).toBe("killed");
    await app.close();
  });

  it("returns a clean suggestions round to reviewing without a side branch", async () => {
    const { work, branch } = initRepo();
    const { app, taskId, transitions } = await setup({
      branchName: branch,
      worktreePath: work,
      lastAutoReturnReason: "suggestions",
      lastReviewVerdict: "approved-with-suggestions",
    });

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.lastReviewVerdict).toBe("approved-with-suggestions");
    expect(git(work, ["status", "--porcelain"])).toBe("");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(git(work, ["rev-parse", `origin/${branch}`]));
    const side = spawnSync(
      "git",
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}-suggestions-wip`],
      { cwd: work, stdio: "pipe" },
    );
    expect(side.status).not.toBe(0);
    expect(transitions).toContainEqual(
      expect.objectContaining({
        taskId,
        to: "reviewing",
        via: "suggestions-budget",
        context: expect.objectContaining({ wipBranch: null }),
      }),
    );
    await app.close();
  });

  it("still fails a first attempt that is past its deadline", async () => {
    const { app, taskId } = await setup();

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("budget exceeded");
    await app.close();
  });

  it("still fails a findings return that is past its deadline", async () => {
    const { work, branch } = initRepo();
    const { app, taskId } = await setup({
      branchName: branch,
      worktreePath: work,
      lastAutoReturnReason: "findings",
      lastReviewVerdict: "changes-requested",
    });

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("budget exceeded");
    await app.close();
  });

  it("still fails a suggestions round whose host is not local", async () => {
    const { RemoteBackend } = await import("../../src/services/session-backend.js");
    const { hosts } = await import("../../src/db/schema.js");
    vi.spyOn(RemoteBackend.prototype, "liveStatus").mockResolvedValue({});
    vi.spyOn(RemoteBackend.prototype, "getRenderedScrollback").mockResolvedValue("");
    vi.spyOn(RemoteBackend.prototype, "terminate").mockResolvedValue(undefined);
    vi.spyOn(RemoteBackend.prototype, "liveness").mockResolvedValue({});
    vi.spyOn(RemoteBackend.prototype, "removeWorktreeIfClean").mockResolvedValue({
      removed: false,
      reason: "not-a-repo",
    });
    const { work, branch } = initRepo();
    fs.writeFileSync(path.join(work, "nit.txt"), "optional\n");
    const { app, taskId, sessionId } = await setup({
      branchName: branch,
      worktreePath: work,
      lastAutoReturnReason: "suggestions",
      lastReviewVerdict: "approved-with-suggestions",
    });
    const hostId = "remote-suggestions-host";
    app.db.insert(hosts).values({ id: hostId, name: hostId, approvedAt: new Date() }).run();
    app.db.update(sessions).set({ hostId }).where(eq(sessions.id, sessionId)).run();

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("budget exceeded");
    expect(fs.readFileSync(path.join(work, "nit.txt"), "utf8")).toBe("optional\n");
    await app.close();
  });

  it("does not reset the worktree when the session is not confirmed dead", async () => {
    const { work, branch } = initRepo();
    fs.writeFileSync(path.join(work, "nit.txt"), "optional\n");
    const { app, taskId, sessionId } = await setup({
      branchName: branch,
      worktreePath: work,
      lastAutoReturnReason: "suggestions",
      lastReviewVerdict: "approved-with-suggestions",
    });
    vi.mocked(app.pty.isMasterAliveStateBatch).mockResolvedValue({ [String(sessionId)]: "alive" });

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("failed");
    expect(fs.readFileSync(path.join(work, "nit.txt"), "utf8")).toBe("optional\n");
    const side = spawnSync(
      "git",
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}-suggestions-wip`],
      { cwd: work, stdio: "pipe" },
    );
    expect(side.status).not.toBe(0);
    await app.close();
  });

  it("keeps an earlier suggestions-wip ref and parks the new edits on the next suffix", async () => {
    const { work, branch } = initRepo();
    const kept = `${branch}-suggestions-wip`;
    git(work, ["branch", kept]);
    const keptTip = git(work, ["rev-parse", kept]);
    fs.writeFileSync(path.join(work, "nit.txt"), "later\n");
    const { app, taskId } = await setup({
      branchName: branch,
      worktreePath: work,
      lastAutoReturnReason: "suggestions",
      lastReviewVerdict: "approved-with-suggestions",
    });

    await reconcileTasks(app);

    expect(getTask(app, taskId).status).toBe("reviewing");
    expect(git(work, ["rev-parse", kept])).toBe(keptTip);
    expect(git(work, ["show", `${kept}-2:nit.txt`])).toBe("later");
    await app.close();
  });
});

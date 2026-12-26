// A suggestions round that overruns its budget falls back to the approved
// head instead of failing the task (#3552): returnSuggestionsRoundOnBudget
// (task-suggestions-budget.ts) decides the fallback, keeps the edits on a side
// branch and resets the worktree. Driven through the reconcile tick, whose
// budget pass only computes the deadline, calls it, and fails the task when it
// declines. Moved from task-reconciler-suggestions-budget.test.ts (#3734).
// Real git: the side branch and the reset are the behavior under test.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync, spawnSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerTaskTransitionListener } from "../../src/services/task-state.js";
import { gitEnv } from "../../src/services/git-env.js";
import * as h from "../helpers/task-reconciler-harness.js";

vi.mock("node-pty", () => h.mockNodePtyFactory());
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

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "suggestions-budget-"));
const BRANCH = "mullion/task-suggestions";
const WIP = `${BRANCH}-suggestions-wip`;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();
}

/** A worktree on BRANCH, pushed to a bare origin, optionally with `nit.txt` uncommitted. */
function initRepo(nit?: string): string {
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const bare = path.join(root, `bare-${id}`);
  const checkout = path.join(root, `checkout-${id}`);
  // A linked worktree, as a task has: the salvage commits nowhere else (#4578).
  const work = path.join(root, `work-${id}`);
  execFileSync("git", ["init", "--bare", "-q", bare], { env: gitEnv() });
  execFileSync("git", ["init", "-q", "-b", "main", checkout], { env: gitEnv() });
  fs.writeFileSync(path.join(checkout, "README.md"), "approved\n");
  git(checkout, ["add", "README.md"]);
  git(checkout, ["commit", "-q", "-m", "approved head"]);
  git(checkout, ["remote", "add", "origin", bare]);
  git(checkout, ["worktree", "add", "-q", "-b", BRANCH, work]);
  git(work, ["push", "-q", "-u", "origin", BRANCH]);
  if (nit !== undefined) fs.writeFileSync(path.join(work, "nit.txt"), nit);
  return work;
}

const hasWipBranch = (work: string) =>
  spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${WIP}`], {
    cwd: work,
    stdio: "pipe",
    env: gitEnv(),
  }).status === 0;

const SUGGESTIONS_ROUND = {
  branchName: BRANCH,
  lastAutoReturnReason: "suggestions",
  lastReviewVerdict: "approved-with-suggestions",
};

describe("suggestions-round budget overrun (#3552)", () => {
  // test/setup.ts gives this file its own temp database.
  beforeAll(() => {
    process.env.MULLION_TASK_BUDGET_MINUTES = "1";
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.MULLION_TASK_BUDGET_MINUTES;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });
  afterEach(async () => {
    await h.closeOpenApps();
    vi.restoreAllMocks();
  });

  /** An in_progress task two hours into a one-minute budget, its session dead. */
  async function setup(fields: Record<string, unknown> = {}) {
    const app = await h.openApp();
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
    const row = app.db
      .insert(tasks)
      .values({
        projectId: project.json().id,
        title: "t",
        status: "in_progress",
        sessionId,
        claimedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        budgetUsedMs: 2 * 60 * 60 * 1000 + 1,
        ...fields,
      })
      .returning()
      .get();
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    vi.spyOn(app.pty, "isMasterAliveStateBatch").mockImplementation(async (ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, "dead" as const])),
    );
    vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: () => h.fakeInfo({ activity: "working" }),
      getRenderableScrollback: () => Buffer.from("raw"),
      size: { cols: 80, rows: 24 },
    } as never);
    const transitions: Array<{ taskId: number; to: string; via: string; context?: unknown }> = [];
    registerTaskTransitionListener((_app, p) => {
      transitions.push(p as (typeof transitions)[number]);
    });
    const tick = async () => {
      await reconcileTasks(app);
      return app.db.select().from(tasks).where(eq(tasks.id, row.id)).get()!;
    };
    return { app, taskId: row.id, sessionId, transitions, tick };
  }

  /** The round came back to reviewing on the approved head, verdict kept. */
  function expectReturnedToApprovedHead(row: typeof tasks.$inferSelect, work: string) {
    expect(row.status).toBe("reviewing");
    expect(row.lastReviewVerdict).toBe("approved-with-suggestions");
    expect(git(work, ["status", "--porcelain"])).toBe("");
    expect(git(work, ["rev-parse", "HEAD"])).toBe(git(work, ["rev-parse", `origin/${BRANCH}`]));
  }

  /** The task failed for its budget. */
  function expectBudgetFailure(row: typeof tasks.$inferSelect) {
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("budget exceeded");
  }

  it("keeps a dirty suggestions round's edits on a side branch and returns to reviewing", async () => {
    const work = initRepo("optional\n");
    const { app, taskId, sessionId, transitions, tick } = await setup({
      ...SUGGESTIONS_ROUND,
      worktreePath: work,
    });

    expectReturnedToApprovedHead(await tick(), work);
    expect(git(work, ["show", `${WIP}:nit.txt`])).toBe("optional");
    expect(git(work, ["ls-remote", "origin", `refs/heads/${WIP}`])).toBe("");
    expect(transitions).toContainEqual(
      expect.objectContaining({
        taskId,
        to: "reviewing",
        via: "suggestions-budget",
        context: expect.objectContaining({ sessionId, wipBranch: WIP }),
      }),
    );
    const [s] = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all();
    expect(s.status).toBe("killed");
  });

  it("returns a clean suggestions round to reviewing without a side branch", async () => {
    const work = initRepo();
    const { taskId, transitions, tick } = await setup({ ...SUGGESTIONS_ROUND, worktreePath: work });

    expectReturnedToApprovedHead(await tick(), work);
    expect(hasWipBranch(work)).toBe(false);
    expect(transitions).toContainEqual(
      expect.objectContaining({
        taskId,
        to: "reviewing",
        via: "suggestions-budget",
        context: expect.objectContaining({ wipBranch: null }),
      }),
    );
  });

  it("still fails a first attempt that is past its deadline", async () => {
    const { tick } = await setup();

    expectBudgetFailure(await tick());
  });

  it("still fails a findings return that is past its deadline", async () => {
    const { tick } = await setup({
      ...SUGGESTIONS_ROUND,
      worktreePath: initRepo(),
      lastAutoReturnReason: "findings",
      lastReviewVerdict: "changes-requested",
    });

    expectBudgetFailure(await tick());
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
    const work = initRepo("optional\n");
    const { app, sessionId, tick } = await setup({ ...SUGGESTIONS_ROUND, worktreePath: work });
    const hostId = "remote-suggestions-host";
    app.db.insert(hosts).values({ id: hostId, name: hostId, approvedAt: new Date() }).run();
    app.db.update(sessions).set({ hostId }).where(eq(sessions.id, sessionId)).run();

    expectBudgetFailure(await tick());
    expect(fs.readFileSync(path.join(work, "nit.txt"), "utf8")).toBe("optional\n");
  });

  it("does not reset the worktree when the session is not confirmed dead", async () => {
    const work = initRepo("optional\n");
    const { app, sessionId, tick } = await setup({ ...SUGGESTIONS_ROUND, worktreePath: work });
    vi.mocked(app.pty.isMasterAliveStateBatch).mockResolvedValue({ [String(sessionId)]: "alive" });

    expect((await tick()).status).toBe("failed");
    expect(fs.readFileSync(path.join(work, "nit.txt"), "utf8")).toBe("optional\n");
    expect(hasWipBranch(work)).toBe(false);
  });

  it("leaves the main checkout alone when the task folder lost its .git (#4593)", async () => {
    // Nested in the checkout, as a task worktree is, and the checkout is clean
    // and ahead of the task branch: a reset there would be visible.
    const checkout = path.join(root, `main-${Date.now()}`);
    const bare = `${checkout}-origin`;
    const work = path.join(checkout, ".mullion-worktrees", "task");
    execFileSync("git", ["init", "--bare", "-q", bare], { env: gitEnv() });
    execFileSync("git", ["init", "-q", "-b", "main", checkout], { env: gitEnv() });
    fs.appendFileSync(path.join(checkout, ".git", "info", "exclude"), ".mullion-worktrees/\n");
    git(checkout, ["commit", "-q", "--allow-empty", "-m", "base"]);
    git(checkout, ["remote", "add", "origin", bare]);
    git(checkout, ["worktree", "add", "-q", "-b", BRANCH, work]);
    git(work, ["push", "-q", "-u", "origin", BRANCH]);
    fs.writeFileSync(path.join(checkout, "README.md"), "main only\n");
    git(checkout, ["add", "README.md"]);
    git(checkout, ["commit", "-q", "-m", "main moves on"]);
    fs.rmSync(path.join(work, ".git"));
    const snapshot = () => ({
      branch: git(checkout, ["branch", "--show-current"]),
      head: git(checkout, ["rev-parse", "HEAD"]),
      index: git(checkout, ["ls-files", "--stage"]),
      status: git(checkout, ["status", "--porcelain"]),
      wipRefs: git(checkout, ["for-each-ref", "refs/heads/*-suggestions-wip*"]),
    });
    const before = snapshot();
    const { tick } = await setup({ ...SUGGESTIONS_ROUND, worktreePath: work });

    expectBudgetFailure(await tick());
    expect(snapshot()).toEqual(before);
    expect(before.wipRefs).toBe("");
  });

  it("keeps an earlier suggestions-wip ref and parks the new edits on the next suffix", async () => {
    const work = initRepo();
    git(work, ["branch", WIP]);
    const keptTip = git(work, ["rev-parse", WIP]);
    fs.writeFileSync(path.join(work, "nit.txt"), "later\n");
    const { tick } = await setup({ ...SUGGESTIONS_ROUND, worktreePath: work });

    expect((await tick()).status).toBe("reviewing");
    expect(git(work, ["rev-parse", WIP])).toBe(keptTip);
    expect(git(work, ["show", `${WIP}-2:nit.txt`])).toBe("later");
  });
});

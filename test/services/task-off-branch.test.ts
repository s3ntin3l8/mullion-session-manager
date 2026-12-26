// #4523 — a commit made off the task's branch: what the reconciler, Send back
// and the other ways into a round do about it. Git is real.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  closeOpenApps,
  mockNodePtyFactory,
  mockSessionInfo,
  openApp,
  type TestApp,
} from "../helpers/task-reconciler-harness.js";
import { commitFile, git, initTaskWorktree, refState } from "../helpers/off-branch-repo.js";

vi.mock("node-pty", () => mockNodePtyFactory());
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

await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { projects, tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const promote = await import("../../src/services/task-promote.js");
const reseed = await import("../../src/services/task-reseed.js");
const hostGit = await import("../../src/services/host-git.js");
const liveInfo = await import("../../src/services/session-live-info.js");
const { reattachBeforeRound, clearOffBranchHold, parkOffBranch } =
  await import("../../src/services/task-off-branch.js");
const { clearStaleNeedsHumanReasons, resetStaleNeedsHumanChecksForTests } =
  await import("../../src/services/task-stale-needs-human.js");
const { endReviewingTask } = await import("../../src/services/task-review-end.js");

describe("a task worktree off its branch (#4523)", () => {
  const roots: string[] = [];
  beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
  afterAll(() => {
    closeDb();
    vi.unstubAllEnvs();
  });
  afterEach(async () => {
    await closeOpenApps();
    vi.restoreAllMocks();
    resetStaleNeedsHumanChecksForTests();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  async function setup(fields: Record<string, unknown> = {}) {
    const fixture = initTaskWorktree();
    roots.push(fixture.repo);
    const app = await openApp();
    // One database per file: this test's tick must not see earlier tasks.
    app.db.delete(tasks).run();
    const projectId = (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "p", cwd: fixture.repo },
      })
    ).json().id as number;
    const sessionId = (
      await app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { projectId, command: "claude" },
      })
    ).json().id as number;
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "t",
        status: "in_progress",
        sessionId,
        claimedAt: new Date(),
        baseSha: fixture.base,
        branchName: fixture.branch,
        worktreePath: fixture.worktree,
        agentCommand: "claude",
        ...fields,
      })
      .returning()
      .all();
    // A worker whose turn just finished.
    mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() }));
    // What a push would send: the branch as it stands at that moment.
    const pushed: string[] = [];
    vi.spyOn(promote, "openDraftPRForTask").mockImplementation(async () => {
      pushed.push(git(fixture.worktree, ["rev-parse", fixture.branch]));
      return { ok: false, reason: "no-token" };
    });
    return { ...fixture, app, taskId: row.id, projectId, sessionId, pushed };
  }

  const getTask = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const detach = (worktree: string, at = "HEAD") =>
    git(worktree, ["checkout", "-q", "--detach", at]);

  it("pushes and reviews a commit made on a detached HEAD", async () => {
    const t = await setup({ reviewAgent: "claude" });
    detach(t.worktree);
    const fix = commitFile(t.worktree, "fix.txt");

    await reconcileTasks(t.app);

    const row = getTask(t.app, t.taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBeNull();
    expect(git(t.worktree, ["rev-parse", t.branch])).toBe(fix);
    expect(t.pushed.length).toBeGreaterThan(0);
    expect(new Set(t.pushed)).toEqual(new Set([fix]));
    expect(row.reviewSessionId).not.toBeNull();
  });

  it("nudges for uncommitted files after reattaching, leaving them alone", async () => {
    const t = await setup();
    detach(t.worktree);
    commitFile(t.worktree, "fix.txt");
    fs.writeFileSync(path.join(t.worktree, "staged.txt"), "staged\n");
    git(t.worktree, ["add", "staged.txt"]);
    fs.writeFileSync(path.join(t.worktree, "loose.txt"), "loose\n");
    const before = git(t.worktree, ["status", "--porcelain"]);
    const prompt = vi.spyOn(reseed, "promptLiveTaskWorker").mockResolvedValue("typed");

    await reconcileTasks(t.app);

    expect(getTask(t.app, t.taskId).status).toBe("in_progress");
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(git(t.worktree, ["status", "--porcelain"])).toBe(before);
  });

  it("treats a HEAD detached at the branch tip as a round with no commit", async () => {
    const t = await setup();
    detach(t.worktree);
    // The branch tip is where this round started: nothing new.
    t.app.db.update(tasks).set({ baseSha: t.tip }).where(eq(tasks.id, t.taskId)).run();
    const info = vi.spyOn(t.app.log, "info");

    await reconcileTasks(t.app);

    // The ordinary no-commits gate, which also removes the clean worktree.
    expect(getTask(t.app, t.taskId)).toMatchObject({ status: "failed", needsHumanReason: null });
    expect(info).toHaveBeenCalledWith(
      { taskId: t.taskId, previousSha: t.tip, newSha: t.tip },
      expect.stringContaining("reattached"),
    );
    expect(t.pushed).toEqual([]);
  });

  it.each([
    [
      "diverged",
      (w: string, base: string) => {
        detach(w, base);
        commitFile(w, "other.txt");
      },
    ],
    ["behind", (w: string, base: string) => detach(w, base)],
    ["on another branch", (w: string) => git(w, ["checkout", "-q", "-b", "side"])],
  ])("holds a worktree that is %s for a human", async (_name, move) => {
    const t = await setup({
      reviewAgent: "claude",
      approvalCarriedAt: new Date(),
      lastReviewVerdict: "approved",
      lastReviewVerdictAt: new Date(),
    });
    move(t.worktree, t.base);
    const before = refState(t.repo, t.worktree);

    await reconcileTasks(t.app);
    await reconcileTasks(t.app);

    const row = getTask(t.app, t.taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("off-branch");
    expect(row.ciHoldNote).toContain(git(t.worktree, ["rev-parse", "HEAD"]).slice(0, 7));
    expect(row.ciHoldNote).toContain("Send back");
    expect(row.reviewSessionId).toBeNull();
    expect(row.approvalCarriedAt).toBeNull();
    expect(t.pushed).toEqual([]);
    expect(refState(t.repo, t.worktree)).toBe(before);
  });

  it("leaves a conflict round with an unfinished rebase to its own handling", async () => {
    const t = await setup({ lastAutoReturnReason: "conflict" });
    commitFile(t.worktree, "second.txt");
    git(t.worktree, ["-c", "sequence.editor=sed -i '1i break'", "rebase", "-i", "main"]);

    const { note } = await reattachBeforeRound(t.app, getTask(t.app, t.taskId));
    expect(note).toBeNull();

    t.app.db.update(tasks).set({ lastAutoReturnReason: null }).where(eq(tasks.id, t.taskId)).run();
    expect((await reattachBeforeRound(t.app, getTask(t.app, t.taskId))).note).toContain(
      "unfinished",
    );
  });

  it("starts the worker of a Send back on the task branch", async () => {
    const t = await setup({ status: "reviewing" });
    detach(t.worktree);
    const fix = commitFile(t.worktree, "fix.txt");

    const res = await t.app.inject({
      method: "POST",
      url: `/api/tasks/${t.taskId}/reject`,
      payload: { feedback: "again" },
    });

    expect(res.statusCode).toBe(200);
    expect(git(t.worktree, ["rev-parse", "--symbolic-full-name", "HEAD"])).toBe(
      `refs/heads/${t.branch}`,
    );
    expect(git(t.worktree, ["rev-parse", t.branch])).toBe(fix);
  });

  it.each(["reject", "approve", "re-review"])(
    "refuses %s on a diverged worktree without starting anything",
    async (action) => {
      const t = await setup({ status: "reviewing", autoReturnRounds: 2 });
      detach(t.worktree, t.base);
      commitFile(t.worktree, "other.txt");
      const prompt = vi.spyOn(reseed, "promptLiveTaskWorker");

      const res = await t.app.inject({
        method: "POST",
        url: `/api/tasks/${t.taskId}/${action}`,
        ...(action === "reject" ? { payload: { feedback: "again" } } : {}),
      });

      expect(res.statusCode).toBe(409);
      const row = getTask(t.app, t.taskId);
      expect(row.status).toBe("reviewing");
      expect(row.needsHumanReason).toBe("off-branch");
      expect(row.autoReturnRounds).toBe(2);
      expect(row.sessionId).toBe(t.sessionId);
      expect(prompt).not.toHaveBeenCalled();
      expect(t.pushed).toEqual([]);
    },
  );

  it.each(["approve", "re-review"])(
    "drops the hold when %s finds the worktree fixed",
    async (action) => {
      const t = await setup({
        status: "reviewing",
        needsHumanReason: "off-branch",
        ciHoldNote: "note",
      });
      const promotion = vi
        .spyOn(promote, "promoteTaskToPR")
        .mockResolvedValue({ ok: true, prUrl: "https://example.test/1", prNumber: 1 });

      await t.app.inject({ method: "POST", url: `/api/tasks/${t.taskId}/${action}` });

      expect(getTask(t.app, t.taskId)).toMatchObject({
        needsHumanReason: null,
        ciHoldNote: null,
      });
      expect(promotion).toHaveBeenCalledTimes(action === "approve" ? 1 : 0);
    },
  );

  it("does not re-seed a diverged worktree, and says why", async () => {
    const t = await setup();
    detach(t.worktree, t.base);
    commitFile(t.worktree, "other.txt");
    const failures: unknown[] = [];
    const project = t.app.db.select().from(projects).where(eq(projects.id, t.projectId)).get()!;

    const reseeded = await reseed.reseedTaskIfSessionExited(
      t.app,
      getTask(t.app, t.taskId),
      project,
      "again",
      "test",
      { force: true, onFailure: (f) => failures.push(f) },
    );

    expect(reseeded).toBe(false);
    expect(failures).toEqual([{ hostTransient: false, offBranch: expect.any(String) }]);
    expect(getTask(t.app, t.taskId).sessionId).toBe(t.sessionId);
  });

  it("lifts the hold once the worktree is back on the branch", async () => {
    const t = await setup({
      status: "reviewing",
      needsHumanReason: "off-branch",
      ciHoldNote: "note",
      approvalCarriedAt: new Date(),
    });
    detach(t.worktree);
    commitFile(t.worktree, "fix.txt");

    await clearOffBranchHold(t.app, getTask(t.app, t.taskId));

    expect(getTask(t.app, t.taskId)).toMatchObject({
      needsHumanReason: null,
      ciHoldNote: null,
      approvalCarriedAt: null,
    });
  });

  it.each(["failed", "done", "cancelled"] as const)(
    "lifts the hold of a %s task in the sweep",
    async (status) => {
      const t = await setup({ status, needsHumanReason: "off-branch", ciHoldNote: "note" });

      await clearStaleNeedsHumanReasons(t.app);

      expect(getTask(t.app, t.taskId)).toMatchObject({
        status,
        needsHumanReason: null,
        ciHoldNote: null,
      });
    },
  );

  describe("a hold for an unusable worktree (#4643)", () => {
    async function parked() {
      const t = await setup({ status: "reviewing", needsHumanReason: "off-branch" });
      t.app.db
        .update(tasks)
        .set({
          ciHoldNote: `The task's worktree ${t.worktree} cannot be used: in use. Fix that.`,
          mergeError: "Conflicts with main — sending it back to the worker failed",
        })
        .where(eq(tasks.id, t.taskId))
        .run();
      return t;
    }

    it("is lifted once the folder is gone and the branch is there", async () => {
      const t = await parked();
      fs.rmSync(t.worktree, { recursive: true });

      await clearStaleNeedsHumanReasons(t.app);

      expect(getTask(t.app, t.taskId)).toMatchObject({
        needsHumanReason: null,
        ciHoldNote: null,
        mergeError: null,
      });
    });

    it("is not lifted a second time for the same note", async () => {
      const t = await parked();
      fs.rmSync(t.worktree, { recursive: true });
      const { ciHoldNote } = getTask(t.app, t.taskId);
      await clearOffBranchHold(t.app, getTask(t.app, t.taskId));
      parkOffBranch(t.app, getTask(t.app, t.taskId), ciHoldNote!);

      await clearOffBranchHold(t.app, getTask(t.app, t.taskId));

      expect(getTask(t.app, t.taskId).needsHumanReason).toBe("off-branch");
    });

    it("stays when the branch is missing", async () => {
      const t = await parked();
      fs.rmSync(t.worktree, { recursive: true });
      git(t.repo, ["worktree", "prune"]);
      git(t.repo, ["branch", "-D", t.branch]);

      await clearStaleNeedsHumanReasons(t.app);

      expect(getTask(t.app, t.taskId).needsHumanReason).toBe("off-branch");
    });

    it("stays when the host cannot be reached", async () => {
      const t = await parked();
      fs.rmSync(t.worktree, { recursive: true });
      vi.spyOn(liveInfo, "resolveTaskWorkerHost").mockReturnValue("gone-host");
      const answer = { ok: false as const, reason: "unreachable" as const, detail: "asleep" };
      vi.spyOn(hostGit, "reattachHostTaskBranch").mockResolvedValue(answer);

      await clearStaleNeedsHumanReasons(t.app);

      expect(getTask(t.app, t.taskId).needsHumanReason).toBe("off-branch");
    });
  });

  it("drops the hold and its note when the human gives up", async () => {
    const t = await setup({
      status: "reviewing",
      needsHumanReason: "off-branch",
      ciHoldNote: "note",
    });

    const res = await t.app.inject({
      method: "POST",
      url: `/api/tasks/${t.taskId}/give-up`,
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    expect(getTask(t.app, t.taskId)).toMatchObject({
      status: "failed",
      needsHumanReason: null,
      ciHoldNote: null,
    });
  });

  it.each(["closed", "superseded"] as const)(
    "drops the hold and its note when the review ends as %s",
    async (end) => {
      const t = await setup({
        status: "reviewing",
        needsHumanReason: "off-branch",
        ciHoldNote: "note",
      });
      const task = getTask(t.app, t.taskId);
      const project = t.app.db
        .select()
        .from(projects)
        .where(eq(projects.id, task.projectId))
        .get()!;

      expect(await endReviewingTask(t.app, task, project, end)).toBe(true);

      expect(getTask(t.app, t.taskId)).toMatchObject({ needsHumanReason: null, ciHoldNote: null });
    },
  );

  it("keeps the hold while the worktree is still off the branch", async () => {
    const t = await setup({ status: "reviewing", needsHumanReason: "off-branch" });
    detach(t.worktree, t.base);

    await reconcileTasks(t.app);

    expect(getTask(t.app, t.taskId).needsHumanReason).toBe("off-branch");
    expect(t.pushed).toEqual([]);
  });

  describe("on a remote host", () => {
    it("asks the host, and carries on when its agent lacks the route", async () => {
      const t = await setup();
      const task = getTask(t.app, t.taskId);
      vi.spyOn(liveInfo, "resolveTaskWorkerHost").mockReturnValue("old-host");
      const remote = vi.spyOn(hostGit, "reattachHostTaskBranch").mockResolvedValue({
        ok: false,
        reason: "unsupported",
        updateHint: "update",
        detail: "old agent",
      });
      const warn = vi.spyOn(t.app.log, "warn");

      expect((await reattachBeforeRound(t.app, task)).note).toBeNull();
      expect((await reattachBeforeRound(t.app, task)).note).toBeNull();
      expect(remote.mock.calls[0]!.slice(1)).toEqual(["old-host", t.worktree, t.branch]);
      expect(warn).toHaveBeenCalledTimes(1);

      remote.mockResolvedValue({ ok: false, reason: "unreachable", detail: "asleep" });
      expect((await reattachBeforeRound(t.app, task)).note).toBeNull();

      remote.mockResolvedValue({
        ok: true,
        value: { outcome: "refused", reason: "diverged", head: t.tip, on: null },
      });
      expect((await reattachBeforeRound(t.app, task)).note).toContain(t.tip.slice(0, 7));
    });
  });
});

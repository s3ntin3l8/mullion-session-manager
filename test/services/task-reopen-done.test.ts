// An approved task whose pull request conflicts goes back to its own worker,
// through the merge sweep (#4960): one conflict round, then the merge.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as h from "../helpers/task-reconciler-harness.js";

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => h.mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));
vi.mock("../../src/services/task-pr-base-changes.js", () => ({
  readBaseChangesSinceChecks: async () => ({ state: "current" }),
}));

const { reconcileTasks, resetMergeBackoff } = await import("../../src/services/task-reconciler.js");
const { resetAutoApproveBackoff } = await import("../../src/services/task-reconciler-shared.js");
const { projects, tasks } = await import("../../src/db/schema.js");

const m = h.reconcilerMocks;
const BRANCH = "mullion/task-1-x";
const DIRTY = { mergeable: false, mergeableState: "dirty" };
const BEHIND = { mergeable: true, mergeableState: "behind" };
type TaskInsert = typeof tasks.$inferInsert;

describe("an approved task whose pull request conflicts", () => {
  h.setupReconcilerTestLifecycle("task-reopen-done");
  beforeEach(() => {
    m.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    m.mockResolveGitHubToken.mockResolvedValue("tok");
    m.mockFetchRunsForHead.mockResolvedValue(h.ciRun("success"));
    m.mockReseedTaskIfSessionExited.mockReset().mockResolvedValue(true);
    m.mockResumeTaskWorktree.mockReset().mockResolvedValue({ path: "/tmp", branch: BRANCH });
    m.mockPromoteTaskToPR.mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 });
    m.mockMergePullRequest.mockReset().mockResolvedValue({ merged: true, sha: "sha-merged" });
    m.mockDeleteRemoteBranch.mockResolvedValue(undefined);
  });

  async function setup(
    pr: object,
    project: Partial<typeof projects.$inferInsert> = {},
    over: Partial<TaskInsert> = {},
  ) {
    const app = await h.openApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const projectId = created.json().id as number;
    app.db
      .update(projects)
      .set({ autoApprove: true, mergeOnApprove: true, defaultReviewAgent: "codex", ...project })
      .where(eq(projects.id, projectId))
      .run();
    const values: TaskInsert = {
      projectId,
      title: "approved",
      status: "done",
      completedAt: new Date(),
      mergeRequestedAt: new Date(),
      prNumber: 9,
      branchName: BRANCH,
      agentCommand: "codex",
      reviewRunId: "run_1",
      reviewRunIngestedId: "run_1",
      lastReviewVerdict: "approved",
      ...over,
    };
    const { id } = app.db.insert(tasks).values(values).returning().get();
    const setPr = (next: object) =>
      m.mockGetPullRequestByNumber.mockResolvedValue(h.mockPr({ headRef: BRANCH, ...next }));
    setPr(pr);
    /** One tick that waits out no backoff, then the task's row. */
    const tick = async () => {
      resetMergeBackoff(id);
      resetAutoApproveBackoff(id);
      await reconcileTasks(app);
      return h.getTask(app, id);
    };
    const set = (values: Partial<TaskInsert>) => h.setTask(app, id, values);
    return { app, tick, set, setPr };
  }

  // Off: a person asked for this merge with "Merge now", and nothing else would
  // ask again after the round.
  it.each([true, false])(
    "gets one conflict round and then merges without a new review (mergeOnApprove %s)",
    async (mergeOnApprove) => {
      const { app, tick, set, setPr } = await setup(
        DIRTY,
        { mergeOnApprove },
        { mergeError: "Checks failing", needsHumanReason: "blocked-threads" },
      );
      const info = vi.spyOn(app.log, "info");

      expect(await tick()).toMatchObject({
        status: "reviewing",
        completedAt: null,
        mergeError: null,
        needsHumanReason: null,
        worktreePath: "/tmp",
      });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ from: "done", to: "reviewing", via: "post-approve-conflict" }),
        "task transition",
      );

      const round = await tick();
      expect(round).toMatchObject({ status: "in_progress", lastAutoReturnReason: "conflict" });
      expect(round.approvalCarriedAt).not.toBeNull();
      expect(m.mockReseedTaskIfSessionExited).toHaveBeenCalledTimes(1);

      // The worker pushed a clean rebase and was handed off.
      setPr({});
      await set({ status: "reviewing" });
      const merged = await tick();

      expect(merged).toMatchObject({ status: "done", reviewSessionId: null, reviewRunId: "run_1" });
      expect(merged.mergedAt).not.toBeNull();
      expect(m.mockMergePullRequest).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["the project does not auto-approve", { autoApprove: false }, {}, "needs manual resolution"],
    ["the task has no agent that takes a prompt", {}, { agentCommand: null }, "no seed-capable"],
  ])("stays done with the merge error when %s", async (_why, project, over, error) => {
    const { tick } = await setup(DIRTY, project, over);

    const row = await tick();

    expect(row.status).toBe("done");
    expect(row.mergeRequestedAt).not.toBeNull();
    expect(row.mergeError).toContain("Conflicts with main — ");
    expect(row.mergeError).toContain(error);
    expect(m.mockResumeTaskWorktree).not.toHaveBeenCalled();
  });

  it("stays done and says why when the worktree cannot be recreated", async () => {
    m.mockResumeTaskWorktree.mockResolvedValue(null);
    const { tick } = await setup(DIRTY);

    const row = await tick();

    expect(row.status).toBe("done");
    expect(row.mergeError).toMatch(/Conflicts with main — .*could not be recreated/);
  });

  it("gets its round without a carried approval when a person approved over the verdict", async () => {
    const { tick } = await setup(DIRTY, {}, { lastReviewVerdict: "changes_requested" });

    expect((await tick()).status).toBe("reviewing");
    const round = await tick();

    expect(round).toMatchObject({ status: "in_progress", approvalCarriedAt: null });
  });

  // GitHub calls such a pull request mergeable, so only what the sweep's own
  // rebase met keeps the reopened task from being approved straight back.
  it("gets a round for a conflict only Mullion's own rebase met, and does not bounce", async () => {
    m.mockRebaseRemoteHostBranch.mockResolvedValue({
      ok: true,
      value: { ok: false, reason: "conflicts", conflicts: ["src/a.ts"] },
    });
    const { tick, set, setPr } = await setup(BEHIND);

    expect((await tick()).status).toBe("reviewing");
    expect((await tick()).status).toBe("in_progress");
    expect(m.mockReseedTaskIfSessionExited.mock.calls[0]![3]).toContain("src/a.ts");

    // The round pushed a head that still conflicts: approved again, then held for
    // a person instead of reopened.
    setPr({ ...BEHIND, headSha: "sha-2" });
    await set({ status: "reviewing", conflictReturnProgress: false });
    const row = await tick();

    expect(row).toMatchObject({ status: "done", needsHumanReason: "rebase-exhausted" });
    expect(row.mergeRequestedAt).not.toBeNull();
    expect(m.mockReseedTaskIfSessionExited).toHaveBeenCalledTimes(1);
    expect(m.mockMergePullRequest).not.toHaveBeenCalled();
  });
});

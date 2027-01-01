// #4621 — a feature build's PR that conflicts with the default branch goes back
// to its orchestrator, and nothing rebases the feature branch.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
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

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { projects, tasks } = await import("../../src/db/schema.js");

const m = h.reconcilerMocks;
const BRANCH = "mullion/task-1-feature";
type TaskInsert = typeof tasks.$inferInsert;
const reviewed: Partial<TaskInsert> = {
  reviewRunId: "run_1",
  reviewRunIngestedId: "run_1",
  lastReviewVerdict: "approve",
};

describe("a feature build's conflict with the default branch (#4621)", () => {
  h.setupReconcilerTestLifecycle("task-feature-conflict");
  beforeEach(() => {
    m.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    m.mockResolveGitHubToken.mockResolvedValue("tok");
    m.mockFetchRunsForHead.mockResolvedValue(h.ciRun("success"));
    m.mockReseedTaskIfSessionExited.mockReset().mockResolvedValue(true);
    m.mockResumeTaskWorktree.mockReset().mockResolvedValue({ path: "/tmp", branch: BRANCH });
    m.mockRebaseRemoteHostBranch.mockClear();
    m.mockUpdatePullRequestBranch.mockReset().mockResolvedValue(undefined);
  });

  async function setup(pr: object, autoApprove: boolean, over: Partial<TaskInsert>) {
    m.mockGetPullRequestByNumber.mockResolvedValue(h.mockPr({ headRef: BRANCH, ...pr }));
    const app: TestApp = await h.openApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const projectId = created.json().id as number;
    app.db
      .update(projects)
      .set({ autoApprove, defaultReviewAgent: "codex" })
      .where(eq(projects.id, projectId))
      .run();
    const values: TaskInsert = {
      projectId,
      title: "Epic",
      status: "reviewing",
      reviewingAt: new Date(),
      featureMode: true,
      prNumber: 9,
      worktreePath: "/tmp",
      branchName: BRANCH,
      agentCommand: "codex",
      ...over,
    };
    const { id } = app.db.insert(tasks).values(values).returning().get();
    // An approved one is reopened on the first tick and returned on the next.
    await reconcileTasks(app);
    await reconcileTasks(app);
    return h.getTask(app, id);
  }

  it.each<[string, boolean, Partial<TaskInsert>]>([
    ["before its review", true, {}],
    ["once reviewed, waiting for a person", false, reviewed],
    ["once reviewed, in a project that auto-approves", true, reviewed],
    ["once approved", true, { ...reviewed, status: "done", mergeRequestedAt: new Date() }],
    ["once approved, merged by hand", false, { ...reviewed, status: "done" }],
    [
      "once approved and held at the merge",
      true,
      { ...reviewed, status: "done", needsHumanReason: "blocked-threads" },
    ],
  ])("returns it to the orchestrator %s", async (_when, autoApprove, over) => {
    const row = await setup({ mergeable: false, mergeableState: "dirty" }, autoApprove, over);

    expect(row).toMatchObject({
      status: "in_progress",
      lastAutoReturnReason: "conflict",
      rebaseStartedAt: null,
      rebaseAttempts: 0,
      mergeRequestedAt: null,
      approvalCarriedAt: null,
    });
    expect(m.mockReseedTaskIfSessionExited).toHaveBeenCalledTimes(1);
    const prompt = m.mockReseedTaskIfSessionExited.mock.calls[0]![3] as string;
    expect(prompt).toContain(`merge \`origin/main\` into ${BRANCH}`);
    expect(prompt).toContain("mullion task done");
    expect(prompt).not.toContain("never `git merge`");
    expect(m.mockRebaseRemoteHostBranch).not.toHaveBeenCalled();
  });

  it.each<[string, object, Partial<TaskInsert>]>([
    ["is mergeable", {}, reviewed],
    [
      "waits for a person",
      { mergeableState: "dirty" },
      { ...reviewed, needsHumanReason: "no-progress" },
    ],
  ])("leaves one alone that %s", async (_what, pr, over) => {
    expect((await setup(pr, false, over)).status).toBe("reviewing");
    expect(m.mockReseedTaskIfSessionExited).not.toHaveBeenCalled();
  });

  it("merges the default branch into one that is only behind", async () => {
    const over = { ...reviewed, status: "done" as const, mergeRequestedAt: new Date() };
    const row = await setup({ mergeableState: "behind" }, true, over);
    expect(m.mockUpdatePullRequestBranch).toHaveBeenCalledWith("tok", "o", "r", 9, "sha-head");
    expect(m.mockRebaseRemoteHostBranch).not.toHaveBeenCalled();
    expect(row.status).toBe("done");
  });
});

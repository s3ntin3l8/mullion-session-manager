// The shadow decision (#4511) as the reconciler runs it: what it logs, and that
// the flow next to it does not change.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type * as Facts from "../../src/services/task-next-step-facts.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  getTask,
  openApp,
  setTask,
  createAutoApproveCandidate,
  mockPr,
  ciRun,
} from "../helpers/task-reconciler-harness.js";

const factsFailure = vi.hoisted(() => ({ on: false }));

vi.mock("../../src/services/task-next-step-facts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Facts>();
  return {
    ...actual,
    nextStepFacts: (...args: Parameters<typeof actual.nextStepFacts>) => {
      if (factsFailure.on) throw new Error("boom");
      return actual.nextStepFacts(...args);
    },
  };
});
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

const { processAutoApprovals } = await import("../../src/services/task-reconciler-auto-approve.js");
const { resetAutoApproveBackoff } = await import("../../src/services/task-reconciler.js");
const { resetNextStepShadowForTests } = await import("../../src/services/task-next-step-shadow.js");
const { lastDecisions } = await import("../../src/services/task-next-step-log.js");
const { firstBlockingTaskIds } = await import("../../src/services/task-next-step-facts.js");
const { isTaskBusy } = await import("../../src/services/task-slow-work.js");

setupReconcilerTestLifecycle("task-next-step-shadow");

beforeEach(() => {
  factsFailure.on = false;
  resetNextStepShadowForTests();
  reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("tok");
  reconcilerMocks.mockGetPullRequestByNumber.mockResolvedValue(mockPr());
});

/** A returnable candidate on a PR with a failed check. */
async function redCandidate(overrides: Parameters<typeof createAutoApproveCandidate>[1]) {
  reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(ciRun("failure"));
  const app = await openApp();
  const info = vi.spyOn(app.log, "info");
  const warn = vi.spyOn(app.log, "warn");
  const { taskId } = await createAutoApproveCandidate(app, {
    worktreePath: "/tmp",
    agentCommand: "claude",
    ...overrides,
  });
  const session = await app.inject({
    method: "POST",
    url: "/api/sessions",
    payload: { projectId: (await getTask(app, taskId)).projectId, command: "bash" },
  });
  await setTask(app, taskId, { sessionId: session.json().id });
  /** The fields of every log line with this message. */
  const lines = (spy: typeof info, message: string) =>
    (spy.mock.calls as unknown[][]).filter((c) => c[1] === message).map((c) => c[0]);
  return {
    app,
    taskId,
    decisions: () => lines(info, "task next-step (shadow): decision"),
    actuals: () => lines(info, "task next-step (shadow): actual"),
    warnings: () => lines(warn, "task next-step (shadow): failed"),
  };
}

const running = { reviewFindingsIngestedSessionId: null, lastReviewVerdict: null };

describe("next-step shadow", () => {
  it("logs one decision per change, beside an unchanged red-CI return", async () => {
    // No seed-capable agent: the task stays `reviewing`, so the tick repeats.
    const { app, taskId, decisions, actuals } = await redCandidate({
      ...running,
      agentCommand: null,
    });
    await processAutoApprovals(app);
    resetAutoApproveBackoff(taskId);
    await processAutoApprovals(app);

    expect(decisions()).toEqual([
      expect.objectContaining({ taskId, step: "wait", reason: "collecting" }),
    ]);
    expect(actuals()).toEqual([]);
  });

  it("logs what the flow did, with the last decision", async () => {
    const { app, taskId, actuals } = await redCandidate(running);
    await processAutoApprovals(app);

    expect((await getTask(app, taskId)).status).toBe("in_progress");
    expect(actuals()).toEqual([
      expect.objectContaining({
        taskId,
        actual: "return:ci",
        shadowStep: "wait",
        shadowReason: "collecting",
        shadowSources: [{ source: "ci", blocking: true }],
      }),
    ]);
  });

  it("drops the entries of a task that left reviewing", async () => {
    const { app, taskId } = await redCandidate(running);
    await processAutoApprovals(app);
    expect(lastDecisions.has(taskId)).toBe(true);
    expect(firstBlockingTaskIds()).toContain(taskId);

    // A slow session kill leaves the task busy, and a busy task is kept.
    await vi.waitFor(() => expect(isTaskBusy(taskId)).toBe(false), { timeout: 30_000 });
    await processAutoApprovals(app);
    expect(lastDecisions.has(taskId)).toBe(false);
    expect(firstBlockingTaskIds()).not.toContain(taskId);
  });

  it("leaves the outcome unchanged when building the facts throws", async () => {
    factsFailure.on = true;
    const { app, taskId, actuals, warnings } = await redCandidate(running);
    await processAutoApprovals(app);

    expect((await getTask(app, taskId)).status).toBe("in_progress");
    expect(warnings()).toHaveLength(1);
    expect(actuals()).toEqual([expect.objectContaining({ shadowStep: null })]);
  });
});

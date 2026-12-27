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
  mockFinishedSessionIds,
  writeFindings,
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
const { resetAutoApproveBackoff, reconcileTasks } =
  await import("../../src/services/task-reconciler.js");
const { resetNextStepShadowForTests } = await import("../../src/services/task-next-step-shadow.js");
const { lastDecisions } = await import("../../src/services/task-next-step-log.js");
const { firstBlockingTaskIds } = await import("../../src/services/task-next-step-facts.js");
const { isTaskBusy } = await import("../../src/services/task-slow-work.js");

const { autoReturnTask } = await import("../../src/services/task-reconciler-auto-return.js");
const { tasks, projects } = await import("../../src/db/schema.js");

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

const green = ciRun("success");
const run = (conclusion: string | null, name = "CI") => ({
  ...green[0],
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
});
const check = (name: string, conclusion: string, app = "github-actions") => ({
  name,
  conclusion,
  app,
});

/** One visit of a reviewing, approved task; returns its first decision line. */
async function visit(
  checks: ReturnType<typeof check>[] | "unanswered",
  runs: ReturnType<typeof run>[] = green,
  task: Parameters<typeof setTask>[2] = {},
) {
  if (checks === "unanswered") {
    reconcilerMocks.mockFetchCheckRunsForHead.mockRejectedValue(new Error("timed out"));
  } else {
    reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue(checks);
  }
  const candidate = await redCandidate({});
  reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(runs);
  if (Object.keys(task).length > 0) await setTask(candidate.app, candidate.taskId, task);
  await processAutoApprovals(candidate.app);
  return candidate.decisions()[0];
}

const passing = [check("test", "success")];
const ciSource = [{ source: "ci", blocking: true }];

describe("next-step facts, as a visit reads them", () => {
  it.each<[string, Parameters<typeof visit>, object]>([
    [
      "a red check of another app beside green runs",
      [[...passing, check("codecov/patch", "failure", "codecov")]],
      { step: "repair", sources: ciSource },
    ],
    [
      "a red job in a cancelled run",
      [[check("test", "failure")], [run("cancelled")]],
      { step: "repair", sources: ciSource },
    ],
    ["an unanswered check list", ["unanswered"], { step: "wait", reason: "ci-pending" }],
    [
      "a red check beside a running workflow",
      [passing, [run("failure", "Lint"), run(null)]],
      { step: "wait", reason: "collecting", sources: ciSource },
    ],
    [
      "a code-scanning park whose check turned green",
      [
        [check("CodeQL", "success", "github-advanced-security")],
        green,
        {
          needsHumanReason: "code-scanning-alerts",
          autoReturnCapAnnouncedAt: new Date(),
          lastReviewedHeadSha: "sha-head",
        },
      ],
      { step: "merge" },
    ],
    [
      "a task parked for a dirty worktree",
      [passing, green, { needsHumanReason: "dirty-worktree" }],
      { step: "merge" },
    ],
  ])("decides %s", async (_name, args, expected) => {
    expect(await visit(...args)).toMatchObject(expected);
  });

  it("counts a new trusted comment, reading checks and threads once", async () => {
    reconcilerMocks.mockFetchPullRequestReviewThreads.mockResolvedValue({
      viewerLogin: null,
      truncated: false,
      threads: [
        {
          id: "t1",
          isResolved: false,
          comments: [
            {
              author: "maintainer",
              authorType: "User",
              authorAssociation: "OWNER",
              createdAt: "2026-08-20T10:00:00Z",
              path: "src/x.ts",
              line: 1,
              body: "Please change this.",
              reviewState: "COMMENTED",
            },
          ],
        },
      ],
    });

    expect(await visit(passing)).toMatchObject({
      sources: [{ source: "pr-comment", blocking: true }],
    });
    expect(reconcilerMocks.mockFetchCheckRunsForHead).toHaveBeenCalledTimes(1);
    expect(reconcilerMocks.mockFetchPullRequestReviewThreads).toHaveBeenCalledTimes(1);
  });
});

/** An approved-with-suggestions review, ingested by one reconcile tick. */
async function ingest(kind: string) {
  reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue(passing);
  const candidate = await redCandidate({
    lastReviewVerdict: null,
    reviewFindingsIngestedSessionId: null,
  });
  const { app, taskId } = candidate;
  reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(green);
  mockFinishedSessionIds(app, (await getTask(app, taskId)).reviewSessionId!);
  writeFindings(
    app,
    taskId,
    0,
    JSON.stringify({
      verdict: "approved-with-suggestions",
      summary: "Fine.",
      findings: [{ severity: "suggestion", kind, path: "a.ts", line: 1, body: "Rename it." }],
    }),
  );
  await reconcileTasks(app);
  return candidate;
}

const row = async (app: Awaited<ReturnType<typeof openApp>>, taskId: number) =>
  app.db
    .select()
    .from(tasks)
    .all()
    .find((t) => t.id === taskId)!;

describe("open review points", () => {
  it("leaves none for collected nits, so the decision is merge", async () => {
    const { app, taskId, decisions } = await ingest("nit");
    expect((await row(app, taskId)).openReviewPoints).toBeNull();
    expect(decisions().at(-1)).toMatchObject({ step: "merge", sources: [] });
  });

  it("does not bring an applied suggestion back after a CI round", async () => {
    const { app, taskId, decisions } = await ingest("test");
    expect((await row(app, taskId)).lastAutoReturnReason).toBe("suggestions");
    expect((await row(app, taskId)).openReviewPoints).toBeNull();
    await setTask(app, taskId, { status: "reviewing" });
    const project = app.db.select().from(projects).all().at(-1)!;
    await autoReturnTask(app, await row(app, taskId), project, { reason: "ci", seedPrompt: "x" });
    await setTask(app, taskId, { status: "reviewing" });
    resetAutoApproveBackoff(taskId);
    await processAutoApprovals(app);

    expect(decisions().at(-1)).toMatchObject({ step: "merge", sources: [] });
  });

  it("never leaves through a route that answers with a raw task row", async () => {
    const { app, taskId } = await redCandidate({});
    await setTask(app, taskId, { openReviewPoints: "- Rename it." });
    const res = await app.inject({ method: "DELETE", url: `/api/tasks/${taskId}/archive` });

    expect(res.json()).toMatchObject({ id: taskId });
    expect(res.json()).not.toHaveProperty("openReviewPoints");
  });

  it("is restored when the re-seed fails", async () => {
    const { app, taskId } = await redCandidate({});
    await setTask(app, taskId, { openReviewPoints: "- Rename it." });
    reconcilerMocks.mockReseedTaskIfSessionExited.mockResolvedValueOnce(false);
    const project = app.db.select().from(projects).all().at(-1)!;
    await autoReturnTask(app, await row(app, taskId), project, {
      reason: "review",
      seedPrompt: "x",
    });

    expect((await row(app, taskId)).status).toBe("reviewing");
    expect((await row(app, taskId)).openReviewPoints).toBe("- Rename it.");
  });
});

// The next-step decision (#4511, #4689) as the reconciler runs it: what it reads
// and logs, and the repair rounds that come of it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { sql } from "drizzle-orm";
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

const { processPendingReviewReturns } = await import("../../src/services/task-review-return.js");
const { autoApproveRetryBackoff } = await import("../../src/services/task-reconciler-shared.js");
const { processAutoApprovals } = await import("../../src/services/task-reconciler-auto-approve.js");
const { resetAutoApproveBackoff, reconcileTasks } =
  await import("../../src/services/task-reconciler.js");
const { withReviewReturnHeld } = await import("../../src/services/task-review-return-record.js");
const { autoReturnTask } = await import("../../src/services/task-reconciler-auto-return.js");
const { tasks, projects } = await import("../../src/db/schema.js");

setupReconcilerTestLifecycle("task-next-step-sweep");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("tok");
  reconcilerMocks.mockGetPullRequestByNumber.mockResolvedValue(mockPr());
});

afterEach(() => vi.useRealTimers());

/** A returnable candidate on a PR with a failed check. */
async function redCandidate(overrides: Parameters<typeof createAutoApproveCandidate>[1]) {
  reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(ciRun("failure"));
  const app = await openApp();
  const info = vi.spyOn(app.log, "info");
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
  return {
    app,
    taskId,
    decisions: () =>
      (info.mock.calls as unknown[][])
        .filter((c) => c[1] === "task next-step: decision")
        .map((c) => c[0]),
  };
}

const MINUTE = 60_000;
const running = { reviewFindingsIngestedSessionId: null, lastReviewVerdict: null };
type App = Awaited<ReturnType<typeof openApp>>;

/** A tick of the whole reconciler some time later, with the sweep's backoff over. */
async function tick(app: App, taskId: number, afterMs = 0) {
  if (afterMs > 0) vi.setSystemTime(Date.now() + afterMs);
  resetAutoApproveBackoff(taskId);
  await reconcileTasks(app);
  return getTask(app, taskId);
}

/** The task's review ends in this tick; returns the task after it. */
async function reviewEnds(app: App, taskId: number, verdict = "changes-requested", afterMs = 0) {
  const task = await getTask(app, taskId);
  mockFinishedSessionIds(app, task.reviewSessionId!);
  const findings =
    verdict === "changes-requested"
      ? [{ severity: "blocker", path: "a.ts", line: 1, body: "UNIQUE-FINDING" }]
      : [];
  const file = JSON.stringify({ verdict, summary: "Read it.", findings });
  writeFindings(app, taskId, task.autoReturnRounds, file);
  return tick(app, taskId, afterMs);
}

/** The prompt of every round a worker was started for. */
const prompts = () =>
  reconcilerMocks.mockReseedTaskIfSessionExited.mock.calls.map((c) => c[3] as string);

function newComment() {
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
}

describe("one repair round for all open points (#4689)", () => {
  beforeEach(() => {
    reconcilerMocks.mockReseedTaskIfSessionExited.mockReset().mockResolvedValue(true);
    reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "RED-CHECK", conclusion: "failure" },
    ]);
  });

  it("waits with a red check for the running review, then sends both", async () => {
    const { app, taskId, decisions } = await redCandidate(running);
    expect((await tick(app, taskId)).status).toBe("reviewing");
    await tick(app, taskId, MINUTE);
    // One line per change, not per visit.
    expect(decisions()).toEqual([
      expect.objectContaining({ taskId, step: "wait", reason: "collecting" }),
    ]);

    expect(await reviewEnds(app, taskId)).toMatchObject({
      status: "in_progress",
      autoReturnRounds: 1,
      lastAutoReturnReason: "review",
      ciReturnHeadSha: "sha-head",
      openReviewPoints: null,
    });
    expect(prompts()).toHaveLength(1);
    expect(prompts()[0]).toContain("RED-CHECK");
    expect(prompts()[0]).toContain("UNIQUE-FINDING");
  });

  it("ends a review that takes longer than 15 minutes for a red check", async () => {
    const { app, taskId } = await redCandidate(running);
    const { reviewSessionId } = await tick(app, taskId);
    expect((await tick(app, taskId, 14 * MINUTE)).status).toBe("reviewing");
    expect(await tick(app, taskId, 2 * MINUTE)).toMatchObject({
      status: "in_progress",
      lastAutoReturnReason: "ci",
    });
    expect(reconcilerMocks.mockReseedTaskIfSessionExited.mock.calls[0]?.[5]).toMatchObject({
      endReviewSessionId: reviewSessionId,
    });
  });

  it.each([
    ["CI has finished", MINUTE, ciRun("success")],
    ["15 minutes have passed", 16 * MINUTE, null],
  ])("holds findings while CI runs, until %s", async (_when, afterMs, then) => {
    const { app, taskId } = await redCandidate(running);
    reconcilerMocks.mockFetchRunsForHead.mockResolvedValue([
      { ...ciRun("success")[0], status: "in_progress", conclusion: null },
    ]);
    reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue([]);
    expect(await reviewEnds(app, taskId)).toMatchObject({
      status: "reviewing",
      autoReturnRounds: 0,
      lastReviewVerdict: "changes-requested",
    });

    if (then) reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(then);
    if (then) {
      reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue([
        { name: "CI", conclusion: "success" },
      ]);
    }
    expect(await tick(app, taskId, afterMs)).toMatchObject({
      status: "in_progress",
      autoReturnRounds: 1,
    });
    expect(prompts()).toHaveLength(1);
  });

  it.each([true, false])("carries an approval only for CI alone (%s)", async (ciOnly) => {
    const { app, taskId } = await redCandidate({});
    if (!ciOnly) newComment();
    const row = await tick(app, taskId);
    expect(row).toMatchObject({ status: "in_progress", autoReturnRounds: 1 });
    expect(row.lastAutoReturnReason).toBe("ci");
    expect(row.approvalCarriedAt === null).toBe(!ciOnly);
    expect(row.lastPrReviewCommentAt === null).toBe(ciOnly);
  });

  it.each([{ autoApprove: false }, { prNumber: null }])(
    "sends findings back with %o, and approves neither",
    async (overrides) => {
      const { app, taskId } = await redCandidate({ ...running, ...overrides });
      reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
      reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue([
        { name: "CI", conclusion: "success" },
      ]);
      expect(await reviewEnds(app, taskId)).toMatchObject({
        status: "in_progress",
        autoReturnRounds: 1,
      });

      await setTask(app, taskId, {
        status: "reviewing",
        lastReviewVerdict: "approved",
        lastReviewUnfinished: false,
      });
      expect((await tick(app, taskId, MINUTE)).status).toBe("reviewing");
      expect(reconcilerMocks.mockPromoteTaskToPR).not.toHaveBeenCalled();
    },
  );

  it("parks once at the round limit, and still approves when the point is gone", async () => {
    const { app, taskId } = await redCandidate({ autoReturnRounds: 99 });
    for (let i = 0; i < 3; i++) await tick(app, taskId, MINUTE);
    expect(await getTask(app, taskId)).toMatchObject({
      status: "reviewing",
      needsHumanReason: "cap",
      autoReturnRounds: 99,
    });
    expect(prompts()).toHaveLength(0);
    expect(reconcilerMocks.mockCreatePullRequestReview).toHaveBeenCalledTimes(1);

    reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
    reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "RED-CHECK", conclusion: "success" },
    ]);
    reconcilerMocks.mockPromoteTaskToPR.mockResolvedValueOnce({
      ok: true,
      prUrl: "https://github.com/o/r/pull/9",
      prNumber: 9,
    });
    expect(await tick(app, taskId, MINUTE)).toMatchObject({
      status: "done",
      needsHumanReason: null,
    });
  });

  it.each(["current", "legacy"])(
    "retries a %s failed start when due with the points open by then",
    async (format) => {
      const { app, taskId } = await redCandidate(running);
      reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
      reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue([
        { name: "RED-CHECK", conclusion: "success" },
      ]);
      reconcilerMocks.mockReseedTaskIfSessionExited.mockResolvedValue(false);
      const failed = await reviewEnds(app, taskId);
      expect(failed).toMatchObject({ status: "reviewing", autoReturnRounds: 0 });
      const record = failed.pendingReviewReturn!;
      expect(record).toMatchObject({ reason: "review", attempts: 1 });
      if (format === "legacy") {
        const { reason: _reason, ...metadata } = record;
        const legacy = JSON.stringify({
          ...metadata,
          seedPrompt: "OBSOLETE-PROMPT",
          roundStartHeadSha: null,
        });
        app.db.run(sql`UPDATE tasks SET pending_review_return = ${legacy} WHERE id = ${taskId}`);
      }
      const reread = (await getTask(app, taskId)).pendingReviewReturn;
      expect(reread).toMatchObject({ attempts: 1, nextAttemptAt: record.nextAttemptAt });
      expect(JSON.stringify(reread)).not.toContain("seedPrompt");

      reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(ciRun("failure"));
      reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue([
        { name: "RED-CHECK", conclusion: "failure" },
      ]);
      vi.setSystemTime(record.nextAttemptAt - 1);
      await processPendingReviewReturns(app);
      await processAutoApprovals(app);
      expect(prompts()).toHaveLength(1);

      reconcilerMocks.mockReseedTaskIfSessionExited.mockResolvedValue(true);
      // The early sweep visit set a backoff of its own. Only the due record lifts it.
      vi.setSystemTime(record.nextAttemptAt);
      expect(autoApproveRetryBackoff.shouldAttempt(taskId, Date.now())).toBe(false);
      await processPendingReviewReturns(app);
      await Promise.all([processAutoApprovals(app), processAutoApprovals(app)]);
      expect(await getTask(app, taskId)).toMatchObject({
        status: "in_progress",
        autoReturnRounds: 1,
        pendingReviewReturn: null,
      });
      expect(prompts()).toHaveLength(2);
      expect(prompts()[0]).not.toContain("RED-CHECK");
      expect(prompts()[1]).toContain("RED-CHECK");
      expect(prompts()[1]).toContain("UNIQUE-FINDING");
      expect(prompts()[1]).not.toContain("OBSOLETE-PROMPT");
    },
  );

  it("starts no round while a person's Approve or Send back is at work", async () => {
    const { app, taskId } = await redCandidate({});
    const row = await withReviewReturnHeld(app, taskId, () => tick(app, taskId));
    expect(row).toMatchObject({ status: "reviewing", autoReturnRounds: 0 });
    expect(prompts()).toHaveLength(0);
    expect((await tick(app, taskId, MINUTE)).status).toBe("in_progress");
  });

  it("names a person when no worker can take the round, until the point is gone", async () => {
    const { app, taskId } = await redCandidate({ autoApprove: false, agentCommand: null });
    expect(await tick(app, taskId)).toMatchObject({
      status: "reviewing",
      needsHumanReason: "review-return-failed",
    });
    reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
    reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "RED-CHECK", conclusion: "success" },
    ]);
    expect((await tick(app, taskId, MINUTE)).needsHumanReason).toBeNull();
  });

  it("sends the findings while GitHub does not answer, after 15 minutes", async () => {
    const { app, taskId } = await redCandidate(running);
    reconcilerMocks.mockGetPullRequestByNumber.mockRejectedValue(new Error("GitHub is down"));
    expect((await reviewEnds(app, taskId)).status).toBe("reviewing");
    expect((await tick(app, taskId, 16 * MINUTE)).status).toBe("in_progress");
    expect(prompts()[0]).toContain("UNIQUE-FINDING");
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
    newComment();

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
  it("leaves none for collected suggestions, a CI round later too", async () => {
    const { app, taskId, decisions } = await ingest("test");
    expect((await row(app, taskId)).openReviewPoints).toBeNull();
    expect(decisions().at(-1)).toMatchObject({ step: "merge", sources: [] });
    await setTask(app, taskId, { status: "reviewing" });
    const project = app.db.select().from(projects).all().at(-1)!;
    await autoReturnTask(app, await row(app, taskId), project, {
      reason: "ci",
      seedPrompt: async () => "x",
    });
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
      seedPrompt: async () => "x",
    });

    expect((await row(app, taskId)).status).toBe("reviewing");
    expect((await row(app, taskId)).openReviewPoints).toBe("- Rename it.");
  });
});

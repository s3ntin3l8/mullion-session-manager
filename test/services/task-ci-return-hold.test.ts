// task-ci-return-hold.ts: what happens when a red or cancelled check will not
// clear on its own. Driven through reconcileTasks, the real entry point: on
// these paths the reconciler only fetches the head's CI and hands it over —
// the re-run, the park, the PR comment and the release of a park are decided
// here (moved out of the task-reconciler-ci-hold/-ci-cancelled suites, #3734).
// The reconciler's own halves (which run ids a red check maps to, the
// human-push re-arm of a park) and the approval gate's null-aggregate hold
// (#3609) stay in task-reconciler-ci-hold.test.ts.
//
// Red CI on a head the worker was ALREADY returned for: tasks 1031536, 1031838
// and 1031834 looped on this — GitHub lost an Actions job, the check stayed red
// on the same head, and the red-CI return re-seeded the worker with an identical
// prompt on every sweep tick. A cancelled required check (#3604): the workflow-run
// aggregate reads green, but GitHub's merge gate refuses the head until the job
// runs again; nothing re-ran it, so the task sat in `reviewing` forever.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  getTask,
  createAutoApproveCandidate,
  mockPr,
  openApp,
  setTask,
} from "../helpers/task-reconciler-harness.js";

const { mockRerunFailedJobs, ciUnfixableRead } = vi.hoisted(() => ({
  mockRerunFailedJobs: vi.fn(),
  // When set, replaces the backend's declaration read (to simulate a host error).
  ciUnfixableRead: { impl: undefined as undefined | ((...a: unknown[]) => Promise<unknown>) },
}));

vi.mock("../../src/services/session-backend.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const resolveBackend = actual.resolveBackend as (a: unknown, h: string) => object;
  return {
    ...actual,
    resolveBackend: (app: unknown, hostId: string) => {
      const real = resolveBackend(app, hostId);
      return ciUnfixableRead.impl
        ? Object.create(real, { readTaskCiUnfixable: { value: ciUnfixableRead.impl } })
        : real;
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
vi.mock("../../src/services/github-write.js", async (io) => ({
  ...(await h.mockGithubWriteFactory(io)),
  rerunFailedJobs: mockRerunFailedJobs,
}));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { reconcileTasks, resetAutoApproveBackoff } =
  await import("../../src/services/task-reconciler.js");
const { holdRedCiWithoutProgress, resetCiRerunSettleForTests } =
  await import("../../src/services/task-ci-return-hold.js");
const { resetCiApprovalGateLogsForTests } =
  await import("../../src/services/task-ci-approval-gate.js");
const { invalidatePRsCache } = await import("../../src/services/github.js");
const { taskCiUnfixablePath } = await import("../../src/services/task-prompt.js");
const { HostUnreachableError } = await import("../../src/services/remote-host-errors.js");
const { projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockFetchCheckRunsForHead,
  mockCreatePullRequestReview,
  mockPromoteTaskToPR,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-ci-return-hold");

/** A check run's `details_url`: it names the workflow run that owns the check. */
function runUrl(runId: number, job = 1) {
  return `https://github.com/o/r/actions/runs/${runId}/job/${job}`;
}

/** The PR body of the review comment the n-th post carried. */
const postedBody = (n = 0) => mockCreatePullRequestReview.mock.calls[n][4].body as string;

const projectOf = (app: TestApp, projectId: number) =>
  app.db.select().from(projects).where(eq(projects.id, projectId)).get()!;

const NOT_A_REPO = { ok: true, value: { isRepo: false, status: null } };

describe("red CI on a head the worker was already returned for", () => {
  // A real head is a 40-char lowercase hex SHA; the unfixable-declaration read validates that.
  const HEAD_SHA = "a".repeat(40);

  /** The Workflow Run layer: the coarse "is anything red" pre-filter, and the run id a rerun targets. */
  const workflowRun = (conclusion: "success" | "failure", id = 4242) => [
    {
      id,
      name: "CI/CD",
      status: "completed" as const,
      conclusion,
      htmlUrl: "https://x/1",
      headSha: HEAD_SHA,
    },
  ];

  beforeEach(() => {
    ciUnfixableRead.impl = undefined;
    resetCiRerunSettleForTests();
    // The worktree (/tmp) is not a repo: what the real host-git lookup answers there.
    reconcilerMocks.mockResolveHostGitStatus.mockResolvedValue(NOT_A_REPO);
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha: HEAD_SHA, mergedAt: null }));
    mockRerunFailedJobs.mockReset().mockResolvedValue(true);
    mockFetchRunsForHead.mockResolvedValue(workflowRun("failure"));
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "test-frontend / test-merge", conclusion: "failure", url: runUrl(4242) },
    ]);
  });

  /**
   * A fresh app with an auto-approve project and a reviewing task whose worker
   * session still exists, with `overrides` written on top.
   */
  async function candidate(overrides: Parameters<typeof setTask>[2] = {}) {
    const app = await openApp();
    const { taskId, projectId } = await createAutoApproveCandidate(app, {
      worktreePath: "/tmp",
      agentCommand: "claude",
    });
    const worker = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    await setTask(app, taskId, { sessionId: worker.json().id, ...overrides });
    return { app, taskId, project: () => projectOf(app, projectId) };
  }

  /** The task's row after one reconcile tick. */
  async function afterTick(overrides: Parameters<typeof setTask>[2]) {
    const c = await candidate(overrides);
    await reconcileTasks(c.app);
    return { ...c, row: await getTask(c.app, c.taskId) };
  }

  it("re-runs the failed jobs instead of returning the worker again", async () => {
    const { row } = await afterTick({ ciReturnHeadSha: HEAD_SHA, autoReturnRounds: 3 });

    expect(mockRerunFailedJobs).toHaveBeenCalledWith("tok", "o", "r", 4242);
    // Re-running jobs needs `actions: write`, which only the dispatch token scope
    // carries; a scope-blind mock would hide a token that always 403s.
    expect(mockResolveGitHubToken).toHaveBeenCalledWith(
      expect.anything(),
      { owner: "o", repo: "r" },
      "dispatch",
    );
    expect(row.status).toBe("reviewing");
    expect(row.autoReturnRounds).toBe(3);
    expect(row.ciRerunCount).toBe(1);
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
  });

  it("parks the task for a human when GitHub refuses the rerun, with one comment", async () => {
    // The reviewed head is behind the PR head (an approval carried through an
    // earlier CI fix): the park must not leave it there, or the human-push
    // re-arm would undo the park on the next sweep.
    mockRerunFailedJobs.mockResolvedValue(false);
    const { row } = await afterTick({
      ciReturnHeadSha: HEAD_SHA,
      lastReviewedHeadSha: "sha-reviewed-earlier",
    });

    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("ci-still-red");
    expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
    expect(row.autoReturnRounds).toBe(0);
    expect(row.lastReviewedHeadSha).toBe(HEAD_SHA);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(mockCreatePullRequestReview).toHaveBeenCalledWith(
      "tok",
      "o",
      "r",
      9,
      expect.objectContaining({ body: expect.stringContaining("(test-frontend / test-merge)") }),
    );
  });

  it("names a timed-out check on the park, and leaves a real failure's note generic", async () => {
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "test-backend", conclusion: "timed_out", url: runUrl(4242) },
    ]);
    const { row } = await afterTick({ ciReturnHeadSha: HEAD_SHA, ciRerunCount: 2 });

    expect(row.needsHumanReason).toBe("ci-still-red");
    expect(row.ciFailureKind).toBe("timeout");
    expect(row.ciFailureCause).toBe("CI timed out in test-backend, likely a flake");
  });

  it("parks a real failure with no cause", async () => {
    const { row } = await afterTick({ ciReturnHeadSha: HEAD_SHA, ciRerunCount: 2 });

    expect(row.needsHumanReason).toBe("ci-still-red");
    expect(row.ciFailureKind).toBeNull();
    expect(row.ciFailureCause).toBeNull();
  });

  it("parks without a rerun once the per-head rerun budget is spent", async () => {
    const { row } = await afterTick({ ciReturnHeadSha: HEAD_SHA, ciRerunCount: 2 });

    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
    expect(row.needsHumanReason).toBe("ci-still-red");
    expect(row.status).toBe("reviewing");
  });

  it("records the spend when a later run's rerun throws after an earlier one was accepted", async () => {
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "test-merge", conclusion: "failure", url: runUrl(4242) },
      { name: "Analyze", conclusion: "failure", url: runUrl(4243) },
    ]);
    mockRerunFailedJobs.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("boom"));
    const { row } = await afterTick({ ciReturnHeadSha: HEAD_SHA });

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(2);
    // The accepted rerun is counted (and settles), so the next tick does not
    // re-request one that is already in flight.
    expect(row.ciRerunCount).toBe(1);
    expect(row.status).toBe("reviewing");
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
  });

  it("holds without parking or returning when the rerun request itself fails", async () => {
    mockRerunFailedJobs.mockRejectedValue(new Error("rate limited"));
    const { row } = await afterTick({ ciReturnHeadSha: HEAD_SHA });

    expect(row.status).toBe("reviewing");
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
    expect(row.ciRerunCount).toBe(0);
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
  });

  it("does nothing more for a task that is already parked", async () => {
    const { row } = await afterTick({
      ciReturnHeadSha: HEAD_SHA,
      autoReturnCapAnnouncedAt: new Date(),
    });

    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    expect(row.status).toBe("reviewing");
  });

  it("does not rerun again inside the settle window after a rerun was requested", async () => {
    const { app, taskId, project } = await candidate({ ciReturnHeadSha: HEAD_SHA });
    const current = {
      headSha: HEAD_SHA,
      repoRef: { owner: "o", repo: "r" },
      failedRunIds: [4242],
    };
    const redChecks = [{ name: "test-frontend / test-merge" }];

    await holdRedCiWithoutProgress(app, await getTask(app, taskId), project(), current, redChecks);
    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    // The next sweep still sees the not-yet-replaced red check; the settle
    // window keeps it from burning the next attempt on a rerun that is running.
    await holdRedCiWithoutProgress(app, await getTask(app, taskId), project(), current, redChecks);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    const row = await getTask(app, taskId);
    expect(row.ciRerunCount).toBe(1);
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
  });

  describe("a worker that declares the red check unfixable from this PR", () => {
    const declare = (app: TestApp, taskId: number, text: string, head = HEAD_SHA) =>
      fs.writeFileSync(taskCiUnfixablePath(app.pty.sessionsDir, taskId, head), text);

    /** A task returned for this head, declared unfixable with `text`, after one tick. */
    async function declaredAfterTick(text: string, overrides: Parameters<typeof setTask>[2] = {}) {
      const { app, taskId } = await candidate({ ciReturnHeadSha: HEAD_SHA, ...overrides });
      declare(app, taskId, text);
      await reconcileTasks(app);
      return getTask(app, taskId);
    }

    it("parks as ci-unfixable at once: no rerun, the reason sanitised, the checks named", async () => {
      mockGetPullRequestByNumber.mockResolvedValue(
        mockPr({ headSha: HEAD_SHA, mergedAt: null, mergeableState: "unstable" }),
      );
      const row = await declaredAfterTick(
        "dependency-audit fails on @octocat's advisory GHSA-x with no patched release.\n\nBearer abc.def-ghi token <b>x</b>",
      );

      expect(mockRerunFailedJobs).not.toHaveBeenCalled();
      expect(row.status).toBe("reviewing");
      expect(row.needsHumanReason).toBe("ci-unfixable");
      expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
      expect(row.lastReviewedHeadSha).toBe(HEAD_SHA);
      expect(row.autoReturnRounds).toBe(0);
      // The note names the check and carries the reason, flattened and redacted.
      // It is shown as plain text on the board, so it is not markup-escaped...
      expect(row.ciHoldNote).toContain("test-frontend / test-merge — dependency-audit fails on");
      expect(row.ciHoldNote).not.toContain("\n");
      expect(row.ciHoldNote).not.toContain("abc.def-ghi");
      expect(row.ciHoldNote).toContain("@octocat");
      expect(row.ciHoldNote).not.toContain("&amp;");
      expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
      const body = postedBody();
      expect(body).toContain("(test-frontend / test-merge)");
      expect(body).toContain("no change to this PR can fix it");
      expect(body).toContain("None of them is a required check.");
      expect(body).not.toContain("lost runner");
      // ...but the PR comment is markdown GitHub renders: no live mention or tag.
      expect(body).not.toContain("@octocat");
      expect(body).not.toContain("<b>");
      expect(body).toContain("@​octocat");
    });

    it("says a required check is involved when GitHub reports the PR blocked", async () => {
      mockGetPullRequestByNumber.mockResolvedValue(
        mockPr({ headSha: HEAD_SHA, mergedAt: null, mergeableState: "blocked" }),
      );
      await declaredAfterTick("upstream outage");

      expect(postedBody()).toContain("At least one of them is a required check.");
    });

    it("ignores a declaration written for an older head and re-runs as before", async () => {
      const { app, taskId } = await candidate({ ciReturnHeadSha: HEAD_SHA });
      declare(app, taskId, "was about the previous head", "b".repeat(40));

      await reconcileTasks(app);

      expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
      expect((await getTask(app, taskId)).needsHumanReason).toBeNull();
    });

    it("holds the tick, neither rerunning nor parking, while the host holding the file is unreachable", async () => {
      ciUnfixableRead.impl = async () => {
        throw new HostUnreachableError("host-1", new Error("down"));
      };
      const { row } = await afterTick({ ciReturnHeadSha: HEAD_SHA });

      expect(mockRerunFailedJobs).not.toHaveBeenCalled();
      expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
      expect(row.needsHumanReason).toBeNull();
      expect(row.autoReturnCapAnnouncedAt).toBeNull();
    });

    it("treats a read error that will not heal (an old peer build) as no declaration", async () => {
      ciUnfixableRead.impl = async () => {
        throw new Error("404 no such route");
      };
      const { row } = await afterTick({ ciReturnHeadSha: HEAD_SHA });

      expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
      expect(row.needsHumanReason).toBeNull();
    });

    it("does not re-announce a task that is already parked", async () => {
      await declaredAfterTick("still unfixable", {
        autoReturnCapAnnouncedAt: new Date(),
        needsHumanReason: "ci-unfixable",
        lastReviewedHeadSha: HEAD_SHA,
      });

      expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    });

    it("neutralises #N, owner/repo#N and @user in check names and reason without altering ciHoldNote", async () => {
      mockFetchCheckRunsForHead.mockResolvedValue([
        {
          name: "check #123 / org/other#456 by @ci-bot",
          conclusion: "failure",
          url: runUrl(4242),
        },
      ]);
      const row = await declaredAfterTick(
        "blocked by #789 and other/repo#101 per @octocat and @org/team",
      );

      expect(row.ciHoldNote).toBe(
        "check #123 / org/other#456 by @ci-bot — blocked by #789 and other/repo#101 per @octocat and @org/team",
      );
      expect(row.ciHoldNote).not.toContain("​");

      expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
      const body = postedBody();
      expect(body).not.toMatch(/#\d/);
      expect(body).not.toMatch(/@[a-zA-Z0-9_/-]/);
      for (const part of ["#​123", "org/other#​456", "@​ci-bot", "#​789"]) {
        expect(body).toContain(part);
      }
      for (const part of ["other/repo#​101", "@​octocat", "@​org/team"]) {
        expect(body).toContain(part);
      }
    });
  });

  describe("a parked red check that has since gone green on the same head", () => {
    // Inconclusive, so the tick stops at the verdict gate instead of approving:
    // these tests are about the park, not what the approve path does next.
    const parked = (reason: "ci-unfixable" | "ci-still-red", head = HEAD_SHA) => ({
      ciReturnHeadSha: HEAD_SHA,
      autoReturnCapAnnouncedAt: new Date(),
      needsHumanReason: reason,
      ciHoldNote: "test-windows",
      ciRerunCount: 2,
      lastReviewedHeadSha: head,
      lastReviewVerdict: "inconclusive" as const,
    });

    /** The parked task's row after one tick whose `test-windows` check reads `conclusion`. */
    async function parkedAfterTick(
      park: ReturnType<typeof parked>,
      conclusion: string | null,
      extra: unknown[] = [],
    ) {
      mockFetchCheckRunsForHead.mockResolvedValue([
        { name: "test-windows", conclusion, url: runUrl(4242) },
        ...extra,
      ]);
      return (await afterTick(park)).row;
    }

    beforeEach(() => {
      mockFetchRunsForHead.mockResolvedValue(workflowRun("success"));
    });

    it.each(["ci-unfixable", "ci-still-red"] as const)(
      "lifts a %s park once every check on the parked head passed",
      async (reason) => {
        const row = await parkedAfterTick(parked(reason), "success", [
          { name: "visual", conclusion: "skipped" },
        ]);

        expect(row.status).toBe("reviewing");
        expect(row.needsHumanReason).toBeNull();
        expect(row.ciHoldNote).toBeNull();
        expect(row.autoReturnCapAnnouncedAt).toBeNull();
        // The green head disproves "re-runs did not clear it": the budget resets.
        expect(row.ciRerunCount).toBe(0);
        expect(mockRerunFailedJobs).not.toHaveBeenCalled();
        expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
      },
    );

    it("keeps the park while a re-run is still in flight", async () => {
      const row = await parkedAfterTick(parked("ci-unfixable"), null);

      expect(row.needsHumanReason).toBe("ci-unfixable");
      expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
    });

    it("keeps the park when a check on the head was cancelled, not passed", async () => {
      const row = await parkedAfterTick(parked("ci-still-red"), "cancelled");

      expect(row.needsHumanReason).toBe("ci-still-red");
    });

    it("leaves a park made on another head to the human-push re-arm", async () => {
      const row = await parkedAfterTick(parked("ci-unfixable", "sha-older-head"), "success");

      expect(row.needsHumanReason).not.toBe(null);
    });
  });

  it("neutralises #N, owner/repo#N and @user in check names when holdRedCiWithoutProgress parks ci-still-red", async () => {
    const { app, taskId, project } = await candidate({
      ciReturnHeadSha: HEAD_SHA,
      ciRerunCount: 2,
    });

    await holdRedCiWithoutProgress(
      app,
      await getTask(app, taskId),
      project(),
      { headSha: HEAD_SHA, repoRef: { owner: "o", repo: "r" }, failedRunIds: [4242] },
      [{ name: "build #42 / upstream/repo#99 (@maintainer)" }],
    );

    const row = await getTask(app, taskId);
    expect(row.needsHumanReason).toBe("ci-still-red");
    expect(row.ciHoldNote).toBe("build #42 / upstream/repo#99 (@maintainer)");
    expect(row.ciHoldNote).not.toContain("​");

    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    const body = postedBody();
    expect(body).not.toMatch(/#\d/);
    expect(body).not.toMatch(/@[a-zA-Z0-9_/-]/);
    expect(body).toContain("build #​42 / upstream/repo#​99 (@​maintainer)");
  });
});

describe("reconcileTasks — a cancelled required check (#3604)", () => {
  /** Every workflow run green: the aggregate excludes the cancelled CI/CD run. */
  const GREEN_RUNS = [
    {
      name: "CodeQL",
      status: "completed" as const,
      conclusion: "success",
      htmlUrl: "https://x/1",
      headSha: "sha-head",
    },
  ];

  /** Head H: CodeQL green, CI/CD cancelled by its concurrency group. */
  const CANCELLED_HEAD = [
    { name: "Analyze (javascript)", conclusion: "success", url: runUrl(7000) },
    { name: "CI/CD / test", conclusion: "cancelled", url: runUrl(4242) },
  ];

  /** The only workflow run on the head, cancelled: computeCiStatus drops it. */
  const CANCELLED_ONLY_RUN = [
    { ...GREEN_RUNS[0], name: "CI/CD", conclusion: "cancelled", htmlUrl: "https://x/2" },
  ];

  const PROMOTED = { ok: true, prUrl: "https://github.com/o/r/pull/9", prNumber: 9 } as const;

  async function candidate() {
    const app = await openApp();
    return { app, ...(await createAutoApproveCandidate(app)) };
  }

  /** GitHub refuses the rerun, so the first tick parks the task. */
  async function parkOnRefusedRerun(app: TestApp, taskId: number) {
    mockRerunFailedJobs.mockResolvedValue(false);
    await reconcileTasks(app);
    expect((await getTask(app, taskId)).needsHumanReason).toBe("ci-cancelled");
  }

  /** One reconcile tick, then the task's row. */
  async function tick(app: TestApp, taskId: number) {
    await reconcileTasks(app);
    return getTask(app, taskId);
  }

  beforeEach(() => {
    resetCiRerunSettleForTests();
    resetCiApprovalGateLogsForTests();
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    // `blocked`: GitHub's merge gate refuses the head (the cancelled check is required).
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "blocked" }));
    mockFetchRunsForHead.mockResolvedValue(GREEN_RUNS);
    mockFetchCheckRunsForHead.mockResolvedValue(CANCELLED_HEAD);
    mockRerunFailedJobs.mockReset().mockResolvedValue(true);
  });

  afterEach(() => {
    mockFetchCheckRunsForHead.mockResolvedValue([{ name: "CI / test", conclusion: "success" }]);
    invalidatePRsCache("o", "r");
  });

  /** The next sweep tick, past the auto-approve backoff and the rerun settle window. */
  async function nextTick(app: TestApp, taskId: number) {
    resetAutoApproveBackoff(taskId);
    resetCiRerunSettleForTests();
    await reconcileTasks(app);
  }

  it("re-runs the Actions run that owns the cancelled check, with the dispatch token", async () => {
    const { app, taskId } = await candidate();

    const row = await tick(app, taskId);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    expect(mockRerunFailedJobs).toHaveBeenCalledWith("tok", "o", "r", 4242);
    expect(mockResolveGitHubToken).toHaveBeenCalledWith(
      expect.anything(),
      { owner: "o", repo: "r" },
      "dispatch",
    );
    expect(row.status).toBe("reviewing");
    expect(row.ciCancelledRerunHeadSha).toBe("sha-head");
    expect(row.ciCancelledRerunCount).toBe(1);
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
    expect(row.needsHumanReason).toBeNull();
    // A cancelled check is not red: the worker is not sent back, and the red
    // CI counters are not touched.
    expect(row.ciReturnHeadSha).toBeNull();
    expect(row.ciRerunCount).toBe(0);
    expect(row.autoReturnRounds).toBe(0);
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
  });

  it("does not re-run again inside the settle window", async () => {
    const { app, taskId } = await candidate();

    await reconcileTasks(app);
    resetAutoApproveBackoff(taskId);
    await reconcileTasks(app);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    expect((await getTask(app, taskId)).ciCancelledRerunCount).toBe(1);
  });

  it("parks the task for a human once the reruns do not clear it, with one PR comment", async () => {
    const { app, taskId } = await candidate();

    await reconcileTasks(app);
    await nextTick(app, taskId);
    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(2);
    expect((await getTask(app, taskId)).autoReturnCapAnnouncedAt).toBeNull();

    // Two reruns spent and the check is still cancelled: park.
    await nextTick(app, taskId);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(2);
    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("ci-cancelled");
    expect(row.ciHoldNote).toBe("CI/CD / test");
    expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
    // The park's baseline: only a genuine later push re-arms it.
    expect(row.lastReviewedHeadSha).toBe("sha-head");
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    const body = postedBody();
    expect(body).toContain("(CI/CD / test)");
    expect(body).toContain("was cancelled");
    expect(body).toContain("At least one of them is a required check.");
    expect(body).toContain("so GitHub will not merge this commit");
    expect(body).toContain("Re-running the Actions run that owns it did not clear it.");

    // Parked: a later tick neither re-runs nor comments again.
    await nextTick(app, taskId);
    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(2);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
  });

  it("parks at once when GitHub refuses the rerun", async () => {
    const { app, taskId } = await candidate();
    mockRerunFailedJobs.mockResolvedValue(false);

    const row = await tick(app, taskId);
    expect(row.needsHumanReason).toBe("ci-cancelled");
    expect(row.ciHoldNote).toBe("CI/CD / test");
    expect(row.ciCancelledRerunCount).toBe(0);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    // No re-run was accepted, so the comment must not claim one ran.
    expect(postedBody()).toContain("Mullion could not re-run it automatically");
    expect(postedBody()).not.toContain("did not clear it");
  });

  it("parks at once when the cancelled check is not an Actions run of this repo", async () => {
    const { app, taskId } = await candidate();
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "external/ci", conclusion: "cancelled", url: "https://ci.example.com/build/1" },
    ]);
    // Not a required check: GitHub would merge, so the comment must not say otherwise.
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "unstable" }));

    const row = await tick(app, taskId);

    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
    expect(row.needsHumanReason).toBe("ci-cancelled");
    expect(postedBody()).toContain("None of them is a required check.");
    expect(postedBody()).not.toContain("will not merge");
  });

  it("holds without parking when the rerun request itself fails (a blip)", async () => {
    const { app, taskId } = await candidate();
    mockRerunFailedJobs.mockRejectedValue(new Error("network"));

    const row = await tick(app, taskId);
    expect(row.needsHumanReason).toBeNull();
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
    expect(row.ciCancelledRerunCount).toBe(0);
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
  });

  it("gives a new head a fresh rerun budget", async () => {
    const { app, taskId } = await candidate();
    await setTask(app, taskId, { ciCancelledRerunHeadSha: "sha-older", ciCancelledRerunCount: 2 });

    const row = await tick(app, taskId);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    expect(row.ciCancelledRerunHeadSha).toBe("sha-head");
    expect(row.ciCancelledRerunCount).toBe(1);
    expect(row.needsHumanReason).toBeNull();
  });

  it("approves a parked task once a human re-runs the check green, and lifts the park", async () => {
    const { app, taskId } = await candidate();
    await parkOnRefusedRerun(app, taskId);

    // The human re-ran CI/CD on the same head and it passed.
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "CI/CD / test", conclusion: "success", url: runUrl(4242) },
      ...CANCELLED_HEAD,
    ]);
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "clean" }));
    mockPromoteTaskToPR.mockResolvedValueOnce(PROMOTED);
    await nextTick(app, taskId);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("done");
    expect(row.needsHumanReason).toBeNull();
    expect(row.ciHoldNote).toBeNull();
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
  });

  it("re-runs then parks when the only workflow run was cancelled (#3609)", async () => {
    const { app, taskId } = await candidate();
    // computeCiStatus drops cancelled runs, so this head's aggregate is null —
    // the same answer as "no workflow runs" — and the success-path hold never saw it.
    mockFetchRunsForHead.mockResolvedValue(CANCELLED_ONLY_RUN);
    mockFetchCheckRunsForHead.mockResolvedValue([CANCELLED_HEAD[1]]);

    await reconcileTasks(app);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    expect(mockRerunFailedJobs).toHaveBeenCalledWith("tok", "o", "r", 4242);
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    expect((await getTask(app, taskId)).ciCancelledRerunCount).toBe(1);

    await nextTick(app, taskId);
    await nextTick(app, taskId);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(2);
    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("ci-cancelled");
    expect(row.ciHoldNote).toBe("CI/CD / test");
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
  });
});

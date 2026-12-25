// task-merge-blocked.ts: a pending merge whose PR GitHub reports `blocked`.
// Driven through reconcileTasks, the real entry point: the merge sweep only
// reads the PR and hands the `blocked` arm to holdBlockedPullRequest, which
// decides what is holding it (review decision, unresolved conversations), the
// re-assert of a dismissed approval, and the needs-human flag (#737, #2750).
// Moved out of the task-reconciler-merge-decision/-merge-human suites (#3734);
// the re-assert memo surviving the sweep's own backoff write is the
// reconciler's half and stays in task-reconciler-merge.test.ts.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  getTask,
  createDoneTaskWithPendingMerge,
  mockPr,
  openApp,
  setTask,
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

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { resetMergeBackoff } = await import("../../src/services/task-merge-backoff.js");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockResolveReviewerToken,
  mockResolveMullionReviewLogins,
  mockGetPullRequestByNumber,
  mockMergePullRequest,
  mockCreatePullRequestReview,
  mockGetPullRequestReviewDecision,
  mockFetchPullRequestReviewThreads,
  mockResolveReviewThread,
  mockFetchCheckRunsForHead,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-merge-blocked");

beforeEach(() => {
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "blocked" }));
});

/** One review thread with a single comment. */
function thread(id: string, author: string, body: string, isResolved = false) {
  return {
    id,
    isResolved,
    comments: [{ author, createdAt: "2026-08-20T10:00:00Z", path: "src/foo.ts", line: 1, body }],
  };
}

function threads(list: unknown[], truncated = false, viewerLogin = "mullion-bot[bot]") {
  mockFetchPullRequestReviewThreads.mockResolvedValue({ viewerLogin, threads: list, truncated });
}

/** A done task with a merge pending on a `blocked` PR. */
async function pendingMerge() {
  const app = await openApp();
  const { taskId } = await createDoneTaskWithPendingMerge(app);
  return { app, taskId };
}

/** The task's recorded merge error, after one reconcile tick. */
async function mergeErrorAfterTick(app: TestApp, taskId: number) {
  await reconcileTasks(app);
  return (await getTask(app, taskId)).mergeError;
}

describe("reconcileTasks — merge blocked review decision (#737)", () => {
  // #737 — "blocked" collapses several distinct reasons; these pin the
  // review-decision-aware message and the re-assert path.
  describe("blocked -> review decision (#737)", () => {
    it("reports a missing required review distinctly from a red/pending check", async () => {
      const { app, taskId } = await pendingMerge();
      mockGetPullRequestReviewDecision.mockResolvedValue("REVIEW_REQUIRED");

      const mergeError = await mergeErrorAfterTick(app, taskId);

      expect(mockMergePullRequest).not.toHaveBeenCalled();
      expect(mergeError).toContain("Waiting on a required approving review");
    });

    it("reports changes-requested distinctly, without re-asserting (no reviewer App configured)", async () => {
      const { app, taskId } = await pendingMerge();
      mockGetPullRequestReviewDecision.mockResolvedValue("CHANGES_REQUESTED");
      mockResolveReviewerToken.mockResolvedValue(null);

      const mergeError = await mergeErrorAfterTick(app, taskId);

      expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
      expect(mergeError).toContain("Changes were requested on the PR");
    });

    it("falls back to the generic checks message when the review-decision read itself fails", async () => {
      const { app, taskId } = await pendingMerge();
      mockGetPullRequestReviewDecision.mockRejectedValue(new Error("GraphQL error"));

      expect(await mergeErrorAfterTick(app, taskId)).toContain("GitHub blocks the merge");
    });

    // D1/D3 — a live dry run (2026-08-27) confirmed this exact deadlock:
    // a "blocked" PR with no required-approval rule (`reviewDecision:
    // null`) and green CI was still misdiagnosed as "Required checks are
    // red or still pending" when the real, sole cause was an unresolved
    // review conversation. These derive the cause from OBSERVED threads
    // (branch protection's own `required_conversation_resolution` flag
    // isn't readable without the `administration` scope this App
    // deliberately doesn't have).
    describe("blocked -> unresolved review conversations (D1/D3)", () => {
      const oneConversation = "Blocked on 1 unresolved review conversation";
      const generic =
        "GitHub blocks the merge without giving a reason — look at the pull request on GitHub";

      /** A blocked task whose verdict is `verdict`, with Mullion's own stale thread open. */
      async function ownThreadWithVerdict(verdict: string) {
        const { app, taskId } = await pendingMerge();
        await setTask(app, taskId, { lastReviewVerdict: verdict });
        threads([thread("thread-own", "mullion-reviewer[bot]", "Fix this.")]);
        mockResolveMullionReviewLogins.mockResolvedValue(
          new Set(["mullion-bot[bot]", "mullion-reviewer[bot]"]),
        );
        return { app, taskId };
      }

      it("reports the unresolved-conversation count instead of the generic message", async () => {
        const { app, taskId } = await pendingMerge();
        threads([
          thread("thread-human", "octocat", "Just a suggestion."),
          // Already resolved — must not count toward the total.
          thread("thread-resolved", "octocat", "Already handled.", true),
        ]);

        expect(await mergeErrorAfterTick(app, taskId)).toBe(oneConversation);
        // The unresolved thread is a human's — never a candidate to auto-resolve.
        expect(mockResolveReviewThread).not.toHaveBeenCalled();
      });

      it("self-heals by resolving Mullion's own stale thread when its last ingested verdict was clean", async () => {
        // Simulates round 2 already coming back clean, but the
        // verdict-time resolve attempt (processReviewingTasks) itself
        // failing (fetch error, truncation, mint failure) — the merge
        // sweep is the backstop that retries it.
        const { app } = await ownThreadWithVerdict("clean");

        await reconcileTasks(app);

        expect(mockResolveReviewThread).toHaveBeenCalledExactlyOnceWith("tok", "thread-own");
        // Independent review, round 3 — the diagnostic message below must
        // reuse the self-heal's own fetch rather than paying for a
        // second GraphQL round trip in the same tick.
        expect(mockFetchPullRequestReviewThreads).toHaveBeenCalledOnce();
      });

      // Independent review, round 2 — the defect this test guards against:
      // `POST .../approve` and the closed-issue sync path both promote
      // "reviewing" straight to "done" on `canTransition` alone, never
      // consulting `lastReviewVerdict`. A human (or a closed issue) can
      // therefore reach "done" with a standing "changes-requested"
      // verdict still on the row. Self-healing in that case would
      // silently resolve Mullion's own unaddressed finding with zero
      // corroboration it was ever fixed — exactly the failure mode the
      // "clean verdict" gate exists to prevent.
      it("does NOT self-heal when the task's last ingested verdict was changes-requested", async () => {
        const { app, taskId } = await ownThreadWithVerdict("changes-requested");

        const mergeError = await mergeErrorAfterTick(app, taskId);

        expect(mockResolveReviewThread).not.toHaveBeenCalled();
        expect(mergeError).toBe(oneConversation);
      });

      // Independent review, round 3 — a repo requiring BOTH an approval
      // AND conversation resolution can be "blocked" with the approval
      // requirement already satisfied (reviewDecision: "APPROVED") while
      // a stale conversation is the sole remaining cause. Treating
      // "APPROVED" as already-explained (the old behavior) would leave
      // exactly this combination on the generic, misleading message
      // forever.
      it("reports the unresolved-conversation cause even when reviewDecision is APPROVED", async () => {
        const { app, taskId } = await pendingMerge();
        mockGetPullRequestReviewDecision.mockResolvedValue("APPROVED");
        mockResolveReviewerToken.mockResolvedValue(null);
        threads([thread("thread-human", "octocat", "Please also fix this.")]);

        expect(await mergeErrorAfterTick(app, taskId)).toBe(oneConversation);
      });

      it("keeps the generic message when there are no unresolved threads at all", async () => {
        const { app, taskId } = await pendingMerge();
        threads([]);

        expect(await mergeErrorAfterTick(app, taskId)).toBe(generic);
        // Independent review, round 2 — with zero unresolved threads,
        // resolveMullionOwnThreadsIfClean's own cheap pre-filter must
        // skip the reviewer-identity lookup entirely, not just skip
        // resolving anything after paying for it.
        expect(mockResolveMullionReviewLogins).not.toHaveBeenCalled();
      });

      it("fails closed (keeps the generic message) rather than trusting a truncated thread enumeration", async () => {
        const { app, taskId } = await pendingMerge();
        threads([], true);

        expect(await mergeErrorAfterTick(app, taskId)).toBe(
          "Blocked on the PR, but its review threads couldn't be fully enumerated",
        );
        expect(mockResolveReviewThread).not.toHaveBeenCalled();
      });

      it("keeps the generic message when the thread fetch itself fails", async () => {
        const { app, taskId } = await pendingMerge();
        mockFetchPullRequestReviewThreads.mockRejectedValue(new Error("GitHub is down"));

        expect(await mergeErrorAfterTick(app, taskId)).toBe(generic);
      });
    });

    // Re-assert: `attemptMerge` only ever runs for `status: "done"` tasks
    // (this suite's own createDoneTaskWithPendingMerge), so every case
    // below already satisfies that half of the gate implicitly.
    it("re-asserts an APPROVE from the reviewer identity when a prior approval was dismissed", async () => {
      const { app, taskId } = await pendingMerge();
      mockGetPullRequestReviewDecision.mockResolvedValue("REVIEW_REQUIRED");
      mockResolveReviewerToken.mockResolvedValue("reviewer_tok");
      mockCreatePullRequestReview.mockResolvedValue({
        id: 999,
        htmlUrl: "https://github.com/o/r/pull/9#pullrequestreview-999",
      });

      const mergeError = await mergeErrorAfterTick(app, taskId);

      expect(mockCreatePullRequestReview).toHaveBeenCalledWith("reviewer_tok", "o", "r", 9, {
        body: expect.any(String),
        commitId: "sha-head",
        event: "APPROVE",
      });
      expect(mockMergePullRequest).not.toHaveBeenCalled();
      // No error recorded — the sweep re-classifies fresh state next tick
      // rather than surfacing a message this tick already knows is stale.
      expect(mergeError).toBeNull();
    });

    // Hermes review, PR #827: re-assert used to also fire on
    // CHANGES_REQUESTED, which would silently override a review posted
    // AFTER the task's own approval (a human on GitHub, or a later
    // review-agent round) — exactly the "manufacture an approval nobody
    // made" failure mode this mechanism must never become. Pins that a
    // configured, working reviewer App does NOT change this outcome —
    // the earlier "no reviewer App configured" case above already
    // covered the message; this covers that the identity being available
    // doesn't matter for CHANGES_REQUESTED specifically.
    //
    // The next case: still "blocked" on GitHub's mergeable_state despite an
    // APPROVED review decision (e.g. a required CHECK, not a review, is
    // what's actually red) — falls through to the generic checks message.
    it.each([
      [
        "never re-asserts over CHANGES_REQUESTED even when a reviewer App is configured and working",
        "CHANGES_REQUESTED",
        "reviewer_tok",
        "Changes were requested on the PR",
      ],
      [
        "does not re-assert when GitHub already reports APPROVED (no spin)",
        "APPROVED",
        "reviewer_tok",
        "GitHub blocks the merge",
      ],
      [
        "does not re-assert, and reports the specific message, when no reviewer App is configured",
        "REVIEW_REQUIRED",
        null,
        "Waiting on a required approving review",
      ],
    ])("%s", async (_title, decision, reviewerToken, message) => {
      const { app, taskId } = await pendingMerge();
      mockGetPullRequestReviewDecision.mockResolvedValue(decision);
      mockResolveReviewerToken.mockResolvedValue(reviewerToken);
      mockCreatePullRequestReview.mockResolvedValue({ id: 999, htmlUrl: "https://x" });

      const mergeError = await mergeErrorAfterTick(app, taskId);

      expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
      expect(mergeError).toContain(message);
    });

    it("falls back to recording the message when the re-assert attempt itself fails", async () => {
      const { app, taskId } = await pendingMerge();
      mockGetPullRequestReviewDecision.mockResolvedValue("REVIEW_REQUIRED");
      mockResolveReviewerToken.mockResolvedValue("reviewer_tok");
      mockCreatePullRequestReview.mockRejectedValueOnce(new Error("HTTP 422"));

      expect(await mergeErrorAfterTick(app, taskId)).toContain(
        "Waiting on a required approving review",
      );
    });
  });
});

describe("#2750 — merges that need a human", () => {
  // A merge only a human can unblock is flagged with `tasks.needsHumanReason`
  // (`blocked-threads` here), and the flag goes away with its cause.
  beforeEach(() => {
    mockResolveMullionReviewLogins.mockResolvedValue(new Set(["mullion-bot"]));
    // The check-run lookup does not answer (as an unmocked call to GitHub does here).
    reconcilerMocks.mockFetchCheckRunsForHead.mockRejectedValue(new Error("HTTP 401"));
  });

  /** An auto-approve project's done task with a pending merge, blocked on `list`; one tick later. */
  async function blockedOn(
    list: unknown[],
    {
      truncated = false,
      ...overrides
    }: Parameters<typeof setTask>[2] & { truncated?: boolean } = {},
  ) {
    const app = await openApp();
    const { taskId, projectId } = await createDoneTaskWithPendingMerge(app);
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { autoApprove: true },
    });
    await setTask(app, taskId, {
      branchName: "mullion/task-x",
      agentCommand: "claude",
      ...overrides,
    });
    threads(list, truncated, "mullion-bot");
    await reconcileTasks(app);
    return getTask(app, taskId);
  }

  const foreignThread = (isResolved = false) =>
    thread("codeql", "github-advanced-security", "x", isResolved);

  it.each([
    [
      "flags blocked-threads when a thread Mullion did not open blocks the merge",
      foreignThread(),
      "blocked-threads",
    ],
    [
      "does not flag blocked-threads for Mullion's own unresolved thread",
      thread("own", "mullion-bot", "x"),
      null,
    ],
  ])("%s", async (_title, blocking, reason) => {
    const row = await blockedOn([blocking]);

    expect(row.mergeError).toBe("Blocked on 1 unresolved review conversation");
    expect(row.needsHumanReason).toBe(reason);
  });

  it("records the open thread detail for a code-scanning bot thread and a human thread", async () => {
    const row = await blockedOn([
      {
        id: "codeql",
        isResolved: false,
        comments: [
          {
            author: "github-advanced-security",
            createdAt: "2026-08-20T10:00:00Z",
            path: "src/services/fs-dirs.ts",
            line: 52,
            body: "## Uncontrolled data used in path expression\n\nmore\n[Show more details](https://github.com/o/r/security/code-scanning/520)",
            url: "https://github.com/o/r/pull/1#discussion_r1",
          },
        ],
      },
      {
        id: "human",
        isResolved: false,
        comments: [
          {
            author: "alice",
            createdAt: "2026-08-20T10:00:00Z",
            path: "b.ts",
            line: null,
            body: "Please rename this",
          },
        ],
      },
      thread("own", "mullion-bot", "x"),
    ]);

    expect(row.needsHumanReason).toBe("blocked-threads");
    const detail = JSON.parse(row.mergeBlockedThreads!);
    expect(detail.total).toBe(2);
    expect(detail.threads[0]).toEqual({
      author: "github-advanced-security",
      location: "src/services/fs-dirs.ts:52",
      excerpt: "Uncontrolled data used in path expression",
      url: "https://github.com/o/r/pull/1#discussion_r1",
      alert: { number: 520, url: "https://github.com/o/r/security/code-scanning/520" },
    });
    expect(detail.threads[1]).toMatchObject({
      author: "alice",
      location: "b.ts",
      excerpt: "Please rename this",
      alert: null,
    });
  });

  it("records no detail (generic message) when the threads were truncated", async () => {
    const row = await blockedOn([foreignThread()], { truncated: true });

    expect(row.mergeBlockedThreads).toBeNull();
    expect(row.needsHumanReason).toBeNull();
  });

  it("keeps a review-loop reason that is already parked on the task", async () => {
    const row = await blockedOn([foreignThread()], {
      needsHumanReason: "cap",
      autoReturnCapAnnouncedAt: new Date(),
    });

    expect(row.needsHumanReason).toBe("cap");
  });

  it("clears blocked-threads once the threads are resolved", async () => {
    const row = await blockedOn([foreignThread(true)], {
      mergeError: "Blocked on 1 unresolved review conversation",
      needsHumanReason: "blocked-threads",
    });

    expect(row.mergeError).not.toMatch(/unresolved review conversation/);
    expect(row.needsHumanReason).toBeNull();
  });
});

describe("reconcileTasks — logging a hold nothing explains (#4270)", () => {
  const unexplained = "task reconcile: the PR is 'blocked' with no known cause";

  async function blockedWithWarnSpy() {
    const { app, taskId } = await pendingMerge();
    mockResolveGitHubToken.mockImplementation(async (...args: unknown[]) => {
      // The same sweep also resolves tokens without the callback.
      if (typeof args[3] === "function") args[3]("app");
      return "secret-token";
    });
    mockGetPullRequestReviewDecision.mockResolvedValue(null);
    threads([]);
    const warnSpy = vi.spyOn(app.log, "warn");
    const holds = () => warnSpy.mock.calls.filter((call) => (call as unknown[])[1] === unexplained);
    /** A sweep tick that does not wait out the merge backoff. */
    const tick = async () => {
      resetMergeBackoff(taskId);
      await reconcileTasks(app);
    };
    return { app, taskId, holds, tick };
  }

  it("logs what it read and with which credential, once per state", async () => {
    const { taskId, holds, tick } = await blockedWithWarnSpy();
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "test", conclusion: "success", status: "completed" },
    ]);

    await tick();
    await tick();

    expect(holds()).toHaveLength(1);
    expect(holds()[0]![0]).toEqual({
      taskId,
      prNumber: 9,
      headSha: "sha-head",
      mergeableState: "blocked",
      mergeable: true,
      reviewDecision: "no-requirement",
      checkRunsAnswered: true,
      redChecks: [],
      pendingChecks: [],
      cancelledChecks: [],
      credentialSource: "app",
    });
    expect(JSON.stringify(holds())).not.toContain("secret-token");
  });

  it("logs again when what it read changes, naming red, pending and cancelled checks", async () => {
    const { holds, tick } = await blockedWithWarnSpy();
    mockFetchCheckRunsForHead.mockResolvedValue([]);
    await tick();
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "lint", conclusion: "failure", status: "completed" },
      { name: "e2e", conclusion: null, status: "in_progress" },
      { name: "build", conclusion: "cancelled", status: "completed" },
    ]);
    await tick();

    expect(holds()).toHaveLength(2);
    expect(holds()[1]![0]).toMatchObject({
      redChecks: ["lint"],
      pendingChecks: ["e2e"],
      cancelledChecks: ["build"],
    });
  });

  it("tells a failed decision read and check lookup from empty answers", async () => {
    const { holds, tick } = await blockedWithWarnSpy();
    mockGetPullRequestReviewDecision.mockRejectedValue(new Error("GraphQL error"));
    mockFetchCheckRunsForHead.mockRejectedValue(new Error("HTTP 403"));

    await tick();

    expect(holds()[0]![0]).toMatchObject({
      reviewDecision: "read-failed",
      checkRunsAnswered: false,
    });
  });

  it("does not log a hold that a review requirement explains", async () => {
    const { holds, tick } = await blockedWithWarnSpy();
    mockGetPullRequestReviewDecision.mockResolvedValue("CHANGES_REQUESTED");

    await tick();

    expect(holds()).toHaveLength(0);
  });
});

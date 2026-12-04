import { describe, it, expect, vi, afterEach } from "vitest";
import type * as HostGit from "../../src/services/host-git.js";
import type * as GithubIntegration from "../../src/services/github-integration.js";
import type * as GithubWrite from "../../src/services/github-write.js";
import type * as GitStatus from "../../src/services/git-status.js";
import type * as GitRefs from "../../src/services/git-refs.js";
import type * as HermesReview from "../../src/services/hermes-review.js";
import type * as RemoteHostClient from "../../src/services/remote-host-client.js";

// Only the network/host edges are mocked; the route's own session -> project
// -> repo -> PR resolution and error mapping run for real.
const mocks = vi.hoisted(() => ({
  resolveRepoRefResult: vi.fn(),
  resolveGitHubToken: vi.fn(),
  resolveMarkerTokens: vi.fn(),
  findPullRequestByHead: vi.fn(),
  getPullRequestByNumber: vi.fn(),
  getGitStatus: vi.fn(),
  resolveRepoRoot: vi.fn(),
  listWorktrees: vi.fn(),
  requestHermesReview: vi.fn(),
  requestRelay: vi.fn(),
  getRelayStatus: vi.fn(),
  getRunForTarget: vi.fn(),
  assertReviewerConfigured: vi.fn(),
  getHermesReviewStatus: vi.fn(),
  getReviewRunForPr: vi.fn(),
  stopHermesReview: vi.fn(),
  listPullRequestReviews: vi.fn(),
  listIssueComments: vi.fn(),
  getIssueState: vi.fn(),
  completeReviewMarkerCheckRun: vi.fn(),
  getCommitInfo: vi.fn(),
  listReviewMarkers: vi.fn(),
  getRemoteHostClient: vi.fn(),
}));

vi.mock("../../src/services/host-git.js", async (orig) => ({
  ...(await orig<typeof HostGit>()),
  resolveRepoRefResult: mocks.resolveRepoRefResult,
}));
vi.mock("../../src/services/github-integration.js", async (orig) => ({
  ...(await orig<typeof GithubIntegration>()),
  resolveGitHubToken: mocks.resolveGitHubToken,
  resolveMarkerTokens: mocks.resolveMarkerTokens,
}));
vi.mock("../../src/services/github-write.js", async (orig) => ({
  ...(await orig<typeof GithubWrite>()),
  findPullRequestByHead: mocks.findPullRequestByHead,
  getPullRequestByNumber: mocks.getPullRequestByNumber,
  listPullRequestReviews: mocks.listPullRequestReviews,
  listIssueComments: mocks.listIssueComments,
  getIssueState: mocks.getIssueState,
  completeReviewMarkerCheckRun: mocks.completeReviewMarkerCheckRun,
  getCommitInfo: mocks.getCommitInfo,
  listReviewMarkers: mocks.listReviewMarkers,
}));
vi.mock("../../src/services/git-status.js", async (orig) => ({
  ...(await orig<typeof GitStatus>()),
  getGitStatus: mocks.getGitStatus,
}));
vi.mock("../../src/services/git-refs.js", async (orig) => ({
  ...(await orig<typeof GitRefs>()),
  listWorktrees: mocks.listWorktrees,
  resolveRepoRoot: mocks.resolveRepoRoot,
}));
vi.mock("../../src/services/hermes-review.js", async (orig) => ({
  ...(await orig<typeof HermesReview>()),
  requestHermesReview: mocks.requestHermesReview,
  requestRelay: mocks.requestRelay,
  getRelayStatus: mocks.getRelayStatus,
  getRunForTarget: mocks.getRunForTarget,
  assertReviewerConfigured: mocks.assertReviewerConfigured,
  getHermesReviewStatus: mocks.getHermesReviewStatus,
  getReviewRunForPr: mocks.getReviewRunForPr,
  stopHermesReview: mocks.stopHermesReview,
}));
vi.mock("../../src/services/remote-host-client.js", async (orig) => ({
  ...(await orig<typeof RemoteHostClient>()),
  getRemoteHostClient: mocks.getRemoteHostClient,
}));

import { applySettingsPatch } from "../../src/services/settings.js";
import { GitHubApiError } from "../../src/services/github-fetch.js";
import { reviewReader } from "../../src/routes/review-relay.js";
import {
  ReviewAlreadyLandedError,
  ReviewCooldownError,
  ReviewInFlightError,
} from "../../src/services/hermes-review.js";
import { app, sessionId, useReviewRelayApp } from "../helpers/review-relay-routes.js";

describe("review-request routes", () => {
  useReviewRelayApp("review-relay-range", mocks);

  // The route is rate-limited per client IP (10/min); a distinct address per
  // request keeps this file's request volume from tripping it unrelatedly —
  // the limit itself is exercised in review-relay.test.ts.
  let nextAddr = 1;
  const post = (
    id: number | string,
    payload?: Record<string, unknown>,
    remoteAddress = `10.1.0.${nextAddr++}`,
  ) =>
    app.inject({
      method: "POST",
      url: `/api/sessions/${id}/review-request`,
      payload,
      remoteAddress,
    });

  describe("the review range (issue #1749)", () => {
    // The base is a resolver the relay calls when it dispatches, so the test
    // calls it the same way.
    const resolvedBase = async () => {
      const call = mocks.requestHermesReview.mock.calls[0];
      const resolveBase = (call?.[1] as { resolveBase?: () => Promise<string> }).resolveBase;
      return resolveBase ? resolveBase() : undefined;
    };

    it("bases the range on the last bot review that landed", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "APPROVED",
          commitId: "sha40",
          submittedAt: new Date().toISOString(),
        },
      ]);
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(200);
      expect(await resolvedBase()).toBe("sha40");
    });

    it("takes the base from the last review that actually landed, by a bot", async () => {
      // The rule the shared workflow uses too: both put it in the idempotency
      // key, so a difference here means the two entry points stop
      // deduplicating against each other. A PENDING (draft) review never
      // landed, and a human's review is not a bot's.
      mocks.listPullRequestReviews.mockResolvedValue([
        {
          author: "s3ntin3l8",
          authorIsBot: false,
          state: "APPROVED",
          commitId: "sha-human",
          submittedAt: new Date().toISOString(),
        },
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "PENDING",
          commitId: "sha-draft",
          submittedAt: null,
        },
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "APPROVED",
          commitId: "sha40",
          submittedAt: new Date().toISOString(),
        },
      ]);
      await post(sessionId, {});
      expect(await resolvedBase()).toBe("sha40");
    });

    it("does not take the base from another bot's review", async () => {
      // Only the reviewer's OWN landed reviews set the base. Another bot's
      // review (claude[bot], Copilot, a Task Master reviewer) on the head
      // must neither make this request a no-op nor become the base of the
      // next round — that round would then skip everything the reviewer
      // itself has not looked at. The shared workflow applies the same rule,
      // and the two must agree or their idempotency keys diverge.
      mocks.listPullRequestReviews.mockResolvedValue([
        {
          author: "claude[bot]",
          authorIsBot: true,
          state: "APPROVED",
          commitId: "sha-claude",
          submittedAt: new Date().toISOString(),
        },
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "APPROVED",
          commitId: "sha40",
          submittedAt: new Date().toISOString(),
        },
      ]);
      await post(sessionId, {});
      expect(await resolvedBase()).toBe("sha40");
    });

    it("does not treat a dismissed (retracted) review as the base", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "DISMISSED",
          commitId: "sha40",
          submittedAt: new Date().toISOString(),
        },
      ]);
      await post(sessionId, {});
      expect(await resolvedBase()).toBe("");
    });

    it("still dispatches when the PR's reviews cannot be read", async () => {
      // The base is the previous round's commit; not being able to read it
      // only means the round reviews the whole diff (what the first round
      // does anyway) — it must not fail the request.
      mocks.listPullRequestReviews.mockRejectedValue(new GitHubApiError("boom", 500));
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(200);
      expect(await resolvedBase()).toBe("");
    });

    it("does not walk the PR's reviews when the relay refuses the request", async () => {
      mocks.requestHermesReview.mockRejectedValue(new ReviewCooldownError(60, "sha42"));
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(409);
      expect(mocks.listPullRequestReviews).not.toHaveBeenCalled();
    });

    it("409s when the commit has already been reviewed", async () => {
      mocks.requestHermesReview.mockRejectedValue(new ReviewAlreadyLandedError("sha42"));
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain("already landed");
    });

    it("409s when a review of the PR is already in flight, naming its run", async () => {
      mocks.requestHermesReview.mockRejectedValue(new ReviewInFlightError("run_live", "sha42"));
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain("run_live");
      expect(res.headers["retry-after"]).toBe("60");
    });
  });

  describe("a PR the review bot already approved is not re-reviewed", () => {
    // The settings live in a DB shared by the tests of this file: put them back.
    afterEach(() => {
      applySettingsPatch(app, {
        reviewRelay: { reviewerBotLogin: "s3ntin3l8-hermes[bot]", reReviewAfterApproval: "refuse" },
      });
    });

    const bot = "s3ntin3l8-hermes[bot]";
    const review = (state: string, over: Record<string, unknown> = {}) => ({
      author: bot,
      authorIsBot: true,
      state,
      commitId: "sha4242",
      submittedAt: "2026-01-02T00:00:00Z",
      ...over,
    });
    // The relay runs the hook after its own cheap refusals; run it the same way.
    const runHook = () =>
      mocks.requestHermesReview.mockImplementation(
        async (_app: unknown, t: { beforeDispatch?: () => Promise<void> }) => {
          await t.beforeDispatch?.();
          return { runId: "run_1", status: "queued", replayed: false };
        },
      );

    it("refuses with a 409 that says to apply the suggestions and how to force", async () => {
      runHook();
      mocks.listPullRequestReviews.mockResolvedValue([review("APPROVED")]);
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain("already approved");
      expect(res.json().message).toContain("force");
    });

    it("goes through with force", async () => {
      runHook();
      mocks.listPullRequestReviews.mockResolvedValue([review("APPROVED")]);
      const res = await post(sessionId, { force: true });
      expect(res.statusCode).toBe(200);
      const target = mocks.requestHermesReview.mock.calls.at(-1)?.[1] as {
        beforeDispatch?: unknown;
      };
      expect(target.beforeDispatch).toBeUndefined();
    });

    it("goes through when the setting is allow", async () => {
      applySettingsPatch(app, { reviewRelay: { reReviewAfterApproval: "allow" } });
      runHook();
      mocks.listPullRequestReviews.mockResolvedValue([review("APPROVED")]);
      expect((await post(sessionId, {})).statusCode).toBe(200);
    });

    it("goes through when there is no approval yet", async () => {
      runHook();
      mocks.listPullRequestReviews.mockResolvedValue([]);
      expect((await post(sessionId, {})).statusCode).toBe(200);
    });

    it("goes through when the bot's newest decisive review requested changes", async () => {
      runHook();
      mocks.listPullRequestReviews.mockResolvedValue([
        review("APPROVED"),
        review("CHANGES_REQUESTED"),
      ]);
      expect((await post(sessionId, {})).statusCode).toBe(200);
    });

    it("keeps refusing when only a comment, or a dismissal, followed the approval", async () => {
      runHook();
      mocks.listPullRequestReviews.mockResolvedValue([
        review("APPROVED"),
        review("COMMENTED"),
        review("DISMISSED"),
      ]);
      expect((await post(sessionId, {})).statusCode).toBe(409);
    });

    it("goes through when the approval was dismissed", async () => {
      runHook();
      // A dismissed review is retracted: it is neither an approval nor a block.
      mocks.listPullRequestReviews.mockResolvedValue([review("DISMISSED")]);
      expect((await post(sessionId, {})).statusCode).toBe(200);
    });

    it("ignores an approval by a human or by another bot", async () => {
      runHook();
      mocks.listPullRequestReviews.mockResolvedValue([
        review("APPROVED", { author: "a-human", authorIsBot: false }),
        review("APPROVED", { author: "claude[bot]" }),
      ]);
      expect((await post(sessionId, {})).statusCode).toBe(200);
    });

    it("lets the request through when no reviewer login is configured (unknown identity, no verdict)", async () => {
      applySettingsPatch(app, { reviewRelay: { reviewerBotLogin: "" } });
      runHook();
      // Any bot's approval would otherwise refuse the request in the review bot's name.
      mocks.listPullRequestReviews.mockResolvedValue([
        review("APPROVED", { author: "other[bot]" }),
      ]);
      expect((await post(sessionId, {})).statusCode).toBe(200);
    });

    it("lets the request through when the reviews cannot be read", async () => {
      runHook();
      mocks.listPullRequestReviews.mockRejectedValue(new Error("github down"));
      expect((await post(sessionId, {})).statusCode).toBe(200);
    });

    it("does not read the reviews for a request the relay refuses first", async () => {
      // The hook is only run by the relay, after its own refusals.
      mocks.requestHermesReview.mockRejectedValue(new ReviewCooldownError(60, "sha42"));
      expect((await post(sessionId, {})).statusCode).toBe(409);
      expect(mocks.listPullRequestReviews).not.toHaveBeenCalled();
    });

    it("rejects a non-boolean force", async () => {
      expect((await post(sessionId, { force: "yes" })).statusCode).toBe(400);
    });
  });

  describe("the reviewed commit comes from the ledger (s3ntin3l8/.github#129)", () => {
    // GitHub re-points an approval's commit_id at the PR's current head when
    // the branch tip is rewritten ("Update branch", a force-push). The check
    // run the review left on the commit it reviewed does not move.
    const resolvedBase = async () => {
      const call = mocks.requestHermesReview.mock.calls[0];
      const resolveBase = (call?.[1] as { resolveBase?: () => Promise<string> }).resolveBase;
      return resolveBase ? resolveBase() : undefined;
    };
    const hermesApproval = (over: Record<string, unknown> = {}) => ({
      author: "s3ntin3l8-hermes[bot]",
      authorIsBot: true,
      state: "APPROVED",
      commitId: "sha42", // re-pointed: this is the PR's CURRENT head
      submittedAt: "2026-01-02T00:00:00Z",
      ...over,
    });

    it("takes the base from the ledger marker, not from a re-pointed commit_id", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([hermesApproval()]);
      mocks.listReviewMarkers.mockResolvedValue([
        {
          oid: "sha-reviewed",
          id: 10,
          startedAt: "2026-01-01T23:30:00Z",
          completedAt: "2026-01-09T00:00:00Z",
        },
      ]);
      // The head was committed AFTER the review was submitted.
      mocks.getCommitInfo.mockImplementation(
        async (_t: string, _o: string, _r: string, sha: string) => ({
          treeSha: `tree-${sha}`,
          committedAt: sha === "sha42" ? "2026-01-03T00:00:00Z" : "2026-01-01T00:00:00Z",
        }),
      );
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(200);
      expect(await resolvedBase()).toBe("sha-reviewed");
      // The App's checks-only token cannot read a private repo's commits: it
      // is for the markers, and nothing else.
      expect(mocks.getCommitInfo).toHaveBeenCalled();
      expect(mocks.getCommitInfo.mock.calls.every((c) => c[0] !== "ghs_checks")).toBe(true);
    });

    it("does not trust a commit_id that is newer than its review when no marker pairs", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([hermesApproval()]);
      mocks.getCommitInfo.mockResolvedValue({
        treeSha: "t",
        committedAt: "2026-01-03T00:00:00Z",
      });
      await post(sessionId, {});
      // Nothing is known about what was covered: the whole diff.
      expect(await resolvedBase()).toBe("");
    });

    it("does not trust a commit_id it cannot read", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([hermesApproval({ commitId: "gone" })]);
      mocks.getCommitInfo.mockRejectedValue(new GitHubApiError("gone", 404));
      await post(sessionId, {});
      expect(await resolvedBase()).toBe("");
    });

    it("ignores a marker no review was submitted after (the run posted nothing)", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([hermesApproval({ commitId: "sha40" })]);
      mocks.listReviewMarkers.mockResolvedValue([
        {
          oid: "sha-silent",
          id: 20,
          startedAt: "2026-01-05T00:00:00Z",
          completedAt: "2026-01-09T00:00:00Z",
        },
      ]);
      await post(sessionId, {});
      expect(await resolvedBase()).toBe("sha40");
    });

    it("prefers the newest paired marker", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([hermesApproval()]);
      mocks.listReviewMarkers.mockResolvedValue([
        {
          oid: "sha-newer",
          id: 30,
          startedAt: "2026-01-01T23:40:00Z",
          completedAt: "2026-01-09T00:00:00Z",
        },
        {
          oid: "sha-older",
          id: 10,
          startedAt: "2026-01-01T23:30:00Z",
          completedAt: "2026-01-09T00:00:00Z",
        },
      ]);
      await post(sessionId, {});
      expect(await resolvedBase()).toBe("sha-newer");
    });

    it("falls back to the commit_id when the ledger cannot be read", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([hermesApproval({ commitId: "sha40" })]);
      mocks.listReviewMarkers.mockRejectedValue(new GitHubApiError("no checks scope", 403));
      await post(sessionId, {});
      expect(await resolvedBase()).toBe("sha40");
    });

    it("reads the ledger with the check-run read token", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([hermesApproval({ commitId: "sha40" })]);
      await post(sessionId, {});
      await resolvedBase();
      // Two tokens: the PR's commits are read with the PR token, the check runs
      // with the check-run read token (the App's checks-only one).
      expect(mocks.listReviewMarkers).toHaveBeenCalledWith(
        expect.not.stringMatching(/^ghs_checks$/),
        "ghs_checks",
        "acme",
        "widgets",
        expect.any(Number),
        "Hermes review",
        expect.any(Function), // onError: a failed commit read is logged, not swallowed
      );
    });

    it("does not warn that a re-pointed approval 'already landed on this commit'", async () => {
      // The approval reports the head's SHA, but the head was committed after
      // the review: it never saw this commit.
      mocks.listPullRequestReviews.mockResolvedValue([hermesApproval()]);
      mocks.getCommitInfo.mockResolvedValue({
        treeSha: "t",
        committedAt: "2026-01-03T00:00:00Z",
      });
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(200);
      expect(res.json().warning).toBeUndefined();
    });
  });

  describe("reviewReader().sameContent / committedAt (s3ntin3l8/.github#129)", () => {
    const reader = () =>
      reviewReader("pr-token", "acme", "widgets", 1, "hermes[bot]", {
        token: "ghs_checks",
        name: "Hermes review",
      });

    it("treats the same commit as the same content without asking GitHub", async () => {
      expect(await reader().sameContent("a", "a")).toBe(true);
      expect(mocks.getCommitInfo).not.toHaveBeenCalled();
    });

    it("compares trees, reading commits with the PR token and not the checks token", async () => {
      mocks.getCommitInfo.mockImplementation(
        async (_t: string, _o: string, _r: string, sha: string) => ({
          treeSha: sha === "rebased" ? "tree-a" : `tree-${sha}`,
          committedAt: "2000-01-01T00:00:00Z",
        }),
      );
      const r = reader();
      // A rebase that changed nothing: a new SHA with the reviewed commit's tree.
      expect(await r.sameContent("a", "rebased")).toBe(true);
      // An "Update branch" merge: new content, new tree.
      expect(await r.sameContent("a", "merged")).toBe(false);
      expect(mocks.getCommitInfo.mock.calls.every((c) => c[0] === "pr-token")).toBe(true);
    });

    it("is not 'the same' when a tree is unreadable or empty", async () => {
      mocks.getCommitInfo.mockRejectedValue(new GitHubApiError("nope", 404));
      expect(await reader().sameContent("x", "y")).toBe(false);
      mocks.getCommitInfo.mockResolvedValue({ treeSha: "", committedAt: "" });
      expect(await reader().sameContent("x", "y")).toBe(false);
    });

    it("reads each commit once per request", async () => {
      mocks.getCommitInfo.mockResolvedValue({ treeSha: "t", committedAt: "2000-01-01T00:00:00Z" });
      const r = reader();
      await r.sameContent("x", "y");
      await r.committedAt("x");
      await r.committedAt("y");
      expect(mocks.getCommitInfo).toHaveBeenCalledTimes(2);
    });

    it("reports an unreadable commit's date as unknown", async () => {
      mocks.getCommitInfo.mockRejectedValue(new GitHubApiError("nope", 404));
      expect(await reader().committedAt("x")).toBe("");
    });
  });

  describe("the ledger and reviewer settings decide the base (s3ntin3l8/.github#133)", () => {
    // The settings live in a DB shared by the tests of this file: put them back.
    afterEach(() => {
      applySettingsPatch(app, {
        reviewRelay: { reviewerBotLogin: "s3ntin3l8-hermes[bot]", ledgerName: "Hermes review" },
      });
    });

    const resolvedBase = async () => {
      const call = mocks.requestHermesReview.mock.calls[0];
      const resolveBase = (call?.[1] as { resolveBase?: () => Promise<string> }).resolveBase;
      return resolveBase ? resolveBase() : undefined;
    };
    const approval = (over: Record<string, unknown> = {}) => ({
      author: "s3ntin3l8-hermes[bot]",
      authorIsBot: true,
      state: "APPROVED",
      commitId: "sha40",
      submittedAt: "2026-01-02T00:00:00Z",
      ...over,
    });

    it("reads the ledger under the configured name", async () => {
      applySettingsPatch(app, { reviewRelay: { ledgerName: "Custom ledger" } });
      mocks.listPullRequestReviews.mockResolvedValue([approval()]);
      await post(sessionId, {});
      await resolvedBase();
      expect(mocks.listReviewMarkers).toHaveBeenCalledWith(
        expect.any(String),
        "ghs_checks",
        "acme",
        "widgets",
        expect.any(Number),
        "Custom ledger",
        expect.any(Function),
      );
    });

    it("reads no ledger at all when it is off (an empty name), using the commit_id rule", async () => {
      applySettingsPatch(app, { reviewRelay: { ledgerName: "" } });
      mocks.listPullRequestReviews.mockResolvedValue([approval()]);
      await post(sessionId, {});
      expect(await resolvedBase()).toBe("sha40");
      expect(mocks.listReviewMarkers).not.toHaveBeenCalled();
    });

    it("reviews the whole diff, and says why, when no reviewer login is configured", async () => {
      // The workflow only ever accepts <mention-trigger>[bot], never "any bot": the relay
      // cannot derive the same base, so it must not guess one.
      applySettingsPatch(app, { reviewRelay: { reviewerBotLogin: "" } });
      mocks.listPullRequestReviews.mockResolvedValue([approval()]);
      await post(sessionId, {});
      expect(await resolvedBase()).toBe("");
    });
  });

  describe("duplicate-review warning (#1705)", () => {
    it("warns, but still dispatches, when a bot review already landed for the commit", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "APPROVED",
          commitId: "sha42",
          submittedAt: new Date().toISOString(),
        },
      ]);
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe("dispatched");
      expect(mocks.requestHermesReview).toHaveBeenCalled();
      expect(res.json().warning).toContain("hermes[bot]");
      expect(res.json().warning).toContain("APPROVED");
      // No promise about a second review: on a replay no new run is
      // dispatched, so there is none to promise.
      expect(res.json().warning).not.toContain("second");
    });

    it("says nothing when the commit has no bot review", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "APPROVED",
          commitId: "some-other-sha",
          submittedAt: new Date().toISOString(),
        },
        {
          author: "alice",
          authorIsBot: false,
          state: "COMMENTED",
          commitId: "sha42",
          submittedAt: new Date().toISOString(),
        },
      ]);
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(200);
      expect(res.json().warning).toBeUndefined();
    });

    it("says nothing about a dismissed (retracted) review", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "DISMISSED",
          commitId: "sha42",
          submittedAt: new Date().toISOString(),
        },
      ]);
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(200);
      expect(res.json().warning).toBeUndefined();
    });

    it("dispatches without a warning when the GitHub lookup fails", async () => {
      mocks.listPullRequestReviews.mockRejectedValue(new GitHubApiError("boom", 500));
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(200);
      expect(res.json().warning).toBeUndefined();
      expect(mocks.requestHermesReview).toHaveBeenCalled();
    });

    it("does not walk the PR's reviews for a request the relay refuses", async () => {
      // The cooldown refuses inside requestHermesReview — the duplicate check
      // runs after the dispatch is admitted, so it must not run at all.
      mocks.requestHermesReview.mockRejectedValue(new ReviewCooldownError(240));
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(409);
      expect(mocks.listPullRequestReviews).not.toHaveBeenCalled();
    });
  });
});

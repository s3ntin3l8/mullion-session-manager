import { describe, it, expect, vi, beforeEach } from "vitest";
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
import {
  HermesNotConfiguredError,
  HermesUnavailableError,
} from "../../src/services/hermes-review.js";
import { app, sessionId, useReviewRelayApp } from "../helpers/review-relay-routes.js";

describe("review-request routes", () => {
  useReviewRelayApp("review-relay-status", mocks);

  // The route is rate-limited per client IP (10/min); a distinct address per
  // request keeps this file's request volume from tripping it unrelatedly —
  // the limit itself is exercised in review-relay.test.ts.
  let nextAddr = 1;

  describe("GET status", () => {
    const get = (id: number | string, query = "") =>
      app.inject({
        method: "GET",
        url: `/api/sessions/${id}/review-request${query}`,
        remoteAddress: `10.3.0.${nextAddr++}`,
      });

    beforeEach(() => {
      mocks.getHermesReviewStatus.mockResolvedValue({
        provider: "hermes",
        runId: "run_1",
        status: "completed",
      });
      mocks.getReviewRunForPr.mockReturnValue({
        runId: "run_1",
        dispatchedAt: 1_000_000,
        headSha: "ccccccc3",
      });
      mocks.listPullRequestReviews.mockResolvedValue([]);
    });

    it("closes the in-flight marker once the review it names has finished", async () => {
      // The marker says "a review of this pull request is in flight". Once
      // the run is terminal it must be closed, or the next request would
      // mistake a finished review for a live one. The shared workflow closes
      // its own marker the same way.
      mocks.getReviewRunForPr.mockReturnValue({
        runId: "run_1",
        dispatchedAt: 1_000_000,
        headSha: "ccccccc3",
        markerCheckRunId: 4242,
      });
      const res = await get(sessionId, "");
      expect(res.statusCode).toBe(200);
      expect(mocks.completeReviewMarkerCheckRun).toHaveBeenCalledWith(
        "ghs_checks",
        "acme",
        "widgets",
        4242,
        "success",
      );
    });

    it("does not try to close the marker with a token that cannot write one (#1790)", async () => {
      mocks.resolveMarkerTokens.mockResolvedValue({
        markerToken: null,
        markerUnavailable: "not-installed",
        markerReadToken: "pat",
      });
      mocks.getReviewRunForPr.mockReturnValue({
        runId: "run_1",
        dispatchedAt: 1_000_000,
        headSha: "ccccccc3",
        markerCheckRunId: 4242,
      });
      const res = await get(sessionId, "");
      expect(res.statusCode).toBe(200);
      expect(mocks.completeReviewMarkerCheckRun).not.toHaveBeenCalled();
    });

    it("returns the run status for the branch's PR plus the landed review", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([
        {
          author: "old-bot[bot]",
          authorIsBot: true,
          state: "APPROVED",
          commitId: "aaaaaaa1",
          submittedAt: new Date(100_000).toISOString(), // before dispatch
        },
        {
          author: "alice",
          authorIsBot: false,
          state: "COMMENTED",
          commitId: "bbbbbbb2",
          submittedAt: new Date(1_000_500).toISOString(), // human, ignored
        },
        {
          author: "ci[bot]",
          authorIsBot: true,
          state: "COMMENTED",
          commitId: "ddddddd4", // another commit, ignored
          submittedAt: new Date(1_000_950).toISOString(),
        },
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "APPROVED",
          commitId: "ccccccc3",
          submittedAt: new Date(1_000_900).toISOString(),
        },
      ]);
      const res = await get(sessionId);
      expect(res.statusCode).toBe(200);
      expect(mocks.getHermesReviewStatus).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ owner: "acme", repo: "widgets", prNumber: 42 }),
      );
      expect(res.json()).toMatchObject({
        runId: "run_1",
        status: "completed",
        github: {
          checked: true,
          review: { author: "s3ntin3l8-hermes[bot]", state: "APPROVED", commitId: "ccccccc3" },
        },
      });
    });

    describe("whose review counts as landed (#1756)", () => {
      const otherBotOnHead = {
        author: "claude[bot]",
        authorIsBot: true,
        state: "APPROVED",
        commitId: "ccccccc3",
        submittedAt: new Date(1_000_900).toISOString(),
      };

      it("ignores another bot's review on the same head", async () => {
        mocks.listPullRequestReviews.mockResolvedValue([otherBotOnHead]);
        const res = await get(sessionId);
        expect(res.json().github).toEqual({ checked: true, review: null });
      });

      it("matches the reviewer's login case-insensitively", async () => {
        applySettingsPatch(app, { reviewRelay: { reviewerBotLogin: "S3ntin3l8-Hermes[bot]" } });
        try {
          mocks.listPullRequestReviews.mockResolvedValue([
            { ...otherBotOnHead, author: "s3ntin3l8-hermes[bot]" },
          ]);
          const res = await get(sessionId);
          expect(res.json().github).toMatchObject({
            checked: true,
            review: { author: "s3ntin3l8-hermes[bot]" },
          });
        } finally {
          applySettingsPatch(app, { reviewRelay: { reviewerBotLogin: "s3ntin3l8-hermes[bot]" } });
        }
      });

      it("logs the other bot whose review was ignored", async () => {
        const warn = vi.spyOn(app.log, "warn");
        try {
          mocks.listPullRequestReviews.mockResolvedValue([otherBotOnHead]);
          await get(sessionId);
          expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ authors: ["claude[bot]"] }),
            expect.stringContaining("ignoring review"),
          );
        } finally {
          warn.mockRestore();
        }
      });

      it("counts any bot when reviewerBotLogin is empty", async () => {
        applySettingsPatch(app, { reviewRelay: { reviewerBotLogin: "" } });
        try {
          mocks.listPullRequestReviews.mockResolvedValue([otherBotOnHead]);
          const res = await get(sessionId);
          expect(res.json().github).toMatchObject({
            checked: true,
            review: { author: "claude[bot]" },
          });
        } finally {
          applySettingsPatch(app, { reviewRelay: { reviewerBotLogin: "s3ntin3l8-hermes[bot]" } });
        }
      });
    });

    it("reports a dismissed (retracted) review as not landed", async () => {
      // The same "landed" definition the duplicate-review warning uses: a
      // retracted review did not land, so `review status` must not say it
      // posted.
      mocks.listPullRequestReviews.mockResolvedValue([
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "DISMISSED",
          commitId: "ccccccc3",
          submittedAt: new Date(1_000_900).toISOString(),
        },
      ]);
      const res = await get(sessionId);
      expect(res.json().github).toEqual({ checked: true, review: null });
    });

    it("reports that nothing landed when no bot review follows the dispatch", async () => {
      const res = await get(sessionId, "?prNumber=99");
      expect(mocks.getHermesReviewStatus).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ prNumber: 99 }),
      );
      expect(res.json().github).toEqual({ checked: true, review: null });
    });

    it("carries the review's own text and link (#1704)", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "CHANGES_REQUESTED",
          commitId: "ccccccc3",
          submittedAt: new Date(1_000_900).toISOString(),
          body: "## Review\n\n**Verdict:** REQUEST_CHANGES",
          htmlUrl: "https://github.com/acme/widgets/pull/42#pullrequestreview-1",
        },
      ]);
      const res = await get(sessionId);
      expect(res.json().github.review).toEqual({
        author: "s3ntin3l8-hermes[bot]",
        state: "CHANGES_REQUESTED",
        commitId: "ccccccc3",
        submittedAt: new Date(1_000_900).toISOString(),
        body: "## Review\n\n**Verdict:** REQUEST_CHANGES",
        htmlUrl: "https://github.com/acme/widgets/pull/42#pullrequestreview-1",
      });
    });

    it("marks a truncated review body (#1704)", async () => {
      mocks.listPullRequestReviews.mockResolvedValue([
        {
          author: "s3ntin3l8-hermes[bot]",
          authorIsBot: true,
          state: "COMMENTED",
          commitId: "ccccccc3",
          submittedAt: new Date(1_000_900).toISOString(),
          body: "cut short",
          bodyTruncated: true,
        },
      ]);
      const res = await get(sessionId);
      expect(res.json().github.review.bodyTruncated).toBe(true);
    });

    it("skips the GitHub check when no run is tracked here", async () => {
      mocks.getReviewRunForPr.mockReturnValue(null);
      const res = await get(sessionId);
      expect(res.json().github).toEqual({ checked: false });
      expect(mocks.listPullRequestReviews).not.toHaveBeenCalled();
    });

    it("keeps the Hermes status when the GitHub review lookup fails", async () => {
      mocks.listPullRequestReviews.mockRejectedValue(new GitHubApiError("boom", 500));
      const res = await get(sessionId);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: "completed", github: { checked: false } });
    });

    it("412s an unconfigured reviewer first, and maps service errors", async () => {
      mocks.getHermesReviewStatus.mockRejectedValue(new HermesUnavailableError("down"));
      expect((await get(sessionId)).statusCode).toBe(503);
      mocks.assertReviewerConfigured.mockImplementation(() => {
        throw new HermesNotConfiguredError("No reviewer is configured");
      });
      mocks.resolveRepoRefResult.mockClear();
      expect((await get(sessionId)).statusCode).toBe(412);
      expect(mocks.resolveRepoRefResult).not.toHaveBeenCalled();
    });

    it("404s an unknown session and 400s a malformed id or prNumber", async () => {
      expect((await get(999_999)).statusCode).toBe(404);
      expect((await get("abc")).statusCode).toBe(400);
      expect((await get(sessionId, "?prNumber=0")).statusCode).toBe(400);
    });
  });
});

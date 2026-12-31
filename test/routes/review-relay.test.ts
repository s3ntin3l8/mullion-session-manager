import { describe, it, expect, vi } from "vitest";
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

import { GitHubApiError } from "../../src/services/github-fetch.js";
import { projects, sessions, tasks } from "../../src/db/schema.js";
import { pruneLandedMemo } from "../../src/routes/review-relay.js";
import {
  HermesAuthError,
  HermesNotConfiguredError,
  HermesUnavailableError,
  ReviewConflictError,
  ReviewCooldownError,
  ReviewRunForbiddenError,
  ReviewRunNotFoundError,
} from "../../src/services/hermes-review.js";
import {
  app,
  remoteSessionId,
  sessionId,
  useReviewRelayApp,
} from "../helpers/review-relay-routes.js";

describe("review-request routes", () => {
  useReviewRelayApp("review-relay", mocks);

  // The route is rate-limited per client IP (10/min); a distinct address per
  // request keeps this file's request volume from tripping it unrelatedly —
  // the limit itself is exercised explicitly below.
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

  // The landed-review memo's own bookkeeping: it must not grow without
  // bound, and an entry past its TTL is worthless anyway.
  describe("the landed-review memo's cap", () => {
    it("drops the entries past their TTL first", () => {
      const memo = new Map<string, { at: number }>([
        ["old", { at: 0 }],
        ["fresh", { at: 9_000 }],
      ]);
      pruneLandedMemo(memo, 10_000, 1);
      expect(memo.has("old")).toBe(false);
      expect(memo.has("fresh")).toBe(true);
    });

    it("evicts the oldest entries when nothing has expired yet", () => {
      // A burst of fresh entries (the key is per (PR, runId), so a burst of
      // re-reviews is exactly that) is not caught by the age sweep — the map
      // would otherwise grow past its cap.
      const memo = new Map<string, { at: number }>([
        ["a", { at: 1 }],
        ["b", { at: 2 }],
        ["c", { at: 3 }],
      ]);
      pruneLandedMemo(memo, 3, 2);
      expect(memo.size).toBe(2);
      expect(memo.has("a")).toBe(false);
      expect(memo.has("b")).toBe(true);
      expect(memo.has("c")).toBe(true);
    });

    it("leaves a memo within its cap alone", () => {
      const memo = new Map<string, { at: number }>([["a", { at: 1 }]]);
      pruneLandedMemo(memo, 2, 5);
      expect(memo.size).toBe(1);
    });
  });

  describe("Task Master sessions", () => {
    const taskSession = (
      column: "sessionId" | "reviewSessionId",
      extra: { status?: string; prNumber?: number } = {},
    ) => {
      const [proj] = app.db
        .insert(projects)
        .values({ name: `tm-${column}-${nextAddr}`, cwd: `/tmp/review-tm-${column}-${nextAddr}` })
        .returning()
        .all();
      const [session] = app.db
        .insert(sessions)
        .values({ projectId: proj.id, command: "bash" })
        .returning()
        .all();
      app.db
        .insert(tasks)
        .values({ projectId: proj.id, title: "a task", [column]: session.id, ...extra })
        .run();
      return session.id;
    };

    it.each(["sessionId", "reviewSessionId"] as const)(
      "409s an active task's %s without touching GitHub or Hermes",
      async (column) => {
        const res = await post(taskSession(column, { status: "in_progress" }), {});
        expect(res.statusCode).toBe(409);
        expect(res.json().message).toContain("active Task Master task");
        expect(mocks.getPullRequestByNumber).not.toHaveBeenCalled();
        expect(mocks.requestHermesReview).not.toHaveBeenCalled();
      },
    );

    it("409s a request naming the task's own PR", async () => {
      const id = taskSession("sessionId", { status: "reviewing", prNumber: 77 });
      expect((await post(id, { prNumber: 77 })).statusCode).toBe(409);
    });

    it("lets a task session ask about a DIFFERENT pull request", async () => {
      const id = taskSession("sessionId", { status: "in_progress", prNumber: 77 });
      const res = await post(id, { prNumber: 78 });
      expect(res.statusCode).toBe(200);
      expect(mocks.requestHermesReview).toHaveBeenCalled();
    });

    it.each(["done", "failed"])("no longer refuses once the task is %s", async (status) => {
      const res = await post(taskSession("sessionId", { status }), {});
      expect(res.statusCode).toBe(200);
    });

    it("leaves an ordinary session alone", async () => {
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(200);
    });
  });

  it("detects the PR from the session's branch and dispatches", async () => {
    const res = await post(sessionId, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: "dispatched",
      repo: "acme/widgets",
      prNumber: 42,
      runId: "run_1",
      runStatus: "queued",
      replayed: false,
    });
    expect(mocks.findPullRequestByHead).toHaveBeenCalledWith(
      "ghs_token",
      "acme",
      "widgets",
      "acme:feat/thing",
    );
    expect(mocks.getPullRequestByNumber).toHaveBeenCalledWith("ghs_token", "acme", "widgets", 42);
    expect(mocks.requestHermesReview).toHaveBeenCalledWith(expect.anything(), {
      owner: "acme",
      repo: "widgets",
      prNumber: 42,
      headSha: "sha42",
      // The base is resolved lazily, by the relay, so a request the relay
      // refuses does not pay for the PR's reviews.
      resolveBase: expect.any(Function),
      beforeDispatch: expect.any(Function),
      sameContent: expect.any(Function),
      sessionId,
      // Any token that can read check runs finds the remembered session;
      // only the App's checks token writes the marker (#1790).
      githubToken: "ghs_checks",
      markerWriteToken: "ghs_checks",
      markerUnavailable: undefined,
    });
    // The marker is a check run: writing one needs a GitHub App token with
    // `checks: write`, which the read token does not have.
    expect(mocks.resolveMarkerTokens).toHaveBeenCalledWith(
      expect.anything(),
      { owner: "acme", repo: "widgets" },
      "ghs_token",
    );
  });

  it("reports why no marker was written when there is no App checks token (#1790)", async () => {
    mocks.resolveMarkerTokens.mockResolvedValue({
      markerToken: null,
      markerUnavailable: "permission-not-granted",
      markerReadToken: "pat",
    });
    mocks.requestHermesReview.mockResolvedValue({
      runId: "run_1",
      status: "queued",
      replayed: false,
      marker: {
        written: false,
        reason: "permission-not-granted",
        message: "the GitHub App installation has not granted Checks",
      },
    });
    const res = await post(sessionId, {});
    expect(res.statusCode).toBe(200);
    expect(res.json().marker).toEqual({
      written: false,
      reason: "permission-not-granted",
      message: "the GitHub App installation has not granted Checks",
    });
    // The user token still reads the remembered session; it never writes.
    expect(mocks.requestHermesReview).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        githubToken: "pat",
        markerWriteToken: undefined,
        markerUnavailable: "permission-not-granted",
      }),
    );
  });

  it("404s a detached session's branch, on either host", async () => {
    // `git status` reports a detached checkout as its short commit SHA, not
    // as the "(detached)" sentinel — that is the signal that arrives.
    mocks.getGitStatus.mockResolvedValue({ branch: "abc1234" });
    const res = await post(sessionId, {});
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toContain("pass prNumber");

    const status = vi.fn(async () => ({ isRepo: true, status: { branch: "abc1234" } }));
    mocks.getRemoteHostClient.mockReturnValue({ git: { status } });
    const remote = await post(remoteSessionId, {});
    expect(remote.statusCode).toBe(404);
    expect(remote.json().message).toContain("pass prNumber");
  });

  it("derives the repo from the session's project, never the body", async () => {
    const res = await post(sessionId, { prNumber: 99 });
    expect(res.statusCode).toBe(200);
    expect(mocks.resolveRepoRefResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cwd: "/tmp/review-local" }),
    );
    expect(mocks.getPullRequestByNumber).toHaveBeenCalledWith("ghs_token", "acme", "widgets", 99);
    expect(mocks.findPullRequestByHead).not.toHaveBeenCalled();
    expect(res.json()).toMatchObject({ status: "dispatched", repo: "acme/widgets", prNumber: 99 });
  });

  it("refuses an attacker-chosen repo in the body: it is not a registered project", async () => {
    // `repo` is a real field now (see "a repo other than the session's
    // project's"), but it only widens the target to a registered project.
    const res = await post(sessionId, { prNumber: 99, repo: "evil/repo" });
    expect(res.statusCode).toBe(403);
    expect(mocks.resolveGitHubToken).not.toHaveBeenCalled();
    expect(mocks.getPullRequestByNumber).not.toHaveBeenCalled();
    expect(mocks.requestHermesReview).not.toHaveBeenCalled();
  });

  it("ignores an unknown owner field in the body (Fastify strips unknown fields)", async () => {
    const res = await post(sessionId, { prNumber: 99, owner: "evil" });
    expect(res.statusCode).toBe(200);
    expect(mocks.getPullRequestByNumber).toHaveBeenCalledWith("ghs_token", "acme", "widgets", 99);
    expect(mocks.requestHermesReview).toHaveBeenCalledWith(expect.anything(), {
      owner: "acme",
      repo: "widgets",
      prNumber: 99,
      headSha: "sha99",
      resolveBase: expect.any(Function),
      beforeDispatch: expect.any(Function),
      sameContent: expect.any(Function),
      sessionId,
      githubToken: "ghs_checks",
      markerWriteToken: "ghs_checks",
      markerUnavailable: undefined,
    });
  });

  it("412s an unconfigured reviewer before touching GitHub or the git remote", async () => {
    mocks.assertReviewerConfigured.mockImplementation(() => {
      throw new HermesNotConfiguredError("No reviewer is configured");
    });
    const res = await post(sessionId, {});
    expect(res.statusCode).toBe(412);
    expect(res.json().message).toContain("No reviewer is configured");
    expect(mocks.resolveRepoRefResult).not.toHaveBeenCalled();
    expect(mocks.resolveGitHubToken).not.toHaveBeenCalled();
  });

  it("rethrows an unexpected error from the configuration gate", async () => {
    mocks.assertReviewerConfigured.mockImplementation(() => {
      throw new Error("db down");
    });
    expect((await post(sessionId, {})).statusCode).toBe(500);
  });

  it("rejects a non-positive or non-integer prNumber", async () => {
    expect((await post(sessionId, { prNumber: 0 })).statusCode).toBe(400);
    expect((await post(sessionId, { prNumber: 1.5 })).statusCode).toBe(400);
    expect((await post(sessionId, { prNumber: "abc" })).statusCode).toBe(400);
    expect(mocks.requestHermesReview).not.toHaveBeenCalled();
  });

  it("404s an explicit PR that doesn't exist in the repo", async () => {
    mocks.getPullRequestByNumber.mockRejectedValue(new GitHubApiError("Not Found", 404));
    const res = await post(sessionId, { prNumber: 12345 });
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toContain("PR #12345");
    expect(mocks.requestHermesReview).not.toHaveBeenCalled();
  });

  describe("GitHub lookup failures other than 404", () => {
    it.each([
      [401, "HTTP 401"],
      [403, "HTTP 403"],
      [429, "HTTP 429"],
      [500, "HTTP 500"],
      [0, "unreachable"],
    ])("explicit PR: status %i is a 502, never 'not found'", async (status, text) => {
      mocks.getPullRequestByNumber.mockRejectedValue(new GitHubApiError("boom", status));
      const res = await post(sessionId, { prNumber: 5 });
      expect(res.statusCode).toBe(502);
      expect(res.json().message).toContain(text);
      expect(res.json().message).not.toContain("not found");
      expect(mocks.requestHermesReview).not.toHaveBeenCalled();
    });

    it("branch lookup: a 401 is a 502 instead of an unhandled 500", async () => {
      mocks.findPullRequestByHead.mockRejectedValue(new GitHubApiError("Bad credentials", 401));
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(502);
    });

    it("branch lookup: a 404 means the repo isn't accessible", async () => {
      mocks.findPullRequestByHead.mockRejectedValue(new GitHubApiError("Not Found", 404));
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(404);
      expect(res.json().message).toContain("acme/widgets");
    });

    it("a non-GitHub error is not swallowed", async () => {
      mocks.getPullRequestByNumber.mockRejectedValue(new Error("kaboom"));
      expect((await post(sessionId, { prNumber: 5 })).statusCode).toBe(500);
    });
  });

  it("404s when the branch has no open PR", async () => {
    mocks.findPullRequestByHead.mockResolvedValue(null);
    const res = await post(sessionId, {});
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toContain("feat/thing");
    // Says the branch came from the session's working directory and what to do
    // when the agent works elsewhere (issue #2112).
    expect(res.json().message).toContain("launch directory");
    expect(res.json().message).toContain("prNumber or branch");
  });

  it("does not blame the working directory when the caller named the branch", async () => {
    mocks.findPullRequestByHead.mockResolvedValue(null);
    const res = await post(sessionId, { branch: "feat/named" });
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toContain("feat/named");
    expect(res.json().message).not.toContain("launch directory");
  });

  it("404s when the branch can't be determined", async () => {
    mocks.getGitStatus.mockResolvedValue(null);
    expect((await post(sessionId, {})).statusCode).toBe(404);
    mocks.getGitStatus.mockResolvedValue({ branch: "(detached)" });
    expect((await post(sessionId, {})).statusCode).toBe(404);
    expect(mocks.findPullRequestByHead).not.toHaveBeenCalled();
  });

  it("prefers the live branch reported by the running session", async () => {
    const spy = vi
      .spyOn(app.pty, "get")
      .mockReturnValue({ liveBranch: "live/branch" } as unknown as ReturnType<typeof app.pty.get>);
    try {
      await post(sessionId, {});
    } finally {
      spy.mockRestore();
    }
    expect(mocks.getGitStatus).not.toHaveBeenCalled();
    expect(mocks.findPullRequestByHead).toHaveBeenCalledWith(
      "ghs_token",
      "acme",
      "widgets",
      "acme:live/branch",
    );
  });

  describe("a session that moved into a worktree", () => {
    const worktree = "/tmp/review-local/.wt/feat-x";
    const withLive = async (live: object) => {
      const spy = vi
        .spyOn(app.pty, "get")
        .mockReturnValue(live as unknown as ReturnType<typeof app.pty.get>);
      try {
        return await post(sessionId, {});
      } finally {
        spy.mockRestore();
      }
    };
    const expectLookup = (branch: string) =>
      expect(mocks.findPullRequestByHead).toHaveBeenLastCalledWith(
        "ghs_token",
        "acme",
        "widgets",
        `acme:${branch}`,
      );

    it("finds the PR for the live cwd's branch, not the launch cwd's", async () => {
      mocks.getGitStatus.mockImplementation(async (dir: string) =>
        dir === worktree ? { branch: "feat/x" } : { branch: "main" },
      );
      const res = await withLive({ liveCwd: worktree });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: "dispatched", prNumber: 42 });
      // A fresh read: this decides which PR is reviewed.
      expect(mocks.getGitStatus).toHaveBeenCalledWith(worktree, { forceFresh: true });
      expectLookup("feat/x");
    });

    it("prefers the live cwd over a stale reported branch", async () => {
      mocks.getGitStatus.mockResolvedValue({ branch: "feat/x" });
      const res = await withLive({ liveCwd: worktree, liveBranch: "stale/branch" });
      expect(res.statusCode).toBe(200);
      expectLookup("feat/x");
    });

    it("falls back to the reported branch, then the launch cwd, when the live cwd has no status", async () => {
      mocks.getGitStatus.mockResolvedValue(null);
      expect((await withLive({ liveCwd: worktree, liveBranch: "live/branch" })).statusCode).toBe(
        200,
      );
      expectLookup("live/branch");

      mocks.getGitStatus.mockImplementation(async (dir: string) =>
        dir === worktree ? null : { branch: "feat/thing" },
      );
      expect((await withLive({ liveCwd: worktree })).statusCode).toBe(200);
      expectLookup("feat/thing");
    });

    it("ignores a live cwd that wandered into another repository", async () => {
      mocks.getGitStatus.mockImplementation(async (dir: string) =>
        dir === "/home/me/other-repo" ? { branch: "other/branch" } : { branch: "feat/thing" },
      );
      const res = await withLive({ liveCwd: "/home/me/other-repo", liveBranch: "live/branch" });
      expect(res.statusCode).toBe(200);
      expect(mocks.getGitStatus).not.toHaveBeenCalledWith("/home/me/other-repo", expect.anything());
      expectLookup("live/branch");
    });

    it("resolves a subdirectory of the worktree to the worktree's branch", async () => {
      mocks.resolveRepoRoot.mockImplementation(async (dir: string) =>
        dir.startsWith(worktree) ? worktree : dir,
      );
      mocks.getGitStatus.mockImplementation(async (dir: string) =>
        dir === worktree ? { branch: "feat/x" } : { branch: "main" },
      );
      const res = await withLive({ liveCwd: `${worktree}/src` });
      expect(res.statusCode).toBe(200);
      // Status is read at the worktree root: a subdirectory has no .git of its own.
      expect(mocks.getGitStatus).toHaveBeenCalledWith(worktree, { forceFresh: true });
      expectLookup("feat/x");
    });

    it("ignores a live cwd that is not inside any git repository", async () => {
      mocks.resolveRepoRoot.mockResolvedValue(null);
      const res = await withLive({ liveCwd: "/tmp/not-a-repo", liveBranch: "live/branch" });
      expect(res.statusCode).toBe(200);
      expect(mocks.listWorktrees).not.toHaveBeenCalled();
      expectLookup("live/branch");
    });
  });

  it("resolves a remote-host session's branch on its host and dispatches (#1628)", async () => {
    const gitStatus = vi.fn(async () => ({
      isRepo: true,
      status: { branch: "feat/remote" },
    }));
    mocks.getRemoteHostClient.mockReturnValue({ git: { status: gitStatus } });
    const res = await post(remoteSessionId, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "dispatched", repo: "acme/widgets", prNumber: 42 });
    expect(mocks.getRemoteHostClient).toHaveBeenCalledWith(expect.anything(), "some-agent-host");
    // git.status, NOT git.branch: the latter is a bare .git/HEAD
    // read that does not follow a worktree's .git file redirect, and reports
    // a detached HEAD as a short SHA instead of the "(detached)" sentinel.
    expect(gitStatus).toHaveBeenCalledWith("/srv/remote", { fresh: true });
    expect(mocks.findPullRequestByHead).toHaveBeenCalledWith(
      "ghs_token",
      "acme",
      "widgets",
      "acme:feat/remote",
    );
    // A local session never asks a host.
    mocks.getRemoteHostClient.mockClear();
    expect((await post(sessionId, {})).statusCode).toBe(200);
    expect(mocks.getRemoteHostClient).not.toHaveBeenCalled();
  });

  it("404s a remote-host session whose cwd is not a repo (#1628)", async () => {
    const status = vi.fn(async () => ({ isRepo: false, status: null }));
    mocks.getRemoteHostClient.mockReturnValue({ git: { status } });
    const res = await post(remoteSessionId, {});
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toContain("branch");
  });

  it("404s a remote-host session whose status has no branch (#1628)", async () => {
    const status = vi.fn(async () => ({ isRepo: true, status: null }));
    mocks.getRemoteHostClient.mockReturnValue({ git: { status } });
    const res = await post(remoteSessionId, {});
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toContain("branch");
  });

  it("404s a remote-host session whose host cannot resolve a branch (#1628)", async () => {
    mocks.getRemoteHostClient.mockReturnValue({
      git: {
        status: vi.fn(async () => {
          throw new Error("host unreachable");
        }),
      },
    });
    const res = await post(remoteSessionId, {});
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toContain("branch");
  });

  it("404s a remote-host session whose host row is gone (#1628)", async () => {
    // getRemoteHostClient() throws SYNCHRONOUSLY for a missing host row.
    mocks.getRemoteHostClient.mockImplementation(() => {
      throw new Error("Host some-agent-host has no baseUrl");
    });
    const res = await post(remoteSessionId, {});
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toContain("branch");
  });

  it("412s when the project has no GitHub remote", async () => {
    mocks.resolveRepoRefResult.mockResolvedValue({ ok: true, value: null });
    expect((await post(sessionId, {})).statusCode).toBe(412);
  });

  it("503s when the project host is unreachable, rather than blaming the remote (#1628)", async () => {
    // A downed agent is not "this project has no GitHub remote".
    mocks.resolveRepoRefResult.mockResolvedValue({
      ok: false,
      reason: "unreachable",
      detail: "host unreachable",
    });
    const res = await post(remoteSessionId, {});
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toContain("unreachable");
  });

  it("412s when the project host cannot resolve a repo ref at all (#1628)", async () => {
    mocks.resolveRepoRefResult.mockResolvedValue({ ok: false, reason: "unsupported" });
    const res = await post(remoteSessionId, {});
    expect(res.statusCode).toBe(412);
    expect(res.json().message).toContain("host");
  });

  it("412s when no GitHub credentials are available", async () => {
    mocks.resolveGitHubToken.mockResolvedValue(null);
    expect((await post(sessionId, {})).statusCode).toBe(412);
  });

  it("404s an unknown session and 400s a malformed id", async () => {
    expect((await post(999_999, {})).statusCode).toBe(404);
    expect((await post("abc", {})).statusCode).toBe(400);
  });

  it("is rate-limited per client", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await post(sessionId, {}, "10.2.0.1")).statusCode);
    }
    expect(statuses.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  describe("relay error mapping", () => {
    it.each([
      ["not configured", new HermesNotConfiguredError("not set up"), 412],
      ["bad key", new HermesAuthError(401), 502],
      ["unreachable", new HermesUnavailableError("down"), 503],
      ["commit already requested", new ReviewConflictError(), 409],
    ])("%s", async (_label, err, status) => {
      mocks.requestHermesReview.mockRejectedValue(err);
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(status);
    });

    it("cooldown -> 409 with Retry-After", async () => {
      mocks.requestHermesReview.mockRejectedValue(new ReviewCooldownError(240));
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(409);
      expect(res.headers["retry-after"]).toBe("240");
    });

    it("passes Hermes' Retry-After through on a busy gateway", async () => {
      mocks.requestHermesReview.mockRejectedValue(new HermesUnavailableError("busy", "d", 30));
      const res = await post(sessionId, {});
      expect(res.statusCode).toBe(503);
      expect(res.headers["retry-after"]).toBe("30");
    });

    it("an unexpected error is a 500, not swallowed", async () => {
      mocks.requestHermesReview.mockRejectedValue(new Error("kaboom"));
      expect((await post(sessionId, {})).statusCode).toBe(500);
    });
  });

  describe("POST review-stop", () => {
    const stop = (id: number | string, payload: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: `/api/sessions/${id}/review-stop`,
        payload,
        remoteAddress: `10.4.0.${nextAddr++}`,
      });
    it("stops the named run on behalf of the session", async () => {
      mocks.stopHermesReview.mockResolvedValue({ runId: "run_1", status: "stopping" });
      const res = await stop(sessionId, { runId: "run_1" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ runId: "run_1", status: "stopping" });
      expect(mocks.stopHermesReview).toHaveBeenCalledWith(expect.anything(), "run_1", sessionId);
    });

    it.each([
      ["another session's run", new ReviewRunForbiddenError(), 403],
      ["an unknown run", new ReviewRunNotFoundError(), 404],
      ["an unreachable Hermes", new HermesUnavailableError("down"), 503],
    ])("maps %s", async (_label, err, status) => {
      mocks.stopHermesReview.mockRejectedValue(err);
      expect((await stop(sessionId, { runId: "run_1" })).statusCode).toBe(status);
    });

    it("requires a runId, and 412s an unconfigured reviewer", async () => {
      expect((await stop(sessionId, {})).statusCode).toBe(400);
      expect((await stop("abc", { runId: "r" })).statusCode).toBe(400);
      mocks.assertReviewerConfigured.mockImplementation(() => {
        throw new HermesNotConfiguredError("No reviewer is configured");
      });
      expect((await stop(sessionId, { runId: "run_1" })).statusCode).toBe(412);
      expect(mocks.stopHermesReview).not.toHaveBeenCalled();
    });
  });
});

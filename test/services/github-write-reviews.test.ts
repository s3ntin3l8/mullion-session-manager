import { describe, it, expect, vi } from "vitest";
import {
  listPullRequestReviews,
  listReviewMarkers,
  getCommitInfo,
  MAX_REVIEW_BODY_CHARS,
  createPullRequestReview,
  getPullRequestReviewDecision,
  fetchPullRequestReviewThreads,
  fetchViewerLogin,
  GitHubWriteScopeError,
} from "../../src/services/github-write.js";
import { GitHubApiError } from "../../src/services/github.js";
import {
  fetchMock,
  jsonResponse,
  textResponse,
  useGithubWriteFetch,
} from "../helpers/github-write-fetch.js";

describe("github-write service", () => {
  useGithubWriteFetch();

  describe("listReviewMarkers (s3ntin3l8/.github#129)", () => {
    const checkRun = (over: Record<string, unknown> = {}) => ({
      id: 10,
      name: "Hermes review",
      status: "completed",
      conclusion: "success",
      started_at: "2026-01-01T12:00:00Z",
      completed_at: "2026-01-01T12:30:00Z",
      ...over,
    });
    // The PR's commits come from /pulls/{n}/commits, each commit's check runs
    // from /commits/{sha}/check-runs; answered by URL so the order the reads
    // happen in does not matter.
    // `forced` = the PR's force-push events, as the heads they replaced (null = a
    // before-commit GitHub has already collected).
    const forcePushes = (forced: Array<string | null>) =>
      jsonResponse(200, {
        data: {
          repository: {
            pullRequest: {
              timelineItems: {
                nodes: forced.map((oid) => ({ beforeCommit: oid === null ? null : { oid } })),
              },
            },
          },
        },
      });
    const serve = (
      shas: string[],
      runsBySha: Record<string, unknown[]>,
      forced: Array<string | null> = [],
    ) =>
      fetchMock.mockImplementation(async (url: string) => {
        const u = String(url);
        if (u.includes("/graphql")) return forcePushes(forced);
        if (u.includes("/pulls/9/commits")) {
          const page = Number(/[?&]page=(\d+)/.exec(u)?.[1] ?? "1");
          return jsonResponse(
            200,
            shas.slice((page - 1) * 100, page * 100).map((sha) => ({ sha })),
          );
        }
        const sha = /\/commits\/([^/]+)\/check-runs/.exec(u)?.[1] ?? "";
        return jsonResponse(200, { check_runs: runsBySha[sha] ?? [] });
      });
    const authOf = (call: unknown[]) => JSON.stringify((call[1] as RequestInit).headers);
    const list = () =>
      listReviewMarkers("pr-tok", "checks-tok", "owner", "repo", 9, "Hermes review");

    it("returns the finished markers with the commit each sits on", async () => {
      serve(["aaa", "bbb"], {
        aaa: [checkRun({ id: 10 })],
        bbb: [checkRun({ id: 20, started_at: "2026-01-02T00:00:00Z" })],
      });
      expect(await list()).toEqual([
        {
          oid: "aaa",
          id: 10,
          startedAt: "2026-01-01T12:00:00Z",
          completedAt: "2026-01-01T12:30:00Z",
        },
        {
          oid: "bbb",
          id: 20,
          startedAt: "2026-01-02T00:00:00Z",
          completedAt: "2026-01-01T12:30:00Z",
        },
      ]);
    });

    it("reads the PR's commits with the PR token and the check runs with the checks token", async () => {
      // The App's checks-only token cannot read a private repo's PR commits.
      serve(["aaa"], { aaa: [checkRun()] });
      await list();
      const commitsCall = fetchMock.mock.calls.find((c) =>
        String(c[0]).includes("/pulls/9/commits"),
      );
      const runsCall = fetchMock.mock.calls.find((c) => String(c[0]).includes("/check-runs"));
      expect(authOf(commitsCall as unknown[])).toContain("pr-tok");
      expect(authOf(commitsCall as unknown[])).not.toContain("checks-tok");
      expect(authOf(runsCall as unknown[])).toContain("checks-tok");
      expect(authOf(runsCall as unknown[])).not.toContain("pr-tok");
    });

    it("drops runs that reviewed nothing, other checks, and unusable rows", async () => {
      serve(["aaa"], {
        aaa: [
          checkRun({ conclusion: "cancelled" }),
          checkRun({ conclusion: null }),
          checkRun({ name: "CI" }),
          checkRun({ started_at: null }),
        ],
      });
      expect(await list()).toEqual([]);
    });

    it("keeps the markers it read when one commit's check runs cannot be read", async () => {
      // One failed read (a 5xx, a timeout) loses that commit only, not the whole
      // answer: the base is then older, so the round over-reviews instead of
      // degrading to the re-pointed commit_id.
      serve(["aaa", "bad", "ccc"], { aaa: [checkRun({ id: 1 })], ccc: [checkRun({ id: 3 })] });
      const inner = fetchMock.getMockImplementation() as (url: string) => Promise<Response>;
      fetchMock.mockImplementation(async (url: string) =>
        String(url).includes("/commits/bad/check-runs") ? jsonResponse(500, {}) : inner(url),
      );
      const onError = vi.fn();
      const markers = await listReviewMarkers(
        "pr-tok",
        "checks-tok",
        "owner",
        "repo",
        9,
        "Hermes review",
        onError,
      );
      expect(markers.map((m) => m.oid)).toEqual(["aaa", "ccc"]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining("bad"));
    });

    it("drops a marker that was never closed (no completed_at)", async () => {
      // Without a close time the run's window has no end, so the marker cannot be
      // paired with the run's own review (#133).
      serve(["aaa"], { aaa: [checkRun({ completed_at: null })] });
      expect(await list()).toEqual([]);
    });

    it("reports unreadable commits once, not once per commit", async () => {
      // A systemic failure (a token without access, a rate limit) fails all of the
      // up-to-50 reads; one dispatch must not log 50 warnings.
      fetchMock.mockImplementation(async (url: string) =>
        String(url).includes("/graphql")
          ? forcePushes([])
          : String(url).includes("/pulls/9/commits")
            ? jsonResponse(
                200,
                ["a", "b", "c"].map((sha) => ({ sha })),
              )
            : jsonResponse(500, {}),
      );
      const onError = vi.fn();
      const markers = await listReviewMarkers(
        "pr-tok",
        "checks-tok",
        "owner",
        "repo",
        9,
        "Hermes review",
        onError,
      );
      expect(markers).toEqual([]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining("3 commit(s)"));
    });

    it("still fails when the PR's commits cannot be read at all", async () => {
      fetchMock.mockResolvedValue(jsonResponse(500, {}));
      await expect(list()).rejects.toBeInstanceOf(GitHubApiError);
    });

    describe("heads from before a force-push (s3ntin3l8/.github#136)", () => {
      it("returns a marker that sits on a commit the PR no longer contains", async () => {
        // The reviewed commit was dropped by a rebase: it is not in /pulls/9/commits any
        // more, only in the force-push event as the head that was replaced.
        serve(["head"], { gone: [checkRun({ id: 7 })] }, ["gone"]);
        expect((await list()).map((m) => ({ oid: m.oid, id: m.id }))).toEqual([
          { oid: "gone", id: 7 },
        ]);
      });

      it("asks for the force-pushes with the PR token, and reads their check runs with the checks token", async () => {
        serve(["head"], { gone: [checkRun()] }, ["gone"]);
        await list();
        const gql = fetchMock.mock.calls.find((c) => String(c[0]).includes("/graphql"));
        expect(authOf(gql as unknown[])).toContain("pr-tok");
        expect(authOf(gql as unknown[])).not.toContain("checks-tok");
        const goneRuns = fetchMock.mock.calls.find((c) =>
          String(c[0]).includes("/commits/gone/check-runs"),
        );
        expect(authOf(goneRuns as unknown[])).toContain("checks-tok");
      });

      it("reads a head that is both in the PR and a before-commit once", async () => {
        serve(["aaa", "head"], { aaa: [checkRun({ id: 4 })] }, ["aaa"]);
        const markers = await list();
        expect(markers.map((m) => m.oid)).toEqual(["aaa"]);
        const reads = fetchMock.mock.calls.filter((c) =>
          String(c[0]).includes("/commits/aaa/check-runs"),
        );
        expect(reads).toHaveLength(1);
      });

      it("skips a before-commit GitHub has already collected", async () => {
        serve(["head"], { head: [checkRun({ id: 2 })] }, [null]);
        const onError = vi.fn();
        const markers = await listReviewMarkers(
          "pr-tok",
          "checks-tok",
          "owner",
          "repo",
          9,
          "Hermes review",
          onError,
        );
        expect(markers.map((m) => m.oid)).toEqual(["head"]);
        expect(onError).not.toHaveBeenCalled();
      });

      it("counts a dropped head whose check runs are gone with the unreadable commits", async () => {
        serve(["head"], { head: [checkRun({ id: 2 })] }, ["gone"]);
        const inner = fetchMock.getMockImplementation() as (url: string) => Promise<Response>;
        fetchMock.mockImplementation(async (url: string) =>
          String(url).includes("/commits/gone/check-runs") ? jsonResponse(404, {}) : inner(url),
        );
        const onError = vi.fn();
        const markers = await listReviewMarkers(
          "pr-tok",
          "checks-tok",
          "owner",
          "repo",
          9,
          "Hermes review",
          onError,
        );
        expect(markers.map((m) => m.oid)).toEqual(["head"]);
        expect(onError).toHaveBeenCalledWith(expect.stringContaining("gone"));
      });

      it("treats an answer without a timeline (a token without access) as unreadable", async () => {
        serve(["head"], { head: [checkRun({ id: 2 })] }, ["gone"]);
        const inner = fetchMock.getMockImplementation() as (url: string) => Promise<Response>;
        fetchMock.mockImplementation(async (url: string) =>
          String(url).includes("/graphql")
            ? jsonResponse(200, { data: { repository: { pullRequest: { timelineItems: null } } } })
            : inner(url),
        );
        const onError = vi.fn();
        const markers = await listReviewMarkers(
          "pr-tok",
          "checks-tok",
          "owner",
          "repo",
          9,
          "Hermes review",
          onError,
        );
        expect(markers.map((m) => m.oid)).toEqual(["head"]);
        expect(onError).toHaveBeenCalledWith(expect.stringContaining("force-push history"));
      });

      it("words a refused read as a read, not as a missing write scope", async () => {
        serve(["head"], { head: [checkRun({ id: 2 })] }, ["gone"]);
        const inner = fetchMock.getMockImplementation() as (url: string) => Promise<Response>;
        fetchMock.mockImplementation(async (url: string) =>
          String(url).includes("/graphql") ? jsonResponse(403, {}) : inner(url),
        );
        const onError = vi.fn();
        await listReviewMarkers(
          "pr-tok",
          "checks-tok",
          "owner",
          "repo",
          9,
          "Hermes review",
          onError,
        );
        const report = String(onError.mock.calls[0]?.[0]);
        expect(report).toContain("cannot read the pull request's timeline");
        expect(report).not.toContain("write access");
      });

      it("falls back to the PR's current commits, and says so, when the force-push read fails", async () => {
        serve(["head"], { head: [checkRun({ id: 2 })] }, ["gone"]);
        const inner = fetchMock.getMockImplementation() as (url: string) => Promise<Response>;
        fetchMock.mockImplementation(async (url: string) =>
          String(url).includes("/graphql") ? jsonResponse(500, {}) : inner(url),
        );
        const onError = vi.fn();
        const markers = await listReviewMarkers(
          "pr-tok",
          "checks-tok",
          "owner",
          "repo",
          9,
          "Hermes review",
          onError,
        );
        expect(markers.map((m) => m.oid)).toEqual(["head"]);
        expect(onError).toHaveBeenCalledTimes(1);
        // The reason travels with the report, like the unreadable-commits one.
        expect(onError).toHaveBeenCalledWith(
          expect.stringMatching(/force-push history unreadable \(.*500/),
        );
      });
    });

    it("searches only the newest 50 commits of a long PR, across pages", async () => {
      const shas = Array.from({ length: 130 }, (_, i) => `c${i}`);
      serve(shas, {
        c129: [checkRun({ id: 1 })],
        c79: [checkRun({ id: 2 })],
        c80: [checkRun({ id: 3 })],
      });
      const markers = await list();
      // c80..c129 are the last 50: c79 is outside the window.
      expect(markers.map((m) => m.oid).sort()).toEqual(["c129", "c80"]);
      const runReads = fetchMock.mock.calls.filter((c) => String(c[0]).includes("/check-runs"));
      expect(runReads).toHaveLength(50);
      expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("page=2"))).toBe(true);
    });
  });

  describe("getCommitInfo", () => {
    it("returns the commit's tree and committer date", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          commit: { tree: { sha: "treeabc" }, committer: { date: "2026-01-01T00:00:00Z" } },
        }),
      );
      expect(await getCommitInfo("tok", "owner", "repo", "abc123")).toEqual({
        treeSha: "treeabc",
        committedAt: "2026-01-01T00:00:00Z",
      });
      expect(fetchMock.mock.calls[0][0]).toContain("/commits/abc123");
    });

    it("tolerates a commit with no committer", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { commit: {} }));
      expect(await getCommitInfo("tok", "owner", "repo", "abc123")).toEqual({
        treeSha: "",
        committedAt: "",
      });
    });
  });

  describe("listPullRequestReviews", () => {
    const review = (i: number, over: Record<string, unknown> = {}) => ({
      user: { login: `u${i}`, type: "User" },
      state: "COMMENTED",
      commit_id: `sha${i}`,
      submitted_at: "2026-01-01T00:00:00Z",
      ...over,
    });

    it("maps reviews, flags bot authors and tolerates a deleted (null) user", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, [
          review(1, { user: { login: "hermes[bot]", type: "Bot" }, state: "APPROVED" }),
          review(2, { user: null }),
        ]),
      );
      const result = await listPullRequestReviews("tok", "owner", "repo", 9);
      expect(result).toEqual([
        {
          author: "hermes[bot]",
          authorIsBot: true,
          state: "APPROVED",
          commitId: "sha1",
          submittedAt: "2026-01-01T00:00:00Z",
        },
        {
          author: "ghost",
          authorIsBot: false,
          state: "COMMENTED",
          commitId: "sha2",
          submittedAt: "2026-01-01T00:00:00Z",
        },
      ]);
      expect(fetchMock.mock.calls[0][0]).toContain("/pulls/9/reviews?per_page=100&page=1");
    });

    it("carries the review's body and link (#1704)", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, [
          review(1, {
            user: { login: "hermes[bot]", type: "Bot" },
            state: "CHANGES_REQUESTED",
            body: "## Review\n\n**Verdict:** REQUEST_CHANGES",
            html_url: "https://github.com/owner/repo/pull/9#pullrequestreview-7",
          }),
        ]),
      );
      const result = await listPullRequestReviews("tok", "owner", "repo", 9);
      expect(result[0]).toMatchObject({
        body: "## Review\n\n**Verdict:** REQUEST_CHANGES",
        htmlUrl: "https://github.com/owner/repo/pull/9#pullrequestreview-7",
      });
      expect(result[0].bodyTruncated).toBeUndefined();
    });

    it("caps an oversized review body and says so (#1704)", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, [review(1, { body: "x".repeat(MAX_REVIEW_BODY_CHARS + 500) })]),
      );
      const result = await listPullRequestReviews("tok", "owner", "repo", 9);
      // The cut never splits a surrogate pair, and it is visible in the text.
      expect(result[0].body).toHaveLength(MAX_REVIEW_BODY_CHARS + 1);
      expect(result[0].body?.endsWith("…")).toBe(true);
      expect(result[0].bodyTruncated).toBe(true);
    });

    it("never leaves a lone surrogate behind when it cuts a body (#1704)", async () => {
      // A body of emoji: every character is a surrogate pair, so a plain
      // slice would cut one in half.
      const emoji = "😀".repeat(MAX_REVIEW_BODY_CHARS + 10);
      fetchMock.mockResolvedValueOnce(jsonResponse(200, [review(1, { body: emoji })]));
      const result = await listPullRequestReviews("tok", "owner", "repo", 9);
      const body = result[0].body ?? "";
      expect([...body].every((ch) => ch === "😀" || ch === "…")).toBe(true);
      expect(result[0].bodyTruncated).toBe(true);
    });

    it("does not flag a body that is exactly at the cap as truncated (#1704)", async () => {
      // The cap counts code points, so 4000 emoji (8000 UTF-16 units) is
      // exactly at the cap — nothing is dropped, and it is not truncated.
      const emoji = "😀".repeat(MAX_REVIEW_BODY_CHARS);
      fetchMock.mockResolvedValueOnce(jsonResponse(200, [review(1, { body: emoji })]));
      const result = await listPullRequestReviews("tok", "owner", "repo", 9);
      expect(result[0].bodyTruncated).toBeUndefined();
      expect(result[0].body?.endsWith("…")).toBe(false);
    });

    it("follows full pages so the newest review (on the last page) is seen", async () => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse(
            200,
            Array.from({ length: 100 }, (_, i) => review(i)),
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse(200, [review(100, { user: { login: "hermes[bot]", type: "Bot" } })]),
        );
      const result = await listPullRequestReviews("tok", "owner", "repo", 9);
      expect(result).toHaveLength(101);
      expect(result.at(-1)?.author).toBe("hermes[bot]");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toContain("page=2");
    });

    it("stops at the page cap", async () => {
      fetchMock.mockImplementation(async () =>
        jsonResponse(
          200,
          Array.from({ length: 100 }, (_, i) => review(i)),
        ),
      );
      const result = await listPullRequestReviews("tok", "owner", "repo", 9);
      expect(result).toHaveLength(1000);
      expect(fetchMock).toHaveBeenCalledTimes(10);
    });
  });

  it("createPullRequestReview POSTs a COMMENT-event review with anchored comments", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(201, {
        id: 555,
        html_url: "https://github.com/owner/repo/pull/9#pullrequestreview-555",
      }),
    );
    const result = await createPullRequestReview("tok", "owner", "repo", 9, {
      body: "## Round 1\n\nOne finding.",
      commitId: "abc123",
      comments: [{ path: "a.go", line: 42, side: "RIGHT", body: "unchecked error" }],
    });
    expect(result).toEqual({
      id: 555,
      htmlUrl: "https://github.com/owner/repo/pull/9#pullrequestreview-555",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/pulls/9/reviews",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          body: "## Round 1\n\nOne finding.",
          commit_id: "abc123",
          event: "COMMENT",
          comments: [{ path: "a.go", line: 42, side: "RIGHT", body: "unchecked error" }],
        }),
      }),
    );
  });

  it("refuses inline comments without a commitId to anchor them to", async () => {
    await expect(
      createPullRequestReview("tok", "owner", "repo", 9, {
        body: "x",
        comments: [{ path: "a.go", line: 1, body: "y" }],
      }),
    ).rejects.toThrow(/need a commitId/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts undefined comments when none are given", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(201, {
        id: 556,
        html_url: "https://github.com/owner/repo/pull/9#pullrequestreview-556",
      }),
    );
    await createPullRequestReview("tok", "owner", "repo", 9, {
      body: "Review complete — no findings.",
      commitId: "abc123",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/pulls/9/reviews",
      expect.objectContaining({
        body: JSON.stringify({
          body: "Review complete — no findings.",
          commit_id: "abc123",
          event: "COMMENT",
          comments: undefined,
        }),
      }),
    );
  });

  // Hermes review, PR #738 — an empty `comments` array (not `undefined`)
  // survives JSON.stringify (only `undefined` properties are dropped), and
  // GitHub 422s a review whose `comments` key is present but empty.
  it("treats an empty comments array the same as none, not as an empty comments key", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 557, html_url: "u" }));
    await createPullRequestReview("tok", "owner", "repo", 9, {
      body: "b",
      commitId: "abc123",
      comments: [],
    });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).comments).toBeUndefined();
  });

  // Hermes review, PR #738 — GitHub's own documented default for a review
  // comment's `side` is "RIGHT", so omitting it (rather than us guessing a
  // default) does exactly what a caller who deliberately left it out wants,
  // with no risk of second-guessing a LEFT-only anchor on a deleted line.
  it("omits side entirely when a comment doesn't set one, rather than defaulting it", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 558, html_url: "u" }));
    await createPullRequestReview("tok", "owner", "repo", 9, {
      body: "b",
      commitId: "abc123",
      comments: [{ path: "a.go", line: 1, body: "b" }],
    });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).comments).toEqual([
      { path: "a.go", line: 1, body: "b" },
    ]);
  });

  // #737 — event defaults to COMMENT (the self-review constraint
  // createPullRequestReview's own doc comment documents: GitHub 422s
  // APPROVE/REQUEST_CHANGES from a PR's own author, so a caller with the
  // primary token must never pass anything else) when the caller doesn't
  // specify one at all.
  it("defaults event to COMMENT when the caller doesn't specify one", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 1, html_url: "u" }));
    await createPullRequestReview("tok", "owner", "repo", 9, { body: "b", commitId: "c" });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).event).toBe("COMMENT");
  });

  // #737 — a gating event IS now a valid parameter, for the reviewer
  // identity's own calls (task-github-sync.ts's postReviewFindingsComment).
  // This function has no way to know which identity `token` authenticates
  // as, so it doesn't (and can't) enforce which token pairs with which
  // event — that contract lives at the caller.
  it.each(["APPROVE", "REQUEST_CHANGES"] as const)(
    "sends an explicit %s event through unchanged",
    async (event) => {
      fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 1, html_url: "u" }));
      await createPullRequestReview("tok", "owner", "repo", 9, { body: "b", commitId: "c", event });
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string).event).toBe(event);
    },
  );

  it("createPullRequestReview maps a 422 to a plain GitHubApiError (caller does the retry-without-anchors fallback)", async () => {
    fetchMock.mockResolvedValueOnce(
      textResponse(422, "Validation Failed: line must be part of the diff"),
    );
    await expect(
      createPullRequestReview("tok", "owner", "repo", 9, {
        body: "b",
        commitId: "c",
        comments: [{ path: "a.go", line: 9999, body: "out of diff" }],
      }),
    ).rejects.toThrow(GitHubApiError);
  });

  // #737 — the aggregate verdict `attemptMerge`'s "blocked" arm reads to
  // tell a missing/stale required review apart from a red required check.
  describe("getPullRequestReviewDecision (#737)", () => {
    it.each(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"] as const)(
      "returns %s straight through",
      async (decision) => {
        fetchMock.mockResolvedValueOnce(
          jsonResponse(200, {
            data: { repository: { pullRequest: { reviewDecision: decision } } },
          }),
        );
        const result = await getPullRequestReviewDecision("tok", "owner", "repo", 9);
        expect(result).toBe(decision);
      },
    );

    it("returns null when GitHub reports no review decision at all (no review requirement configured)", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          data: { repository: { pullRequest: { reviewDecision: null } } },
        }),
      );
      const result = await getPullRequestReviewDecision("tok", "owner", "repo", 9);
      expect(result).toBeNull();
    });

    it("returns null (rather than throwing) if GitHub ever adds a value this doesn't recognize", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          data: { repository: { pullRequest: { reviewDecision: "SOME_FUTURE_VALUE" } } },
        }),
      );
      const result = await getPullRequestReviewDecision("tok", "owner", "repo", 9);
      expect(result).toBeNull();
    });

    it("returns null when the PR/repo isn't found, without throwing", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: { repository: null } }));
      const result = await getPullRequestReviewDecision("tok", "owner", "repo", 9);
      expect(result).toBeNull();
    });

    it("posts the expected GraphQL query with owner/repo/number as variables", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          data: { repository: { pullRequest: { reviewDecision: "APPROVED" } } },
        }),
      );
      await getPullRequestReviewDecision("tok", "owner", "repo", 9);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(init.body as string);
      expect(body.variables).toEqual({ owner: "owner", repo: "repo", number: 9 });
    });

    it("maps a 403 to GitHubWriteScopeError, same as every other GraphQL call", async () => {
      fetchMock.mockResolvedValueOnce(textResponse(403, "Resource not accessible by integration"));
      await expect(getPullRequestReviewDecision("tok", "owner", "repo", 9)).rejects.toBeInstanceOf(
        GitHubWriteScopeError,
      );
    });
  });

  it("fetchPullRequestReviewThreads posts a GraphQL query with owner/repo/number and returns viewerLogin (stripped of its [bot] suffix) plus threads", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        data: {
          viewer: { login: "mullion-bot[bot]" },
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 1,
                nodes: [
                  {
                    isResolved: false,
                    comments: {
                      totalCount: 1,
                      nodes: [
                        {
                          author: { login: "octocat", __typename: "User" },
                          authorAssociation: "OWNER",
                          createdAt: "2026-08-20T10:00:00Z",
                          path: "src/foo.ts",
                          line: 42,
                          body: "Please fix this null check.",
                          pullRequestReview: { state: "APPROVED" },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      }),
    );

    const result = await fetchPullRequestReviewThreads("tok", "owner", "repo", 9);

    expect(String(fetchMock.mock.calls[0][1]?.body)).toContain("authorAssociation");
    expect(String(fetchMock.mock.calls[0][1]?.body)).toContain("__typename");
    expect(result.threads[0].comments[0]).toMatchObject({
      authorType: "User",
      authorAssociation: "OWNER",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.github.com/graphql");
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.query).toContain("reviewThreads");
    expect(body.query).toContain("pullRequestReview { state }");
    expect(body.variables).toEqual({
      owner: "owner",
      repo: "repo",
      number: 9,
      threadsFirst: 100,
      commentsFirst: 50,
    });
    expect(result).toEqual({
      viewerLogin: "mullion-bot",
      truncated: false,
      threads: [
        {
          isResolved: false,
          comments: [
            {
              author: "octocat",
              authorType: "User",
              authorAssociation: "OWNER",
              createdAt: "2026-08-20T10:00:00Z",
              path: "src/foo.ts",
              line: 42,
              body: "Please fix this null check.",
              reviewState: "APPROVED",
            },
          ],
        },
      ],
    });
  });

  it("fetchPullRequestReviewThreads reads a comment with no review as reviewState null", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        data: {
          viewer: { login: "mullion-bot[bot]" },
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 1,
                nodes: [
                  {
                    id: "T1",
                    isResolved: false,
                    comments: {
                      totalCount: 1,
                      nodes: [
                        {
                          author: { login: "octocat" },
                          createdAt: "2026-08-20T10:00:00Z",
                          path: "src/foo.ts",
                          line: 1,
                          body: "orphan",
                          pullRequestReview: null,
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      }),
    );

    const result = await fetchPullRequestReviewThreads("tok", "owner", "repo", 9);

    expect(result.threads[0].comments[0].reviewState).toBeNull();
  });

  it("fetchPullRequestReviewThreads returns an empty result when the PR/repo isn't found, without throwing", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { data: { viewer: { login: "mullion-bot[bot]" }, repository: null } }),
    );
    const result = await fetchPullRequestReviewThreads("tok", "owner", "repo", 9);
    expect(result).toEqual({ viewerLogin: "mullion-bot", threads: [], truncated: false });
  });

  it("fetchPullRequestReviewThreads sets truncated when a page's totalCount exceeds what was fetched", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        data: {
          viewer: { login: "mullion-bot[bot]" },
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 200,
                nodes: [
                  {
                    isResolved: false,
                    comments: { totalCount: 1, nodes: [] },
                  },
                ],
              },
            },
          },
        },
      }),
    );
    const result = await fetchPullRequestReviewThreads("tok", "owner", "repo", 9);
    expect(result.truncated).toBe(true);
  });

  it("fetchPullRequestReviewThreads maps a 403 to GitHubWriteScopeError, same as every REST write", async () => {
    fetchMock.mockResolvedValueOnce(textResponse(403, "Resource not accessible by integration"));
    await expect(fetchPullRequestReviewThreads("tok", "owner", "repo", 9)).rejects.toBeInstanceOf(
      GitHubWriteScopeError,
    );
  });

  describe("fetchViewerLogin", () => {
    it("strips a GitHub App installation token's [bot] suffix so the result matches author.login elsewhere", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { data: { viewer: { login: "mullion-reviewer[bot]" } } }),
      );
      await expect(fetchViewerLogin("tok")).resolves.toBe("mullion-reviewer");
    });

    it("leaves a PAT/OAuth human login untouched", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { data: { viewer: { login: "octocat" } } }),
      );
      await expect(fetchViewerLogin("tok")).resolves.toBe("octocat");
    });

    it("returns null when GitHub reports no viewer", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: { viewer: null } }));
      await expect(fetchViewerLogin("tok")).resolves.toBeNull();
    });
  });
});

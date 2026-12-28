import { GIT_CLONE_TIMEOUT_MS } from "../../src/services/git-run.js";
import { describe, it, expect, vi } from "vitest";
import {
  client,
  fetchMock,
  jsonResponse,
  useRemoteHostClientFetch,
} from "../helpers/remote-host-client-harness.js";

// RemoteHostClient's git facet (remote-host-git.ts) and the task-git proxy
// calls, reached through the client; split out of remote-host-client.test.ts
// (#3705).
vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestViaChannel: (await import("../helpers/remote-host-channel-mock.js")).requestViaChannelMock,
}));

const { HostUnreachableError, HostRequestError } =
  await import("../../src/services/remote-host-client.js");
const { GIT_MUTATION_REQUEST_TIMEOUT_MS } = await import("../../src/services/remote-host-git.js");

describe("RemoteHostClient", () => {
  useRemoteHostClientFetch();

  it("resolves a remote project's github owner/repo via /internal/github-repo (issue #27)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { owner: "o", repo: "r" }));
    await expect(client().git.githubRepo("/x/y")).resolves.toEqual({ owner: "o", repo: "r" });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/github-repo?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  it("resolves null when the agent finds no github.com remote", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, null));
    await expect(client().git.githubRepo("/x/y")).resolves.toBeNull();
  });

  it("resolves a remote project's current branch via /internal/git-branch (issue #96)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, "main"));
    await expect(client().git.branch("/x/y")).resolves.toBe("main");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branch?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  it("resolves a remote project's git status via /internal/git-status (issue #76)", async () => {
    const status = {
      branch: "main",
      hash: "abc1234",
      ahead: 0,
      behind: 0,
      files: [],
      isClean: true,
      hasConflicts: false,
    };
    // { isRepo, status } envelope, not a bare GitStatus — see
    // /internal/git-status's own comment on why: it lets the primary tell
    // "not a repo" apart from "repo exists but git status failed
    // transiently" for a remote host too.
    fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, status }));
    await expect(client().git.status("/x/y")).resolves.toEqual({ isRepo: true, status });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-status?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  describe("git.status problem passthrough (issue #1612)", () => {
    it("passes a valid problem through", async () => {
      const problem = { reason: "bare-repo", message: "bare" };
      fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, status: null, problem }));
      await expect(client().git.status("/x")).resolves.toEqual({
        isRepo: true,
        status: null,
        problem,
      });
    });

    it("drops a malformed problem and caps an over-long message", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          isRepo: true,
          status: null,
          problem: { reason: "nope", message: "x" },
        }),
      );
      await expect(client().git.status("/x")).resolves.toEqual({
        isRepo: true,
        status: null,
      });

      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          isRepo: true,
          status: null,
          problem: { reason: "failed", message: "y".repeat(1000) },
        }),
      );
      const result = await client().git.status("/x");
      expect(result.problem?.message).toHaveLength(300);
    });
  });

  // #484 — opts.fresh appends &fresh=1 and requests the same cache-bypassing
  // read task-promote.ts's dirty-tree gate needs; every other caller omits
  // it and keeps the cached read (unchanged from the test right above).
  it("git.status({fresh:true}) appends &fresh=1", async () => {
    const status = {
      branch: "main",
      hash: "abc1234",
      ahead: 0,
      behind: 0,
      files: [],
      isClean: false,
      hasConflicts: false,
    };
    fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, status }));
    await expect(client().git.status("/x/y", { fresh: true })).resolves.toEqual({
      isRepo: true,
      status,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-status?cwd=%2Fx%2Fy&fresh=1",
      expect.anything(),
    );
  });

  describe("#484 — task-git proxy methods (host-git.ts's remote branch)", () => {
    it("git.baseRef hits /internal/git-base-ref and returns { baseRef, sha } verbatim", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { baseRef: "origin/main", sha: "deadbeef" }));
      await expect(client().git.baseRef("/x/y")).resolves.toEqual({
        baseRef: "origin/main",
        sha: "deadbeef",
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-base-ref?cwd=%2Fx%2Fy",
        expect.anything(),
      );
    });

    it("git.baseRef asks for the merge answer with merge=1", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { baseRef: "origin/main", sha: "deadbeef" }));
      await client().git.baseRef("/x/y", "abc", { merge: true });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-base-ref?cwd=%2Fx%2Fy&head=abc&merge=1",
        expect.anything(),
      );
    });

    it("git.baseRef asks whether the head moved to a newer base with since", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { baseRef: "origin/main", sha: "deadbeef" }));
      await client().git.baseRef("/x/y", "abc", { since: "def" });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-base-ref?cwd=%2Fx%2Fy&head=abc&since=def",
        expect.anything(),
      );
    });

    it("git.pushBranch POSTs {cwd, branch, token} to /internal/git-push and returns the PushResult", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
      await expect(client().git.pushBranch("/x/y", "mullion/task-1", "ghp_token")).resolves.toEqual(
        { ok: true },
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-push",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ cwd: "/x/y", branch: "mullion/task-1", token: "ghp_token" }),
        }),
      );
    });

    it("git.pushBranch passes behindRemote through", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { ok: true, behindRemote: true }));
      await expect(client().git.pushBranch("/x/y", "mullion/task-1", "ghp_token")).resolves.toEqual(
        { ok: true, behindRemote: true },
      );
    });

    it("git.clone POSTs {url, name, token} to /internal/git-clone with a request timeout above the agent's clone budget", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(async () =>
        jsonResponse(200, { ok: true, cwd: "/r/w", defaultBranch: "main", reused: false }),
      );
      try {
        await expect(client().git.clone("https://h/o/w.git", "w", "tok")).resolves.toEqual({
          ok: true,
          cwd: "/r/w",
          defaultBranch: "main",
          reused: false,
        });
        expect(fetchMock).toHaveBeenCalledWith(
          "http://example.invalid:1234/internal/git-clone",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ url: "https://h/o/w.git", name: "w", token: "tok" }),
          }),
        );
        expect(timeout).toHaveBeenCalledWith(GIT_CLONE_TIMEOUT_MS + 60_000);
        await client().git.clone("https://h/o/w.git", "w");
        expect(fetchMock).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({
            body: JSON.stringify({ url: "https://h/o/w.git", name: "w" }),
          }),
        );
      } finally {
        timeout.mockRestore();
      }
    });

    it("git.clearOrphanedTaskWorktree returns the agent's own result (#4350)", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { cleared: false, reason: "dirty" }));
      await expect(
        client().git.clearOrphanedTaskWorktree("/r", "/r/w", "mullion/task-1-a"),
      ).resolves.toEqual({ cleared: false, reason: "dirty" });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-worktree/clear-orphan",
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("resolveRunSetup POSTs the recipe to /internal/run-setup with a timeout above the run budget, and resolveSetupLog GETs the log", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(async () =>
        jsonResponse(200, { outcome: "ok", exitCode: 0, logPath: "/s/1.setup.log" }),
      );
      try {
        await expect(client().sessions.runSetup("/r/wt", "npm ci", "1")).resolves.toEqual({
          outcome: "ok",
          exitCode: 0,
          logPath: "/s/1.setup.log",
        });
        expect(fetchMock).toHaveBeenCalledWith(
          "http://example.invalid:1234/internal/run-setup",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ cwd: "/r/wt", recipe: "npm ci", logKey: "1" }),
          }),
        );
        expect(timeout).toHaveBeenLastCalledWith(15 * 60 * 1000 + 60_000);
      } finally {
        timeout.mockRestore();
      }
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "log", truncated: false }));
      await expect(client().sessions.setupLog("a b")).resolves.toEqual({
        content: "log",
        truncated: false,
      });
      expect(fetchMock).toHaveBeenLastCalledWith(
        "http://example.invalid:1234/internal/setup-log?logKey=a%20b",
        expect.anything(),
      );
    });

    it("resolveTaskWorktreeDirs unwraps /internal/git-worktree/task-dirs's { dirs } envelope to a bare string[]", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, { dirs: ["/x/y/.mullion-worktrees/mullion-task-1"] }),
      );
      await expect(client().sessions.taskWorktreeDirs("/x/y")).resolves.toEqual([
        "/x/y/.mullion-worktrees/mullion-task-1",
      ]);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-worktree/task-dirs?cwd=%2Fx%2Fy",
        expect.anything(),
      );
    });

    it("resolveResumeTaskWorktree POSTs {cwd, branchName, fromOrigin} to /internal/git-worktree/resume", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          path: "/x/y/.mullion-worktrees/mullion-task-1",
          branch: "mullion/task-1",
        }),
      );
      await expect(client().sessions.resumeTaskWorktree("/x/y", "mullion/task-1")).resolves.toEqual(
        {
          path: "/x/y/.mullion-worktrees/mullion-task-1",
          branch: "mullion/task-1",
        },
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-worktree/resume",
        expect.objectContaining({
          method: "POST",
          // Issue #3194 — `fromOrigin` is always on the wire: `false` for the
          // ordinary resume (the branch is on the host already) and `true`
          // for a retry that was re-placed onto this host. The `true` half
          // lives in remote-host-client-from-origin.test.ts.
          body: JSON.stringify({ cwd: "/x/y", branchName: "mullion/task-1", fromOrigin: false }),
        }),
      );
    });

    it("resolveResumeTaskWorktree resolves null (not an error) for a git-level resume failure", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, null));
      await expect(
        client().sessions.resumeTaskWorktree("/x/y", "mullion/task-1"),
      ).resolves.toBeNull();
    });

    // #760
    it("resolveReadTaskReviewFindings GETs /internal/task-review-findings and unwraps { content }", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "## Round 0\n\nLooks good." }));
      await expect(client().sessions.readTaskReviewFindings(7, 0)).resolves.toBe(
        "## Round 0\n\nLooks good.",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-review-findings?taskId=7&round=0",
        expect.anything(),
      );
    });

    it("resolveReadTaskReviewFindings resolves null (not an error) for a genuinely absent file — a real 200 response", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: null }));
      await expect(client().sessions.readTaskReviewFindings(7, 0)).resolves.toBeNull();
    });

    // #760's own stated safety requirement — the #590 lesson (HostRequestError
    // covers ANY 4xx, not just 404) applies directly here: a peer build too
    // old to have this route returns a genuine 404, which must throw, never
    // resolve to `null` the way a real "file absent" response does above. A
    // caller that collapsed these two would misread "this peer doesn't even
    // have the route" as "the review wrote nothing" and post a false
    // inconclusive comment.
    it("resolveReadTaskReviewFindings throws HostRequestError (not null) on a 404 — a peer build too old to have this route (version skew)", async () => {
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(client().sessions.readTaskReviewFindings(7, 0)).rejects.toThrow(
        HostRequestError,
      );
    });

    it("resolveReadTaskReviewFindings throws HostUnreachableError on a network failure, same as every other call", async () => {
      fetchMock.mockRejectedValue(new TypeError("fetch failed"));
      await expect(client().sessions.readTaskReviewFindings(7, 0)).rejects.toThrow(
        HostUnreachableError,
      );
    });

    it("resolveDeleteTaskReviewFindings DELETEs /internal/task-review-findings with taskId/round", async () => {
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
      await client().sessions.deleteTaskReviewFindings(7, 0);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-review-findings?taskId=7&round=0",
        expect.objectContaining({ method: "DELETE" }),
      );
    });

    // #778 — mirrors resolveReadTaskReviewFindings's own shape/tests exactly.
    it("resolveReadTaskCommitTitle GETs /internal/task-commit-title and unwraps { content }", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "fix: handle the edge case" }));
      await expect(client().sessions.readTaskCommitTitle(7)).resolves.toBe(
        "fix: handle the edge case",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-commit-title?taskId=7",
        expect.anything(),
      );
    });

    it("resolveReadTaskCommitTitle resolves null (not an error) for a genuinely absent file — a real 200 response", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: null }));
      await expect(client().sessions.readTaskCommitTitle(7)).resolves.toBeNull();
    });

    it("resolveReadTaskCommitTitle throws HostRequestError (not null) on a 404 — a peer build too old to have this route (version skew)", async () => {
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(client().sessions.readTaskCommitTitle(7)).rejects.toThrow(HostRequestError);
    });

    it("resolveReadTaskCommitTitle throws HostUnreachableError on a network failure, same as every other call", async () => {
      fetchMock.mockRejectedValue(new TypeError("fetch failed"));
      await expect(client().sessions.readTaskCommitTitle(7)).rejects.toThrow(HostUnreachableError);
    });

    it("resolveReadTaskRereviewRequest GETs /internal/task-rereview-request and unwraps { content }", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "grew into a refactor" }));
      await expect(client().sessions.readTaskRereviewRequest(7, 1234)).resolves.toBe(
        "grew into a refactor",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-rereview-request?taskId=7&key=1234",
        expect.anything(),
      );
    });

    it("resolveReadTaskRereviewRequest resolves null for an absent file, and throws (not null) on a 404 from an old peer", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: null }));
      await expect(client().sessions.readTaskRereviewRequest(7, 1234)).resolves.toBeNull();
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(client().sessions.readTaskRereviewRequest(7, 1234)).rejects.toThrow(
        HostRequestError,
      );
    });

    // These four calls each wrap an agent-side git shell-out well above
    // REQUEST_TIMEOUT_MS's 5s default (git-push.ts 30s, git-refs.ts up to
    // ~50s across its chained calls, git-worktree.ts 15s) — without an
    // override, this client would raise HostUnreachableError while the
    // agent's own git call is still running, e.g. reporting push-failed on
    // a branch that actually landed. See the constants' own comments.
    it("gives each task-git proxy call a longer timeout than an ordinary request", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { ok: true })));

      await client().config.discover();
      const defaultTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().git.pushBranch("/x", "mullion/task-1", "tok");
      const pushTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().git.baseRef("/x");
      const baseRefTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().sessions.resumeTaskWorktree("/x", "mullion/task-1");
      const resumeTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().git.status("/x", { fresh: true });
      const freshStatusTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      expect(pushTimeout).toBeGreaterThan(defaultTimeout);
      expect(baseRefTimeout).toBeGreaterThan(defaultTimeout);
      expect(resumeTimeout).toBeGreaterThan(defaultTimeout);
      expect(freshStatusTimeout).toBeGreaterThan(defaultTimeout);
      // No fixed ordering asserted between the four — each is sized off its
      // own agent-side budget (git-push.ts/git-refs.ts/git-worktree.ts/
      // git-status.ts's own GIT_TIMEOUT_MS constants), which move
      // independently of each other. Push is now the largest of the four
      // (#722/#725 — its 120s single-op budget was raised so `--no-verify`
      // doesn't also have to cover a slow target-repo pre-push hook), having
      // previously been smaller than base-ref's ~50s chained-calls budget —
      // asserting one specific ordering here just makes this test brittle
      // against either budget changing for an unrelated reason.

      timeoutSpy.mockRestore();
    });

    // A pull on the agent can outlast the mutation limit, a finish most of all.
    it("gives pull and pull-finish 35 minutes", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, {})));
      await client().git.pull("/x");
      await client().git.finishPull("/x");
      expect(timeoutSpy.mock.calls).toEqual([[35 * 60_000], [35 * 60_000]]);
      timeoutSpy.mockRestore();
    });

    // Issue #4783 — one limit for every request that changes a checkout.
    it.each<[string, (c: ReturnType<typeof client>) => Promise<unknown>]>([
      ["create", (c) => c.git.createWorktree("/x", "main", "seed")],
      ["checkout", (c) => c.git.checkoutBranchWorktree("/x", "main")],
      ["resume", (c) => c.sessions.resumeTaskWorktree("/x", "mullion/task-1")],
      [
        "repair",
        (c) =>
          c.git.repairTaskWorktree({ cwd: "/x", worktreePath: "/x/w", branchName: "mullion/t" }),
      ],
      ["remove", (c) => c.git.removeWorktreeIfClean("/x/w")],
      ["remove-listed", (c) => c.git.removeListedWorktree("/x", "/x/w")],
      ["remove-leftover", (c) => c.git.removeLeftoverWorktree("/x", "w", false)],
      ["force-remove", (c) => c.git.removeWorktree("/x/w")],
      ["clear-stale", (c) => c.git.clearStalePreviewWorktree("/x", "/x/w")],
      ["clear-orphan", (c) => c.git.clearOrphanedTaskWorktree("/x", "/x/w", "mullion/t")],
      ["prune-metadata", (c) => c.git.pruneWorktreeMetadata("/x")],
      ["commit-wip", (c) => c.git.commitWipChanges("/x")],
      ["resync", (c) => c.git.resyncStaleWorktree("/x", "main")],
      ["retire-setup", (c) => c.git.retireSetupWorktree("/x", "/x/w", "main", false)],
      ["rebase", (c) => c.git.rebase("/x", "main")],
      ["rebase-remote", (c) => c.git.rebaseRemote("/x", "feature", "main")],
      ["branch-pull", (c) => c.git.branchPull("/x", "main", null)],
      ["sync", (c) => c.git.syncWorktree("/x/w", "main")],
      ["branch-checkout", (c) => c.git.checkout("/x", "main")],
      ["branch-create", (c) => c.git.branchCreate("/x", "feature", "main")],
      ["adopt-remote", (c) => c.git.adoptRemoteHead("/x", "feature", "abc123")],
      ["reattach", (c) => c.git.reattachTaskBranch("/x", "mullion/t")],
      ["ensure-branch", (c) => c.git.ensureBranch("/x", "feature")],
      ["fork-preview-branch", (c) => c.git.fetchForkPreviewBranch("/x", 1)],
    ])("gives %s the mutation limit", async (_name, call) => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { ok: true })));
      try {
        await call(client());
        expect(timeoutSpy).toHaveBeenLastCalledWith(GIT_MUTATION_REQUEST_TIMEOUT_MS);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it("git.adoptRemoteHead POSTs to /internal/git-adopt-remote, and the checkTaskWorktree read keeps its 165 s limit", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { ok: true })));
      try {
        await client().git.adoptRemoteHead("/x", "feature", "abc123");
        expect(fetchMock).toHaveBeenLastCalledWith(
          "http://example.invalid:1234/internal/git-adopt-remote",
          expect.objectContaining({ method: "POST" }),
        );
        await client().git.checkTaskWorktree("/x/w");
        expect(fetchMock).toHaveBeenLastCalledWith(
          "http://example.invalid:1234/internal/git-task-worktree/check?worktreePath=%2Fx%2Fw",
          expect.anything(),
        );
        expect(timeoutSpy).toHaveBeenLastCalledWith(165_000);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it("resolveRunGenerationTurn posts the full {cwd, slug, baseRef, agentCommand, prompt, timeoutMs} body and returns the outcome-discriminated result verbatim", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { outcome: "ok", stdout: "generated text" }));

      await expect(
        client().sessions.runGenerationTurn(
          "/x",
          "demo",
          "origin/main",
          "claude",
          "the prompt",
          300_000,
        ),
      ).resolves.toEqual({ outcome: "ok", stdout: "generated text" });

      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/run-generation-turn",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            cwd: "/x",
            slug: "demo",
            baseRef: "origin/main",
            agentCommand: "claude",
            prompt: "the prompt",
            timeoutMs: 300_000,
          }),
        }),
      );
    });

    // Issue #1101 — scaffold-generate.ts's own DEFAULT_GENERATION_TIMEOUT_MS
    // is 5 minutes (one real, non-interactive agent CLI turn), well above
    // every other timeout constant in this file (GIT_PUSH_REQUEST_TIMEOUT_MS
    // tops out at 140s) — resolveRunGenerationTurn needs its own,
    // independently-sized network timeout that stays comfortably above that
    // 5-minute agent-side budget, not a reuse of a neighboring constant sized
    // for a single git shell-out.
    it("sizes resolveRunGenerationTurn's own timeout well above scaffold-generate.ts's DEFAULT_GENERATION_TIMEOUT_MS", async () => {
      const { DEFAULT_GENERATION_TIMEOUT_MS } =
        await import("../../src/services/scaffold-generate.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse(200, { outcome: "ok", stdout: "done" })),
      );

      await client().sessions.runGenerationTurn("/x", "demo", "HEAD", "claude", "prompt", 300_000);
      const generationTurnTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      // Exact margin, not just "greater than" — a mullion-reviewer pass on
      // PR #1134 noted a bare ">" check would still pass even if a future
      // bump to DEFAULT_GENERATION_TIMEOUT_MS silently ate into the
      // (worktree lifecycle + 60s network) margin the constant's own
      // comment documents. This pins that margin exactly.
      expect(generationTurnTimeout).toBe(DEFAULT_GENERATION_TIMEOUT_MS + 310_000 + 60_000);

      timeoutSpy.mockRestore();
    });

    it("gives git.status, fresh or not, more than the agent's own 5 s git limit (#4328)", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse(200, { isRepo: false, status: null })),
      );

      await client().git.status("/x");
      expect(timeoutSpy.mock.calls.at(-1)?.[0]).toBe(10_000);

      await client().git.status("/x", { fresh: true });
      expect(timeoutSpy.mock.calls.at(-1)?.[0]).toBe(10_000);
      timeoutSpy.mockRestore();
    });
  });

  it("resolves a remote project's branches and worktrees via /internal/git-branches (issue #162)", async () => {
    const result = {
      branches: [{ name: "main", isCurrent: true }],
      worktrees: [{ path: "/x/y", branch: "main", isMain: true }],
    };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().git.branches("/x/y")).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branches?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  // Issue #442 — mirrors the public route's own `?detail=1` opt-in.
  it("appends &detail=1 to /internal/git-branches only when detail is truthy", async () => {
    const emptyResult = { branches: [], worktrees: [], remoteBranches: [] };
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, emptyResult)));
    await client().git.branches("/x/y", true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branches?cwd=%2Fx%2Fy&detail=1",
      expect.anything(),
    );

    fetchMock.mockClear();
    await client().git.branches("/x/y", false);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branches?cwd=%2Fx%2Fy",
      expect.anything(),
    );
  });

  it("asks for a subdirectory's worktrees with &fromSubdirectory=1", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { worktrees: [] }));
    await client().git.worktreesFromSubdirectory("/x/y");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branches?cwd=%2Fx%2Fy&fromSubdirectory=1",
      expect.anything(),
    );
  });

  it("runs the guarded checkout / create / rebase on the agent (issue #1672)", async () => {
    const result = { ok: false, reason: "dirty-tree" };
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, result)));
    await expect(client().git.checkout("/x/y", "feature")).resolves.toEqual(result);
    await expect(client().git.branchCreate("/x/y", "topic", "origin/main", true)).resolves.toEqual(
      result,
    );
    await expect(client().git.rebase("/x/y", "origin/main")).resolves.toEqual(result);
    const calls = fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).body]);
    expect(calls).toEqual([
      [
        "http://example.invalid:1234/internal/git-checkout",
        JSON.stringify({ cwd: "/x/y", branch: "feature" }),
      ],
      [
        "http://example.invalid:1234/internal/git-branch-create",
        JSON.stringify({ cwd: "/x/y", name: "topic", startPoint: "origin/main", checkout: true }),
      ],
      [
        "http://example.invalid:1234/internal/git-rebase",
        JSON.stringify({ cwd: "/x/y", onto: "origin/main" }),
      ],
    ]);
  });

  it("deletes a remote branch via /internal/git-branch-delete (issue #442)", async () => {
    const result = { deleted: true };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().git.deleteBranch("/x/y", "feature", true)).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branch-delete",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ cwd: "/x/y", name: "feature", force: true }),
      }),
    );
  });

  it("removes a remote listed worktree via /internal/git-worktree/remove-listed (issue #442)", async () => {
    const result = { removed: true };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(
      client().git.removeListedWorktree("/x/y", "/x/y/.mullion-worktrees/foo", true),
    ).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/remove-listed",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          cwd: "/x/y",
          worktreePath: "/x/y/.mullion-worktrees/foo",
          force: true,
        }),
      }),
    );
  });

  it("sends the cut-off removals to finish along with the orphans to prune (#2220)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { removed: [], skipped: [] }));
    await client().git.pruneWorktrees("/x/y", ["/x/y/o"], ["/x/y/o"]);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/prune",
      expect.objectContaining({
        body: JSON.stringify({
          cwd: "/x/y",
          orphanPaths: ["/x/y/o"],
          finishRemovalPaths: ["/x/y/o"],
        }),
      }),
    );
  });

  it("prunes remote worktree metadata via /internal/git-worktree/prune-metadata (issue #442)", async () => {
    const result = { pruned: true };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().git.pruneWorktreeMetadata("/x/y")).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/prune-metadata",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ cwd: "/x/y" }),
      }),
    );
  });

  it("checks out a remote dock-preview branch via /internal/git-worktree/checkout (issue #345)", async () => {
    const result = { path: "/x/y/.mullion-worktrees/dock-preview-main-abc123", branch: "main" };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().git.checkoutBranchWorktree("/x/y", "main")).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/checkout",
      expect.objectContaining({
        method: "POST",
        // #3620 — always asks for git's reason on a failure.
        body: JSON.stringify({ cwd: "/x/y", branch: "main", reportFailure: true }),
      }),
    );
  });

  it("returns null when a remote checkout fails for a git-level reason (issue #345)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, null));
    await expect(client().git.checkoutBranchWorktree("/x/y", "no-such-branch")).resolves.toBe(null);
  });

  it("force-removes a remote dock-preview worktree via /internal/git-worktree/force-remove, unwrapping {removed} (issue #345)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { removed: true }));
    await expect(client().git.removeWorktree("/x/y/.mullion-worktrees/foo", "/x/y")).resolves.toBe(
      true,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/force-remove",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          worktreePath: "/x/y/.mullion-worktrees/foo",
          parentCwd: "/x/y",
        }),
      }),
    );
  });

  it("syncs a remote dock-preview worktree via /internal/git-worktree/sync, unwrapping {synced} (issue #345)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { synced: false }));
    await expect(client().git.syncWorktree("/x/y/.mullion-worktrees/foo", "main")).resolves.toBe(
      false,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/sync",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ worktreePath: "/x/y/.mullion-worktrees/foo", branch: "main" }),
      }),
    );
  });

  it("resolves a remote session's diff stats via /internal/git-diff (issue #202)", async () => {
    const stats = { filesChanged: 2, insertions: 5, deletions: 1 };
    // { isRepo, stats } envelope, same "durable vs. transient" reasoning as
    // git.status's own { isRepo, status } above.
    fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, stats }));
    await expect(client().git.diffStats("/x/y")).resolves.toEqual({ isRepo: true, stats });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-diff?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  it("asks /internal/git-diff for a fresh read when the workflow-change gate needs one", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        isRepo: true,
        stats: { filesChanged: 0, insertions: 0, deletions: 0, workflowFiles: [] },
      }),
    );
    await client().git.diffStats("/x/y", "AUTO", { fresh: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-diff?cwd=%2Fx%2Fy&base=AUTO&fresh=1",
      expect.anything(),
    );
  });

  // `git fsck`, which has a 30s budget of its own (git-doctor.ts's
  // GIT_TIMEOUT_MS), so the proxy's default 5s would abandon the request
  // while the agent is still working and report a perfectly healthy host as
  // unreachable. The call carries its own budget for exactly that reason.
  describe("git.health (issue #1851)", () => {
    it("asks the agent for the clone's health, with a budget that outlives its fsck", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          gitDir: "/x/.git",
          zeroByteObjects: [],
          otherZeroByteFiles: [],
          fsckErrors: [],
          healthy: true,
          timedOut: false,
        }),
      );
      try {
        const health = await client().git.health("/x/y");
        expect(health.healthy).toBe(true);
        expect(health.timedOut).toBe(false);
        expect(fetchMock.mock.calls[0][0]).toBe(
          "http://example.invalid:1234/internal/git-health?cwd=%2Fx%2Fy",
        );
        // Comfortably above the 30s the agent's own fsck may take, and above
        // the 5s default this call would otherwise have inherited.
        expect(timeoutSpy).toHaveBeenLastCalledWith(75_000);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it("surfaces an agent that REJECTED the request as a HostRequestError, not an unreachable host", async () => {
      fetchMock.mockResolvedValue(jsonResponse(404, "no such route"));
      await expect(client().git.health("/x/y")).rejects.toBeInstanceOf(HostRequestError);
    });
  });

  describe("git.changedFiles (issue #4317)", () => {
    it("asks with a budget above the agent's sequential git reads", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockResolvedValue(jsonResponse(200, { changes: null }));
      try {
        await client().git.changedFiles({ cwd: "/x/y", baseSha: "a".repeat(40) });
        // Two 10s ref reads, up to three default-branch lookups and a 15s diff.
        expect(timeoutSpy).toHaveBeenLastCalledWith(80_000);
      } finally {
        timeoutSpy.mockRestore();
      }
    });
  });

  // Issue #1896 — the clone REPAIR on the agent that hosts the clone, and
  // the read-only plan of what it would do.
  describe("git.repair (issue #1896)", () => {
    it("asks the agent for the plan, without confirming anything", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          gitDir: "/x/.git",
          quarantine: ["abc"],
          willFetch: true,
          indexesToRebuild: ["/x/y"],
          indexesToSkip: [],
          actionable: true,
        }),
      );
      try {
        const plan = await client().git.repair("/x/y");
        expect((plan as { actionable: boolean }).actionable).toBe(true);
        expect(fetchMock.mock.calls[0][0]).toBe("http://example.invalid:1234/internal/git-repair");
        const [, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
        expect(init.method).toBe("POST");
        expect(JSON.parse(init.body)).toEqual({ cwd: "/x/y", confirm: false });
        // The repair does more than the check — quarantine, a fetch, the
        // index rebuild and a second fsck — so it needs a bigger budget than
        // even the check's 75s.
        expect(timeoutSpy).toHaveBeenLastCalledWith(180_000);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it("confirms the repair when asked to", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          gitDir: "/x/.git",
          zeroByteObjects: [],
          otherZeroByteFiles: [],
          fsckErrors: [],
          healthy: true,
          timedOut: false,
          quarantine: "/x/.git/gc-quarantine-1",
          quarantined: ["abc"],
          recovered: [],
          unrecovered: [],
          refsRestored: true,
          indexesRebuilt: ["/x/y"],
          indexesSkipped: [],
          whole: true,
        }),
      );
      const outcome = await client().git.repair("/x/y", { confirm: true });
      expect((outcome as { whole: boolean }).whole).toBe(true);
      const [, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
      expect(JSON.parse(init.body)).toEqual({ cwd: "/x/y", confirm: true });
    });

    it("surfaces an agent that REJECTED the repair as a HostRequestError", async () => {
      fetchMock.mockResolvedValue(jsonResponse(404, "no such route"));
      await expect(client().git.repair("/x/y", { confirm: true })).rejects.toBeInstanceOf(
        HostRequestError,
      );
    });
  });
});

describe("git facet POST requests", () => {
  it("send content-type: application/json on every POST method", async () => {
    const { createGitClient } = await import("../../src/services/remote-host-git.js");
    const posts: Array<{ path: string; init: RequestInit }> = [];
    const git = createGitClient({
      request: ((path: string, init?: RequestInit) => {
        if (init?.method === "POST") posts.push({ path, init });
        return Promise.resolve({});
      }) as never,
    });
    // Sweep every method of the facet, so a new POST method that forgets the
    // header fails here without being listed by hand.
    for (const fn of Object.values(git) as Array<(...a: unknown[]) => unknown>) {
      try {
        await fn("/x", "b", "c", "d");
      } catch {
        // dummy arguments may not suit a method; only the requests it made matter
      }
    }
    expect(posts.length).toBeGreaterThanOrEqual(6);
    for (const { path, init } of posts) {
      expect(new Headers(init.headers).get("content-type"), path).toBe("application/json");
    }
  });
});

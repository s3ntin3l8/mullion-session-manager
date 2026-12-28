import { describe, expect, it, vi } from "vitest";
import { createGitClient, type GitRequest } from "../../src/services/remote-host-git.js";

// Issue #2135 — the URL the primary sends to the agent's
// /internal/git-worktree/tip-state.
describe("git.worktreeTipState", () => {
  it("encodes cwd, branch and an optional base into the query", async () => {
    const request = vi.fn().mockResolvedValue({});
    const git = createGitClient({ request: request as unknown as GitRequest });
    await git.worktreeTipState("/x/y z", "mullion/task-1-x");
    await git.worktreeTipState("/x", "b", "origin/main");
    expect(request.mock.calls.map((call) => call[0])).toEqual([
      "/internal/git-worktree/tip-state?cwd=%2Fx%2Fy%20z&branch=mullion%2Ftask-1-x",
      "/internal/git-worktree/tip-state?cwd=%2Fx&branch=b&base=origin%2Fmain",
    ]);
  });

  it("asks /internal/git-contained for a commit (#4338)", async () => {
    const request = vi.fn().mockResolvedValue({});
    const git = createGitClient({ request: request as unknown as GitRequest });
    await git.commitContainment("/x/y z", "a".repeat(40));
    expect(request.mock.calls[0]?.[0]).toBe(
      `/internal/git-contained?cwd=%2Fx%2Fy%20z&sha=${"a".repeat(40)}`,
    );
  });

  it("posts the setup worktree check to the agent (#4422)", async () => {
    const request = vi.fn().mockResolvedValue({ outcome: "replaceable" });
    const git = createGitClient({ request: request as unknown as GitRequest });
    await git.retireSetupWorktree("/repo", "/wt", "mullion/setup-x", true);
    expect(request).toHaveBeenCalledWith(
      "/internal/git-setup-worktree/retire",
      expect.objectContaining({
        body: JSON.stringify({
          cwd: "/repo",
          worktreePath: "/wt",
          branch: "mullion/setup-x",
          keep: true,
        }),
      }),
      expect.any(Number),
    );
  });

  it("passes a dedicated timeout budget to inspectHeadDivergence", async () => {
    const request = vi.fn().mockResolvedValue({ canAdopt: false, unknown: false });
    const git = createGitClient({ request: request as unknown as GitRequest });
    await git.inspectHeadDivergence("/repo", "mullion/task-1-x", "a".repeat(40));
    expect(request).toHaveBeenCalledWith(
      `/internal/git-head-divergence?cwd=%2Frepo&branch=mullion%2Ftask-1-x&sha=${"a".repeat(40)}`,
      undefined,
      155_000,
    );
  });

  it("forwards the PR base branch to both divergence routes (#4261)", async () => {
    const request = vi.fn().mockResolvedValue({});
    const git = createGitClient({ request: request as unknown as GitRequest });
    const sha = "a".repeat(40);
    await git.inspectHeadDivergence("/repo", "mullion/task-1-x", sha, "release/1.x");
    await git.adoptRemoteHead("/repo", "mullion/task-1-x", sha, "release/1.x");
    expect(request.mock.calls[0]?.[0]).toContain("&baseRef=release%2F1.x");
    expect(request.mock.calls[1]?.[1]).toMatchObject({
      body: JSON.stringify({
        cwd: "/repo",
        branch: "mullion/task-1-x",
        sha,
        baseRef: "release/1.x",
      }),
    });
  });

  it("passes a dedicated timeout budget to adoptRemoteHead", async () => {
    const request = vi.fn().mockResolvedValue({ outcome: "already-in-sync", head: "a".repeat(40) });
    const git = createGitClient({ request: request as unknown as GitRequest });
    await git.adoptRemoteHead("/repo", "mullion/task-1-x", "a".repeat(40));
    expect(request).toHaveBeenCalledWith(
      "/internal/git-adopt-remote",
      expect.objectContaining({ method: "POST" }),
      165_000,
    );
  });

  it("sends branch and optional token header in fetchBranch", async () => {
    const request = vi.fn().mockResolvedValue({ success: true });
    const git = createGitClient({ request: request as unknown as GitRequest });
    await git.fetchBranch("/repo", "mullion/task-1-x", "secret-tok");
    expect(request).toHaveBeenCalledWith(
      "/internal/git-fetch?cwd=%2Frepo&branch=mullion%2Ftask-1-x",
      { headers: { "x-mullion-git-token": "secret-tok" } },
      expect.any(Number),
    );
  });
});

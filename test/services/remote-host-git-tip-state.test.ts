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

  it("passes a dedicated timeout budget to inspectHeadDivergence", async () => {
    const request = vi.fn().mockResolvedValue({ canAdopt: false, unknown: false });
    const git = createGitClient({ request: request as unknown as GitRequest });
    await git.inspectHeadDivergence("/repo", "mullion/task-1-x", "a".repeat(40));
    expect(request).toHaveBeenCalledWith(
      `/internal/git-head-divergence?cwd=%2Frepo&branch=mullion%2Ftask-1-x&sha=${"a".repeat(40)}`,
      undefined,
      135_000,
    );
  });

  it("passes a dedicated timeout budget to adoptRemoteHead", async () => {
    const request = vi.fn().mockResolvedValue({ outcome: "already-in-sync", head: "a".repeat(40) });
    const git = createGitClient({ request: request as unknown as GitRequest });
    await git.adoptRemoteHead("/repo", "mullion/task-1-x", "a".repeat(40));
    expect(request).toHaveBeenCalledWith(
      "/internal/git-adopt-remote",
      expect.objectContaining({ method: "POST" }),
      145_000,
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

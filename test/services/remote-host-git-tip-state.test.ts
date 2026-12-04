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
});

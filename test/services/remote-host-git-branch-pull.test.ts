import { describe, expect, it, vi } from "vitest";
import { createGitClient, type GitRequest } from "../../src/services/remote-host-git.js";

// Issue #3068 — the primary's side of the per-branch Pull on a remote host:
// what it sends to the agent's /internal/git-branch-pull.
describe("git.branchPull", () => {
  it("posts the branch and the checkout the primary guarded", async () => {
    const result = { ok: false, reason: "dirty-tree" };
    const request = vi.fn().mockResolvedValue(result);
    await expect(
      createGitClient({ request: request as unknown as GitRequest }).branchPull(
        "/x/y",
        "feature",
        "/x/y/.wt/f",
      ),
    ).resolves.toEqual(result);
    expect(request).toHaveBeenCalledWith(
      "/internal/git-branch-pull",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: "/x/y", branch: "feature", expectedWorktree: "/x/y/.wt/f" }),
      },
      expect.any(Number),
    );
  });
});

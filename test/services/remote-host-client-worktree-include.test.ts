import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { RemoteHostClient } from "../../src/services/remote-host-client.js";

// The primary's half of `.worktreeinclude` on a remote host: the opt-in rides
// the worktree RPCs' bodies, so the agent that cuts the worktree does the
// copy (test/routes/internal-worktree-include.test.ts is the agent's half).
// Absent when not asked, which is also exactly what an older primary sends.

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("RemoteHostClient worktree RPCs carry copyWorktreeInclude", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const client = () =>
    new RemoteHostClient({ hostId: "h1", baseUrl: "http://example.invalid:1234/", token: "tok" });
  const sentBody = () => JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("on /internal/git-worktree", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ created: true, path: "/p", branch: "b" }));
    await client().resolveCreateWorktree("/x", "main", "s", "b", { copyWorktreeInclude: true });
    expect(fetchMock.mock.calls[0][0]).toBe("http://example.invalid:1234/internal/git-worktree");
    expect(sentBody()).toEqual({
      cwd: "/x",
      baseRef: "main",
      seed: "s",
      branchName: "b",
      copyWorktreeInclude: true,
    });
  });

  it("on /internal/git-worktree/checkout", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ path: "/p", branch: "main" }));
    await client().resolveCheckoutBranchWorktree("/x", "main", { copyWorktreeInclude: true });
    expect(sentBody()).toEqual({
      cwd: "/x",
      branch: "main",
      copyWorktreeInclude: true,
      reportFailure: true,
    });
  });

  it("not at all when the caller does not ask", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ path: "/p", branch: "main" }));
    await client().resolveCheckoutBranchWorktree("/x", "main");
    expect(sentBody()).toEqual({ cwd: "/x", branch: "main", reportFailure: true });
  });
});

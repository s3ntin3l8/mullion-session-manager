import { describe, it, expect, vi, beforeEach } from "vitest";

const requestViaChannelMock = vi.fn();
vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, requestViaChannel: requestViaChannelMock };
});

const { RemoteHostClient } = await import("../../src/services/remote-host-client.js");

// The primary's half of `.worktreeinclude` on a remote host: the opt-in rides
// the worktree RPCs' bodies, so the agent that cuts the worktree does the
// copy (test/routes/internal-worktree-include.test.ts is the agent's half).
// Absent when not asked, which is also exactly what an older primary sends.

describe("RemoteHostClient worktree RPCs carry copyWorktreeInclude", () => {
  const client = () =>
    new RemoteHostClient({
      hostId: "h1",
      resolveTransport: () => ({ kind: "channel", channel: {} as never }),
    });
  const sentBody = () =>
    JSON.parse((requestViaChannelMock.mock.calls[0][3] as { body: string }).body);

  beforeEach(() => {
    requestViaChannelMock.mockReset();
  });

  it("on /internal/git-worktree", async () => {
    requestViaChannelMock.mockResolvedValue({ created: true, path: "/p", branch: "b" });
    await client().resolveCreateWorktree("/x", "main", "s", "b", { copyWorktreeInclude: true });
    expect(requestViaChannelMock.mock.calls[0][2]).toBe("/internal/git-worktree");
    expect(sentBody()).toEqual({
      cwd: "/x",
      baseRef: "main",
      seed: "s",
      branchName: "b",
      copyWorktreeInclude: true,
    });
  });

  it("on /internal/git-worktree/checkout", async () => {
    requestViaChannelMock.mockResolvedValue({ path: "/p", branch: "main" });
    await client().resolveCheckoutBranchWorktree("/x", "main", { copyWorktreeInclude: true });
    expect(sentBody()).toEqual({
      cwd: "/x",
      branch: "main",
      copyWorktreeInclude: true,
      reportFailure: true,
    });
  });

  it("not at all when the caller does not ask", async () => {
    requestViaChannelMock.mockResolvedValue({ path: "/p", branch: "main" });
    await client().resolveCheckoutBranchWorktree("/x", "main");
    expect(sentBody()).toEqual({ cwd: "/x", branch: "main", reportFailure: true });
  });
});

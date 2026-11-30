// Issue #3194 — the agent-side "resume from origin" call.
//
// A retry that was re-placed onto a host the branch has never been on asks
// that host's agent to FETCH the branch from origin and check it out there.
// That is the `fromOrigin` flag on /internal/git-worktree/resume.
//
// The ordinary resume (the branch is already on that host) is covered in
// remote-host-client.test.ts; this file owns the re-placed half.
import { describe, it, expect, vi, beforeEach } from "vitest";

const requestViaChannelMock = vi.fn();
vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, requestViaChannel: requestViaChannelMock };
});

const { RemoteHostClient } = await import("../../src/services/remote-host-client.js");

describe("RemoteHostClient.sessions.resumeTaskWorktree from origin (#3194)", () => {
  beforeEach(() => {
    requestViaChannelMock.mockReset();
  });

  function client() {
    return new RemoteHostClient({
      hostId: "h1",
      resolveTransport: () => ({ kind: "channel", channel: {} as never }),
    });
  }

  it("asks the agent to fetch the branch from origin when the caller asks for it", async () => {
    requestViaChannelMock.mockResolvedValue({
      path: "/x/y/.mullion-worktrees/mullion-task-1",
      branch: "mullion/task-1",
    });
    await expect(
      client().sessions.resumeTaskWorktree("/x/y", "mullion/task-1", { fromOrigin: true }),
    ).resolves.toEqual({
      path: "/x/y/.mullion-worktrees/mullion-task-1",
      branch: "mullion/task-1",
    });
    expect(requestViaChannelMock).toHaveBeenCalledWith(
      "h1",
      expect.anything(),
      "/internal/git-worktree/resume",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ cwd: "/x/y", branchName: "mullion/task-1", fromOrigin: true }),
      }),
      expect.any(Number),
    );
  });

  it("sends fromOrigin: false when the caller does not ask for it", async () => {
    requestViaChannelMock.mockResolvedValue(null);
    await expect(
      client().sessions.resumeTaskWorktree("/x/y", "mullion/task-1", { fromOrigin: false }),
    ).resolves.toBeNull();
    expect(requestViaChannelMock).toHaveBeenCalledWith(
      "h1",
      expect.anything(),
      "/internal/git-worktree/resume",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ cwd: "/x/y", branchName: "mullion/task-1", fromOrigin: false }),
      }),
      expect.any(Number),
    );
  });
});

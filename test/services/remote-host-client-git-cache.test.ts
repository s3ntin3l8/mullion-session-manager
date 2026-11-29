// Issue #2991: RemoteHostClient shares identical git-status / git-diff reads.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const requestViaChannelMock = vi.fn();
vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, requestViaChannel: requestViaChannelMock };
});

const { RemoteHostClient, HostUnreachableError } =
  await import("../../src/services/remote-host-client.js");

describe("RemoteHostClient git read sharing", () => {
  beforeEach(() => {
    requestViaChannelMock.mockReset();
  });

  function client() {
    return new RemoteHostClient({
      hostId: "h1",
      resolveTransport: () => ({ kind: "channel", channel: {} as never }),
    });
  }

  afterEach(() => vi.useRealTimers());

  const status = { isRepo: true, status: { branch: "main", files: [], isClean: true } };
  const diff = { isRepo: true, stats: { filesChanged: 1, insertions: 2, deletions: 3 } };

  it("concurrent status reads for one cwd share a single request", async () => {
    requestViaChannelMock.mockResolvedValue(status);
    const c = client();
    const results = await Promise.all([
      c.resolveGitStatus("/x/y"),
      c.resolveGitStatus("/x/y"),
      c.resolveGitStatus("/x/y"),
    ]);
    expect(requestViaChannelMock).toHaveBeenCalledTimes(1);
    expect(results[2]).toEqual(status);
  });

  it("a read inside the TTL is served from cache, one after it refetches", async () => {
    vi.useFakeTimers();
    requestViaChannelMock.mockImplementation(() => Promise.resolve(status));
    const c = client();
    await c.resolveGitStatus("/x/y");
    await c.resolveGitStatus("/x/y");
    expect(requestViaChannelMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3_001);
    await c.resolveGitStatus("/x/y");
    expect(requestViaChannelMock).toHaveBeenCalledTimes(2);
  });

  it("different cwds and different bases are separate reads", async () => {
    requestViaChannelMock.mockImplementation(() => Promise.resolve(diff));
    const c = client();
    await c.resolveGitDiffStats("/a", "AUTO");
    await c.resolveGitDiffStats("/a", "AUTO");
    await c.resolveGitDiffStats("/b", "AUTO");
    await c.resolveGitDiffStats("/a", "origin/main");
    await c.resolveGitDiffStats("/a");
    expect(requestViaChannelMock).toHaveBeenCalledTimes(4);
  });

  it("a fresh read always reaches the agent and refreshes the cache", async () => {
    requestViaChannelMock.mockImplementation(() => Promise.resolve(status));
    const c = client();
    await c.resolveGitStatus("/x/y");
    await c.resolveGitStatus("/x/y", { fresh: true });
    await c.resolveGitStatus("/x/y", { fresh: true });
    expect(requestViaChannelMock).toHaveBeenCalledTimes(3);
    expect(requestViaChannelMock.mock.calls[1]?.[2]).toContain("fresh=1");

    // Concurrent fresh reads do not join one another either.
    requestViaChannelMock.mockClear();
    await Promise.all([
      c.resolveGitDiffStats("/x/y", "AUTO", { fresh: true }),
      c.resolveGitDiffStats("/x/y", "AUTO", { fresh: true }),
    ]);
    expect(requestViaChannelMock).toHaveBeenCalledTimes(2);
  });

  it("serves the next cached read from what a fresh read just returned", async () => {
    const stale = { isRepo: true, status: { branch: "main", files: [], isClean: true } };
    const dirty = { isRepo: true, status: { branch: "main", files: ["a"], isClean: false } };
    requestViaChannelMock.mockResolvedValueOnce(stale);
    const c = client();
    await expect(c.resolveGitStatus("/x/y")).resolves.toEqual(stale);

    requestViaChannelMock.mockResolvedValueOnce(dirty);
    await expect(c.resolveGitStatus("/x/y", { fresh: true })).resolves.toEqual(dirty);

    requestViaChannelMock.mockClear();
    await expect(c.resolveGitStatus("/x/y")).resolves.toEqual(dirty);
    expect(requestViaChannelMock).not.toHaveBeenCalled();
  });

  it("never caches a failure", async () => {
    requestViaChannelMock.mockRejectedValueOnce(new HostUnreachableError("h1", "down"));
    const c = client();
    await expect(c.resolveGitStatus("/x/y")).rejects.toBeInstanceOf(HostUnreachableError);
    requestViaChannelMock.mockResolvedValue(status);
    await expect(c.resolveGitStatus("/x/y")).resolves.toEqual(status);
    expect(requestViaChannelMock).toHaveBeenCalledTimes(2);
  });
});

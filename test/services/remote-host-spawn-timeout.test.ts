import { describe, it, expect, vi } from "vitest";

const requestViaChannelMock = vi.fn().mockResolvedValue({ ok: true });
vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, requestViaChannel: requestViaChannelMock };
});

const { RemoteHostClient } = await import("../../src/services/remote-host-client.js");

// #3557 — the agent answers a spawn once the launch has run (bounded by its own
// 30 s supervisor timeout), so the primary waits longer than its 5 s default:
// otherwise a slow but successful launch on a loaded Mac reads as an unknown
// outcome.
describe("RemoteHostClient.spawn's budget", () => {
  it("gives a spawn time for the agent's launch to finish", async () => {
    const client = new RemoteHostClient({
      hostId: "h1",
      resolveTransport: () => ({ kind: "channel", channel: {} as never }),
    });
    await client.sessions.spawn({ id: "1", cwd: "/w", command: "bash", cols: 80, rows: 24 });
    expect(requestViaChannelMock).toHaveBeenCalledWith(
      "h1",
      expect.anything(),
      "/internal/sessions",
      expect.anything(),
      45_000,
    );
  });
});

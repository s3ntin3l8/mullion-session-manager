// #3524 — the agent-list call's own request budget.
//
// On a cold cache the agent's /internal/agents first waits on the
// interactive-PATH resolve (10 s by default) and then on the login-shell
// probes, so the 5 s default would time the primary out of exactly the read
// that recovers a slow rc file.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const requestViaChannelMock = vi.fn();
vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, requestViaChannel: requestViaChannelMock };
});

const { RemoteHostClient } = await import("../../src/services/remote-host-client.js");
const { AGENTS_REQUEST_TIMEOUT_MS } = await import("../../src/services/remote-host-config.js");
const { KNOWN_AGENTS } = await import("../../src/services/agent-detect.js");
const { DEFAULT_RESOLVE_TIMEOUT_MS } = await import("../../src/services/user-shell-env.js");
const { PROBE_TIMEOUT_MS } = await import("../../src/services/login-shell.js");

describe("RemoteHostClient config.agents budget (#3524)", () => {
  beforeEach(() => {
    requestViaChannelMock.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("outlives the agent's default interactive-PATH resolve plus its probes", async () => {
    requestViaChannelMock.mockResolvedValue([]);
    const client = new RemoteHostClient({
      hostId: "h1",
      resolveTransport: () => ({ kind: "channel", channel: {} as never }),
    });

    await expect(client.config.agents()).resolves.toEqual([]);
    expect(requestViaChannelMock).toHaveBeenCalledWith(
      "h1",
      expect.anything(),
      "/internal/agents",
      undefined,
      AGENTS_REQUEST_TIMEOUT_MS,
    );
    // Shell capture settles at its deadline while kill escalation runs
    // separately. Reserve extra time for the rest of the request.
    const requestHeadroomMs = 2_000;
    const probeWaves = 1 + Math.ceil(KNOWN_AGENTS.length / 2);
    expect(AGENTS_REQUEST_TIMEOUT_MS).toBeGreaterThan(
      DEFAULT_RESOLVE_TIMEOUT_MS + probeWaves * PROBE_TIMEOUT_MS + requestHeadroomMs,
    );
  });

  it("gives a forced read, which may wait out a running one, twice the budget", async () => {
    requestViaChannelMock.mockResolvedValue([]);
    const client = new RemoteHostClient({
      hostId: "h1",
      resolveTransport: () => ({ kind: "channel", channel: {} as never }),
    });

    await client.config.refreshAgents();
    expect(requestViaChannelMock).toHaveBeenCalledWith(
      "h1",
      expect.anything(),
      "/internal/agents/refresh",
      { method: "POST" },
      2 * AGENTS_REQUEST_TIMEOUT_MS,
    );
  });
});

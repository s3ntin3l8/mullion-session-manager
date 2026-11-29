// #3511 — the capabilities call's own request budget.
//
// The agent's Xcode probe may legitimately take its worst case (every step
// timing out, retried once) before it answers, so the primary's request must
// outlive it rather than give up at the 5 s default and read as "unknown".
//
// This file is separate from test/services/remote-host-client.test.ts
// because that file is at its file-size ceiling (the audit's guardrail).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const requestViaChannelMock = vi.fn();
vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, requestViaChannel: requestViaChannelMock };
});

const { RemoteHostClient } = await import("../../src/services/remote-host-client.js");
const { XCODE_PROBE_WORST_CASE_MS } = await import("../../src/services/xcode-probe-budget.js");

function client() {
  return new RemoteHostClient({
    hostId: "h1",
    resolveTransport: () => ({ kind: "channel", channel: {} as never }),
  });
}

describe("RemoteHostClient.detectCapabilities budget (#3511)", () => {
  beforeEach(() => {
    requestViaChannelMock.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sizes its own timeout above the agent's worst-case Xcode probe", async () => {
    requestViaChannelMock.mockResolvedValue({ capabilities: ["xcode"] });

    await expect(client().detectCapabilities()).resolves.toEqual({ capabilities: ["xcode"] });
    expect(requestViaChannelMock).toHaveBeenCalledWith(
      "h1",
      expect.anything(),
      "/internal/capabilities",
      undefined,
      XCODE_PROBE_WORST_CASE_MS + 10_000,
    );
    // 2 attempts × 3 steps × 30 s.
    expect(XCODE_PROBE_WORST_CASE_MS).toBe(180_000);
  });
});

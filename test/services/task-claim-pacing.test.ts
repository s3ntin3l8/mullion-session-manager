import { describe, it, expect } from "vitest";
import { claimPacing, type ClaimPacingSignals } from "../../src/services/task-claim-pacing.js";

const settings = { maxLoadPerCore: 1, quotaSlowdownPercent: 80, rateLimitParkThreshold: 2 };
const NOW = 1_000_000;

function signals(overrides: Partial<ClaimPacingSignals> = {}): ClaimPacingSignals {
  return { remaining: 3, now: NOW, hosts: [], agents: [], ...overrides };
}

function agent(quotaPercent: number | null, rateLimitedUntil: number[] = []) {
  return { agent: "claude", quotaPercent, rateLimitedUntil };
}

describe("claimPacing (#4159)", () => {
  it("claims nothing onto a host at or above the load limit", () => {
    const { hosts } = claimPacing(
      signals({
        hosts: [
          { hostId: "local", name: null, loadPerCore: 1 },
          { hostId: "mac", name: "Mac", loadPerCore: 1.32 },
          { hostId: "idle", name: "Idle", loadPerCore: 0.99 },
        ],
      }),
      settings,
    );
    expect(Object.fromEntries(hosts)).toEqual({
      local: { allowed: 0, reason: "host load 1.0 per core" },
      mac: { allowed: 0, reason: "host Mac load 1.3 per core" },
    });
  });

  it.each([
    [1, "busy-cores", 0.95, true],
    [1, "busy-cores", 0.94, false],
    [1, "loadavg", 0.96, false],
    [1, undefined, 0.96, false],
    [0.5, "busy-cores", 0.5, true],
    [0.5, "busy-cores", 0.49, false],
    [0.5, "loadavg", 0.5, true],
  ] as const)(
    "with a limit of %s, a %s host at %s per core is held: %s (#4563)",
    (maxLoadPerCore, loadSource, loadPerCore, held) => {
      const host = { hostId: "local", name: null, loadPerCore, loadSource };
      const { hosts } = claimPacing(signals({ hosts: [host] }), { ...settings, maxLoadPerCore });
      expect(hosts.has("local")).toBe(held);
    },
  );

  it("allows one new claim for an agent near its provider quota", () => {
    const at = (quota: number | null, remaining = 3) =>
      claimPacing(signals({ remaining, agents: [agent(quota)] }), settings).agents.get("claude");
    expect(at(79.9)).toBeUndefined();
    expect(at(null)).toBeUndefined();
    expect(at(85.6)).toEqual({ allowed: 1, reason: "claude quota at 85%" });
    expect(at(85, 0)?.allowed).toBe(0);
  });

  it("claims nothing for an agent with enough rate limits still ahead", () => {
    const at = (until: number[]) =>
      claimPacing(signals({ agents: [agent(90, until)] }), settings).agents.get("claude");
    expect(at([NOW + 1, NOW + 2])).toEqual({
      allowed: 0,
      reason: "2 claude tasks waiting on a rate limit",
    });
    // A reset that has passed no longer counts.
    expect(at([NOW - 1, NOW + 2])).toEqual({ allowed: 1, reason: "claude quota at 90%" });
  });

  it("limits nothing when every signal is clear", () => {
    const pacing = claimPacing(
      signals({
        hosts: [{ hostId: "local", name: null, loadPerCore: 0.2 }],
        agents: [agent(10, [NOW + 1])],
      }),
      settings,
    );
    expect(pacing.hosts.size + pacing.agents.size).toBe(0);
  });
});

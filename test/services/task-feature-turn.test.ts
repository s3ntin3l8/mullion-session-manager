// The pure rules of a feature build's ended turn (#4620).
import { describe, expect, it } from "vitest";
import type { SessionInfo } from "../../src/services/pty-manager.js";
import {
  decideFeatureTurn,
  isChildWorking,
  taskBudgetMinutes,
} from "../../src/services/task-feature-turn.js";

const facts = {
  done: false,
  stopped: false,
  childrenBusy: false,
  nudgesSent: 0,
  maxNudges: 2,
};

describe("decideFeatureTurn", () => {
  it.each([
    [{ done: true, childrenBusy: true }, "handoff"],
    [{ stopped: true, childrenBusy: true }, "wait-person"],
    [{ childrenBusy: true, nudgesSent: 2 }, "wait-children"],
    [{ nudgesSent: 1 }, "nudge"],
    [{ nudgesSent: 2 }, "stop-for-person"],
  ])("%o -> %s", (change, decision) => {
    expect(decideFeatureTurn({ ...facts, ...change })).toBe(decision);
  });
});

describe("isChildWorking", () => {
  const now = 1_000_000_000;
  const info = (over: Partial<SessionInfo> = {}) =>
    ({
      alive: true,
      lastTurnEndedAt: now - 1000,
      workFinishedAt: now - 1000,
      agentTurnInFlight: false,
      outstandingBackgroundTasks: [],
      ...over,
    }) as SessionInfo;

  it.each([
    ["finished", info(), false],
    ["api_error", info({ lastTurnEndedAt: null }), false],
    ["rate_limited", info({ agentTurnInFlight: true }), false],
    ["working", info({ lastTurnEndedAt: null }), true],
    ["awaiting_permission", info(), true],
    ["background", info(), true],
    ["idle", info({ lastTurnEndedAt: null }), true],
    ["idle", info(), false],
    ["finished", info({ agentTurnInFlight: true }), true],
    ["finished", info({ alive: false }), true],
  ] as const)("%s %#", (status, value, working) => {
    expect(isChildWorking(value, status, now)).toBe(working);
  });

  it("reads an unknown child as working", () => {
    expect(isChildWorking(null, "idle", now)).toBe(true);
    expect(isChildWorking(undefined, "idle", now)).toBe(true);
  });

  it("does not wait for a shell job left running after the turn", () => {
    const tail = info({
      lastTurnEndedAt: now - 10 * 60_000,
      workFinishedAt: now - 10 * 60_000,
      outstandingBackgroundTasks: [{ type: "shell" }] as never,
    });
    expect(isChildWorking(tail, "background", now)).toBe(false);
  });
});

describe("taskBudgetMinutes", () => {
  const config = { budgetMinutes: 120, featureBudgetHours: 24 };
  it("takes the feature setting for a feature build only", () => {
    expect(taskBudgetMinutes({ featureMode: false }, config)).toBe(120);
    expect(taskBudgetMinutes({ featureMode: true }, config)).toBe(1440);
    expect(taskBudgetMinutes({ featureMode: true }, { ...config, featureBudgetHours: 0 })).toBe(0);
  });
});

// The pure rules of a feature build's ended turn (#4620).
import { isSubmitInput } from "../../src/services/terminal-input-classify.js";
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

  it("stops counting a silent child with no turn end on record", () => {
    const quiet = info({ lastTurnEndedAt: null, lastActivityAt: now - 11 * 60_000 });
    expect(isChildWorking(quiet, "idle", now)).toBe(false);
  });

  it.each([
    ["needs_input", "silence", 10, true],
    ["needs_input", "titleIdle", 10, true],
    ["needs_input", "notification", 10, false],
    ["needs_input", "silence", 46, false],
    ["background", null, 46, false],
  ] as const)("with a background job: %s (%s) after %i min", (status, kind, min, busy) => {
    const waiting = info({
      attentionKind: kind,
      lastTurnEndedAt: now - min * 60_000,
      workFinishedAt: now - min * 60_000,
      outstandingBackgroundTasks: [{ type: "shell" }] as never,
    });
    expect(isChildWorking(waiting, status, now, { waitForJobs: true })).toBe(busy);
    // The slot count does not wait for it.
    expect(isChildWorking(waiting, status, now)).toBe(false);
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

describe("isSubmitInput", () => {
  it.each(["\r", "hello\r", "\r\n", "\x1b[13u", "\x1b[13;1u"])("%j submits", (data) => {
    expect(isSubmitInput(data)).toBe(true);
  });

  it.each(["a", "\x1b", "\x1b[A", "\x1b\r", "\x1b[13;2u", "\x1b[200~a\r\x1b[201~"])(
    "%j does not",
    (data) => {
      expect(isSubmitInput(data)).toBe(false);
    },
  );
});

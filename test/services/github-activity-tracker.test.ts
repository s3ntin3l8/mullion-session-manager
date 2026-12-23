import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { ActivityTracker } from "../../src/services/github-activity-tracker.js";
import { buildApp } from "../../src/app.js";

describe("ActivityTracker", () => {
  let tracker: ActivityTracker;

  beforeEach(() => {
    vi.useFakeTimers();
    tracker = new ActivityTracker({
      activeIntervalMs: 15_000,
      quietIntervalMs: 60_000,
      activeTimeoutMs: 120_000,
      staleThresholdMs: 300_000,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("getIntervalFor with no recorded activity", () => {
    it("returns quietIntervalMs for an unknown repo", () => {
      expect(tracker.getIntervalFor("o/r")).toBe(60_000);
    });
  });

  describe("recordPollResult", () => {
    it("sets state to active and returns activeIntervalMs when hasActivity is true", () => {
      tracker.recordPollResult("o/r", true);
      expect(tracker.getStateForTests("o/r")).toBe("active");
      expect(tracker.getIntervalFor("o/r")).toBe(15_000);
    });

    it("sets state to quiet for a new repo with no activity", () => {
      tracker.recordPollResult("o/r", false);
      expect(tracker.getStateForTests("o/r")).toBe("quiet");
      expect(tracker.getIntervalFor("o/r")).toBe(60_000);
    });

    it("does not transition from quiet to active when hasActivity is false", () => {
      tracker.recordPollResult("o/r", true);
      expect(tracker.getStateForTests("o/r")).toBe("active");

      tracker.recordPollResult("o/r", false);
      expect(tracker.getStateForTests("o/r")).toBe("active");
      expect(tracker.getIntervalFor("o/r")).toBe(15_000);
    });

    it("does not change state for an existing quiet repo with no activity", () => {
      tracker.recordPollResult("o/r", false);
      expect(tracker.getStateForTests("o/r")).toBe("quiet");

      tracker.recordPollResult("o/r", false);
      expect(tracker.getStateForTests("o/r")).toBe("quiet");
      expect(tracker.getIntervalFor("o/r")).toBe(60_000);
    });

    it("transitions from quiet to active when hasActivity becomes true", () => {
      tracker.recordPollResult("o/r", false);
      tracker.recordPollResult("o/r", true);
      expect(tracker.getStateForTests("o/r")).toBe("active");
    });
  });

  describe("recordWebhook", () => {
    it("sets state to active and records lastWebhookAt", () => {
      tracker.recordWebhook("o/r");
      expect(tracker.getStateForTests("o/r")).toBe("active");
    });

    it("resets stalled repo to active", () => {
      tracker.recordPollResult("o/r", true);
      vi.advanceTimersByTime(310_000);
      expect(tracker.getIntervalFor("o/r")).toBe(30_000);
      expect(tracker.getStateForTests("o/r")).toBe("stalled");

      tracker.recordWebhook("O/R");
      expect(tracker.getStateForTests("o/r")).toBe("active");
      expect(tracker.getIntervalFor("o/r")).toBe(15_000);
    });

    it("updates lastWebhookAt on recordWebhook", () => {
      tracker.recordPollResult("o/r", true);
      vi.advanceTimersByTime(10_000);
      tracker.recordWebhook("o/r");
      expect(tracker.getIntervalFor("o/r")).toBe(15_000);
    });
  });

  describe("stalled state transitions", () => {
    it("polls an active repo at twice the interval once webhooks fall silent", () => {
      tracker.recordPollResult("o/r", true);
      vi.advanceTimersByTime(310_000);
      tracker.recordPollResult("o/r", true);
      expect(tracker.getStateForTests("o/r")).toBe("stalled");
      expect(tracker.getIntervalFor("o/r")).toBe(30_000);
    });

    it("never speeds up a quiet repo for being silent", () => {
      tracker.recordPollResult("o/r", false);
      vi.advanceTimersByTime(3_600_000);
      expect(tracker.getIntervalFor("o/r")).toBe(60_000);
      expect(tracker.getStateForTests("o/r")).toBe("quiet");
    });

    it("slows a quiet repo that has sent a webhook to the webhook interval", () => {
      tracker.recordWebhook("o/r");
      tracker.recordPollResult("o/r", false);
      expect(tracker.getIntervalFor("o/r")).toBe(15_000);
      vi.advanceTimersByTime(3_600_000);
      expect(tracker.getIntervalFor("o/r")).toBe(300_000);
    });
  });

  describe("active timeout", () => {
    it("falls back to quiet after activeTimeoutMs without new activity", () => {
      tracker.recordPollResult("o/r", true);
      // The PR has since closed; only the recent activity keeps it active.
      tracker.recordPollResult("o/r", false);
      expect(tracker.getStateForTests("o/r")).toBe("active");

      vi.advanceTimersByTime(130_000);
      expect(tracker.getIntervalFor("o/r")).toBe(60_000);
      expect(tracker.getStateForTests("o/r")).toBe("quiet");
    });
  });
});

describe("ActivityTracker.setIntervals", () => {
  it("retunes the intervals it reports without losing per-repo state", () => {
    const tracker = new ActivityTracker({ activeIntervalMs: 15_000, quietIntervalMs: 60_000 });
    expect(tracker.getIntervalFor("a/b")).toBe(60_000);
    expect(tracker.quietInterval).toBe(60_000);

    tracker.setIntervals({
      activeIntervalMs: 10_000,
      quietIntervalMs: 120_000,
      staleThresholdMs: 600_000,
    });
    expect(tracker.getIntervalFor("a/b")).toBe(120_000);
    expect(tracker.quietInterval).toBe(120_000);
  });
});

describe("ActivityTracker.markDirty", () => {
  const tracker = new ActivityTracker();
  it("remembers the repo and pulls the poller forward until it is cleared", () => {
    const pull = vi.fn();
    tracker.onPullForward(pull);
    expect(tracker.hasDirty()).toBe(false);
    tracker.markDirty("o/r");
    expect(pull).toHaveBeenCalledTimes(1);
    expect(tracker.hasDirty()).toBe(true);
    tracker.clearDirty();
    expect(tracker.hasDirty()).toBe(false);
  });

  it("works with no poller attached and is reset by clearForTests", () => {
    tracker.markDirty("o/r");
    expect(tracker.hasDirty()).toBe(true);
    tracker.clearForTests();
    expect(tracker.hasDirty()).toBe(false);
  });
});

describe("a settings patch", () => {
  it("retunes the running quiet-with-webhooks interval when only that field changes", async () => {
    const app = await buildApp();
    await app.ready();
    const tracker = app.githubActivityTracker!;
    tracker.recordWebhook("o/hooked");
    // Past the activity window, so the repo counts as quiet.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
    const patch = (seconds: number) =>
      app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { github: { pollQuietWebhookSeconds: seconds } },
      });

    await patch(420);
    expect(tracker.getIntervalFor("o/hooked")).toBe(420_000);

    await patch(-1);
    clock.mockRestore();
    await app.close();
  });
});

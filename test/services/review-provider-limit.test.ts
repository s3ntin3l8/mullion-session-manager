import { describe, it, expect } from "vitest";
import {
  classifyProviderLimit,
  isReviewProviderLimited,
  parseProviderResetAt,
  providerRetryDue,
} from "../../src/services/review-provider-limit.js";

const NOW = new Date("2026-12-21T12:00:00");

describe("classifyProviderLimit", () => {
  it("matches a failed run whose error carries an explicit rate-limit marker", () => {
    for (const error of [
      "HTTP 429: slow down",
      "Provider said: usage limit reached (weekly)",
      "The usage limit has been reached (weekly, resets in 10h 47m)",
      "rate limit exceeded for this key",
      "Too Many Requests",
    ]) {
      expect(classifyProviderLimit({ status: "failed", error }, NOW), error).not.toBeNull();
    }
  });

  it("never matches another failure, another status or a missing error", () => {
    expect(classifyProviderLimit({ status: "failed", error: "gateway crashed" }, NOW)).toBeNull();
    expect(classifyProviderLimit({ status: "failed", error: "HTTP 500" }, NOW)).toBeNull();
    expect(classifyProviderLimit({ status: "failed" }, NOW)).toBeNull();
    expect(classifyProviderLimit({ status: "cancelled", error: "HTTP 429" }, NOW)).toBeNull();
    expect(classifyProviderLimit({ status: "completed", error: "HTTP 429" }, NOW)).toBeNull();
  });
});

describe("parseProviderResetAt", () => {
  it("reads a relative reset", () => {
    const at = parseProviderResetAt("limit (weekly, resets in 10h 47m)", NOW)!;
    expect(at.getTime() - NOW.getTime()).toBe((10 * 60 + 47) * 60_000);
    expect(parseProviderResetAt("resets in 2 days 1h", NOW)!.getTime() - NOW.getTime()).toBe(
      49 * 60 * 60_000,
    );
  });

  it("reads the last absolute reset when there is no relative one", () => {
    const at = parseProviderResetAt("HTTP 429. Limit resets at 01:00", NOW)!;
    expect(at.getHours()).toBe(1);
    expect(at.getTime()).toBeGreaterThan(NOW.getTime());
  });

  it("reads a trailing UTC/GMT zone", () => {
    const at = parseProviderResetAt("HTTP 429. Limit resets at 01:00 UTC", NOW)!;
    expect(at.getUTCHours()).toBe(1);
    expect(at.getTime()).toBeGreaterThan(NOW.getTime());
    expect(parseProviderResetAt("Limit resets at 01:00 GMT", NOW)!.getUTCHours()).toBe(1);
  });

  it("returns null when the message names no usable time", () => {
    expect(parseProviderResetAt("HTTP 429", NOW)).toBeNull();
    expect(parseProviderResetAt("resets in soon", NOW)).toBeNull();
  });
});

describe("hold and retry predicates", () => {
  it("is held only while the limited run is the task's current run", () => {
    const base = {
      status: "reviewing",
      reviewRunId: "r1",
      reviewProviderLimitedRunId: "r1",
      reviewSessionId: null,
      reviewProviderLimitedSessionId: null,
    };
    expect(isReviewProviderLimited(base)).toBe(true);
    expect(isReviewProviderLimited({ ...base, reviewRunId: "r2" })).toBe(false);
    expect(isReviewProviderLimited({ ...base, reviewRunId: null })).toBe(false);
    expect(isReviewProviderLimited({ ...base, status: "in_progress" })).toBe(false);
  });

  it("retries once per window, after the reset plus the margin", () => {
    const reset = new Date(NOW.getTime() - 60_000);
    const task = { reviewProviderResetAt: reset, reviewProviderRetriedResetAt: null };
    expect(providerRetryDue(task, NOW.getTime())).toBe(false); // inside the margin
    expect(providerRetryDue(task, NOW.getTime() + 3 * 60_000)).toBe(true);
    expect(
      providerRetryDue(
        { ...task, reviewProviderRetriedResetAt: reset },
        NOW.getTime() + 3 * 60_000,
      ),
    ).toBe(false);
    expect(
      providerRetryDue(
        { ...task, reviewProviderRetriedResetAt: new Date(reset.getTime() - 1000) },
        NOW.getTime() + 3 * 60_000,
      ),
    ).toBe(true);
    expect(providerRetryDue({ ...task, reviewProviderResetAt: null }, NOW.getTime())).toBe(false);
  });
});

import { describe, it, expect, beforeEach } from "vitest";
import {
  clearFetchBackoff,
  isFetchBackedOff,
  recordFetchSuccess,
  recordFetchFailure,
} from "../../src/services/git-fetch-backoff.js";

describe("git-fetch-backoff", () => {
  beforeEach(clearFetchBackoff);

  it("doubles the delay per consecutive failure up to a cap", () => {
    const delays = Array.from({ length: 10 }, () => recordFetchFailure("h", "/a", 0));
    expect(delays[1]).toBe(delays[0] * 2);
    expect(delays[9]).toBe(4 * 60 * 60_000);
  });

  it("is per clone, expires, and is reset by a success", () => {
    const d = recordFetchFailure("h", "/a", 1000);
    expect(isFetchBackedOff("h", "/a", 1001)).toBe(true);
    expect(isFetchBackedOff("h", "/b", 1001)).toBe(false);
    expect(isFetchBackedOff("g", "/a", 1001)).toBe(false);
    expect(isFetchBackedOff("h", "/a/", 1001)).toBe(true);
    expect(isFetchBackedOff("h", "/a", 1000 + d)).toBe(false);
    recordFetchSuccess("h", "/a");
    expect(isFetchBackedOff("h", "/a", 1001)).toBe(false);
    expect(recordFetchFailure("h", "/a", 0)).toBe(d);
  });
});

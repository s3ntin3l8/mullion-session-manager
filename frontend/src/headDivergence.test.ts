import { describe, expect, it } from "vitest";
import { formatBaseCommits, formatLocalOnlyCommit, parseHeadDivergence } from "./headDivergence.js";

describe("headDivergence helpers", () => {
  it("parses valid head divergence JSON and rejects malformed payloads", () => {
    const valid = {
      prHeadSha: "a".repeat(40),
      localTip: "b".repeat(40),
      dirty: false,
      detachedOrBusy: false,
      localOnlyCommits: [{ sha: "c".repeat(40), subject: "feat: local" }],
      matchedCount: 1,
      unknown: false,
      canAdopt: false,
    };
    expect(parseHeadDivergence(JSON.stringify(valid))).toEqual(valid);
    const withBase = { ...valid, baseCommits: { branch: "main", count: 3 } };
    expect(parseHeadDivergence(JSON.stringify(withBase))).toEqual(withBase);
    expect(parseHeadDivergence(JSON.stringify({ ...valid, baseCommits: { count: 3 } }))).toEqual(
      valid,
    );
    expect(formatBaseCommits({ branch: "main", count: 1 })).toBe("1 commit from main");
    expect(parseHeadDivergence(null)).toBeNull();
    expect(parseHeadDivergence("not json")).toBeNull();
    expect(parseHeadDivergence(JSON.stringify({ prHeadSha: "abc" }))).toBeNull();
  });

  it("formats local-only commits with short SHA and subject", () => {
    expect(formatLocalOnlyCommit({ sha: "abc1234000000000", subject: "fix: typo" })).toBe(
      "abc1234 fix: typo",
    );
    expect(formatLocalOnlyCommit({ sha: "abc1234000000000", subject: "" })).toBe("abc1234");
  });
});

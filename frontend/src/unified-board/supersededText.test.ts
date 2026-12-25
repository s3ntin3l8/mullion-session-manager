import { describe, it, expect } from "vitest";
import { SUPERSEDED_TEXT, supersededLink, supersededText } from "./awaitingMerge.js";
import { reviewRunState } from "../taskStatusModel.js";
import { needsYouReason } from "../github/taskMasterSummary.js";
import { makeTask } from "../test/fixtures.js";

const url = "https://github.com/o/r/pull/1694";
const task = (over: Parameters<typeof makeTask>[0]) =>
  makeTask({
    status: "done",
    prNumber: 1694,
    prUrl: url,
    endedSupersededAt: "2026-01-01T00:00:00.000Z",
    ...over,
  });

describe("a task done through another PR", () => {
  it("names both PRs and needs a person while its own still has changes", () => {
    const t = task({ supersededByPrNumber: 1686, supersededLeftoverFiles: 1 });
    expect(supersededText(t)).toBe("Done through #1686 — #1694 still has changes to 1 file");
    expect(needsYouReason(t)).toBe(supersededText(t));
    expect(supersededLink(t)?.url).toBe("https://github.com/o/r/pull/1686");
  });

  it("names the landing PR once settled, else keeps the old text", () => {
    const settled = task({ supersededByPrNumber: 1674, supersededLeftoverFiles: 0 });
    expect(supersededText(settled)).toBe("Done through #1674");
    expect(needsYouReason(settled)).toBeNull();
    // -1: Mullion's close still owes its comment, nothing for a person to do.
    const owed = task({ supersededByPrNumber: 1674, supersededLeftoverFiles: -1 });
    expect(supersededText(owed)).toBe("Done through #1674");
    expect(needsYouReason(owed)).toBeNull();
    expect(supersededText(task({}))).toBe(SUPERSEDED_TEXT);
    expect(supersededLink(task({}))?.number).toBe(1694);
  });

  it.each(["done", "failed", "cancelled"] as const)(
    "reads an untaken review run as stopped when %s",
    (status) => {
      const run = { reviewRunId: "r", reviewRunIngestedId: null, reviewRunUnsent: false };
      expect(reviewRunState({ status, ...run })).toBe("stopped");
      expect(reviewRunState({ status: "reviewing", ...run })).toBe("running");
    },
  );
});

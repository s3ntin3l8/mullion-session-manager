import { describe, it, expect } from "vitest";
import { reviewRoundLabel } from "../../src/services/task-round-label.js";

const base = { autoReturnRounds: 0, lastAutoReturnReason: null, inconclusiveReviewRearmCount: 0 };

describe("reviewRoundLabel", () => {
  it("keeps the plain heading for a round that was never re-armed", () => {
    expect(reviewRoundLabel(base)).toBe("## Round 1");
    expect(reviewRoundLabel({ ...base, autoReturnRounds: 2 })).toBe("## Round 3");
  });

  it("numbers a re-armed round distinctly from the first attempt", () => {
    const first = reviewRoundLabel(base);
    const retry = reviewRoundLabel({ ...base, inconclusiveReviewRearmCount: 1 });
    expect(retry).toBe("## Round 1 (retry 2)");
    expect(retry).not.toBe(first);
    expect(reviewRoundLabel({ ...base, inconclusiveReviewRearmCount: 2 })).toBe(
      "## Round 1 (retry 3)",
    );
  });

  it("notes a late verdict that supersedes the inconclusive ingest", () => {
    expect(reviewRoundLabel(base, true)).toBe(
      "## Round 1 (late verdict — supersedes the inconclusive ingest)",
    );
  });

  it("stacks the late-verdict and retry notes in one parenthetical", () => {
    expect(reviewRoundLabel({ ...base, inconclusiveReviewRearmCount: 1 }, true)).toBe(
      "## Round 1 (retry 2, late verdict — supersedes the inconclusive ingest)",
    );
  });

  it("numbers a heading that is already stored (human re-review)", () => {
    const stored = "## Round 1\n\nx";
    expect(reviewRoundLabel(base, false, stored)).toBe("## Round 1 (re-review 2)");
    expect(reviewRoundLabel(base, false, `${stored}\n\n## Round 1 (re-review 2)\n\ny`)).toBe(
      "## Round 1 (re-review 3)",
    );
    expect(reviewRoundLabel({ ...base, inconclusiveReviewRearmCount: 1 }, false, stored)).toBe(
      "## Round 1 (retry 2)",
    );
  });
});

import { describe, it, expect } from "vitest";
import { decideNextStep, type NextStepFacts } from "../../src/services/task-next-step.js";

const MIN = 60_000;
const ready: NextStepFacts = {
  now: 60 * MIN,
  operatorHold: null,
  alerts: false,
  conflict: false,
  ci: "passed",
  review: "approved",
  ciRunning: false,
  prComments: 0,
  lastPrCommentAt: null,
  firstBlockingAt: null,
  roundsUsed: 0,
  conflictSpent: false,
  roundsLimit: 10,
};
const blocked: Partial<NextStepFacts> = { ci: "failed", firstBlockingAt: 59 * MIN };
const running: Partial<NextStepFacts> = { ...blocked, review: "running" };
describe("decideNextStep", () => {
  it.each<[string, Partial<NextStepFacts>, string, string]>([
    ["1", { operatorHold: "cap" }, "human", "operator"],
    ["1 over a blocking point", { ...blocked, operatorHold: "cap" }, "human", "operator"],
    ["3a", { ...blocked, roundsUsed: 10 }, "human", "round-limit"],
    ["3a over collecting", { ...running, roundsUsed: 10 }, "human", "round-limit"],
    ["3b", { prComments: 1, lastPrCommentAt: 59 * MIN }, "wait", "comments-settling"],
    ["3b settled", { prComments: 1, lastPrCommentAt: 50 * MIN }, "repair", "open-points"],
    ["3c", { conflict: true, review: "none" }, "repair", "conflict-before-review"],
    ["3d", running, "wait", "collecting"],
    ["3d expired", { ...running, firstBlockingAt: 0 }, "repair", "open-points"],
    ["3e", blocked, "repair", "open-points"],
    ["4a", { conflict: null }, "wait", "mergeability-pending"],
    ["4b none", { review: "none" }, "review", "needs-review"],
    ["4b running", { review: "running" }, "wait", "review-running"],
    ["4c", { ci: "unknown" }, "wait", "ci-pending"],
    ["a capped, approved task", { roundsUsed: 10 }, "merge", "ready"],
    ["unread comments", { prComments: null }, "wait", "pr-comments-unknown"],
    [
      "a conflict, CI never run",
      { ...running, conflict: true, review: "approved" },
      "repair",
      "open-points",
    ],
    ["a conflict, review running", { ...running, conflict: true }, "wait", "collecting"],
    ["a spent conflict", { conflict: true, conflictSpent: true }, "human", "conflict-unresolved"],
    ["a conflict at the round limit", { conflict: true, roundsUsed: 10 }, "repair", "open-points"],
    [
      "a spent conflict beside a red check",
      { ...blocked, conflict: true, conflictSpent: true },
      "repair",
      "open-points",
    ],
    ["red beside running", { ...blocked, ciRunning: true }, "wait", "collecting"],
  ])("rule %s", (_rule, facts, step, reason) => {
    expect(decideNextStep({ ...ready, ...facts })).toMatchObject({ step, reason });
  });

  it("lists every open point", () => {
    const facts: NextStepFacts = {
      ...ready,
      conflict: true,
      ci: "failed",
      review: "changes-requested",
      prComments: 2,
    };
    expect(decideNextStep(facts).sources).toEqual(
      ["conflict", "ci", "review", "pr-comment"].map((source) => ({ source, blocking: true })),
    );
  });
});

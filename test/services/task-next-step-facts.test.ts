import { describe, it, expect } from "vitest";
import { nextStepFacts } from "../../src/services/task-next-step-facts.js";

type Args = Parameters<typeof nextStepFacts>;

const task = {
  id: 1,
  needsHumanReason: null,
  autoApproveHold: null,
  lastReviewVerdict: "approved",
  lastReviewUnfinished: null,
  reviewSessionId: 7,
  reviewFindingsIngestedSessionId: 7,
  reviewRunId: null,
  reviewRunIngestedId: null,
  autoReturnRounds: 2,
  lastReviewedHeadSha: "a",
  openReviewPoints: null,
};
const current = {
  headSha: "a",
  runs: [{ name: "CI", conclusion: "success", htmlUrl: "" }],
  runsAnswered: true,
  mergeable: true,
  mergeableState: "clean",
  status: "success",
  checkRuns: { ok: true, runs: [] },
};

function facts(taskPatch: object = {}, currentPatch: object = {}, now = 1000) {
  return nextStepFacts(
    { ...task, ...taskPatch } as unknown as Args[0],
    { maxAutoReturnRounds: null } as Args[1],
    { ...current, ...currentPatch } as unknown as Args[2],
    now,
    5,
    { kind: "none" },
  );
}

const run = (conclusion: string | null) => ({ name: String(conclusion), conclusion });
const runs = (...conclusions: (string | null)[]) => ({ runs: conclusions.map(run) });
const checks = (conclusion: string, app?: string) => ({
  checkRuns: { ok: true, runs: [{ ...run(conclusion), app }] },
});
const hold = (autoApproveHold: string) => ({ autoApproveHold });

describe("nextStepFacts", () => {
  it.each<[string, object, object, object]>([
    ["a ready task", {}, {}, { ci: "passed", review: "approved", conflict: false, roundsLimit: 5 }],
    ["a capped task", { needsHumanReason: "cap" }, {}, { operatorHold: null }],
    ["a parked task", { needsHumanReason: "no-progress" }, {}, { operatorHold: "no-progress" }],
    [
      "a CI park still red",
      { needsHumanReason: "ci-still-red" },
      checks("failure"),
      { operatorHold: "ci-still-red" },
    ],
    [
      "a CI park on an older head",
      { needsHumanReason: "ci-still-red", lastReviewedHeadSha: "old" },
      checks("failure"),
      { operatorHold: null },
    ],
    ["an operator hold", hold("push-forbidden"), {}, { operatorHold: "push-forbidden" }],
    ["another hold", hold("ci-pending"), {}, { operatorHold: null }],
    ["a dirty PR", {}, { mergeableState: "dirty" }, { conflict: true }],
    ["an unmergeable PR", {}, { mergeable: false }, { conflict: true }],
    ["mergeability unknown", {}, { mergeable: null }, { conflict: null }],
    ["a red run", {}, runs("failure", null), { ci: "failed" }],
    ["a running run", {}, runs("success", null), { ci: "pending" }],
    ["no runs", {}, runs(), { ci: "unknown" }],
    ["an unanswered lookup", {}, { ...runs(), runsAnswered: false }, { ci: "unknown" }],
    ["unreadable checks", {}, { checkRuns: { ok: false, detail: "x" } }, { ci: "unknown" }],
    ["a cancelled check", {}, checks("cancelled"), { ci: "unknown" }],
    ["a red check", {}, checks("failure"), { ci: "failed" }],
    ["an unfinished review", { lastReviewUnfinished: true }, {}, { review: "running" }],
    ["an inconclusive review", { lastReviewVerdict: "inconclusive" }, {}, { review: "none" }],
    ["no review", { reviewSessionId: null }, {}, { review: "none" }],
    [
      "an open suggestion",
      { lastReviewVerdict: "approved-with-suggestions", openReviewPoints: "- x" },
      {},
      { suggestionsOpen: true },
    ],
    [
      "a taken-up suggestion",
      { lastReviewVerdict: "approved-with-suggestions" },
      {},
      { suggestionsOpen: false },
    ],
    ["a code-scanning check", {}, checks("failure", "github-advanced-security"), { ci: "unknown" }],
    ["unread checks", {}, { checkRuns: undefined }, { ci: "unknown" }],
  ])("reads %s", (_name, taskPatch, currentPatch, expected) => {
    expect(facts(taskPatch, currentPatch)).toMatchObject(expected);
  });

  it("keeps when a blocking point was first seen, until the head moves", () => {
    const at = (now: number, headSha: string) =>
      facts({ id: 2 }, { ...runs("failure"), headSha }, now).firstBlockingAt;
    expect([at(1000, "a"), at(61_000, "a"), at(62_000, "b")]).toEqual([1000, 1000, 62_000]);
  });
});

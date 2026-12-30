import type { TaskSessionUsage, UsageRoundReason } from "../../../src/shared/types.js";

// Issue #4177 — the one place the round names live: the task card's session
// strip and the task detail's Rounds section use the same words.
const ROUND_LABELS: Record<UsageRoundReason, string> = {
  claim: "Implementation",
  review: "Review fixes",
  suggestions: "Suggestions",
  ci: "CI fix",
  "pr-comment": "PR comments",
  conflict: "Conflict",
  rebase: "Rebase",
  retry: "Retry",
  part: "Part",
};

/** A reviewer session's "review" reason is the review itself, not a fix round. */
export function roundLabel(
  reason: UsageRoundReason,
  role: TaskSessionUsage["role"] = "worker",
): string {
  return role === "reviewer" ? "Review" : ROUND_LABELS[reason];
}

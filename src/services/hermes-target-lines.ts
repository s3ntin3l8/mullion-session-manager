// The Target and commit/range lines shared by the relay's dispatch message
// (hermes-review.ts) and the Task Master reviewer's (hermes-task-review.ts).

import { HISTORY_UNAVAILABLE } from "./review-history.js";

export type RelayTargetKind = "pull_request" | "issue";

/**
 * The Target line and, for a pull request with a head commit, the exact
 * commit to review and — on a follow-up round — the range since the previous
 * one. Shared by the relay's message and the Task Master reviewer's.
 */
export function buildRelayTargetLines(
  kind: RelayTargetKind,
  owner: string,
  repo: string,
  number: number,
  range: {
    /** The head commit to review. */
    headSha?: string;
    /** The commit the previous round reviewed up to; set on a follow-up round. */
    baseSha?: string;
    /** This dispatch moved to a new session, so earlier rounds are not in its history. */
    freshSession?: boolean;
    /** The earlier reviews and comments, for a new session (review-history.ts). */
    history?: string;
  } = {},
): string {
  const target = kind === "issue" ? `issue #${number}` : `pr #${number}`;
  // Same wording as the shared workflow's build_msg(), so both entry points
  // instruct the reviewer identically. An issue triage has no commit or range.
  let commit = "";
  const { headSha, baseSha, freshSession, history: earlier = HISTORY_UNAVAILABLE } = range;
  if (kind !== "issue" && headSha) {
    commit =
      `Review the pull request at commit ${headSha} — that exact commit. If the PR head has moved ` +
      "since this request, say so in the review instead of reviewing a newer head.\n";
    if (baseSha) {
      const history = freshSession
        ? "This is a NEW session: earlier rounds are NOT in your history. Use the history given " +
          "below and do not fetch comments yourself. Do not re-review what was found before, but " +
          "DO flag anything in the new range that interacts with those findings, and state whether " +
          "they are addressed."
        : "Earlier rounds are in the history of this session: do not re-review them, but DO flag " +
          "anything in the new range that interacts with what was found before, and state whether " +
          "the previous round findings are addressed.";
      commit +=
        `This is a FOLLOW-UP round. The previous round reviewed up to ${baseSha}. Review ONLY what ` +
        `the PR itself changed since then: the range ${baseSha}..${headSha}, EXCLUDING the commits ` +
        'already on the base branch (an "Update branch" merge brings those into the range; they ' +
        `are not part of this PR). The review procedure gives the exact git command. ${history} ` +
        `If ${baseSha} is not an ancestor of ${headSha} (the PR was rebased), review the whole PR instead.\n`;
      if (freshSession) commit += `\n${earlier}\n\n`;
    }
  }
  return `Target: ${target} in repo ${owner}/${repo}\n${commit}`;
}

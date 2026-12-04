// Whether a review loop with no human watching it has stopped converging.
// Kept out of task-reconciler.ts so that file does not grow (the line ratchet).
import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getPullRequestByNumber } from "./github-write.js";
import type { ParsedReviewFindings } from "./task-prompt.js";
import { handedOffRoundEndedInRateLimit } from "./task-rate-limit-grace.js";
import { openRefsOfRenderedRound } from "./task-review-signals.js";
import { worktreeAheadOfPr } from "./task-worktree-ahead.js";

export type ReviewStallReason = "no-progress" | "finding-persisted";

/**
 * Is a review loop with no human watching it going nowhere? Two signals, both
 * about a task the reviewer just sent back AGAIN:
 *
 * - `finding-persisted` — an earlier finding this round marks still-open /
 *   re-broken was already still-open in the previous round's rendered review.
 * - `no-progress` — the worker's last return was a review fix-up, yet the PR
 *   head is the very commit that review covered AND the worktree head is
 *   that same commit (or could not be read): it pushed nothing. A worktree
 *   head that differs was progress the push did not land (#3639); that is
 *   not a stall.
 *
 * A stall stops the automatic loop and asks a human, instead of spending the
 * rest of the cap on the same defect. Fails OPEN: any GitHub lookup problem
 * just means no `no-progress` verdict, never a wrongly parked task.
 */
export async function detectReviewStall(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  parsed: ParsedReviewFindings,
): Promise<ReviewStallReason | null> {
  if (parsed.verdict !== "changes-requested") return null;

  // Both signals are about a worker round that just came back, so they only
  // mean anything if one was actually sent since the last verdict
  // (`autoReturnTask`/Reject stamp `claimedAt` for the new spell). After a
  // human-push re-arm no worker ran — `lastReviewedHeadSha` is then the
  // human's own head and the next review's findings are about THAT, so
  // neither a matching head nor a repeated ref is a stall.
  const workerReturnedSinceVerdict =
    task.claimedAt !== null &&
    task.lastReviewVerdictAt !== null &&
    task.claimedAt.getTime() > task.lastReviewVerdictAt.getTime();
  if (!workerReturnedSinceVerdict) return null;

  // #3807 — a round whose worker turn ended in a rate limit never had quota.
  // It is not a worker that ignored the feedback, so neither stall signal
  // applies (and the caller must not spend an auto-return round on it). A
  // stamp written after the handoff is the review agent's, not this round's.
  if (handedOffRoundEndedInRateLimit(task)) return null;

  const blocks = task.reviewFindings?.split(/\n\n(?=## Round )/);
  const previousOpen = openRefsOfRenderedRound(blocks?.[blocks.length - 1]);
  if (parsed.previous.some((d) => d.status !== "addressed" && previousOpen.has(d.ref))) {
    return "finding-persisted";
  }

  if (
    task.lastAutoReturnReason === "review" &&
    task.lastReviewVerdict === "changes-requested" &&
    task.lastReviewedHeadSha !== null &&
    task.prNumber !== null
  ) {
    try {
      const repoRef = await resolveRepoRef(app, project);
      const token = repoRef ? await resolveGitHubToken(app, repoRef, "read") : null;
      if (repoRef && token) {
        const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
        if (pr.headSha === task.lastReviewedHeadSha) {
          // #3639 — the PR head can be the commit last reviewed while the
          // worktree has moved (a dirty tree refused the push). That is
          // progress the reviewer has not seen. An unreadable tip still
          // fails open to the stall.
          const local = await worktreeAheadOfPr(app, task, pr.headSha);
          if (local.tip !== null && local.tip !== pr.headSha) {
            app.log.info(
              { taskId: task.id, tip: local.tip, prHeadSha: pr.headSha },
              "task reconcile: not treating the round as no-progress — the worktree head differs from the pull request",
            );
            return null;
          }
          return "no-progress";
        }
      }
    } catch (err) {
      app.log.warn(
        { err, taskId: task.id },
        "task reconcile: could not read the PR head to check for review-loop progress — not treating it as a stall",
      );
    }
  }
  return null;
}

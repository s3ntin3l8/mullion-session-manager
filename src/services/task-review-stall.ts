// Whether a review loop with no human watching it has stopped converging.
// Kept out of task-reconciler.ts so that file does not grow (the line ratchet).
import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getPullRequestByNumber } from "./github-write.js";
import type { ParsedReviewFindings } from "./task-prompt.js";
import { rateLimitedEmptyHandoff } from "./task-in-progress-grace.js";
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
 *   head is the very commit that review covered AND the worktree head
 *   carries nothing beyond it (or could not be read): it pushed nothing. A
 *   worktree with commits the pull request lacks was progress the push did
 *   not land (#3639); that is not a stall.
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

  // #4626 — a human pushed after the park: `lastReviewedHeadSha` is now their
  // head and these findings are about it, so neither a matching head nor a
  // repeated ref says anything about the worker round before the push.
  if (task.humanPushRearmed) return null;

  // Both signals are about a worker round that just came back, so they only
  // mean anything if one was actually sent since the last verdict
  // (`autoReturnTask`/Reject stamp `claimedAt` for the new spell). A review
  // asked for again with no round in between judges none.
  const workerReturnedSinceVerdict =
    task.claimedAt !== null &&
    task.lastReviewVerdictAt !== null &&
    task.claimedAt.getTime() > task.lastReviewVerdictAt.getTime();
  if (!workerReturnedSinceVerdict) return null;

  // #3807 — a round that ended in a rate limit and added nothing never had
  // quota. It is not a worker that ignored the feedback, so neither stall
  // signal applies. A round that committed is judged as today: a persisted
  // finding is still a stall. A stamp after the handoff is the review
  // agent's, not this round's, and does not match.
  if (await rateLimitedEmptyHandoff(app, task)) return null;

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
          // progress the reviewer has not seen. A tip that is only behind
          // is not (#4468), and an unreadable one still fails open to the
          // stall.
          const local = await worktreeAheadOfPr(app, task, pr.headSha);
          if (local.carriesCommits) {
            app.log.info(
              { taskId: task.id, tip: local.tip, prHeadSha: pr.headSha },
              "task reconcile: not treating the round as no-progress — the worktree head has commits the pull request lacks",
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

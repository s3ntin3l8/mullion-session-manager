// The merge sweep's handling of a cancelled check on an approved task's PR
// (#4566). GitHub cancels a job no runner picked up; nothing is wrong with the
// code, but the PR cannot merge until the job runs again.

import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { isRedCheckConclusion, latestCheckRunsByName, type CheckRunResult } from "./github.js";
import { onlyRunningChecks } from "./task-merge-checks.js";
import { recordMergeError } from "./task-merge-human.js";
import {
  MAX_CI_RERUNS_PER_HEAD,
  rerunCancelledChecks,
  writeCancelledRerunCount,
  type CancelledRerun,
} from "./task-ci-rerun.js";

const UNDER_WAY = /; re-running (it|them) \(\d+ of \d+\)$/;

const WHY = {
  limit: "Mullion's re-runs did not clear it or GitHub refused them",
  refused: "GitHub refused to re-run it",
  "not-actions": "it is not an Actions run of this repository, so Mullion cannot re-run it",
};

/** Is `name` one of the checks an under-way message lists? */
function namesCheck(message: string, name: string): boolean {
  const listed = message.split(/ (?:was|were) cancelled on GitHub;/)[0];
  return `, ${listed}, `.includes(`, ${name}, `);
}

/**
 * When the latest run of a check on the PR's current head is cancelled and none
 * is red, re-run its Actions run and record why the merge waits. The task stays
 * `done`; no worker is started. Returns whether this call recorded the hold.
 *
 * `record: false` only re-runs: something else already explains the hold.
 */
export async function holdCancelledMergeChecks(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  current: {
    headSha: string;
    repoRef: GitHubRepoRef;
    runs: readonly CheckRunResult[];
    /** False when GitHub did not answer the check lookup (`runs` is empty). */
    answered: boolean;
  },
  record = true,
): Promise<boolean> {
  // One failed read must not lift a reason already recorded for this head.
  const parked =
    record &&
    task.needsHumanReason === "merge-check-cancelled" &&
    task.ciCancelledRerunHeadSha === current.headSha;
  if (!current.answered) return parked;
  const latest = latestCheckRunsByName(current.runs);
  if (latest.some((c) => isRedCheckConclusion(c.conclusion))) return false;
  const cancelled = latest.filter((c) => c.conclusion === "cancelled");
  if (cancelled.length === 0) {
    // The re-run replaced the cancelled check with a running one: keep naming it.
    // Only while a named check is the one running, so that another check stuck
    // pending afterwards still reaches its own handling.
    const underWay =
      record &&
      task.ciCancelledRerunHeadSha === current.headSha &&
      UNDER_WAY.test(task.mergeError ?? "") &&
      onlyRunningChecks(latest) &&
      latest.some((c) => c.conclusion === null && namesCheck(task.mergeError!, c.name));
    if (underWay) recordMergeError(app, task.id, task.mergeError!, undefined, null, true);
    return underWay;
  }

  const result = await rerunCancelledChecks(app, task, current, cancelled, "done");
  // A missing token can be a mint that failed in passing: never a reason to park.
  const unasked =
    result.outcome === "unasked" || (result.outcome === "exhausted" && result.cause === "no-token");
  if (result.outcome === "exhausted" && result.cause !== "no-token")
    stampHead(app, task, current.headSha, result);
  if (!record) return false;

  const one = cancelled.length === 1;
  const it = one ? "it" : "them";
  const lead = `${cancelled
    .map((c) => c.name)
    .sort()
    .join(", ")} ${one ? "was" : "were"} cancelled on GitHub`;
  if (unasked) {
    // Nothing was learnt, so what an earlier tick recorded stays.
    if (!parked) {
      recordMergeError(app, task.id, `${lead}; GitHub could not be asked to re-run ${it} yet`);
    }
    return true;
  }
  if (result.outcome === "exhausted" && result.cause !== "no-token") {
    // A later tick only knows the limit is spent: keep the first, exact cause.
    const known =
      task.needsHumanReason === "merge-check-cancelled" &&
      task.ciCancelledRerunHeadSha === current.headSha &&
      task.mergeError?.startsWith(`${lead} and `);
    recordMergeError(
      app,
      task.id,
      known ? task.mergeError! : `${lead} and ${WHY[result.cause]}`,
      "merge-check-cancelled",
    );
    return true;
  }
  const message =
    result.outcome === "busy" && result.spent === 0
      ? `${lead}; Mullion re-runs ${it} once the workflow run has finished`
      : `${lead}; re-running ${it} (${Math.max(result.spent, 1)} of ${MAX_CI_RERUNS_PER_HEAD})`;
  recordMergeError(app, task.id, message, undefined, null, true);
  return true;
}

/**
 * Records the head nothing more will be tried on, which "Re-run failed jobs"
 * reads to say whether it was used. A refusal also spends the limit, so the next
 * sweep does not ask GitHub the same thing again.
 */
function stampHead(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  headSha: string,
  result: Extract<CancelledRerun, { outcome: "exhausted" }>,
): void {
  const count = result.cause === "refused" ? MAX_CI_RERUNS_PER_HEAD : result.spent;
  if (task.ciCancelledRerunHeadSha === headSha && task.ciCancelledRerunCount === count) return;
  writeCancelledRerunCount(app, task, "done", headSha, count);
}

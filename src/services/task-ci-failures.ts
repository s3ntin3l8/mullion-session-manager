// What on a PR head is red AND the worker's to fix, shared by the repair round
// and the next-step facts (#4511).

import type { GitHubRepoRef } from "./git-remote.js";
import {
  isRedCheckConclusion,
  latestCheckRunsByName,
  type CheckRunResult,
  type computeCiStatus,
} from "./github.js";
import { LOST_RUN_WORKFLOWS } from "./task-ci-approval-gate.js";
import { isCodeScanningCheck, splitCancelledWorkflows } from "./task-ci-return-hold.js";

interface CiHead {
  status: ReturnType<typeof computeCiStatus>;
  runs: { name: string; conclusion: string | null; htmlUrl: string }[];
  runsAnswered: boolean;
  mergeableState: string;
  repoRef: GitHubRepoRef;
}

/** `unstable` means "failing OR still running": it says nothing about a check
 * until the Actions runs are answered and finished. */
function isUnstableOnly(head: CiHead): boolean {
  return head.mergeableState === "unstable" && head.runsAnswered && head.status !== "in_progress";
}

/** Is the head's check list worth reading? Only once the Actions runs were
 * answered and have finished, or one of them failed: the list says whether that
 * is the worker's. */
export function shouldReadCheckRuns(head: CiHead): boolean {
  const settledGreen = head.status === "success" || (head.status === null && head.runsAnswered);
  const failed =
    head.status === "failure" || head.runs.some((r) => isRedCheckConclusion(r.conclusion));
  return failed || isUnstableOnly(head) || settledGreen;
}

export function workerCiFailures(head: CiHead, allCheckRuns: CheckRunResult[]) {
  const latestRuns = latestCheckRunsByName(allCheckRuns);
  // Opened by the green aggregate alone, only the latest run of each name is
  // red: that is what GitHub's merge gate reads.
  const consideredRuns =
    head.status === "failure" || isUnstableOnly(head) ? allCheckRuns : latestRuns;
  // `isRedCheckConclusion` is the one definition of "red" (a bare `failure`,
  // but also `timed_out` and `action_required`, which GitHub's merge gate
  // blocks on just the same) — see its own doc comment. Code-scanning checks
  // are never the worker's: they are left out of every return.
  const redChecks = consideredRuns.filter(
    (c) => isRedCheckConclusion(c.conclusion) && !isCodeScanningCheck(c),
  );
  // On a workflow run, action_required can mean GitHub is waiting for
  // someone to approve the run. Leave it waiting without spending a round.
  const failedWorkflows =
    redChecks.length === 0
      ? head.runs.filter(
          (r) =>
            r.conclusion !== "action_required" &&
            isRedCheckConclusion(r.conclusion) &&
            !LOST_RUN_WORKFLOWS.includes(r.name),
        )
      : [];
  // A job no runner picked up is `cancelled` while its workflow run is
  // `failure` (#4290): nothing for the worker, the job just has to run again.
  const split = splitCancelledWorkflows(failedWorkflows, allCheckRuns, head.repoRef);
  const alerts = latestRuns.filter(
    (c) => isRedCheckConclusion(c.conclusion) && isCodeScanningCheck(c),
  );
  return { latestRuns, consideredRuns, redChecks, failedWorkflows, split, alerts };
}

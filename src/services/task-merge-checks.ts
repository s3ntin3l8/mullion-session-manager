// What a merge hold says about the PR's checks, shared by the sweep's
// `unstable` and `blocked` arms.

import { isPassingCheckConclusion, isRedCheckConclusion, type CheckRunResult } from "./github.js";

const MAX_NAMED_CHECKS = 5;

export function checkNames(
  runs: readonly CheckRunResult[],
  matches: (run: CheckRunResult) => boolean,
): string[] {
  return runs
    .filter(matches)
    .map((run) => run.name)
    .sort();
}

/** Names the checks a held PR waits for: red, pending or cancelled. */
export function waitingChecksMessage(runs: readonly CheckRunResult[]): string | null {
  const names = [
    ...new Set(
      checkNames(
        runs,
        (run) =>
          run.conclusion === null ||
          run.conclusion === "cancelled" ||
          isRedCheckConclusion(run.conclusion),
      ),
    ),
  ];
  if (names.length === 0) return null;
  const more = names.length - MAX_NAMED_CHECKS;
  return `Waiting for ${names.length} check${names.length === 1 ? "" : "s"}: ${names
    .slice(0, MAX_NAMED_CHECKS)
    .join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** At least one check is still queued or running, and every other one passes: a
 * red, cancelled or stale one will not turn green by waiting. An unread list is
 * empty, so it answers false. */
export function onlyRunningChecks(runs: readonly CheckRunResult[]): boolean {
  return (
    runs.some((run) => run.conclusion === null) &&
    runs.every((run) => run.conclusion === null || isPassingCheckConclusion(run.conclusion))
  );
}

import { actionsJobIdFromCheckUrl, getJobLogs } from "./github.js";
import type { GitHubRepoRef } from "./git-remote.js";
import {
  ciFailureCause,
  classifyCiFailure,
  type CiFailureClassification,
} from "./ci-failure-classifier.js";

/** The lines of a failed job's log that are read: a timeout's panic and the
 * `FAIL <package>` line after it are at the end. */
export const CI_LOG_TAIL_LINES = 200;
/** Checks read per park; a head with more red checks than this is not one flake. */
const MAX_CHECKS_READ = 3;

export interface DiagnosedCiFailure {
  kind: "timeout" | "infrastructure";
  cause: string;
}

/**
 * Is every red check on this head a timeout or an infrastructure failure, and if
 * so, which? Returns null for a real failure (any one check that is, or whose
 * log cannot be read, keeps today's generic text): a flake is only claimed when
 * every check says so. A cancelled or timed-out conclusion needs no log. Never
 * throws: an unreadable log is "unknown", and unknown is a real failure.
 */
export async function diagnoseRedChecks(
  token: string,
  repoRef: GitHubRepoRef,
  checks: { name: string; conclusion?: string | null; url?: string }[],
): Promise<DiagnosedCiFailure | null> {
  if (checks.length === 0 || checks.length > MAX_CHECKS_READ) return null;
  const found: CiFailureClassification[] = [];
  for (const check of checks) {
    let log: string | null = null;
    const concluded = check.conclusion === "cancelled" || check.conclusion === "timed_out";
    if (!concluded) {
      const jobId = actionsJobIdFromCheckUrl(check.url);
      if (jobId === undefined) return null;
      try {
        log = await getJobLogs(token, repoRef.owner, repoRef.repo, jobId, CI_LOG_TAIL_LINES);
      } catch {
        log = null;
      }
    }
    const classified = classifyCiFailure(check.conclusion, log, check.name);
    if (classified.kind === "failure") return null;
    found.push(classified);
  }
  const first = found.find((c) => c.kind === "timeout") ?? found[0];
  const cause = ciFailureCause(first);
  return cause && first.kind !== "failure" ? { kind: first.kind, cause } : null;
}

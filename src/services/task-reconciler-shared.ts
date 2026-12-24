// Retry and rate-limit state shared by several reconciler sweeps, split out of
// task-reconciler.ts (#3686).

import type { FastifyInstance } from "fastify";
// One bounded, exponential-backoff retry ledger behind every retry site in
// the reconciler (draft PR, merge, release, auto-approve) — see the module's
// own header for what it does and does not decide.
import { createRetryBackoff } from "./task-retry-backoff.js";
import { isGitHubRateLimited, githubRateLimitRemainingMs } from "./github-fetch.js";

// #759 — one entry-point check per sweep, not per task: skip opening the
// pass at all once the install-wide rate-limit budget (github-fetch.ts) is
// known to be in effect, rather than discovering it task-by-task via
// exceptions. githubApiFetch/githubRequest already short-circuit at the
// transport layer regardless (the PRIMARY defense — see that file's own
// doc comment), so this is a belt-and-suspenders "don't even open a pass
// we know will fail immediately" — logged once per sweep, not once per
// task, so a long rate-limit window doesn't spam the log every 30s tick.
function skipSweepIfGitHubRateLimited(app: FastifyInstance, sweepName: string): boolean {
  if (!isGitHubRateLimited()) return false;
  app.log.debug(
    { sweep: sweepName, resumeInMs: githubRateLimitRemainingMs() },
    "task reconcile: skipping sweep — GitHub rate limit is in effect",
  );
  return true;
}
const AUTO_APPROVE_RETRY_TTL_MS = 60 * 1000;
const AUTO_APPROVE_RETRY_MAX_TTL_MS = 30 * 60 * 1000;
// #4279 — how long after a visit that only found something still pending. Well
// under two minutes even with the reconcile tick added, and not every tick:
// each visit costs GitHub requests.
const AUTO_APPROVE_PURE_WAIT_MS = 90 * 1000;
const MAX_AUTO_APPROVALS_PER_SWEEP = 20;
const MAX_AUTO_APPROVE_RETRY_ENTRIES = 500;
// Keyed by task id. The ledger owns the eviction, the backoff curve and the
// attempt counter; the policy (TTL, ceiling, cap) stays here.
const autoApproveRetryBackoff = createRetryBackoff<number>({
  ttlMs: AUTO_APPROVE_RETRY_TTL_MS,
  maxTtlMs: AUTO_APPROVE_RETRY_MAX_TTL_MS,
  maxEntries: MAX_AUTO_APPROVE_RETRY_ENTRIES,
});

/** Turns the attempt the sweep recorded for this visit into a pure wait: it
 * comes off the failure count, and the next one follows the short fixed delay.
 * An entry reset during the visit is left alone. */
function recordAutoApprovePureWait(taskId: number, now: number): void {
  const entry = autoApproveRetryBackoff.get(taskId);
  if (entry === undefined) return;
  autoApproveRetryBackoff.record(taskId, now, {
    attempts: entry.attempts - 1,
    delayMs: AUTO_APPROVE_PURE_WAIT_MS,
  });
}

export function resetAutoApproveBackoff(taskId: number): void {
  autoApproveRetryBackoff.reset(taskId);
}

export {
  MAX_AUTO_APPROVALS_PER_SWEEP,
  autoApproveRetryBackoff,
  recordAutoApprovePureWait,
  skipSweepIfGitHubRateLimited,
};

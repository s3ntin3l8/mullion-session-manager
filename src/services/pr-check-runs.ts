// A PR's check runs — and whether we could read them.
//
// #2416. `fetchCheckRunsForHead` THROWS when the lookup fails — it used to
// degrade to `[]`, which is indistinguishable from "this PR has no checks".
// The unstable-PR path read that empty list as "nothing to self-heal", so a
// red TITLE-LINT check was silently never healed (#1035's self-heal never
// ran) and the operator was told only that "a non-required check is failing
// or still running" — with nothing in the log saying the check list could not
// even be read.
//
// This is the same shape as the Workflow Runs path's `runsAnswered` flag
// (the `warnUnstableRunsUnreadable` helper in task-reconciler.ts): the
// lookup says whether GitHub answered, and the CALLER decides what an
// unanswered lookup means. Nine callers share it — the unstable-PR path
// (which holds the PR either way and only changes what the operator is
// told), the blocked-PR path (#2971, which names a stuck non-Actions status
// only from a list it actually read), the red-CI return (which stands down on
// an unanswered lookup, exactly as it stood down on the old empty-list
// answer), auto-approve's CI gate (which holds the approval on one), the
// red-CI park release (`releaseGreenRedCiPark`, which keeps the park on one),
// the manual re-run (`task-ci-manual-rerun.ts`, which refuses on one rather
// than re-running a head it could not read), `stale-reason-clear` (which
// leaves a stale needs-human reason alone on one), and `ahead-hold`
// (`task-ahead-hold.ts`, which releases the held push on one: a missing answer
// never holds), and `pr-blocked` (`task-pr-blocked.ts`, which keeps the stored
// note on one).
//
// The warning is throttled the same way — once per task per hour — because
// this runs on every sweep tick (30s by default) and an unstable PR that
// cannot be read stays unreadable for as long as it is stuck.

import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { fetchCheckRunsForHead, GitHubApiError, type CheckRunResult } from "./github.js";
import { GitHubRateLimitError } from "./github-fetch.js";
import { peekMissingInstallationPermissions } from "./github-app.js";
import { getConfiguredAppId, resolveChecksReadToken } from "./github-integration.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { createThrottledWarn } from "./throttled-warn.js";

/**
 * The check runs of a PR, and whether GitHub answered the lookup.
 *
 * - `ok: true` — GitHub answered; `runs` is the real list (possibly empty:
 *   a PR with no checks at all).
 * - `ok: false` — GitHub did NOT answer; `runs` is empty and `detail` says
 *   why. "No checks" and "couldn't ask" are different answers.
 */
export type PrCheckRuns = { ok: true; runs: CheckRunResult[] } | { ok: false; detail: string };

/**
 * Which caller asked — the callers share the lookup and the warning, and a log
 * line that cannot say which one it was is a log line nobody can act on.
 */
export type PrCheckRunsSource =
  | "unstable-merge"
  | "blocked-merge"
  | "red-ci-return"
  | "approval-gate"
  | "park-release"
  | "manual-rerun"
  | "stale-reason-clear"
  | "ahead-hold"
  | "pr-blocked";

/** Once per task per hour — see the header. */
const warnUnreadableCheckRuns = createThrottledWarn(60 * 60_000);

/**
 * Reads a PR's check runs, saying whether GitHub answered.
 *
 * Never throws: a failed lookup comes back as `{ ok: false }` with the reason,
 * so the caller cannot mistake "couldn't ask" for "there is nothing there".
 *
 * @param app the Fastify instance (for the throttled warning)
 * @param task the task whose PR is being read
 * @param token a GitHub token with read scope, used when the App cannot mint a
 *   `checks-read` one (#4281: the read scope lacks `checks: read`, so a private
 *   repository's check runs 403 under it)
 * @param repoRef the PR's repository
 * @param headSha the PR's head commit
 */
export async function readPrCheckRuns(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  token: string,
  repoRef: GitHubRepoRef,
  headSha: string,
  source: PrCheckRunsSource,
): Promise<PrCheckRuns> {
  try {
    const checksToken = (await resolveChecksReadToken(app, repoRef)) ?? token;
    const runs = await fetchCheckRunsForHead(checksToken, repoRef.owner, repoRef.repo, headSha);
    return { ok: true, runs };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    warnUnreadable(app, task, repoRef, detail, err, source);
    return { ok: false, detail };
  }
}

/**
 * Warn that the check list could not be read — at most once per task per
 * hour, because the unstable branch asks again on every sweep tick.
 */
function warnUnreadable(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  repoRef: GitHubRepoRef,
  detail: string,
  err: unknown,
  source: PrCheckRunsSource,
): void {
  // A 403 that is not a rate limit, with an App configured, is a missing grant:
  // the `checks-read` mint 422s until the installation has approved its whole
  // set, so the one missing permission need not be `checks`.
  const appId = getConfiguredAppId(app);
  const missingGrant =
    err instanceof GitHubApiError &&
    !(err instanceof GitHubRateLimitError) &&
    err.statusCode === 403 &&
    appId !== null;
  let hint = "";
  if (missingGrant) {
    const missing = peekMissingInstallationPermissions(
      appId,
      "checks-read",
      repoRef.owner,
      repoRef.repo,
    );
    const needed = missing
      ? missing.map((permission) => `\`${permission}\``).join(" and ")
      : "all of `checks: read`, `statuses: read` and `contents: read`";
    hint = `. The GitHub App installation needs ${needed} granted and approved`;
  }
  warnUnreadableCheckRuns(
    app,
    task.id,
    {
      taskId: task.id,
      projectId: task.projectId,
      prNumber: task.prNumber,
      source,
      owner: repoRef.owner,
      repo: repoRef.repo,
      err,
      detail,
    },
    `task reconcile: could not read the PR's check runs — the checks are unknown, not 'no checks'${hint}`,
  );
}

/** Test-only reset — the throttle map is module-level and would otherwise
 * leak state between test cases. */
export function resetPrCheckRunsWarningsForTests(): void {
  warnUnreadableCheckRuns.reset();
}

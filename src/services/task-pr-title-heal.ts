import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { isRedCheckConclusion } from "./github.js";
import { updatePullRequestTitle } from "./github-write.js";
import { resolvePrTitle } from "./task-prompt.js";

// #1035 — curated set of CI check names that flag a non-conventional PR
// title. Curated short list (not substring/heuristic match) — see
// `attemptSelfHealPrTitle`'s JSDoc for the full behavior contract.
const PR_TITLE_LINT_CHECK_NAMES = new Set([
  "lint-pr-title",
  "pr-title",
  "commitlint",
  "conventional-commit-lint",
]);

/**
 * #1035 — the actual self-heal, shared by both `attemptReturnRedCiToWorker`
 * (red-check path: a red title-lint check burns a round on a
 * fix the worker can't make) and the `attemptMerge` `case "unstable"`
 * branch below (non-required path: a red non-required title-lint check
 * strands the task in `unstable` forever with no auto-merge, and no
 * round-cap escape since no round is being spent). One helper so the
 * matching logic — name set, "skip when the derived title is the same as
 * what GitHub already shows," GitHub write — lives in one place.
 *
 * No-op when no failing check matches a name in the curated set, when the
 * derived title is empty, when it matches GitHub's current title, or when
 * the PATCH itself throws (logged, never propagated). Returns `true` iff a
 * write was attempted AND that write targeted a different title from what
 * the PR already had — the caller's signal to short-circuit ("we did the
 * thing, don't also auto-return/post a non-required error for the same
 * condition"). `false` on no-op AND on failed write — the caller should
 * fall through to its original behavior in the latter case.
 *
 * `updatePullRequestTitle` itself does NOT compare against the current
 * title (its own doc comment: "callers are expected to compare against the
 * PR's current title first"), so this helper is the place that does.
 */
export async function attemptSelfHealPrTitle(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  repoRef: GitHubRepoRef,
  token: string,
  prTitle: string,
  checkRuns: { name: string; conclusion: string | null }[],
): Promise<boolean> {
  const failingTitleLint = checkRuns.some(
    (c) => isRedCheckConclusion(c.conclusion) && PR_TITLE_LINT_CHECK_NAMES.has(c.name),
  );
  if (!failingTitleLint) return false;

  const derivedTitle = resolvePrTitle(task);
  if (!derivedTitle || derivedTitle === prTitle) return false;

  try {
    await updatePullRequestTitle(token, repoRef.owner, repoRef.repo, task.prNumber!, derivedTitle);
    app.log.info(
      { taskId: task.id, prNumber: task.prNumber, newTitle: derivedTitle },
      "task reconcile: self-healed a PR-title lint failure by re-deriving the title (#1035)",
    );
    return true;
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, prNumber: task.prNumber },
      "task reconcile: PR-title self-heal PATCH failed — falling back to the original trigger's behavior",
    );
    return false;
  }
}

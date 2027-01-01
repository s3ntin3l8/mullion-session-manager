// Review dispatch gating: the CI / mergeability lookup the dispatch passes
// (`processPendingReviewSpawns`, `processHermesDispatch`) wait on, and what
// they learn of a PR that conflicts with its base (#3339): it gets no review,
// and the next-step sweep sends it back to its worker.
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { projects } from "../db/schema.js";
import { tasks } from "../db/schema.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getPullRequestByNumber } from "./github-write.js";
import { computeCiStatus, fetchRunsForHeadChecked } from "./github.js";
import type { PrCheckRuns } from "./pr-check-runs.js";
import { CLEARED_MERGE_ERROR } from "./task-merge-human.js";
import type { ReviewCiInfo } from "./task-prompt.js";

/** `resolveReviewCi`'s verdict for a PR that conflicts with its base (#3339). */
type ReviewConflict = { conflict: { baseRef: string } };

/**
 * Shared primitive behind both `resolveReviewCi` below (which layers a
 * wait-then-give-up deadline on top, for gating a review-agent spawn) and
 * the auto-approve gate's own CI check (`processAutoApprovals`, which never
 * gives up — see that function's own doc comment on why). Reads the task's
 * PR and its Actions runs for the current head commit; returns `null` for
 * every "nothing to check yet" case (no PR, no resolvable repo/token) with
 * no logging, since that's an ordinary, expected state for plenty of tasks,
 * not a failure. Can still throw on a real lookup failure (a thrown
 * `getPullRequestByNumber` call) — callers decide their own retry/deadline
 * posture around that. The Actions-runs lookup itself never throws: a failed
 * one comes back as `runsAnswered: false` with `status: null`, which reads the
 * same as "no Actions runs" unless the caller checks the flag.
 */
export async function fetchCurrentCiStatus(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<{
  headSha: string;
  status: ReturnType<typeof computeCiStatus>;
  runs: ReviewCiInfo["runs"];
  // #755 — the PR's own repo/base branch, for the red-CI-return gate.
  // Returned here (rather than re-resolved by that gate) since this function already has both in scope from the
  // `getPullRequestByNumber` call below — one fewer redundant GitHub call.
  repoRef: GitHubRepoRef;
  baseRef: string;
  mergeable: boolean | null;
  mergeableState: string;
  // Set by the red-CI return once it has read this head's check runs, so the
  // approval gate does not read the same list again this tick.
  checkRuns?: PrCheckRuns;
  // False when the Actions-runs lookup itself failed (a non-2xx or a network
  // error): `status` is then `null`, which reads the same as "no Actions runs".
  // Only the red-CI gate's `unstable` arm needs to tell the two apart.
  runsAnswered: boolean;
  // #2103 — the PR's own lifecycle state, already in the payload: a closed or
  // merged PR is the end of a reviewing task, not something to keep polling.
  prState: "open" | "closed";
  merged: boolean;
  mergedAt: string | null;
} | null> {
  if (task.prNumber === null) return null;
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return null;
  // "read" scope (#489's least-privilege split) — this only ever reads the
  // PR and its Actions runs, never writes.
  const token = await resolveGitHubToken(app, repoRef, "read");
  if (!token) return null;
  const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
  const { ok: runsAnswered, runs } = await fetchRunsForHeadChecked(
    token,
    repoRef.owner,
    repoRef.repo,
    pr.headSha,
  );
  const status = computeCiStatus(runs);
  const runSummaries = runs.map((r) => ({
    name: r.name,
    conclusion: r.conclusion,
    htmlUrl: r.htmlUrl,
  }));
  return {
    headSha: pr.headSha,
    status,
    runs: runSummaries,
    repoRef,
    baseRef: pr.baseRef,
    mergeable: pr.mergeable,
    mergeableState: pr.mergeableState,
    runsAnswered,
    prState: pr.state,
    merged: pr.merged,
    mergedAt: pr.mergedAt,
  };
}

/**
 * Resolves the CI signal for a task's PR head commit, or reports that the
 * caller should wait and re-check next tick. Never throws — a resolution
 * failure (no repo, no token, the PR/runs lookup itself throwing) waits up
 * to the same deadline as `in_progress`/`null` below, then degrades to
 * `undefined` (spawn with no CI context at all, the pre-#738-followup
 * behavior) past it, rather than blocking the spawn forever. The reviewer
 * must never be the thing a task gets stuck on.
 *
 * `undefined` also covers the case with nothing to check in the first
 * place: an issue-only task, or one whose draft PR hasn't opened yet.
 *
 * `null` (Hermes review, #742) waits too, same as `"in_progress"` — not
 * "proceed." `openDraftPRForTask` and this pass's own call both run inside
 * the SAME reconcile tick as the `→ reviewing` transition (`maybeOpenDraftPR`
 * above, then `processPendingReviewSpawns` at the very end of
 * `reconcileTasks`), so the very first lookup here almost always lands
 * within a second or two of the push that created the head commit —
 * GitHub's Actions runs for a just-pushed commit routinely aren't registered
 * yet, so the runs lookup answers `[]` and `computeCiStatus` returns
 * `null` indistinguishably from "this repo genuinely has no CI" (a lookup that
 * did not answer at all also gives `null`, but carries `runsAnswered: false`,
 * which only changes the wording of the note below). Treating
 * `null` as "proceed" on that very first check reproduces the #213782
 * incident this whole change exists to fix: the reviewer spawns before a
 * real check has even registered, let alone failed. Waiting on `null` the
 * same as `in_progress` costs nothing for a no-CI repo — it just spawns at
 * the deadline instead of instantly — and is what actually closes the gap
 * for the common case of a CI-having repo whose runs simply haven't shown
 * up yet.
 *
 * `reviewDuringCi` (`taskMaster.reviewDuringCi`, on by default) drops that
 * wait: an `in_progress` or `null` head is reported at once, with a note, so
 * the review runs beside CI. The CI verdict still gates the merge (the
 * auto-approve gate and the red-CI return). The conflict hold, the
 * mergeability wait and the retry of a thrown lookup are unaffected.
 */
export async function resolveReviewCi(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  waitMinutes: number,
  now: number,
  reviewDuringCi: boolean,
): Promise<"wait" | ReviewConflict | ReviewCiInfo | undefined> {
  if (task.prNumber === null) return undefined;
  // A push held for another task's merge starts the waits when it goes out.
  const enteredMs =
    task.reviewingAt === null
      ? now
      : Math.max(task.reviewingAt.getTime(), task.aheadHoldEndedAt?.getTime() ?? 0);

  try {
    const current = await fetchCurrentCiStatus(app, task, project);
    if (!current) return undefined;
    const { headSha, baseRef, status, runs: runSummaries, runsAnswered } = current;

    // A PR that conflicts with its base never gets a `pull_request` workflow
    // run, so there is no CI to wait for and a review of its stale head is
    // wasted (#3339).
    if (current.mergeableState === "dirty") return { conflict: { baseRef: current.baseRef } };
    // GitHub is still computing mergeability (right after a push): wait one
    // more tick, bounded by the same deadline as the CI wait, then proceed as
    // before. Checked before the CI verdict so a terminal-CI PR waits too.
    if (
      (current.mergeable === null || current.mergeableState === "unknown") &&
      now - enteredMs < waitMinutes * 60_000
    ) {
      return "wait";
    }

    if (status !== "in_progress" && status !== null) {
      return { headSha, baseRef, status, runs: runSummaries };
    }

    if (reviewDuringCi) {
      const note =
        status !== null
          ? "CI was still running when the review started"
          : runsAnswered
            ? "no CI checks had started when the review started"
            : "CI status could not be read (the Actions lookup failed)";
      return { headSha, baseRef, status, runs: runSummaries, note };
    }

    // `waitMinutes === 0` disables waiting entirely — `now - reviewingAt`
    // is always `>= 0`, so this deadline is already "past" on the very
    // first check, same effect as never having entered this branch at all.
    // `reviewingAt` is set in the very same DB write that put this task in
    // "reviewing" (both `→ reviewing` transition sites), so it's never
    // actually null here — the `?? now` is defensive, not load-bearing.
    const pastDeadline = now - enteredMs >= waitMinutes * 60_000;
    if (!pastDeadline) return "wait";
    return {
      headSha,
      baseRef,
      status,
      runs: runSummaries,
      // `status: null` is "no runs" only when GitHub actually answered; a failed
      // lookup must not tell the reviewer there is no CI (`runsAnswered`).
      note:
        status === null
          ? runsAnswered
            ? `no CI checks found after the ${waitMinutes}-minute wait`
            : `CI status could not be read after the ${waitMinutes}-minute wait (the Actions lookup failed)`
          : `still running after the ${waitMinutes}-minute wait`,
    };
  } catch (err) {
    // Same reasoning as the `null`-status branch above (Hermes review, PR
    // #742, second pass) — a thrown lookup (a transient network blip, or
    // GitHub not yet consistent on the brand-new PR) in the exact
    // just-pushed window is indistinguishable from "will succeed on the
    // next tick," and spawning without CI on the very first failure would
    // reintroduce the same #213782 gap this whole change exists to close.
    // Wait up to the same deadline; past it (a persistently broken
    // repo/token, not a blip), fall through to "spawn without CI" exactly
    // as before — this lookup must never be the reason a task wedges in
    // "reviewing" forever.
    const pastDeadline = now - enteredMs >= waitMinutes * 60_000;
    if (!pastDeadline) {
      app.log.warn(
        { err, taskId: task.id, prNumber: task.prNumber },
        "task reconcile: CI lookup for review spawn failed — waiting to retry",
      );
      return "wait";
    }
    app.log.warn(
      { err, taskId: task.id, prNumber: task.prNumber },
      "task reconcile: CI lookup for review spawn still failing past the wait deadline — spawning without it",
    );
    return undefined;
  }
}

/** Drops a conflict note once the PR reads mergeable. */
export function clearConflictHold(app: FastifyInstance, task: typeof tasks.$inferSelect): void {
  if (!task.mergeError?.startsWith("Conflicts with")) return;
  app.db.update(tasks).set(CLEARED_MERGE_ERROR).where(eq(tasks.id, task.id)).run();
  task.mergeError = null;
}

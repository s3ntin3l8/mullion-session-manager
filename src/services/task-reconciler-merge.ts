// The merge-on-approve sweep, split out of task-reconciler.ts (#3686).
// `reconcileTasks` (task-reconciler.ts) sequences it; the order is
// load-bearing.

import { recordTaskPush } from "./task-push-record.js";
import { endEmptiedTask, recordReviewedRebase } from "./task-merge-emptied.js";
import { runTaskStep, runTaskWork } from "./task-slow-work.js";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { resolveTaskMasterConfig } from "./task-config.js";
// #2416 — the PR's check runs, and whether GitHub answered the lookup. The
// unstable path needs to tell "no checks" from "couldn't ask"; see the
// module's header.
import { readPrCheckRuns } from "./pr-check-runs.js";
import { holdsForReviewPost } from "./task-review-post.js";
import { cleanupTaskWorktree, cleanupTaskSessions } from "./task-approve.js";
import {
  endMergeCall,
  isMergeCallInFlight,
  markTaskMerged,
  notifyTaskMerged,
  readPendingMerge,
  startMergeCall,
} from "./task-merged.js";
import { CLEARED_MERGE_ERROR, mergeRecordedSet, recordMergeError } from "./task-merge-human.js";
import { mergeRetryBackoff } from "./task-merge-backoff.js";
import { holdBlockedPullRequest } from "./task-merge-blocked.js";
import { holdCancelledMergeChecks } from "./task-merge-cancelled.js";
import { holdForStaleBase, type RefreshOutcome } from "./task-merge-stale-base.js";
import {
  attemptAutoRebase,
  REBASE_ATTEMPT_STALE_MS,
  settleRapidRebaseExit,
} from "./task-auto-rebase.js";
import { pushHostBranch, rebaseRemoteHostBranch, resolveRepoRef } from "./host-git.js";
import { parseHostCwds, projectCwdOnHost } from "./placement.js";
import { resolveTaskWorkerHost, isTaskHostHeld, onTaskHost } from "./session-live-info.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { resolveGitHubToken, type GitHubCredentialSource } from "./github-integration.js";
import {
  getPullRequestByNumber,
  mergePullRequest,
  deleteRemoteBranch,
  updatePullRequestBranch,
} from "./github-write.js";
import { allReviewCommentsRead } from "./task-review-comments-gate.js";
import { isRedCheckConclusion, GitHubApiError } from "./github.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { flagClosedUnmergedDoneTask } from "./task-pr-closed.js";
import { classifyMergeReadiness } from "./merge-readiness.js";
import { unstableHeldReason } from "./task-merge-override.js";
import { onlyRunningChecks, waitingChecksMessage } from "./task-merge-checks.js";
import { holdForStuckCoverageStatus } from "./task-coverage-reupload.js";
import { attemptSelfHealPrTitle } from "./task-pr-title-heal.js";
import { reopenForPostApproveRedCheck } from "./task-post-approve-ci-fix.js";
import { endReviewingFromPr } from "./task-reconciler-pr-state.js";

// Merge-on-approve sweep — approving a task on a project with
// projects.mergeOnApprove sets tasks.mergeRequestedAt (routes/tasks.ts's
// approve handler); this sweep is what actually lands the merge. It can't
// happen synchronously inside approve: main's branch protection here is
// `strict: true` (branch must be up to date) plus required checks, and a
// branch that was JUST pushed almost never satisfies either yet. GitHub's
// own native auto-merge doesn't help either — it does not update a behind
// branch under `strict`, and this repo's `allow_auto_merge` is `false`
// regardless — so this sweep does the "record intent, land it once GitHub
// allows" work by hand: read the PR's mergeableState every tick (subject to
// backoff) and act on it.
//
// Per-task attempt state is process-local (module state, not a DB column),
// same posture and same reasoning as draftPrRetryBackoff above — the merge
// *intent* is durable (tasks.mergeRequestedAt), the retry *rate limiter*
// doesn't need to be. The ledger itself lives in `task-merge-backoff.ts`,
// because the `blocked` arm's re-assert path reads and writes it too.
const MAX_MERGE_RETRIES_PER_SWEEP = 20;

function clearMergeState(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  // True when markTaskMerged just won the merge write: its branch cleanup
  // already owns the worktree removal, and a second concurrent
  // removeWorktreeIfClean would make that chain lose and keep the branch.
  // Deliberately the winning side only: when the CAS was lost to an earlier
  // writer, that writer may have been the in_progress arm of
  // finishTaskForMergedPr, which never cleans the worktree, so this call is
  // then the only thing that removes it (the #758 rebased task).
  worktreeHandled = false,
): void {
  app.db
    .update(tasks)
    .set({ mergeRequestedAt: null, rebaseStartedAt: null, ...CLEARED_MERGE_ERROR })
    .where(eq(tasks.id, task.id))
    .run();
  // Hermes review, PR #763 — without this, a resolved task's backoff entry
  // lingers in the merge ledger until MAX_MERGE_RETRY_ENTRIES forces an
  // oldest-insertion eviction, which can evict an ACTIVELY retrying task's
  // entry instead of a resolved one, silently resetting its backoff/attempt
  // count. Deleting here (unlike draftPrRetryBackoff's own "never gets read
  // again" reasoning, which relies on the row dropping out of that sweep's
  // WHERE clause) closes that gap directly.
  mergeRetryBackoff.clear(task.id);
  // #758, fresh-review fix — a task that went through attemptAutoRebase has
  // a REAL worktree/session again (worktreePath/sessionId overwritten from
  // their post-approve null), which nothing else ever cleans up once the
  // conflict resolves and this merges: the task never leaves `done`, so
  // approveTask's own cleanupTaskWorktree/cleanupTaskSessions calls (which
  // only ever fire on a "-> done" transition) never fire again for it. Safe
  // to call unconditionally on the (far more common) task that never
  // auto-rebased too — NOT because worktreePath/sessionId are null there
  // (approveTask never nulls either column; they're stale pointers to
  // already-removed/killed resources), but because both calls are
  // independently idempotent on stale-but-non-null values:
  // removeWorktreeIfClean returns "not-a-repo" on an already-gone
  // directory, and killSession is a safe no-op on an already-"killed"
  // session.
  if (!worktreeHandled) cleanupTaskWorktree(app, task, project);
  cleanupTaskSessions(app, task);
}

// The frontend keys off this prefix (frontend/src/unified-board/awaitingMerge.ts)
// to render the neutral "could not be confirmed" state instead of a failure.
export const MERGE_UNCONFIRMED_PREFIX = "Merge status unconfirmed";

// A transport failure (githubRequest's status-0 GitHubApiError — timeout,
// connection reset) says nothing about whether GitHub applied the write.
function isAmbiguousTransportFailure(err: unknown): boolean {
  return err instanceof GitHubApiError && err.statusCode === 0;
}

/**
 * The bookkeeping for a `done` task whose PR was just really merged, shared by
 * attemptMerge's `clean` case and `finishTaskForMergedPr` so the two paths
 * cannot drift: archive it (#1015), arm autorelease (#744), clear merge state.
 *
 * Autorelease is armed HERE ONLY, never inside clearMergeState: that helper is
 * also reached from `already-done`, which covers a PR CLOSED without merging —
 * arming there would tag a release for code that never landed.
 */
function finishMergedDoneTask(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  mergedAt?: Date,
): void {
  const won = markTaskMerged(app, task, project, mergedAt);
  if (project.autoTagRelease) {
    app.db.update(tasks).set({ releaseRequestedAt: new Date() }).where(eq(tasks.id, task.id)).run();
  }
  clearMergeState(app, task, project, won);
}

/**
 * A PR was merged outside the task sweep (the GitHub sidebar's "Squash &
 * merge"): finish the linked task now instead of waiting for the
 * `pull_request` webhook or a sweep. No linked, un-merged task is a no-op,
 * which also makes a later webhook for the same merge find nothing to do.
 */
export async function finishTaskForMergedPr(
  app: FastifyInstance,
  project: typeof projects.$inferSelect,
  prNumber: number,
  mergedAt?: string | null,
): Promise<void> {
  const task = app.db
    .select()
    .from(tasks)
    .where(
      and(eq(tasks.projectId, project.id), eq(tasks.prNumber, prNumber), isNull(tasks.mergedAt)),
    )
    .get();
  if (!task) return;
  if (task.status === "done") {
    finishMergedDoneTask(app, task, project, mergedAt ? new Date(mergedAt) : undefined);
  } else if (task.status === "reviewing") {
    await endReviewingFromPr(app, task, project, {
      prState: "closed",
      merged: true,
      mergedAt: mergedAt ?? null,
    });
  } else {
    // A claimed/in_progress task can hold a live worktree (a follow-up
    // round), so only record the merge here. Its own end-of-task path removes
    // the worktree, but NOT the branch: mergedAt is already set, so
    // markTaskMerged's CAS will lose later. That branch lingers until
    // "Prune merged branches" / Clear done.
    const { changes } = app.db
      .update(tasks)
      .set(mergeRecordedSet(mergedAt ? new Date(mergedAt) : new Date()))
      .where(and(eq(tasks.id, task.id), isNull(tasks.mergedAt)))
      .run();
    if (changes > 0) notifyTaskMerged(app, task.id);
  }
}

/** After this sweep's own merge call succeeded, so unconditionally a real merge
 * (unlike "already-done"): delete the branch and finish the task. */
async function finishOwnMerge(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  repoRef: GitHubRepoRef,
  token: string,
  headRef: string,
): Promise<void> {
  // Best-effort: a failure here must not undo the merge that just succeeded,
  // nor re-arm the sweep to retry a merge that's already done.
  // delete_branch_on_merge is false on this repo, so without this the branch is
  // left behind forever.
  try {
    await deleteRemoteBranch(token, repoRef.owner, repoRef.repo, headRef);
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, branch: headRef },
      "task reconcile: merged the PR but failed to delete its remote branch",
    );
  }
  finishMergedDoneTask(app, task, project);
}

async function rebaseBehindPullRequest(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  token: string,
  pr: { headRef: string; baseRef: string; headSha: string },
  // The note a successful push leaves, in place of the "behind" one.
  pushedNote?: string,
): Promise<RefreshOutcome> {
  // "ended": this visit is over for the task, and nothing more is written.
  if (!readPendingMerge(app, task.id)) return "ended";
  if (
    task.rebaseStartedAt !== null &&
    Date.now() - task.rebaseStartedAt.getTime() < REBASE_ATTEMPT_STALE_MS
  ) {
    recordMergeError(
      app,
      task.id,
      `Branch was behind ${pr.baseRef} — an auto-rebase attempt is in progress`,
      undefined,
      null,
      true,
    );
    return "waiting";
  }
  if (task.featureMode) {
    // #4621 — a rebase would flatten the merged parts, so the base is merged in.
    const repoRef = await resolveRepoRef(app, project);
    if (!repoRef) return "failed";
    if (!readPendingMerge(app, task.id)) return "ended";
    const { owner, repo } = repoRef;
    await updatePullRequestBranch(token, owner, repo, task.prNumber!, pr.headSha);
    const note = pushedNote ?? `Branch was behind ${pr.baseRef} — merged it in, waiting for checks`;
    recordMergeError(app, task.id, note, undefined, null, true);
    return "refreshed";
  }
  const workerHostId = resolveTaskWorkerHost(app, task);
  const workerCwd = projectCwdOnHost(project, workerHostId, parseHostCwds(project.hostCwds));
  if (workerCwd === null) {
    recordMergeError(
      app,
      task.id,
      `Branch was behind ${pr.baseRef} — the worker's host has no path for this project, so the rebase cannot run there`,
    );
    return "failed";
  }
  const rebasedRes = await rebaseRemoteHostBranch(
    app,
    workerHostId,
    workerCwd,
    pr.headRef,
    pr.baseRef,
  );
  // The rebase can take minutes, and everything below writes.
  if (!readPendingMerge(app, task.id)) return "ended";
  if (!rebasedRes.ok) {
    recordMergeError(
      app,
      task.id,
      `Branch was behind ${pr.baseRef} — could not rebase it (${rebasedRes.detail})`,
    );
    return "failed";
  }
  const rebased = rebasedRes.value;
  if (!rebased.ok) {
    if (rebased.reason === "conflicts") {
      const outcome = await attemptAutoRebase(app, task, project, pr.baseRef, {
        conflicts: rebased.conflicts?.length
          ? { paths: rebased.conflicts, generated: rebased.generated }
          : undefined,
      });
      if (outcome === "spawned") return "refreshed";
      // `declined`/`blocked` left a conflict for a human: hold, do not count it
      // toward the merge-anyway escape.
      return outcome === "waiting" ? "waiting" : "held";
    }
    recordMergeError(
      app,
      task.id,
      `Branch was behind ${pr.baseRef} — could not rebase it (${rebased.reason})`,
    );
    return "failed";
  }
  if (rebased.reason === "already-up-to-date") {
    recordMergeError(
      app,
      task.id,
      `Branch was behind ${pr.baseRef} — already up to date on origin, retrying`,
    );
    return "failed";
  }
  if (!rebased.headSha || !rebased.remoteHeadSha) {
    recordMergeError(
      app,
      task.id,
      `Branch was behind ${pr.baseRef} — rebase did not return commit SHAs to push`,
    );
    return "failed";
  }
  // #4660 — nothing to push: the base already holds the branch's change.
  if (rebased.empty) {
    const ended = await endEmptiedTask(app, task, project, token, {
      baseRef: pr.baseRef,
      fromSha: rebased.remoteHeadSha,
      empty: rebased.empty,
    });
    // Nothing to push either way; a task still to be ended is met again next tick.
    if (!ended) return "waiting";
    clearMergeState(app, task, project);
    return "ended";
  }
  const pushed = await pushHostBranch(app, workerHostId, workerCwd, pr.headRef, token, {
    expectedRemoteSha: rebased.remoteHeadSha,
    sourceSha: rebased.headSha,
  });
  if (!pushed.ok) {
    recordMergeError(
      app,
      task.id,
      `Branch was behind ${pr.baseRef} — rebased, but pushing failed (${pushed.detail})`,
    );
  } else if (!pushed.value.ok) {
    recordMergeError(
      app,
      task.id,
      `Branch was behind ${pr.baseRef} — rebased, but pushing failed (${pushed.value.detail ?? "unknown error"})`,
    );
  } else {
    recordTaskPush(app, task.id, rebased.headSha);
    if (rebased.linear) {
      recordReviewedRebase(app, task, rebased.remoteHeadSha, rebased.headSha);
    }
    recordMergeError(
      app,
      task.id,
      pushedNote ?? `Branch was behind ${pr.baseRef} — rebased and pushed, waiting for checks`,
      undefined,
      null,
      true,
    );
    return "refreshed";
  }
  return "failed";
}

async function attemptMerge(
  app: FastifyInstance,
  swept: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<void> {
  // The sweep selected its rows before visiting any of them.
  const task = readPendingMerge(app, swept.id);
  if (!task) return;
  if (task.prNumber === null) return; // WHERE below already guarantees this; narrows the type.

  // Resolve repoRef/token from `project` alone, never from
  // `task.worktreePath` — cleanupTaskWorktree already ran at approve
  // (routes/tasks.ts), so the worktree is gone by the time this sweep fires.
  // Same posture as closeDraftPRForTask (task-promote.ts): a pure GitHub API
  // write with no filesystem/git dependency on the task's host at all.
  // Reaching for worktreePath here would fail every merge forever with an
  // unfixable no-repo/no-token — exactly the stranding shape this codebase
  // keeps getting bitten by (see REVIEW_FINDINGS_GRACE_MS's own history).
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return;
  let credentialSource: GitHubCredentialSource = "pat";
  const token = await resolveGitHubToken(app, repoRef, "write", (source) => {
    credentialSource = source;
  });
  if (!token) return;

  try {
    const prNumber = task.prNumber;
    const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, prNumber);
    if (!readPendingMerge(app, task.id)) return;
    const readiness = classifyMergeReadiness(pr, task.mergeOverrideHeadSha);

    // A finished auto-rebase attempt is judged while the PR reads settled and
    // not conflicting: on a later tick main may already have outrun it, and a
    // `dirty` tick reads the post-outrun state (see settleRapidRebaseExit).
    if (
      project.autoApprove &&
      task.rebaseSpawnHeadSha !== null &&
      readiness !== "dirty" &&
      readiness !== "already-done"
    ) {
      await settleRapidRebaseExit(app, task, project);
    }

    // Asked right before each merge this sweep makes by itself.
    const staleBase = () =>
      holdForStaleBase(
        app,
        task,
        { repoRef, token, prNumber, headSha: pr.headSha, baseRef: pr.baseRef },
        (note) => rebaseBehindPullRequest(app, task, project, token, pr, note),
      );

    switch (readiness) {
      case "already-done": {
        // Merged or closed out of band (a human merged it directly on
        // GitHub, or closed it) — idempotent no-op, not an error.
        // #1015 (archive) — same `pr.merged` check the autorelease-arm
        // comment below already relies on: "already-done" collapses merged
        // and closed-without-merging into one verdict, and only the former
        // should archive.
        const won = pr.merged && markTaskMerged(app, task, project);
        clearMergeState(app, task, project, won);
        // Closed WITHOUT merging: nothing landed, so flag it for a human
        // (after clearMergeState, which clears the merge error it sets).
        if (!pr.merged) await flagClosedUnmergedDoneTask(app, task, project, pr);
        return;
      }
      case "clean": {
        // "Merge anyway" answers a check hold, not unread comments, so it
        // does not skip this.
        if (!(await allReviewCommentsRead(app, task, project))) return;
        if (await staleBase()) return;
        if (!startMergeCall(app, task)) return;
        await mergePullRequest(token, repoRef.owner, repoRef.repo, task.prNumber, {
          sha: pr.headSha,
          commitTitle: pr.title,
        });
        await finishOwnMerge(app, task, project, repoRef, token, pr.headRef);
        return;
      }
      case "behind": {
        // Rebase onto remote head then base and push with force-with-lease,
        // never GitHub's PUT update-branch (which creates a two-parent merge
        // commit on a task branch, #4092/#4113). Wait for the NEXT tick
        // rather than merging in the same pass — checks must re-run against
        // the new head first.
        await rebaseBehindPullRequest(app, task, project, token, pr);
        return;
      }
      case "unstable": {
        // A NON-required check is failing or still running — e.g. this
        // repo's own test-e2e/codecov/patch, deliberately not required (see
        // CLAUDE.md). Merging on "unstable" would silently skip whatever
        // that check was verifying; a human clicking Squash-and-merge at
        // least sees the red X. Back off and retry: a pending non-required
        // check resolves into "clean" on its own, and a genuinely failing
        // one stays "unstable" forever, which is the correct outcome —
        // "Merge now" is the escape hatch for deciding to override it.
        // Counter-risk, stated deliberately: a non-required check that never
        // reports at all leaves this PR never auto-merging.
        //
        // #1035 — a red non-required TITLE-LINT check is a special case of
        // "never auto-merging" that has a clean fix: derive the title and
        // PATCH it. Same `attemptSelfHealPrTitle` the red-required path
        // uses, so the matching logic lives in one place. Adding a
        // `fetchCheckRunsForHead` call to the unstable path: cheap relative
        // to the existing unstable backoff loop, and far cheaper than asking
        // a human to manually edit the title or click "Merge now." Self-heal
        // success: skip the mergeError record entirely (next tick re-reads
        // mergeable_state and may now be "clean"). Failure: fall through to
        // the original backoff behavior so a non-title-lint unstable state
        // is unchanged.
        // #2416 — "no checks" and "couldn't ask" are different answers. The
        // lookup says which one it is, so a red TITLE-LINT check is not
        // silently never healed, and the operator is told why the PR is held.
        // The PR is held either way: an unreadable check list never becomes a
        // merge (the merge gate reads GitHub's own mergeable_state).
        const checkRuns = await readPrCheckRuns(
          app,
          task,
          token,
          repoRef,
          pr.headSha,
          "unstable-merge",
        );
        const unstableCheckRuns = checkRuns.ok ? checkRuns.runs : [];
        if (
          unstableCheckRuns.length > 0 &&
          (await attemptSelfHealPrTitle(app, task, repoRef, token, pr.title, unstableCheckRuns))
        ) {
          return;
        }
        if (
          await holdCancelledMergeChecks(app, task, {
            repoRef,
            headSha: pr.headSha,
            runs: unstableCheckRuns,
            answered: checkRuns.ok,
          })
        ) {
          return;
        }
        // Name the red checks when there are any: "failing or still running"
        // sends a human hunting, while "codecov/patch: 66.66% of diff hit
        // (target 75.00%)" says what to fix — or what "Merge now" overrides.
        const redUnstable = unstableCheckRuns.filter((c) => isRedCheckConclusion(c.conclusion));
        // A non-required check that only runs out of draft first ran at approve,
        // so no worker has seen it: back to review, where the red-CI return owns it.
        const reopened = await reopenForPostApproveRedCheck(app, task, project, {
          headSha: pr.headSha,
          redChecks: redUnstable,
        });
        if (reopened === "reopened") return;
        const heldReason =
          redUnstable.length > 0
            ? unstableHeldReason(redUnstable)
            : (waitingChecksMessage(unstableCheckRuns) ?? unstableHeldReason([]));
        // #2904 — a non-Actions status (codecov's `codecov/patch`) that stays
        // `pending` on a green head holds the PR forever, and the red-check
        // path cannot see it (it is pending, not red, and has no workflow run
        // behind it). This is where the coverage re-upload happens: the
        // provider reprocesses the commit when the upload job runs again, and
        // the status settles.
        const coverage = await holdForStuckCoverageStatus(app, task, {
          repoRef,
          headSha: pr.headSha,
          checkRuns: unstableCheckRuns,
          // A red non-required check needs a fix, not a coverage re-upload.
          skip: redUnstable.length > 0,
          fallbackMessage: checkRuns.ok
            ? heldReason
            : `${heldReason} The check list could not be read, so the title-lint self-heal did not run — use "Merge now" to override, or wait for the lookup to answer.`,
          // This arm holds the PR because a NON-REQUIRED check is pending —
          // that is what `unstable` means, so the status can be named.
          statusNoun: "the non-required check",
        });
        // A stalled status replaces the message; an unread list is empty.
        const waiting = coverage.message === heldReason && onlyRunningChecks(unstableCheckRuns);
        recordMergeError(app, task.id, coverage.message, coverage.reason, null, waiting);
        return;
      }
      case "dirty": {
        // A real merge conflict with main. Never resolves on its own —
        // attemptAutoRebase spawns a worker to resolve it (bounded,
        // opt-in via project.autoApprove); falls back to today's plain
        // backoff-and-record-error behavior when that's off, exhausted, or
        // not applicable.
        if (readPendingMerge(app, task.id)) {
          await attemptAutoRebase(app, task, project, pr.baseRef);
        }
        return;
      }
      case "blocked": {
        // #737 — `mergeable_state: "blocked"` collapses several distinct
        // reasons GitHub won't merge into one state: a required CHECK red
        // or pending, or a required APPROVING REVIEW missing/dismissed.
        // The arm's own logic — which cause is holding the PR, the
        // re-assert of a dismissed approval, and (#2971) the coverage
        // re-upload for a stuck non-Actions status — lives in
        // `task-merge-blocked.ts`, split out of this file because it is
        // at its file-size ceiling.
        const outcome = await holdBlockedPullRequest(app, task, project, {
          repoRef,
          token,
          prNumber: task.prNumber,
          headSha: pr.headSha,
          baseRef: pr.baseRef,
          title: pr.title,
          mergeableState: pr.mergeableState,
          mergeable: pr.mergeable,
          credentialSource,
          staleBase,
        });
        if (outcome === "merged") {
          await finishOwnMerge(app, task, project, repoRef, token, pr.headRef);
        }
        return;
      }
      case "computing": {
        // "unknown" (pr.mergeable === null — GitHub is still computing
        // mergeability after a push) or any future state GitHub adds. Wait
        // and retry, no error recorded.
        return;
      }
    }
    // Never give up on any of the above, no matter how long: a conflict
    // becomes resolvable the moment someone rebases, checks can go green on
    // a rerun — a give-up cap would recreate exactly the "stranded forever"
    // failure mode DRAFT_PR_RETRY_MAX_TTL_MS's own comment above exists to
    // prevent. Indefinite retry at a ceiling-bounded interval is this
    // sweep's whole posture.
  } catch (err) {
    // A failure that was not a merge call's, on a task sent back meanwhile.
    if (!isMergeCallInFlight(task.id) && !readPendingMerge(app, task.id)) return;
    // A failed PR read must still judge a rebase whose push was recorded as
    // clean: that refund does not depend on GitHub. A throw here must not
    // hide the merge error below.
    try {
      await settleRapidRebaseExit(app, task, project);
    } catch (settleErr) {
      app.log.warn(
        { err: settleErr, taskId: task.id },
        "task reconcile: could not judge the rebase attempt after a failed merge read",
      );
    }
    // Covers a merge/update-branch call itself failing — including a 405
    // ("not mergeable") or 409 (head-SHA moved) racing this same read, both
    // ordinary expected outcomes here, not alarms; err.message already
    // carries the HTTP status (see githubRequest's own error formatting).
    const detail = err instanceof Error ? err.message : String(err);
    if (isAmbiguousTransportFailure(err)) {
      await settleAmbiguousMerge(app, task, project, repoRef, token, detail);
      return;
    }
    recordMergeError(app, task.id, `Merge attempt failed: ${detail}`);
  } finally {
    // Held until the outcome above is recorded.
    endMergeCall(task.id);
  }
}

/**
 * A merge/update call died on the transport (timeout) — GitHub may well have
 * applied it. Ask GitHub for the PR's real state before saying anything: merged
 * -> finish the task as if the merge call had returned; closed -> same cleanup
 * as `already-done`; still open -> the write really didn't land, report it as
 * a failure. If the read fails too, report an unconfirmed outcome (not a
 * failure) and let the sweep's own backoff reconcile it.
 */
async function settleAmbiguousMerge(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  repoRef: GitHubRepoRef,
  token: string,
  detail: string,
): Promise<void> {
  if (task.prNumber === null) return;
  let pr: Awaited<ReturnType<typeof getPullRequestByNumber>>;
  try {
    pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
  } catch (readErr) {
    app.log.warn(
      { err: readErr, taskId: task.id, prNumber: task.prNumber },
      "task reconcile: merge request outcome unconfirmed and the PR state read failed too",
    );
    recordMergeError(
      app,
      task.id,
      `${MERGE_UNCONFIRMED_PREFIX} — GitHub did not respond (${detail}); checking again shortly`,
    );
    return;
  }
  if (classifyMergeReadiness(pr) === "already-done") {
    if (pr.merged) finishMergedDoneTask(app, task, project);
    else clearMergeState(app, task, project);
    return;
  }
  recordMergeError(app, task.id, `Merge attempt failed: ${detail}`);
}

async function processMergeRequests(app: FastifyInstance): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  // Same gate as the transition itself — a merge is real GitHub state, not
  // a passive read.
  if (!resolvedTaskMaster.enabled) return;

  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(isNotNull(tasks.mergeRequestedAt), isNotNull(tasks.prNumber), eq(tasks.status, "done")),
    )
    .all();
  if (rows.length === 0) return;

  const now = Date.now();
  let attempted = 0;

  // Deliberately NOT grouped/concurrent by host the way retryStrandedDraftPRs
  // is above. That grouping exists because openDraftPRForTask does a real
  // git push with up to GIT_TIMEOUT_MS (120s). This sweep can also wait on a
  // slow host (a behind PR is rebased there, for minutes), which runTaskWork
  // below keeps from holding up the loop.
  for (const { task, project } of rows) {
    if (attempted >= MAX_MERGE_RETRIES_PER_SWEEP) return;
    await runTaskStep(app, task.id, "mergeRequests", async () => {
      // Same hold as processAutoApprovals: not while the approving review is unposted.
      if (holdsForReviewPost(task) || isTaskHostHeld(app, task)) return;
      if (!mergeRetryBackoff.shouldAttempt(task.id, now)) return;
      // #759 — see the draft-PR sweep's own comment.
      if (await isProjectGitHubPaused(app, project)) return;

      attempted++;
      // Hermes review, PR #827 (round 3): the ledger MUST preserve
      // `lastReassertedSha` here — this write ran unconditionally, without
      // preserving it, immediately before every `attemptMerge` call. That
      // silently wiped the re-assert memoization on the very next tick
      // regardless of what `attemptMerge` itself had just recorded, making the
      // round-2 fix a complete no-op: the exact "re-post an identical APPROVE
      // every tick forever" spin it was written to prevent. The ledger keeps
      // the site's own fields across a record unless the caller overrides
      // them, so this write carries the memoized SHA over untouched.
      mergeRetryBackoff.record(task.id, now);

      await runTaskWork(app, task.id, async () => {
        await onTaskHost(app, task, () => attemptMerge(app, task, project));
      });
    });
  }
}

export { finishMergedDoneTask, processMergeRequests };

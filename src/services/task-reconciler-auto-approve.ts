// The auto-approve sweep and its CI / PR-comment returns, split out of task-reconciler.ts (#3686).
// `reconcileTasks` (task-reconciler.ts) sequences it; the order is
// load-bearing.

import { isAheadHeld } from "./task-ahead-hold.js";
import { runTaskStep, runTaskWork } from "./task-slow-work.js";
import { neutraliseCiHoldCommentText } from "./task-decisions.js";
import { and, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, sessions, tasks } from "../db/schema.js";
import type { SessionInfo } from "./pty-manager.js";
import {
  resolveSessionHostId,
  resolveTaskWorkerHost,
  isTaskHostHeld,
  onTaskHost,
} from "./session-live-info.js";
import { clearDirtyWorktreeHold, noteAutoApproveWorktree } from "./task-dirty-worktree.js";
import { resolveBackend, resolveSessionsDirWithFallback } from "./session-backend.js";
import { defaultDeriveStatusInfo, deriveSessionStatus } from "./session-status.js";
import { isShellTailHandoff } from "./task-turn-signals.js";
import { getStoredSettings } from "./settings.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { createThrottledWarn } from "./throttled-warn.js";
import { readPrCheckRuns } from "./pr-check-runs.js";
import { fetchCurrentCiStatus } from "./task-review-gate.js";
import { canSpawnReviewer, deriveApprovalState } from "./task-approval-state.js";
import { isReviewProviderLimited } from "./review-provider-limit.js";
import { hasIngestedCurrentReview, hasReviewHandle } from "./task-review-handle.js";
import { notifyTaskNeedsAttention } from "./push-delivery.js";
import { commandSupportsSeed, resolveReviewer } from "./task-agent-resolve.js";
import { postReviewFindingsComment } from "./task-github-sync.js";
import { holdsForReviewPost } from "./task-review-post.js";
import { endIfRebaseEmptied } from "./task-review-end.js";
import { resolveTaskIssueContextSafe } from "./task-issue-context.js";
import {
  buildSuggestionsPrompt,
  buildCiFailurePrompt,
  buildPrReviewCommentsPrompt,
  taskCommitTitlePath,
  taskCiUnfixablePath,
  taskRereviewRequestPath,
  isApprovingVerdict,
  type PrReviewCommentInfo,
} from "./task-prompt.js";
import { resolveWorkerDelegation } from "./task-delegation.js";
import { hasCurrentApproval, rereviewRequestKey } from "./task-review-signals.js";
import { collectableNits, collectedNitsNote, recordCollectedNits } from "./task-collected-nits.js";
import { collectableKindOfComment } from "./task-review-kind.js";
import { approveTask } from "./task-approve.js";
import { CLEARED_MERGE_ERROR, recordMergeError } from "./task-merge-human.js";
import { mergeRetryBackoff } from "./task-merge-backoff.js";
import {
  MAX_REBASE_ATTEMPTS,
  rebaseExhaustedMessage,
  REBASE_ATTEMPT_STALE_MS,
  attemptAutoRebase,
  rebaseWorkerFinished,
  settleRapidRebaseExit,
} from "./task-auto-rebase.js";
import { hasUnpushedLateCommits } from "./task-late-commits.js";
import { isInterruptedRebaseUnjudged } from "./task-rebase-outage.js";
import { resolveRepoRef } from "./host-git.js";
import { deriveTaskBranchName } from "./git-worktree.js";
import { resolveGitHubToken, resolveMullionReviewLogins } from "./github-integration.js";
import { getPullRequestByNumber, fetchPullRequestReviewThreads } from "./github-write.js";
import { isTrustedPrAuthor, logIgnoredPrComments, resolveTrustedPrLogins } from "./task-trust.js";
import { isRedCheckConclusion, actionsRunIdFromCheckUrl, latestCheckRunsByName } from "./github.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import {
  holdCodeScanningAlerts,
  holdRedCiWithoutProgress,
  isCodeScanningCheck,
  releaseGreenRedCiPark,
  holdCancelledCi,
  splitCancelledWorkflows,
} from "./task-ci-return-hold.js";
import { attemptSelfHealPrTitle } from "./task-pr-title-heal.js";
import { ciAllowsAutoApprovalOrRecover, LOST_RUN_WORKFLOWS } from "./task-ci-approval-gate.js";
import { resolveMaxAutoReturnRounds } from "./task-auto-return-rounds.js";
import { holdForUnreadComments, readAllReviewComments } from "./task-review-comments-gate.js";
import {
  ciHoldReason,
  clearHoldOnNewHead,
  recordAutoApproveHold,
} from "./task-auto-approve-hold.js";
import { isReturnCurrent } from "./task-review-return-record.js";
import { logActualStep } from "./task-next-step-log.js";
import { pruneNextStepShadow, shadowNextStep } from "./task-next-step-shadow.js";
import { autoReturnTask } from "./task-reconciler-auto-return.js";
import { PERMANENT_FAILURE_ATTEMPTS, permanentFailureTaskIds } from "./task-reconciler-draft-pr.js";
import { endReviewingFromPr } from "./task-reconciler-pr-state.js";
import {
  MAX_AUTO_APPROVALS_PER_SWEEP,
  autoApproveRetryBackoff,
  recordAutoApprovePureWait,
  resetAutoApproveBackoff,
} from "./task-reconciler-shared.js";
import type { AutoApproveHoldReason } from "../shared/types.js";
import { isParkedWithoutCommit } from "./task-unchanged-round.js";

// Auto-approve sweep — a per-project projects.autoApprove setting has a
// "reviewing" task approve itself, no human click, once ALL of these hold:
//   1. Task Master is enabled.
//   2. The task's CURRENT review round has actually been ingested
//      (reviewFindingsIngestedSessionId === reviewSessionId — the latest
//      round's verdict, never a stale one from an earlier round).
//   3. That round's verdict (tasks.lastReviewVerdict, written alongside
//      ingestion in processReviewingTasks above) is "clean", and the review
//      finished (#3348). A Hermes run that hit its turn cap is parsed like a
//      completed one, so the verdict can read approving while areas were
//      `not-checked`. `lastReviewUnfinished` is set only for that run. A
//      session review that exits after writing findings is a supported
//      completion and is not this flag. The hold is the last check before
//      approveTask — after the dirty/rebase branch — so a conflicted PR is
//      still auto-rebased and only the merge is held.
//   4. CI on the PR head reads an explicit "success" AND the latest run of
//      every check name on the head satisfies GitHub's merge gate
//      (`ciAllowsAutoApproval`). The aggregate alone is not enough: it
//      EXCLUDES a cancelled workflow run, so a cancelled required check
//      leaves it green while GitHub's own merge gate still refuses the head
//      (#3591). A cancelled check is re-run, then parked as `ci-cancelled`
//      (`holdCancelledCi`, #3604) — nothing else would ever re-run it.
//   5. The task is still "reviewing" at the moment of the write — enforced
//      by approveTask's own CAS, not checked here; a human racing the
//      sweep simply wins.
// Anything else — no review agent configured (never ingests a verdict at
// all), "changes-requested", "inconclusive", an unfinished Hermes review,
// or CI still running/absent — can leave the task in "reviewing".
// A red check (#755) or an eligible failed workflow with no red check (#3805)
// can return the task to the worker or park it for a human. This runs before
// gates 2/3 so it also covers projects without a review agent and tasks with
// an "inconclusive" verdict. See `attemptReturnRedCiToWorker` for the conditions.
//
// Gate 4 deliberately has NO deadline, unlike resolveReviewCi's own
// wait-then-proceed-anyway posture for spawning the reviewer in the first
// place: a repo with no CI configured at all must never auto-approve,
// since the whole point of this gate is to BE a gate, not a formality that
// eventually rubber-stamps itself. "in_progress"/null status, no
// resolvable repo/token, or a thrown lookup are all simply "not yet" here
// — forever, until CI genuinely reports success. The `success` path is not
// taken on the aggregate alone either: the latest run of every check name
// must satisfy the merge gate (`success`, `skipped` or `neutral`), since the
// aggregate EXCLUDES a cancelled run and would read green while GitHub's
// merge gate refuses the head. The one exception is a
// failed CodeQL / Dependency Review workflow run that no check run backs (a
// run GitHub lost): `ciAllowsAutoApproval` (task-ci-approval-gate.ts) decides,
// and logs why whenever it holds.

/**
 * #755 — a red check (required or not) on a task's PR sends it back to the worker
 * for one automatic round, same mechanism as a "changes-requested" review
 * (`autoReturnTask`, `reason: "ci"`). Deliberately hoisted ABOVE
 * `attemptAutoApprove`'s gates 2/3 (the ingested-verdict and "clean"
 * checks) rather than folded into gate 4's CI check below: gate 2 never
 * passes for a project with no review agent configured at all (no verdict
 * is ever written), and gate 3 never passes for an "inconclusive" verdict —
 * so red-required-CI-plus-either-of-those would otherwise stall in
 * "reviewing" forever, exactly the failure class #755 exists to close.
 *
 * Check conclusions come from `fetchCheckRunsForHead`. A red non-required check (codecov/patch,
 * this repo's own `test-e2e`) now counts too: the merge sweep holds on an
 * `unstable` PR (attemptMerge's `case "unstable"`), so leaving it unfixed
 * strands the task, and a red check is work to fix whether or not branch
 * protection requires it. Branch protection is therefore not read here at
 * all — an unreadable required-checks list can no longer stall this gate.
 * #3805 — a failed workflow can have no red check run (e.g. validation
 * failed before GitHub created jobs). Return those failures too, except for
 * the known lost workflows that the approval gate handles and held workflows
 * awaiting approval to run.
 *
 * Shares `autoReturnTask`'s round counter/cap with every other trigger
 * (#756's model). When the cap is already spent, posts one PR comment
 * naming it (same `postReviewFindingsComment` mechanism the review-feedback
 * loop's own cap-reached path uses) and leaves the task in "reviewing" —
 * silence here would be the same "capped looks identical to never going to
 * auto-return" gap #756 already fixed for the review path. Deduped via
 * `ciCapCommentedRounds` (below) so a task stuck red+capped gets exactly
 * one comment per round, not a fresh one every sweep tick indefinitely —
 * unlike the review-feedback loop's own cap comment, which is naturally
 * single-shot (tied to a findings-ingestion CAS write), this function runs
 * unconditionally every tick a candidate row matches, with no equivalent
 * state transition to hang a "have I already said this" check on.
 *
 * Returns whether it actually returned the task (or posted the cap-reached
 * comment) — either way, `attemptAutoApprove` must not fall through to its
 * own approve gates for this tick.
 */
const MAX_CI_CAP_COMMENTED_ENTRIES = 500;
const ciCapCommentedRounds = new Map<number, number>();

// The `unstable` arm of the red-CI gate stands down when the Actions-runs
// lookup did not answer, so a repo whose `/actions/runs` never answers (a
// permanent 403/404, not a blip) could never open it with nothing in the log
// saying so. Warn once per task per hour: this runs every sweep tick.
const warnUnstableRunsUnreadable = createThrottledWarn(60 * 60_000);

/** Exported for tests only — the throttle state is module-scope. */
export function resetUnstableRunsUnreadableWarningsForTests(): void {
  warnUnstableRunsUnreadable.reset();
}

async function attemptReturnRedCiToWorker(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: NonNullable<Awaited<ReturnType<typeof fetchCurrentCiStatus>>>,
): Promise<boolean | "cancelled"> {
  // `current.status` folds Actions runs only, so a red check from another app
  // (codecov/patch, ...) never turns it to "failure" — GitHub's own `unstable`
  // merge state ("a non-required check is failing or still running") is the
  // cheap signal that something outside Actions is not green.
  // The `unstable` arm also waits for the Actions runs to finish: `unstable`
  // means "failing OR still running", and a worker's push while Actions is
  // mid-run would cancel and restart it. A failed runs lookup also reads as
  // `status: null` (same as "no Actions runs"), so it must not open the gate:
  // an API blip would reproduce the mid-run push this guard prevents.
  const unstableOnly =
    current.mergeableState === "unstable" &&
    current.runsAnswered &&
    current.status !== "in_progress";
  if (current.mergeableState === "unstable" && !current.runsAnswered) {
    warnUnstableRunsUnreadable(
      app,
      task.id,
      { taskId: task.id },
      "task reconcile: the PR is `unstable` but the Actions runs lookup did not answer, so the red-CI return stands down (it would risk pushing while Actions is mid-run); a failing non-Actions check will not return the worker until the lookup answers",
    );
  }
  // A green aggregate (or an answered `null`: no workflow runs) can sit beside
  // a red required check from another app, which reads `blocked` (`draft` on a
  // draft PR), never `unstable`, so the merge state cannot be the trigger here.
  // The check runs are read instead.
  const settledGreen =
    current.status === "success" || (current.status === null && current.runsAnswered);
  if (current.status !== "failure" && !unstableOnly && !settledGreen) return false;

  const token = await resolveGitHubToken(app, current.repoRef, "read");
  if (!token) return false;
  // Which checks branch protection requires no longer matters here: a red
  // check is work to fix whether or not it gates the merge, because the merge
  // sweep holds on an `unstable` PR anyway (attemptMerge's `case "unstable"`).

  // #2416 — `readPrCheckRuns` owns this lookup (and its throttled warning),
  // because "no red checks" and "couldn't ask" are different answers: the
  // old empty-list answer stood the red-CI return down silently, and an
  // unanswered lookup now says so. The stand-down itself is unchanged.
  const checkRuns = (current.checkRuns ??= await readPrCheckRuns(
    app,
    task,
    token,
    current.repoRef,
    current.headSha,
    "red-ci-return",
  ));
  if (!checkRuns.ok) return false;
  const allCheckRuns = checkRuns.runs;
  const latestRuns = latestCheckRunsByName(allCheckRuns);
  // Opened by the green aggregate alone, only the latest run of each name is
  // red: that is what GitHub's merge gate reads.
  const consideredRuns = current.status === "failure" || unstableOnly ? allCheckRuns : latestRuns;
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
    redChecks.length === 0 && current.status === "failure"
      ? current.runs.filter(
          (r) =>
            r.conclusion !== "action_required" &&
            isRedCheckConclusion(r.conclusion) &&
            !LOST_RUN_WORKFLOWS.includes(r.name),
        )
      : [];
  // A job no runner picked up is `cancelled` while its workflow run is
  // `failure` (#4290): nothing for the worker, the job just has to run again.
  const split = splitCancelledWorkflows(failedWorkflows, allCheckRuns, current.repoRef);
  const workflowOnly = split.others.length > 0;
  const alerts = latestRuns.filter(
    (c) => isRedCheckConclusion(c.conclusion) && isCodeScanningCheck(c),
  );
  if (failedWorkflows.length > 0 && !workflowOnly) {
    // As below: the alerts park takes only the tick that sets it.
    if (alerts.length > 0 && (await holdCodeScanningAlerts(app, task, project, current, alerts))) {
      return true;
    }
    // Every cancelled check on the head, so one re-run budget covers them all.
    const cancelled = new Set([
      ...split.cancelled,
      ...latestRuns.filter((c) => c.conclusion === "cancelled"),
    ]);
    await holdCancelledCi(app, task, project, current, [...cancelled]);
    // Not a claim on the tick: PR comments and the auto-rebase still run, and
    // a failed aggregate is never approved.
    return "cancelled";
  }
  if (redChecks.length === 0 && !workflowOnly) {
    // Nothing for the worker. A red code-scanning check goes to a human — ahead
    // of the seed guards, since no worker is needed for that. With another
    // failure beside it the worker is returned for that one first, and the
    // alerts park once they are all that is red.
    if (alerts.length === 0) return false;
    return holdCodeScanningAlerts(app, task, project, current, alerts);
  }
  if (task.worktreePath === null || task.agentCommand === null) return false;
  if (!commandSupportsSeed(task.agentCommand)) return false;
  const failures = workflowOnly ? split.others : redChecks;

  // #1035 — BEFORE the auto-return-cap check: if the only failing required
  // check is a title-lint one, self-heal the title instead of burning a
  // round on a fix the worker is forbidden by buildTaskMasterPreamble from
  // making. `attemptSelfHealPrTitle` is a no-op when no title-lint check
  // failed, so the existing #755 contract for non-title-lint failures is
  // unchanged. Short-circuit on success: caller (`attemptAutoApprove`) must
  // not fall through to its own approve gates for this tick.
  const pr = workflowOnly
    ? null
    : await getPullRequestByNumber(
        token,
        current.repoRef.owner,
        current.repoRef.repo,
        task.prNumber!,
      ).catch(() => null);
  if (
    pr !== null &&
    (await attemptSelfHealPrTitle(app, task, current.repoRef, token, pr.title, consideredRuns))
  ) {
    return true;
  }

  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  if (!resolvedTaskMaster.enabled) return false;

  // The worker was already returned for THIS head and the check is still red:
  // it pushed nothing, so another identical return cannot help.
  if (task.ciReturnHeadSha !== null && task.ciReturnHeadSha === current.headSha) {
    // The runs that OWN the red checks (from each check's own URL), not the latest
    // run per workflow name: a newer green run of the same name would hide an
    // older red one and the task would be parked without a rerun attempt.
    // With no red check, the failed workflow runs themselves are what to re-run
    // (`split.runIds` also covers a cancelled one beside them).
    const failedRunIds = workflowOnly
      ? [...new Set(split.runIds)]
      : [
          ...new Set(
            redChecks.flatMap((c) => {
              const id = actionsRunIdFromCheckUrl(c.url, current.repoRef);
              return id === undefined ? [] : [id];
            }),
          ),
        ];
    return holdRedCiWithoutProgress(
      app,
      task,
      project,
      {
        headSha: current.headSha,
        repoRef: current.repoRef,
        failedRunIds,
        mergeableState: current.mergeableState,
        workflowOnly,
      },
      // The alerts are named too: a park that outlives the other failure must
      // still say what is holding the head.
      [...failures, ...alerts],
    );
  }

  const maxRounds = resolveMaxAutoReturnRounds(project, resolvedTaskMaster.maxAutoReturnRounds);
  if (task.autoReturnRounds >= maxRounds) {
    if (ciCapCommentedRounds.get(task.id) === task.autoReturnRounds) return true;
    // Issue #1038 — unlike processReviewingTasks's cap notice, this trigger
    // has no other durable write to piggyback on, so it gets its own,
    // CAS'd write, set BEFORE the post for the same reason (a crash
    // between write and post must leave the banner correct, not stuck).
    // Checked BEFORE touching the dedup map or posting: a losing CAS means
    // the task moved on (approve/reject/give-up) since this trigger last
    // read it, and posting a "needs a human" comment — or marking the
    // in-memory dedup map as if one had been posted — for a task that's no
    // longer in "reviewing" would be wrong either way, not merely stale.
    const announced = app.db
      .update(tasks)
      .set({ autoReturnCapAnnouncedAt: new Date(), needsHumanReason: "cap" })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "reviewing")))
      .run();
    if (announced.changes === 0) return true;
    if (
      !ciCapCommentedRounds.has(task.id) &&
      ciCapCommentedRounds.size >= MAX_CI_CAP_COMMENTED_ENTRIES
    ) {
      const oldest = ciCapCommentedRounds.keys().next().value;
      if (oldest !== undefined) ciCapCommentedRounds.delete(oldest);
    }
    ciCapCommentedRounds.set(task.id, task.autoReturnRounds);
    // #737 — deliberately no `verdict` here: this is a notice about EXTERNAL
    // state (a CI check), not the review agent's own verdict on
    // the diff, so it stays a plain COMMENT regardless of a reviewer App
    // being configured.
    await postReviewFindingsComment(app, task, project, {
      body: `A ${workflowOnly ? "CI workflow" : "CI check"} is failing on this task's PR (${neutraliseCiHoldCommentText(failures.map((c) => c.name).join(", "))}), but it has already reached its automatic round cap (${maxRounds}) — it needs a human to take it from here.`,
    });
    return true;
  }

  const carryApproval = hasCurrentApproval(task);
  const prompt = async () => {
    // #778 — resolved against the OWNING host's own sessionsDir; see
    // spawnReviewAgentNow's own comment for the full rationale.
    // Issue #1724 — the worker these notes go back to runs on the host that
    // holds its worktree, so its sessions dir is resolved there.
    const workerHostId = resolveTaskWorkerHost(app, task);
    // Always resolved: the unfixable-declaration path below needs it on every
    // CI return, not only when a commit title or a carried approval does.
    const sessionsDir = await resolveSessionsDirWithFallback(
      app,
      resolveBackend(app, workerHostId),
      {
        taskId: task.id,
        hostId: workerHostId,
      },
    );
    const commitTitlePath = project.conventionalCommitTitles
      ? taskCommitTitlePath(sessionsDir, task.id)
      : undefined;
    // #939/#1016 — resolved once per spawn, fail-open — see
    // task-issue-context.ts's own doc comment.
    const issueContext = await resolveTaskIssueContextSafe(app, task, project);
    return buildCiFailurePrompt({
      task: {
        ...task,
        comments: issueContext?.comments,
        parent: issueContext?.parent,
        siblings: issueContext?.siblings,
      },
      branchName: task.branchName ?? deriveTaskBranchName(task),
      worktreePath: task.worktreePath!,
      budgetMinutes: resolvedTaskMaster.budgetMinutes,
      ci: { headSha: current.headSha, status: current.status, runs: current.runs },
      failingChecks: redChecks.map((c) => ({ name: c.name, detail: c.detail, url: c.url })),
      failingWorkflows: split.others,
      commitTitlePath,
      ciUnfixablePath: taskCiUnfixablePath(sessionsDir, task.id, current.headSha),
      agentCommand: task.agentCommand,
      delegation: resolveWorkerDelegation(app, task.agentCommand, task, "ci"),
      issueLabel: app.config.MULLION_TASK_LABEL,
      hasSetupRecipe: Boolean(project.setupRecipe?.trim()),
      rereviewRequestPath:
        carryApproval && task.lastReviewVerdictAt
          ? taskRereviewRequestPath(
              sessionsDir,
              task.id,
              rereviewRequestKey(task.lastReviewVerdictAt),
            )
          : undefined,
    });
  };
  // A fix for a red check moves the head but does not make the reviewed work
  // any less approved — the same way a human fixing CI by hand on the PR
  // would not re-open an approval. The round is still spent (the cap bounds
  // a CI loop); only the re-review is skipped. A worker whose fix grew into a
  // real change can ask for one the way a suggestions round can (the prompt
  // names the file).
  const returned = await autoReturnTask(app, task, project, {
    reason: "ci",
    seedPrompt: prompt,
    carryApproval,
  });
  // Remember which head this round was for, so the next tick can tell "the
  // worker pushed a fix" (a new head) from "it came back with nothing".
  if (returned.ok) {
    app.db
      .update(tasks)
      .set({ ciReturnHeadSha: current.headSha, ciRerunCount: 0 })
      .where(eq(tasks.id, task.id))
      .run();
  }
  return true;
}

// #757 — same dedup shape as ciCapCommentedRounds above, kept as a SEPARATE
// map: the two triggers post different comment text and can each hit the
// cap for a task independently (a task could have red CI capped in one
// round and, separately, new PR comments capped in a later round).
const MAX_PR_COMMENT_CAP_COMMENTED_ENTRIES = 500;
const prCommentCapCommentedRounds = new Map<number, number>();

/**
 * #757 — new GitHub PR review comments (unresolved threads, from trusted
 * authors, excluding Mullion's own review posts) send a "reviewing" task back to its worker
 * for one automatic round, same mechanism as a "changes-requested" review
 * (`autoReturnTask`, `reason: "pr-comment"`). Hoisted the same way
 * `attemptReturnRedCiToWorker` is — above `attemptAutoApprove`'s
 * ingested-verdict/"clean" gates — for the identical reason: a project with
 * no review agent configured never writes a verdict at all, and an
 * "inconclusive" verdict never reaches the changes-requested check, so PR
 * comments plus either of those would otherwise stall in "reviewing"
 * forever.
 *
 * `tasks.lastPrReviewCommentAt` is the whole reason this can't just check
 * "any unresolved thread exists": a GitHub review thread stays unresolved
 * until a human clicks Resolve, so without a cursor the SAME thread would
 * drive a fresh round on every reconcile tick forever. Only advanced once
 * `autoReturnTask` actually confirms the round started (`{ ok: true }`) —
 * never on a lost CAS race, so a losing attempt doesn't skip comments a
 * later, successful attempt still needs to see.
 *
 * Resolves its own `repoRef` rather than reusing `attemptAutoApprove`'s own
 * CI lookup — deliberately decoupled, so a CI-fetch failure (or a project
 * with no CI runs at all) doesn't also block PR-comment ingestion. Fresh
 * review, PR #784: the caller must actually let this run when the CI
 * lookup throws, not `return` before reaching it — REST and GraphQL are
 * metered against separate rate-limit buckets, so a REST-side failure is
 * exactly the case where this call would otherwise still succeed.
 */
async function attemptReturnPrCommentsToWorker(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<boolean> {
  if (task.prNumber === null) return false;
  if (task.worktreePath === null || task.agentCommand === null) return false;
  if (!commandSupportsSeed(task.agentCommand)) return false;

  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return false;
  // "write", not "read" — deliberately matching postReviewFindingsComment's
  // own scope (task-github-sync.ts), even though this call itself only
  // reads. Fresh review, PR #784: an App installed before the "read" scope
  // (actions/metadata) existed on it 422s a "read" mint specifically and
  // falls back to the PAT (see getInstallationToken's own doc comment,
  // github-app.ts) while a "write" mint for the SAME installation still
  // succeeds — so a "read" token here could authenticate as a genuinely
  // different identity (the PAT owner) than postReviewFindingsComment's
  // "write" token (the App). Matching scopes keeps the PRIMARY identity
  // consistent between the two calls; the reviewer App's own identity
  // (below) is resolved independently and doesn't depend on this.
  const token = await resolveGitHubToken(app, repoRef, "write");
  if (!token) return false;

  let result: Awaited<ReturnType<typeof fetchPullRequestReviewThreads>>;
  try {
    result = await fetchPullRequestReviewThreads(token, repoRef.owner, repoRef.repo, task.prNumber);
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task reconcile: PR review comment fetch failed — waiting to retry",
    );
    return false;
  }
  // No round and no cursor advance on a partial read: an unread older comment
  // would be skipped for good. The approve gate below holds the task too, so
  // an earlier hold (a parked conflict) keeps its place on the card here.
  if (result.truncated) {
    if (task.mergeError === null) holdForUnreadComments(app, task);
    return false;
  }

  const cursor = task.lastPrReviewCommentAt;
  // Unresolved + cursor-filtered only, author identity NOT yet checked —
  // deliberately ordered before resolveMullionReviewLogins below (round 2,
  // self-review): that call is a live, uncached GraphQL round trip (the
  // reviewer App's login never changes, but nothing here caches it), and
  // the ordinary case — nothing new since last tick — should never pay for
  // it. Only a task with an actual candidate comment reaches that call.
  const candidateComments = result.threads
    .filter((t) => !t.isResolved)
    .flatMap((t) => t.comments)
    .filter((c) => c.author !== null)
    .filter((c) => cursor === null || new Date(c.createdAt).getTime() > cursor.getTime());
  if (candidateComments.length === 0) return false;

  // Only trusted authors' text may reach a worker (task-trust.ts). Everything
  // below, the cursor included, sees trusted comments alone, so an ignored one
  // neither starts a round nor hides a trusted one. A PR it blocks from
  // merging is surfaced by the merge sweep ("blocked-threads").
  const trustedLogins = await resolveTrustedPrLogins(app);
  const trusted = candidateComments.filter((c) => isTrustedPrAuthor(c, trustedLogins));
  logIgnoredPrComments(
    app,
    task.id,
    candidateComments.filter((c) => !trusted.includes(c)),
  );
  if (trusted.length === 0) return false;

  // Fresh review: a gating review round (#737/#827) posts its findings from
  // the REVIEWER App, a distinct identity from the primary token above —
  // `result.viewerLogin` alone no longer covers "Mullion's own comments."
  // Without this, an unresolved thread from Mullion's own review gets
  // re-ingested here as if a human had posted it, on the very same tick a
  // clean follow-up verdict lands, burning an auto-return round on nothing.
  const mullionLogins = await resolveMullionReviewLogins(app, repoRef, result.viewerLogin);

  // Excludes Mullion's own review posts (primary identity or reviewer App —
  // see resolveMullionReviewLogins). `c.author` is non-null by construction
  // of `candidateComments` above (TypeScript can't see that through the
  // closure, hence the redundant-looking check).
  const newComments = trusted.filter((c) => c.author !== null && !mullionLogins.has(c.author));
  if (newComments.length === 0) return false;

  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  if (!resolvedTaskMaster.enabled) return false;

  const newestCommentAt = new Date(
    Math.max(...newComments.map((c) => new Date(c.createdAt).getTime())),
  );

  // Comments a reviewer posted INSIDE an approving review are suggestions, not
  // a request for changes: apply them once, spend no round, and let the
  // approval stand — but only on a task Task Master itself currently
  // approves (`hasCurrentApproval`, the rule an approved-with-suggestions
  // round needs too). Otherwise an external APPROVED review could resume a
  // changes-requested task past its cap, and the worker would be told nobody
  // reviews a round that the return gate does re-review. A reply under an
  // approval belongs to its own COMMENTED review, so it — and any batch
  // mixing the two — takes the ordinary path below.
  const approvedBatch =
    hasCurrentApproval(task) && newComments.every((c) => c.reviewState === "APPROVED");

  const maxRounds = resolveMaxAutoReturnRounds(project, resolvedTaskMaster.maxAutoReturnRounds);
  if (!approvedBatch && task.autoReturnRounds >= maxRounds) {
    if (prCommentCapCommentedRounds.get(task.id) === task.autoReturnRounds) return true;
    // Issue #1038 — same reasoning as the red-CI cap notice above: no other
    // durable write to piggyback on, so its own CAS'd write, set before the
    // post, and checked BEFORE touching the dedup map or posting — a
    // losing CAS means the task moved on since this trigger last read it,
    // and neither the comment nor the in-memory "already commented" mark
    // should apply to a task that's no longer in "reviewing".
    const announced = app.db
      .update(tasks)
      .set({ autoReturnCapAnnouncedAt: new Date(), needsHumanReason: "cap" })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "reviewing")))
      .run();
    if (announced.changes === 0) return true;
    if (
      !prCommentCapCommentedRounds.has(task.id) &&
      prCommentCapCommentedRounds.size >= MAX_PR_COMMENT_CAP_COMMENTED_ENTRIES
    ) {
      const oldest = prCommentCapCommentedRounds.keys().next().value;
      if (oldest !== undefined) prCommentCapCommentedRounds.delete(oldest);
    }
    prCommentCapCommentedRounds.set(task.id, task.autoReturnRounds);
    // #737 — same reasoning as the red-CI notice above: this reports an
    // external event (new PR review comments), not the review agent's own
    // verdict on the diff, so it stays COMMENT-only.
    await postReviewFindingsComment(app, task, project, {
      body: `New review comments came in on this pull request, but it has already reached its automatic round cap (${maxRounds}) — it needs a human to take it from here.`,
    });
    return true;
  }

  // All docs or nits: collect them and start no round. False lets the approval
  // go on to merge in this same pass.
  const nits = approvedBatch
    ? collectableNits(
        app,
        newComments.map((c) => ({
          file: c.path,
          line: c.line,
          kind: collectableKindOfComment(c.body),
          text: c.body,
        })),
      )
    : null;
  if (nits) {
    recordCollectedNits(app, task, nits);
    const note = collectedNitsNote(nits);
    app.db
      .update(tasks)
      .set({
        lastPrReviewCommentAt: newestCommentAt,
        reviewFindings: task.reviewFindings ? `${task.reviewFindings}\n\n${note}` : note,
      })
      .where(eq(tasks.id, task.id))
      .run();
    return false;
  }

  // Built only when the attempt goes ahead (#4488): it asks the worker's host.
  const promptContext = async () => {
    // #778 — resolved against the OWNING host's own sessionsDir; see
    // spawnReviewAgentNow's own comment for the full rationale.
    // Issue #1724 — the worker these notes go back to runs on the host that
    // holds its worktree, so its sessions dir is resolved there.
    const workerHostId = resolveTaskWorkerHost(app, task);
    const sessionsDir = await resolveSessionsDirWithFallback(
      app,
      resolveBackend(app, workerHostId),
      {
        taskId: task.id,
        hostId: workerHostId,
      },
    );
    const commitTitlePath = project.conventionalCommitTitles
      ? taskCommitTitlePath(sessionsDir, task.id)
      : undefined;
    // #939/#1016 — resolved once per spawn, fail-open — see
    // task-issue-context.ts's own doc comment.
    const issueContext = await resolveTaskIssueContextSafe(app, task, project);
    return { commitTitlePath, issueContext, sessionsDir };
  };
  if (approvedBatch) {
    const returned = await autoReturnTask(app, task, project, {
      reason: "suggestions",
      seedPrompt: async () => {
        const { commitTitlePath, issueContext, sessionsDir } = await promptContext();
        return buildSuggestionsPrompt({
          task: {
            ...task,
            comments: issueContext?.comments,
            parent: issueContext?.parent,
            siblings: issueContext?.siblings,
          },
          branchName: task.branchName ?? deriveTaskBranchName(task),
          worktreePath: task.worktreePath!,
          budgetMinutes: resolvedTaskMaster.budgetMinutes,
          commitTitlePath,
          agentCommand: task.agentCommand,
          delegation: resolveWorkerDelegation(app, task.agentCommand, task, "suggestions"),
          issueLabel: app.config.MULLION_TASK_LABEL,
          hasSetupRecipe: Boolean(project.setupRecipe?.trim()),
          suggestions: newComments
            .map(
              (c) =>
                `- **${c.path ?? "(general)"}${c.line ? `:${c.line}` : ""}** (${c.author}) — ${c.body}`,
            )
            .join("\n"),
          rereviewRequestPath: taskRereviewRequestPath(
            sessionsDir,
            task.id,
            task.lastReviewVerdictAt ? rereviewRequestKey(task.lastReviewVerdictAt) : 0,
          ),
        });
      },
    });
    if (returned.ok) {
      app.db
        .update(tasks)
        .set({ lastPrReviewCommentAt: newestCommentAt })
        .where(eq(tasks.id, task.id))
        .run();
    }
    return true;
  }
  const withheld = result.threads.some(
    (t) =>
      t.comments.some((c) => newComments.includes(c)) &&
      t.comments.some(
        (c) => !mullionLogins.has(c.author ?? "") && !isTrustedPrAuthor(c, trustedLogins),
      ),
  );
  const prompt = async () => {
    const { commitTitlePath, issueContext } = await promptContext();
    return buildPrReviewCommentsPrompt({
      task: {
        ...task,
        comments: issueContext?.comments,
        parent: issueContext?.parent,
        siblings: issueContext?.siblings,
      },
      branchName: task.branchName ?? deriveTaskBranchName(task),
      worktreePath: task.worktreePath!,
      budgetMinutes: resolvedTaskMaster.budgetMinutes,
      commitTitlePath,
      agentCommand: task.agentCommand,
      delegation: resolveWorkerDelegation(app, task.agentCommand, task, "pr-comment"),
      issueLabel: app.config.MULLION_TASK_LABEL,
      hasSetupRecipe: Boolean(project.setupRecipe?.trim()),
      comments: newComments.map((c): PrReviewCommentInfo => ({
        author: c.author,
        path: c.path,
        line: c.line,
        body: c.body,
      })),
      withheld,
    });
  };
  const returned = await autoReturnTask(app, task, project, {
    reason: "pr-comment",
    seedPrompt: prompt,
  });
  if (returned.ok) {
    app.db
      .update(tasks)
      .set({ lastPrReviewCommentAt: newestCommentAt })
      .where(eq(tasks.id, task.id))
      .run();
  }
  return true;
}

/**
 * Ends the auto-rebase review hold-back (clears `rebaseStartedAt`) once the
 * rebase worker (`task.sessionId`) has finished its work, so the next
 * processPendingReviewSpawns sweep spawns the reviewer instead of idling out
 * REBASE_ATTEMPT_STALE_MS. Any missing signal — unreachable host, no live
 * info, no `workFinishedAt`, a session still working — leaves the stamp
 * alone, so the time-based window stays the fallback. Never throws.
 */
async function clearRebaseHoldIfWorkerFinished(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
): Promise<void> {
  if (task.rebaseStartedAt === null || task.sessionId === null) return;
  const [session] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
  if (session === undefined) return;
  const hostId = resolveSessionHostId(app, session);
  const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  let info: SessionInfo | null | undefined;
  try {
    const liveMap = await resolveBackend(app, hostId).liveStatus(
      [String(session.id)],
      idleThresholdMs,
    );
    info = liveMap[String(session.id)];
  } catch (err) {
    app.log.warn(
      { hostId, err, taskId: task.id },
      "task reconcile: host unreachable, keeping the auto-rebase review hold-back",
    );
    return;
  }
  if (!info || !rebaseWorkerFinished(info, task)) return;
  const derived = deriveSessionStatus({
    dbStatus: session.status,
    info: defaultDeriveStatusInfo(info),
  });
  const settled =
    derived.status === "finished" ||
    isShellTailHandoff(derived.status, info, { claimedAt: task.rebaseStartedAt }, Date.now());
  if (!settled) return;
  app.db
    .update(tasks)
    .set({ rebaseStartedAt: null, rebaseInterruptedBy: null })
    .where(eq(tasks.id, task.id))
    .run();
  task.rebaseStartedAt = null;
  task.rebaseInterruptedBy = null;
  app.log.info(
    { taskId: task.id, sessionId: session.id },
    "task reconcile: rebase worker finished — ending the auto-rebase review hold-back",
  );
}

/**
 * Is a task with no ingested verdict only waiting for one? Not when no review
 * is in flight and none can start, nor when the review is held for a provider's
 * quota or a CI read failed on this visit: those keep the ordinary backoff.
 */
function isAwaitingReview(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: NonNullable<Awaited<ReturnType<typeof fetchCurrentCiStatus>>>,
): boolean {
  if (!current.runsAnswered || current.checkRuns?.ok === false) return false;
  if (isReviewProviderLimited(task)) return false;
  if (hasReviewHandle(task)) return true;
  // A diverged head holds every review until a human acts.
  if (task.needsHumanReason === "head-diverged") return false;
  const reviewer = resolveReviewer(app, {
    taskReviewAgent: task.reviewAgent,
    issueBody: task.body,
    projectDefaultReviewAgent: project.defaultReviewAgent,
  });
  // The sweep only runs with Task Master on.
  return canSpawnReviewer(task, { taskMasterEnabled: true, reviewerConfigured: reviewer !== null });
}

/**
 * One auto-approve visit. Returns "pure-wait" when it ended only because
 * something is still pending (#4279): the review, CI, or GitHub's `mergeable`.
 * Everything else returns nothing and counts toward the retry backoff.
 */
async function attemptAutoApprove(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  installRoundsCap: number,
): Promise<"pure-wait" | undefined> {
  // Fresh review, PR #784: `current` is left `null` (not returned-out-of)
  // on a thrown CI lookup — attemptReturnPrCommentsToWorker's own doc
  // comment already claims it's decoupled from a CI-fetch failure (it
  // resolves its own repoRef/token independently), but that was only true
  // in isolation; an early `return` right here, before it was ever called,
  // silently defeated that decoupling for every REST-side failure (a
  // 404'd PR, a REST-bucket rate limit distinct from GraphQL's own) even
  // though the GraphQL call underneath would very likely still have
  // succeeded. `current && ...` below already guards
  // attemptReturnRedCiToWorker against a null current, so this costs
  // nothing on the CI-return path — it just stops blocking the unrelated
  // PR-comment path on a CI-only failure.
  let current: Awaited<ReturnType<typeof fetchCurrentCiStatus>> | null = null;
  try {
    current = await fetchCurrentCiStatus(app, task, project);
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task reconcile: auto-approve CI lookup failed — waiting to retry",
    );
  }

  // #4511 — logged only, before any path below acts.
  if (current) shadowNextStep(app, task, project, current, installRoundsCap);

  // Every return below that does not approve records why, for the board.
  const held = async (reason: AutoApproveHoldReason): Promise<undefined> => {
    await recordAutoApproveHold(app, task, project, reason, current?.headSha);
  };

  // #2103 — a PR that was merged or closed is the end of this task; without
  // this the sweep polled it forever (and kept resetting its own backoff).
  if (current && (await endReviewingFromPr(app, task, project, current))) return held("pr-closed");
  // #2140 — a PR closed without merging that is still inside its grace window
  // is left alone: nothing below (red-CI return, PR comments, approve/merge)
  // may act on a closed PR. It ends, or resumes once reopened, on a later tick.
  if (current && current.prState === "closed" && !current.merged) return held("pr-closed");
  // The branch a rebase emptied (the change landed on the base another way)
  // keeps an OPEN PR with nothing in it; this is where autoApprove projects,
  // the only ones that auto-rebase, notice it once the window has ended.
  if (
    current &&
    (await endIfRebaseEmptied(app, task, project, Date.now(), REBASE_ATTEMPT_STALE_MS))
  ) {
    autoApproveRetryBackoff.clear(task.id);
    mergeRetryBackoff.clear(task.id);
    return;
  }

  const redCi = current && (await attemptReturnRedCiToWorker(app, task, project, current));
  if (redCi === true) return held("ci-failing");
  // A red-CI park whose check has since been re-run green on the same head: lift
  // it here, before the verdict gates — an inconclusive review is only re-armed
  // for an unparked task, so the park would otherwise outlive its cause forever.
  if (current) await releaseGreenRedCiPark(app, task, current);
  if (await attemptReturnPrCommentsToWorker(app, task, project)) return held("pr-comments");
  // #4488 — an approval's suggestions still waiting for a worker that could not
  // be restarted: approving now would drop them.
  const waiting = task.pendingReviewReturn;
  if (waiting?.replay && waiting.reason === "suggestions" && isReturnCurrent(waiting, task)) {
    return held("pr-comments");
  }
  if (!current) return held("github-unavailable");

  // If a previous auto-rebase attempt resolved the conflict (PR is now cleanly
  // mergeable), clear mergeError and reset the auto-approve backoff so the
  // task gets an immediate attempt without being throttled by the
  // dirty-period backoff.
  //
  // Deliberately does NOT clear rebaseStartedAt the instant mergeable flips
  // true. GitHub can compute mergeable: true before the rebase worker's own
  // session actually finishes — it may still be running post-push
  // verification in the same worktree a freshly-spawned reviewer would target
  // (processPendingReviewSpawns gates its spawn on rebaseStartedAt being
  // null/stale, exactly to keep a reviewer out of that worktree while a
  // rebase attempt might still be in flight). Clearing it then would race two
  // agent PTYs into one worktree — the hazard rebaseStartedAt exists to
  // prevent. Session status alone can't substitute for this check either (see
  // REBASE_ATTEMPT_STALE_MS's own doc comment: a Task Master worker stays
  // "active" long after finishing).
  //
  // What CAN end the wait early is the worker's own `workFinishedAt` stamp
  // (#1735) — "the agent's work is done", unlike "a turn ended" — newer than
  // rebaseStartedAt, with the derived status settled at `finished` (or a
  // stuck shell tail). See clearRebaseHoldIfWorkerFinished. Without that
  // signal rebaseStartedAt ages out via REBASE_ATTEMPT_STALE_MS, the
  // time-based fallback every other "is an attempt still in flight" check in
  // this file trusts; approveTask clears it for good once the task is
  // approved.
  if (
    task.rebaseStartedAt !== null &&
    current.mergeable === true &&
    current.mergeableState !== "dirty"
  ) {
    app.db.update(tasks).set(CLEARED_MERGE_ERROR).where(eq(tasks.id, task.id)).run();
    task.mergeError = null;
    // Reset the backoff so the auto-approve attempt on the next tick is not
    // throttled by the attempts accumulated during the dirty/rebase period.
    resetAutoApproveBackoff(task.id);
    // Judge the finished attempt while this post-push read is clean: main may
    // outrun the head before a later (dirty) tick could see it.
    const verdict = project.autoApprove
      ? await settleRapidRebaseExit(app, task, project, { outrunOnly: true })
      : "settled";
    // An undetermined read keeps the hold-back (rebaseStartedAt) too: every
    // later judge is gated on it, so ending it now would lose the refund.
    if (verdict !== "undetermined") await clearRebaseHoldIfWorkerFinished(app, task);
  }

  if (!hasIngestedCurrentReview(task)) {
    return isAwaitingReview(app, task, project, current) ? "pure-wait" : undefined;
  }
  if (!isApprovingVerdict(task.lastReviewVerdict)) return;

  if (current.mergeable === false || current.mergeableState === "dirty") {
    // Judge a finished attempt first: a rapid exit is refunded, which can
    // take the task back under the cap.
    await settleRapidRebaseExit(app, task, project);
    // Before the rebase: whatever it resets also clears this.
    await held("merge-conflict");
    if (
      project.autoApprove &&
      (task.rebaseAttempts < MAX_REBASE_ATTEMPTS || isInterruptedRebaseUnjudged(task))
    ) {
      await attemptAutoRebase(app, task, project, current.baseRef, { alreadySettled: true });
      return;
    }
    recordMergeError(
      app,
      task.id,
      task.rebaseAttempts >= MAX_REBASE_ATTEMPTS
        ? rebaseExhaustedMessage(task, current.baseRef)
        : `Conflicts with ${current.baseRef} — needs manual resolution`,
      task.rebaseAttempts >= MAX_REBASE_ATTEMPTS ? "rebase-exhausted" : undefined,
    );
    return;
  }

  // #4619 — a person approves a feature build. A conflict of its
  // own goes back to the orchestrator (task-feature-conflict.ts).
  if (task.featureMode) return;

  // #1334 — `mergeable === null` ("unknown", GitHub still computing after a
  // push) is neither confirmed-clean nor confirmed-dirty. The clearing block
  // above already requires `=== true` before trusting a resolved conflict as
  // gone; this gate mirrors that strictness rather than falling through on
  // merely `!== false`, so an unconfirmed state can't get auto-approved.
  // Same posture as the merge sweep's own "computing" case: wait and retry
  // on a later tick, no error recorded — this is a common, transient window,
  // not a stuck task.
  if (current.mergeable !== true) {
    await held("mergeability-pending");
    return current.mergeable === null ? "pure-wait" : undefined;
  }

  const ci = await ciAllowsAutoApprovalOrRecover(app, task, project, current);
  if (!ci.ok) {
    // `pending` wins over the refusal's name: a head with no workflow runs can
    // still have a check run in progress.
    // A cancelled job fails its workflow run (#4290): the gate reads that as
    // failed, but nothing on the head is red.
    const refusal = redCi === "cancelled" ? "check-run-cancelled" : ci.reason;
    await held(ci.pending ? "ci-pending" : ciHoldReason(refusal));
    return ci.pending ? "pure-wait" : undefined;
  }

  // #3348 — every other gate passed, including a conflicted PR's auto-rebase
  // above. A turn-capped Hermes verdict can still read as approving; it must
  // not merge. Sitting here, and not before the rebase branch, is deliberate:
  // the hold stops the merge, not the rebase.
  if (task.lastReviewUnfinished) {
    app.log.info(
      { taskId: task.id },
      "task reconcile: auto-approve held — the approving review did not finish",
    );
    return held("review-unfinished");
  }

  const comments = await readAllReviewComments(app, task, project);
  if (comments !== "read") {
    return held(comments === "unavailable" ? "github-unavailable" : `review-comments-${comments}`);
  }

  // #4570 — approving pushes the branch: not with commits this verdict never saw.
  if (await hasUnpushedLateCommits(app, task, current.headSha)) return held("unpushed-commits");

  const outcome = await approveTask(app, task, project, "auto-approve");
  if (outcome.ok) {
    app.log.info(
      { taskId: task.id, prNumber: task.prNumber, prUrl: outcome.task.prUrl },
      "task reconcile: auto-approved",
    );
    logActualStep(app, task.id, "approve");
    // Hermes review, PR #768 — drop the retry-state entry rather than
    // leaving it to linger until the 500-cap evicts it (same fix as the
    // merge sweep's own clearMergeState, PR #763's Hermes finding). Not
    // strictly load-bearing the way it was there (this task's status just
    // flipped to "done", dropping it out of this sweep's own `status =
    // "reviewing"` WHERE clause on the next tick regardless), but keeping
    // the ledger to live-in-flight candidates only is worth the one line.
    autoApproveRetryBackoff.clear(task.id);
    clearDirtyWorktreeHold(app, task.id);
    return;
  }

  // #3553 — three dirty-tree attempts park the task; a clean tree clears it.
  noteAutoApproveWorktree(app, task, outcome.reason);

  // What happens once `approveTask` actually runs — the check above says
  // WHEN to attempt; this says what to do with each `ApproveOutcome`. In a
  // sweep there's no human reading a 409, so every reason needs a named
  // disposition, same posture as the merge sweep's own per-`mergeableState`
  // table above.
  switch (outcome.reason) {
    case "cas-lost":
      // A human approved/rejected in the same window — silent no-op, not
      // an error. The task's status already changed out from under this
      // sweep's own WHERE clause, so — same reasoning as the success case
      // above — this entry would never be read again regardless, but drop
      // it now rather than waiting on the eviction cap.
      autoApproveRetryBackoff.clear(task.id);
      return;
    case "dirty-tree":
      // A review agent leaving a scratch file behind looks permanent but
      // is genuinely transient. Back off and retry indefinitely; never
      // mark anything failed.
      app.log.warn(
        { taskId: task.id },
        "task reconcile: auto-approve blocked on a dirty worktree — retrying",
      );
      return held("dirty-tree");
    case "remote-not-supported":
      // Permanent for this host — logged once per attempt (the backoff
      // below still bounds how often that is). #760 made review-findings
      // ingestion remote-capable, so a remote-hosted task CAN now reach a
      // "clean" verdict and land here for real, not just for completeness.
      app.log.warn(
        { taskId: task.id },
        "task reconcile: auto-approve not supported for this task's host",
      );
      return held("host-unsupported");
    case "off-branch":
      // approveTask has already held the task for a human (#4523).
      return;
    case "workflow-approval-required":
      // Waiting on the operator, not failing: nothing was pushed and the
      // hold is on the task row (task-workflow-gate.ts). The ordinary
      // backoff retry picks the push up once the change is approved.
      app.log.info(
        { taskId: task.id },
        "task reconcile: auto-approve held — workflow change needs operator approval",
      );
      return held("workflow-approval-required");
    case "rebase-needed":
      // Waiting on a rebase (a human's, or the auto-rebase worker the push
      // already handed off to), not failing: nothing was pushed. The
      // ordinary backoff retry picks the push up once the branch is rebased.
      app.log.info(
        { taskId: task.id, detail: outcome.detail },
        "task reconcile: auto-approve held — the branch needs a rebase onto the default branch's workflow changes",
      );
      return held("rebase-needed");
    case "push-forbidden":
      // Permanent until the operator fixes the App installation (the task
      // already carries the actionable githubSyncError): warn, and go
      // straight to the slowest cadence instead of stepping up to it.
      app.log.warn(
        { taskId: task.id, detail: outcome.detail },
        "task reconcile: auto-approve push refused (403) — the GitHub App cannot write to this repository",
      );
      permanentFailureTaskIds.add(task.id);
      // Parked at the ceiling, so the next attempt waits the full slowest
      // cadence instead of climbing the doubling ramp.
      autoApproveRetryBackoff.record(task.id, Date.now(), { attempts: PERMANENT_FAILURE_ATTEMPTS });
      return held("push-forbidden");
    case "no-worktree":
    case "no-repo":
    case "no-token":
    case "push-failed":
    case "pr-create-failed":
      // Back off and retry indefinitely, same posture as every other
      // GitHub-write path in this file.
      app.log.warn(
        { taskId: task.id, reason: outcome.reason, detail: outcome.detail },
        "task reconcile: auto-approve attempt failed — retrying",
      );
      return held(
        outcome.reason === "no-worktree"
          ? "no-worktree"
          : outcome.reason === "no-repo" || outcome.reason === "no-token"
            ? "github-unavailable"
            : "push-failed",
      );
    default: {
      // Hermes review, PR #768 — exhaustiveness guard: if ApproveOutcome's
      // failure-reason union ever grows, this line fails to typecheck
      // instead of silently falling through the switch with no log and no
      // named disposition, the exact gap the missing "no-worktree" case
      // above was.
      const exhaustiveCheck: never = outcome;
      app.log.warn(
        { taskId: task.id, outcome: exhaustiveCheck },
        "task reconcile: auto-approve failed with an unrecognized reason — retrying",
      );
      return;
    }
  }
}

const MAX_APPROVAL_NOTIFICATIONS_PER_SWEEP = 20;

/**
 * #2252 — push once when a review approves a task that now waits for a human.
 * Reads the same predicate the board's "approved, needs your approval" state
 * uses (`deriveApprovalState`), so the two cannot disagree. A sweep rather
 * than a call inside verdict ingestion: it sees exactly the state the board
 * shows, and an `approved-with-suggestions` verdict that is about to go back
 * to the worker is never announced because the next tick sees it as returned.
 *
 * Once per verdict, durably: `approvalNotifiedVerdictAt` holds the
 * `lastReviewVerdictAt` already announced, recorded BEFORE the send with a
 * compare-and-set, so a restart or an overlapping tick never doubles up
 * (a lost push beats a duplicated one: a verdict is also spent when nobody is
 * subscribed yet; with the push channel off nothing is recorded). Both columns are second-resolution
 * timestamps, so the update compares them to each other, not to a clock; two
 * verdicts in the same second would not re-arm, unreachable in practice.
 * An `auto-pending` task is never announced, even if the auto-approve sweep
 * keeps declining it (red CI): the board shows it, this push does not.
 * The body is generic on purpose (see notifyTaskNeedsAttention).
 */
export async function notifyApprovalsAwaitingHuman(app: FastifyInstance): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  if (!resolvedTaskMaster.enabled) return;
  // Delivery is impossible with the push channel off; recording a verdict
  // then would lose the nudge for good instead of re-arming when it comes on.
  if (!getStoredSettings(app.db).notifications.channels.push) return;

  const rows = app.db
    .select({ task: tasks, projectAutoApprove: projects.autoApprove })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(eq(tasks.status, "reviewing"), isNotNull(tasks.lastReviewVerdictAt)))
    .all();

  let sent = 0;
  for (const { task, projectAutoApprove } of rows) {
    if (sent >= MAX_APPROVAL_NOTIFICATIONS_PER_SWEEP) return;
    await runTaskStep(app, task.id, async () => {
      if (deriveApprovalState({ ...task, projectAutoApprove }, true) !== "awaiting-human") return;

      const claimed = app.db
        .update(tasks)
        .set({ approvalNotifiedVerdictAt: sql`${tasks.lastReviewVerdictAt}` })
        .where(
          and(
            eq(tasks.id, task.id),
            eq(tasks.status, "reviewing"),
            isNotNull(tasks.lastReviewVerdictAt),
            or(
              isNull(tasks.approvalNotifiedVerdictAt),
              ne(tasks.approvalNotifiedVerdictAt, tasks.lastReviewVerdictAt),
            ),
          ),
        )
        .run();
      if (claimed.changes === 0) return;

      sent++;
      try {
        await notifyTaskNeedsAttention(
          app,
          task.id,
          `Task #${task.id}: approved, needs your approval`,
        );
      } catch (err) {
        app.log.warn({ err, taskId: task.id }, "task reconcile: approval notification failed");
      }
    });
  }
}

async function processAutoApprovals(app: FastifyInstance): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  if (!resolvedTaskMaster.enabled) return;

  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(eq(tasks.status, "reviewing"), eq(projects.autoApprove, true), isNotNull(tasks.prNumber)),
    )
    .all();
  pruneNextStepShadow(rows.map((r) => r.task.id));
  if (rows.length === 0) return;

  for (const { task, project } of rows) {
    await runTaskStep(app, task.id, () => clearHoldOnNewHead(app, task, project));
  }

  const now = Date.now();
  let attempted = 0;

  for (const { task, project } of rows) {
    if (attempted >= MAX_AUTO_APPROVALS_PER_SWEEP) return;
    await runTaskStep(app, task.id, async () => {
      if (task.needsHumanReason === "off-branch") return; // #4523
      // A person sent the approved work back and nothing changed: theirs to decide.
      if (isParkedWithoutCommit(task) && isApprovingVerdict(task.lastReviewVerdict)) return;
      // The round is not on GitHub yet: nothing to approve or return.
      if (isAheadHeld(task)) return;
      // An approving verdict whose review has not landed on GitHub yet: GitHub
      // may still hold an older CHANGES_REQUESTED, so approving now would run
      // into it (retryPendingReviewPosts clears the marker once it lands).
      if (holdsForReviewPost(task)) {
        await recordAutoApproveHold(app, task, project, "review-post-pending");
        return;
      }
      if (isTaskHostHeld(app, task)) return;

      // While a rebase is in flight (rebaseStartedAt !== null), the backoff
      // accumulated during the dirty period would otherwise block
      // attemptAutoApprove — preventing it from ever seeing the resolved
      // mergeable:true state and clearing rebaseStartedAt. Reset before the gate
      // on every tick so attemptAutoApprove remains reachable throughout the
      // rebase window. The blast radius of the extra getPullRequestByNumber
      // polls is bounded by the pause check below. The single
      // reset inside attemptAutoApprove's clearing block (mergeable===true path)
      // handles the post-conflict immediate-attempt case.
      // #2103 — only while the attempt is inside its window. A stale
      // `rebaseStartedAt` (its worker is long gone) used to keep resetting the
      // backoff here, so the task was re-polled on every tick forever.
      if (
        task.rebaseStartedAt !== null &&
        now - task.rebaseStartedAt.getTime() < REBASE_ATTEMPT_STALE_MS
      ) {
        resetAutoApproveBackoff(task.id);
      }

      // #759 — see the draft-PR sweep's own comment. Ahead of the backoff, so a
      // task still waiting out a retry delay says it is the limit holding it.
      if (await isProjectGitHubPaused(app, project)) {
        await recordAutoApproveHold(app, task, project, "github-rate-limited");
        return;
      }
      // The limit has lifted: try now, so the card does not name it until the
      // backoff runs out.
      if (task.autoApproveHold === "github-rate-limited") resetAutoApproveBackoff(task.id);

      if (!autoApproveRetryBackoff.shouldAttempt(task.id, now)) return;

      attempted++;
      autoApproveRetryBackoff.record(task.id, now);

      // Recorded before the visit so one that throws still counts.
      await runTaskWork(app, task.id, async () => {
        const cap = resolvedTaskMaster.maxAutoReturnRounds;
        const result = await onTaskHost(app, task, () =>
          attemptAutoApprove(app, task, project, cap),
        );
        if (result === "pure-wait") {
          recordAutoApprovePureWait(task.id, now);
        }
      });
    });
  }
}

export { processAutoApprovals };

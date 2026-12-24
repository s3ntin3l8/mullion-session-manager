import type { FastifyInstance } from "fastify";
import { and, eq, isNull, or } from "drizzle-orm";
import { tasks } from "../db/schema.js";
import type { projects } from "../db/schema.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { resolveGitHubToken } from "./github-integration.js";
import { rerunFailedJobs } from "./github-write.js";
import { diagnoseRedChecks } from "./ci-failure-diagnosis.js";
import {
  actionsRunIdFromCheckUrl,
  isPassingCheckConclusion,
  latestCheckRunsByName,
  type CheckRunResult,
} from "./github.js";
import { isHostTransientError } from "./remote-host-errors.js";
import { redactSecrets } from "./scaffold-failure.js";
import { resolveBackend } from "./session-backend.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { readPrCheckRuns } from "./pr-check-runs.js";
import { neutraliseCiHoldCommentText } from "./task-decisions.js";
import { postReviewFindingsComment } from "./task-github-sync.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { isApprovingVerdict } from "./task-prompt.js";
import { linkCiBlocker, resolveCiBlocker } from "./task-ci-blocker.js";

// A red check on a head the worker was ALREADY sent back for means it came back
// without pushing: what is red is usually not the code (a lost runner, an
// abandoned shard, a run GitHub never created jobs for). Mullion re-runs the
// failed jobs itself, this many times per head, before parking the task.
const MAX_CI_RERUNS_PER_HEAD = 2;
// A rerun takes a moment to replace the red check on the head; sweeping again
// inside this window would read the stale red and burn the next attempt.
const CI_RERUN_SETTLE_MS = 3 * 60_000;
const MAX_CI_RERUN_ENTRIES = 500;
const ciRerunRequestedAt = new Map<number, number>();

/** Starts the settle window for a task's rerun (bounded, oldest evicted first). */
function markRerunRequested(taskId: number): void {
  if (!ciRerunRequestedAt.has(taskId) && ciRerunRequestedAt.size >= MAX_CI_RERUN_ENTRIES) {
    const oldest = ciRerunRequestedAt.keys().next().value;
    if (oldest !== undefined) ciRerunRequestedAt.delete(oldest);
  }
  ciRerunRequestedAt.set(taskId, Date.now());
}

/** Exported for tests only — the settle window is module-scope state. */
export function resetCiRerunSettleForTests(): void {
  ciRerunRequestedAt.clear();
}

const MAX_UNFIXABLE_REASON_CHARS = 500;

/**
 * A worker's free-text reason, made safe to store and show: one line, secrets
 * redacted, capped. It is shown as plain text by the board (React escapes it),
 * so it is NOT markup-escaped here; the PR comment, which GitHub renders as
 * markdown, escapes it (`neutraliseCiHoldCommentText`) where it is built.
 */
export function sanitiseCiUnfixableReason(raw: string): string {
  const oneLine = redactSecrets(raw.replace(/\s+/g, " ").trim());
  return oneLine.length > MAX_UNFIXABLE_REASON_CHARS
    ? `${oneLine.slice(0, MAX_UNFIXABLE_REASON_CHARS)}…`
    : oneLine;
}

/**
 * Splits failed workflow runs with no red check run into those a cancelled job
 * explains and the rest (#4290). GitHub cancels a job no runner picked up and
 * fails its workflow run; that is a check to re-run, not work for the worker.
 * `cancelled` holds the latest cancelled check runs of the runs so explained,
 * `others` the workflow runs that have none (no jobs created, say).
 */
export function splitCancelledWorkflows<T extends { htmlUrl: string }>(
  failedWorkflows: T[],
  checkRuns: readonly CheckRunResult[],
  repoRef: GitHubRepoRef,
): { cancelled: CheckRunResult[]; others: T[]; runIds: number[] } {
  const cancelled: CheckRunResult[] = [];
  const others: T[] = [];
  const runIds: number[] = [];
  for (const run of failedWorkflows) {
    const id = actionsRunIdFromCheckUrl(run.htmlUrl, repoRef);
    if (id !== undefined) runIds.push(id);
    const own =
      id === undefined
        ? []
        : latestCheckRunsByName(
            checkRuns.filter((c) => actionsRunIdFromCheckUrl(c.url, repoRef) === id),
          ).filter((c) => c.conclusion === "cancelled");
    if (own.length === 0) others.push(run);
    cancelled.push(...own);
  }
  return { cancelled, others, runIds };
}

/** What GitHub's merge state says about whether the red checks are required:
 * `unstable` is "only non-required checks are failing", `blocked` is "a
 * required one is". Anything else is not a claim worth making. */
function requiredClause(mergeableState: string | undefined): string {
  if (mergeableState === "unstable") return " None of them is a required check.";
  if (mergeableState === "blocked") return " At least one of them is a required check.";
  return "";
}

/**
 * Did the worker declare, for THIS head, that the red check cannot be fixed
 * from the PR? `"transient"` means the host holding the file is unreachable or
 * busy right now — the caller waits a tick rather than rerunning or parking on
 * an answer it could not get. Any other read error (a peer build without the
 * route, a 5xx) will not heal by waiting and reads as "no declaration".
 */
async function readUnfixableDeclaration(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  headSha: string,
): Promise<string | null | "transient"> {
  try {
    return await resolveBackend(app, resolveTaskWorkerHost(app, task)).readTaskCiUnfixable(
      task.id,
      headSha,
    );
  } catch (err) {
    if (isHostTransientError(err)) {
      app.log.warn(
        { err, taskId: task.id },
        "task reconcile: host unreachable or busy reading the worker's ci-unfixable declaration — retrying next tick",
      );
      return "transient";
    }
    app.log.warn(
      { err, taskId: task.id },
      "task reconcile: failed to read the worker's ci-unfixable declaration — treating it as none",
    );
    return null;
  }
}

/**
 * The apps whose check runs report code-scanning alerts. GitHub's own `CodeQL`
 * check (and one per other SARIF tool) is posted by `github-advanced-security`
 * (read from a real payload); `github-code-scanning` is accepted too. The
 * `Analyze` jobs of a CodeQL workflow are `github-actions` checks, not these.
 */
const CODE_SCANNING_APPS = new Set(["github-advanced-security", "github-code-scanning"]);

export function isCodeScanningCheck(check: { app?: string | null }): boolean {
  return CODE_SCANNING_APPS.has(check.app ?? "");
}

/** The PR's open code-scanning alerts, on github.com. */
function codeScanningAlertsUrl(repo: GitHubRepoRef, prNumber: number): string {
  return `https://github.com/${repo.owner}/${repo.repo}/security/code-scanning?query=pr%3A${prNumber}+is%3Aopen`;
}

/** The check runs' output titles as one safe line: bare for a single check,
 * each prefixed with its check's name otherwise. `""` when none has a title. */
function alertTitles(checks: { name: string; detail?: string }[]): string {
  const titled = checks.flatMap((c) =>
    c.detail ? [checks.length === 1 ? c.detail : `${c.name}: ${c.detail}`] : [],
  );
  return sanitiseCiUnfixableReason(titled.join("; "));
}

/**
 * Park a task whose only red checks are code-scanning ones. The worker is never
 * sent back for them: it cannot dismiss an alert, and an alert already open on
 * the base branch cannot be fixed from the PR.
 *
 * Returns whether this call took the task. Once it is parked the answer is
 * false, so the rest of the sweep (PR comments, the auto-rebase of a conflicted
 * head) still runs; the approve gate keeps holding the red check.
 *
 * A round-cap stamp on an APPROVED task is taken over: the board hides the cap
 * text behind the approval, which would leave no reason shown at all.
 */
export async function holdCodeScanningAlerts(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: { headSha: string; repoRef: GitHubRepoRef; mergeableState?: string },
  checks: { name: string; detail?: string }[],
): Promise<boolean> {
  const overCap = task.needsHumanReason === "cap" && isApprovingVerdict(task.lastReviewVerdict);
  if (task.autoReturnCapAnnouncedAt !== null && !overCap) return false;
  await parkRedCiForHuman(app, task, project, {
    overCap,
    reason: "code-scanning-alerts",
    headSha: current.headSha,
    redChecks: checks,
    mergeableState: current.mergeableState,
    alertTitle: alertTitles(checks),
    alertsUrl: codeScanningAlertsUrl(current.repoRef, task.prNumber!),
  });
  return true;
}

/**
 * After the park is taken (so a tick that loses the park CAS never re-reads the
 * logs): say on the card when every red check was a timeout or an infrastructure
 * failure. Guarded on the park still being this one. A failed or slow log read
 * only leaves the generic text; it never undoes the park.
 */
async function recordFlakeCause(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  park: {
    reason: "ci-unfixable" | "ci-still-red" | "ci-cancelled" | "code-scanning-alerts";
    headSha: string;
    repoRef?: GitHubRepoRef;
    redChecks: { name: string; conclusion?: string | null; url?: string }[];
  },
): Promise<void> {
  if (park.reason === "code-scanning-alerts" || !park.repoRef) return;
  try {
    const token = await resolveGitHubToken(app, park.repoRef, "read");
    if (!token) return;
    const diagnosed = await diagnoseRedChecks(token, park.repoRef, park.redChecks);
    if (!diagnosed) return;
    app.db
      .update(tasks)
      .set({ ciFailureKind: diagnosed.kind, ciFailureCause: diagnosed.cause })
      .where(
        and(
          eq(tasks.id, task.id),
          eq(tasks.status, "reviewing"),
          eq(tasks.needsHumanReason, park.reason),
          eq(tasks.lastReviewedHeadSha, park.headSha),
        ),
      )
      .run();
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task reconcile: could not classify the red check's log",
    );
  }
}

/**
 * Park a task whose red check no further automatic step will clear, for a human.
 * `ci-unfixable`: the worker said so. `ci-still-red`: it pushed nothing and the
 * reruns did not clear it. `ci-cancelled`: a check's latest run was cancelled
 * (not red, so no worker was returned) and re-running the Actions run that owns
 * it did not clear it (#3604). `code-scanning-alerts`: a code-scanning check is
 * red (`holdCodeScanningAlerts`). Set BEFORE the post, CAS'd on the task still
 * reviewing and not yet parked (same reasoning as the round-cap notice in
 * `attemptReturnRedCiToWorker`); `lastReviewedHeadSha` is the head so only a
 * GENUINE later push re-arms it (`reannounceCappedTasksAfterHumanPush`).
 */
async function parkRedCiForHuman(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  park: {
    reason: "ci-unfixable" | "ci-still-red" | "ci-cancelled" | "code-scanning-alerts";
    headSha: string;
    redChecks: { name: string; conclusion?: string | null; url?: string }[];
    /** Read for the failed jobs' logs; with it a timeout or infrastructure failure is named. */
    repoRef?: GitHubRepoRef;
    mergeableState?: string;
    workflowOnly?: boolean;
    workerReason?: string;
    /** `ci-cancelled` only: did GitHub accept at least one re-run of this head? */
    rerunAttempted?: boolean;
    /** `code-scanning-alerts` only: the checks' own titles and the PR's alert list. */
    alertTitle?: string;
    alertsUrl?: string;
    /** `code-scanning-alerts` only: replace an approved task's round-cap stamp. */
    overCap?: boolean;
    /** `ci-unfixable` only: the confirmed open issue tracking the root cause; the task waits on it. */
    blockerIssue?: number;
  },
): Promise<boolean> {
  const names = park.redChecks.map((c) => c.name).join(", ");
  const detail = park.workerReason || park.alertTitle;
  const waiting =
    park.blockerIssue === undefined ? "" : ` — resumes when #${park.blockerIssue} closes`;
  const parked = app.db
    .update(tasks)
    .set({
      autoReturnCapAnnouncedAt: new Date(),
      needsHumanReason: park.reason,
      ciHoldNote: `${detail ? `${names} — ${detail}` : names}${waiting}`,
      ciBlockerIssue: park.blockerIssue ?? null,
      ciFailureKind: null,
      ciFailureCause: null,
      lastReviewedHeadSha: park.headSha,
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        park.overCap
          ? or(isNull(tasks.autoReturnCapAnnouncedAt), eq(tasks.needsHumanReason, "cap"))
          : isNull(tasks.autoReturnCapAnnouncedAt),
      ),
    )
    .run();
  if (parked.changes === 0) return false;
  ciRerunRequestedAt.delete(task.id);
  await recordFlakeCause(app, task, park);
  app.log.warn(
    {
      taskId: task.id,
      headSha: park.headSha,
      reason: park.reason,
      checks: park.redChecks.map((c) => c.name),
    },
    park.reason === "code-scanning-alerts"
      ? "task reconcile: code scanning is red on the head — parked for a human to triage the alerts"
      : park.reason === "ci-cancelled"
        ? park.rerunAttempted
          ? "task reconcile: a check is cancelled on the head and re-running it did not clear it — parked for a human"
          : "task reconcile: a check is cancelled on the head and Mullion could not re-run it — parked for a human"
        : "task reconcile: CI is red on a head the worker was already returned for and no automatic step will clear it — parked for a human",
  );
  const required = park.workflowOnly ? "" : requiredClause(park.mergeableState);
  const failureKind = park.workflowOnly ? "workflow" : "check";
  // Only say Mullion re-ran something when GitHub accepted a re-run of this head.
  const reruns = task.ciRerunCount;
  const times = reruns === 1 ? "once" : "twice";
  const rerunOutcome =
    reruns > 0
      ? `Re-running the failed jobs ${times} did not clear it.`
      : "Mullion could not re-run it automatically (GitHub refused the re-run, or there is no Actions run of this repository to re-run).";
  // The comment is markdown GitHub renders and the check names and the worker's
  // text are not ours: neutralise mentions, issue/PR auto-links and markup in both.
  const safeNames = neutraliseCiHoldCommentText(names);
  // `ci-cancelled`: GitHub refuses the merge only when a cancelled check is
  // required (`blocked`), and the park also fires with no re-run spent (GitHub
  // refused it, or the check is not an Actions run of this repo).
  const cancelledRerun = park.rerunAttempted
    ? " Re-running the Actions run that owns it did not clear it."
    : " Mullion could not re-run it automatically (GitHub refused the re-run, or it is not an Actions run of this repository).";
  const alertQuote = park.alertTitle ? `: "${neutraliseCiHoldCommentText(park.alertTitle)}"` : "";
  const body =
    park.reason === "code-scanning-alerts"
      ? `Code scanning reported alerts on this task's PR (${safeNames}${alertQuote}).${required} The worker was not sent back, since it cannot dismiss alerts. Triage [this PR's open alerts](${park.alertsUrl}) (fix, or dismiss as false positive), then re-run the check. The task carries on once every check on this commit passes; a new commit also re-arms it.`
      : park.reason === "ci-cancelled"
        ? `A CI check on this task's PR was cancelled and has not passed since (${safeNames})${park.mergeableState === "blocked" ? ", so GitHub will not merge this commit" : ""}.${cancelledRerun}${required} The automatic loop has stopped; a human needs to re-run the check (the task then auto-approves once it passes) or push a new commit, which re-arms the task.`
        : park.reason === "ci-unfixable"
          ? `The worker was sent back for a failing CI ${failureKind} on this task's PR (${safeNames}) and reported that no change to this PR can fix it: "${neutraliseCiHoldCommentText(park.workerReason ?? "")}".${required} ${reruns > 0 ? "Mullion has stopped re-running it." : "Mullion has not re-run it."} ${
              park.blockerIssue === undefined
                ? ""
                : ` The cause is tracked in #${park.blockerIssue}: this task resumes by itself once that issue closes as completed (Mullion then updates the branch and CI re-runs).`
            } A human can approve the task and use "Merge anyway" if the ${failureKind} is not required, or fix the cause on the base branch and update this branch (which re-arms the task).`
          : park.workflowOnly
            ? `A CI workflow is still failing on this task's PR (${safeNames}). The worker was sent back for this exact commit and pushed nothing. ${rerunOutcome} The task is parked for a human to resolve the workflow failure.`
            : `A CI check is still failing on this task's PR (${safeNames}). The worker was sent back for this exact commit and pushed nothing. ${rerunOutcome}${required} The automatic loop has stopped; a human needs to re-run the check or push a fix.`;
  await postReviewFindingsComment(app, task, project, { body });
  return true;
}

/**
 * The same-head arm of the red-CI gate (`attemptReturnRedCiToWorker`): the PR
 * head is the one the worker was last returned for, so the worker pushed
 * nothing and sending it back again would replay an identical prompt every
 * tick (task 1031536 did that 116 times). Instead:
 *
 * 0. if the worker declared the failure unfixable from this PR
 *    (`readUnfixableDeclaration`), park at once as `ci-unfixable`: no reruns;
 * 1. re-run the failed Actions jobs (of the red checks, or of the failed
 *    workflow runs that have none; bounded by `MAX_CI_RERUNS_PER_HEAD`, spaced
 *    by `CI_RERUN_SETTLE_MS`) — GitHub refuses that for some runs (CodeQL,
 *    runs that never created jobs), which falls through to
 * 2. parking: `needsHumanReason: "ci-still-red"` plus the announce stamp, one
 *    PR comment naming the checks. A human push moves the head and
 *    `reannounceCappedTasksAfterHumanPush` re-arms the task.
 *
 * Always returns true: the caller must not return the worker or fall through to
 * the approve gates for this tick. An unanswered rerun (rate limit, network)
 * holds without parking, so a blip never strands a task.
 */
export async function holdRedCiWithoutProgress(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: {
    headSha: string;
    repoRef: GitHubRepoRef;
    failedRunIds: number[];
    /** GitHub's `mergeable_state`, only to say whether the red checks are required. */
    mergeableState?: string;
    /** The named failures are workflow runs with no red check runs to rerun. */
    workflowOnly?: boolean;
  },
  redChecks: { name: string; conclusion?: string | null; url?: string }[],
): Promise<true> {
  // Already parked (by this arm or the cap): nothing more to say or do.
  if (task.autoReturnCapAnnouncedAt !== null) return true;

  // Inside the settle window after a rerun the answer cannot change, and for a
  // remote-hosted task the read is a host round trip: skip it until the window ends.
  const lastRerunAt = ciRerunRequestedAt.get(task.id);
  if (lastRerunAt !== undefined && Date.now() - lastRerunAt < CI_RERUN_SETTLE_MS) return true;

  const declared = await readUnfixableDeclaration(app, task, current.headSha);
  if (declared === "transient") return true;
  if (declared !== null) {
    const workerReason = sanitiseCiUnfixableReason(declared);
    // From the untruncated text: the worker ends its paragraph with `Tracked in #N`,
    // which the 500-char display cap would cut off.
    const blocker = await resolveCiBlocker(
      app,
      task,
      current.repoRef,
      declared.replace(/\s+/g, " ").trim(),
    );
    const parked = await parkRedCiForHuman(app, task, project, {
      reason: "ci-unfixable",
      headSha: current.headSha,
      redChecks,
      repoRef: current.repoRef,
      mergeableState: current.mergeableState,
      workflowOnly: current.workflowOnly,
      workerReason,
      blockerIssue: blocker?.number,
    });
    if (parked && blocker) await linkCiBlocker(app, task, current.repoRef, blocker);
    return true;
  }

  if (task.ciRerunCount < MAX_CI_RERUNS_PER_HEAD && current.failedRunIds.length > 0) {
    // `dispatch`, not `write`: re-running jobs needs `actions: write`, which only
    // the dispatch permission set grants (github-app.ts's DISPATCH_PERMISSIONS).
    // With the write token an App install 403s every rerun, which reads as a
    // refusal and would park the task on the first tick.
    const token = await resolveGitHubToken(app, current.repoRef, "dispatch");
    if (token) {
      let accepted = 0;
      let failure: unknown;
      // Per run: a throw on a later run must not discard a rerun GitHub already
      // accepted for an earlier one, or the next tick would re-request it.
      for (const runId of current.failedRunIds) {
        try {
          if (await rerunFailedJobs(token, current.repoRef.owner, current.repoRef.repo, runId)) {
            accepted++;
          }
        } catch (err) {
          failure = err;
          app.log.warn(
            { err, taskId: task.id, headSha: current.headSha, runId },
            "task reconcile: could not ask GitHub to re-run a failed Actions run",
          );
        }
      }
      // Nothing was accepted and at least one request could not be made: hold,
      // do not park (a blip must not strand the task).
      if (accepted === 0 && failure !== undefined) return true;
      if (accepted > 0) {
        const counted = app.db
          .update(tasks)
          .set({ ciRerunCount: task.ciRerunCount + 1 })
          .where(
            and(
              eq(tasks.id, task.id),
              eq(tasks.status, "reviewing"),
              eq(tasks.ciRerunCount, task.ciRerunCount),
            ),
          )
          .run();
        if (counted.changes > 0) {
          markRerunRequested(task.id);
          app.log.info(
            {
              taskId: task.id,
              headSha: current.headSha,
              runs: accepted,
              attempt: task.ciRerunCount + 1,
            },
            "task reconcile: the worker returned without a fix for a red check — re-ran the failed Actions jobs instead of returning it again",
          );
        }
        return true;
      }
    }
  }

  await parkRedCiForHuman(app, task, project, {
    reason: "ci-still-red",
    headSha: current.headSha,
    redChecks,
    repoRef: current.repoRef,
    mergeableState: current.mergeableState,
    workflowOnly: current.workflowOnly,
  });
  return true;
}

/**
 * #3604 — the recovery path for auto-approve's `check-run-cancelled` hold.
 *
 * A cancelled check is not red (`isRedCheckConclusion` excludes it, so the
 * red-CI return never sends the worker back for it, even when its workflow run
 * ended `failure`, `splitCancelledWorkflows`), and `computeCiStatus`
 * leaves it out of the aggregate, but GitHub's merge gate refuses the head
 * until the job runs again. Usually a concurrency group cancelled it; nothing in
 * the code is wrong, and nothing would ever re-run it. So, as for a red check
 * the worker could not fix (`holdRedCiWithoutProgress`):
 *
 * 1. re-run the Actions run that OWNS each cancelled check (read from the
 *    check's `details_url`, `rerunFailedJobs`), at most
 *    `MAX_CI_RERUNS_PER_HEAD` times per head (`ciCancelledRerunHeadSha` /
 *    `ciCancelledRerunCount`), spaced `CI_RERUN_SETTLE_MS` apart;
 * 2. when GitHub refuses the rerun, the budget is spent, or no cancelled check
 *    is an Actions run of this repo, park the task (`ci-cancelled`), with one PR
 *    comment naming the checks. A human push re-arms it
 *    (`reannounceCappedTasksAfterHumanPush`); a human re-run that passes lets
 *    the auto-approve gate approve it.
 *
 * A rerun request that fails (rate limit, network) holds the tick without
 * parking, so a blip never strands the task.
 */
export async function holdCancelledCi(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: { headSha: string; repoRef: GitHubRepoRef; mergeableState?: string },
  cancelledChecks: { name: string; url?: string; conclusion?: string | null }[],
): Promise<void> {
  // A code-scanning park does not own a cancelled check beside it: without its
  // re-run that park could never lift. (The park CAS below is then a no-op.)
  if (task.autoReturnCapAnnouncedAt !== null && task.needsHumanReason !== "code-scanning-alerts") {
    return;
  }
  const lastRerunAt = ciRerunRequestedAt.get(task.id);
  if (lastRerunAt !== undefined && Date.now() - lastRerunAt < CI_RERUN_SETTLE_MS) return;

  const sameHead = task.ciCancelledRerunHeadSha === current.headSha;
  const spent = sameHead ? task.ciCancelledRerunCount : 0;
  const runIds = [
    ...new Set(
      cancelledChecks.flatMap((c) => {
        const id = actionsRunIdFromCheckUrl(c.url, current.repoRef);
        return id === undefined ? [] : [id];
      }),
    ),
  ];
  if (spent < MAX_CI_RERUNS_PER_HEAD && runIds.length > 0) {
    // `dispatch`: re-running needs `actions: write` (see holdRedCiWithoutProgress).
    const token = await resolveGitHubToken(app, current.repoRef, "dispatch");
    if (token) {
      let accepted = 0;
      let failure: unknown;
      for (const runId of runIds) {
        try {
          if (await rerunFailedJobs(token, current.repoRef.owner, current.repoRef.repo, runId)) {
            accepted++;
          }
        } catch (err) {
          failure = err;
          app.log.warn(
            { err, taskId: task.id, headSha: current.headSha, runId },
            "task reconcile: could not ask GitHub to re-run the Actions run behind a cancelled check",
          );
        }
      }
      if (accepted === 0 && failure !== undefined) return;
      if (accepted > 0) {
        // CAS'd on the counter state read above, so two racing ticks cannot
        // both spend the same attempt.
        const counted = app.db
          .update(tasks)
          .set({ ciCancelledRerunHeadSha: current.headSha, ciCancelledRerunCount: spent + 1 })
          .where(
            and(
              eq(tasks.id, task.id),
              eq(tasks.status, "reviewing"),
              task.ciCancelledRerunHeadSha === null
                ? isNull(tasks.ciCancelledRerunHeadSha)
                : eq(tasks.ciCancelledRerunHeadSha, task.ciCancelledRerunHeadSha),
              eq(tasks.ciCancelledRerunCount, task.ciCancelledRerunCount),
            ),
          )
          .run();
        if (counted.changes > 0) {
          markRerunRequested(task.id);
          app.log.info(
            {
              taskId: task.id,
              headSha: current.headSha,
              checks: cancelledChecks.map((c) => c.name),
              runs: accepted,
              attempt: spent + 1,
            },
            "task reconcile: a check is cancelled on the head — re-ran the Actions run that owns it",
          );
        }
        return;
      }
    }
  }

  await parkRedCiForHuman(app, task, project, {
    reason: "ci-cancelled",
    headSha: current.headSha,
    redChecks: cancelledChecks.map((c) => ({ ...c, conclusion: "cancelled" })),
    repoRef: current.repoRef,
    mergeableState: current.mergeableState,
    // An accepted re-run of this head is what spent an attempt.
    rerunAttempted: spent > 0,
  });
}

/** The red-CI parks a later green run of the same head answers. */
const RED_CI_PARK_REASONS = ["ci-unfixable", "ci-still-red", "code-scanning-alerts"] as const;

/**
 * A `ci-unfixable` / `ci-still-red` / `code-scanning-alerts` park whose head has
 * since gone green (a human re-ran a flaky job, the base-branch cause was fixed
 * and the job re-ran, or the alerts were dismissed): lift the park. Without this
 * the task stays parked forever on a head
 * that is now fine — the inconclusive-review re-arm and the approve gates both
 * skip a parked task, and only a NEW push re-arms it
 * (`reannounceCappedTasksAfterHumanPush`).
 *
 * Only on the head that was parked (`lastReviewedHeadSha`, which the park
 * stamps), and only once the latest run of every check name on it has finished
 * and passed (a superseded red run does not speak for the head): a
 * re-run still in flight would otherwise lift the park, go red again and
 * re-park with a second PR comment. CAS'd on the reason and the head, so a
 * newer park or push wins.
 *
 * The lift also resets `ciRerunCount`: the green head disproves the "re-runs did
 * not clear it" premise that budget encodes, so a fresh red on the same head gets
 * its re-runs again instead of parking at once.
 *
 * Decided, not overlooked: "green" means the Actions aggregate (`success`, or
 * an answered `null`: a repository with no workflow runs) and the check runs.
 * Legacy commit statuses are invisible here, as they are to the whole
 * red-CI path and the approve gate (`readPrCheckRuns` reads check runs only;
 * `mergeableState` cannot stand in, since a reviewing task's PR is a draft). A
 * red legacy status therefore lifts the park and then lands where it always
 * did: the merge sweep holds on GitHub's `unstable`/`blocked` with "Merge
 * anyway" available, not in a state with no way out.
 */
export async function releaseGreenRedCiPark(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  current: {
    headSha: string;
    repoRef: GitHubRepoRef;
    status: string | null;
    runsAnswered?: boolean;
  },
): Promise<boolean> {
  const reason = task.needsHumanReason;
  if (!RED_CI_PARK_REASONS.some((r) => r === reason)) return false;
  const headSha = current.headSha;
  if (task.lastReviewedHeadSha !== headSha) return false;
  // The Actions aggregate first: it is already in hand, and anything but a
  // finished green run answers "not yet" without another GitHub call.
  const noRuns = current.status === null && current.runsAnswered === true;
  if (current.status !== "success" && !noRuns) return false;
  const token = await resolveGitHubToken(app, current.repoRef, "read");
  if (!token) return false;
  const read = await readPrCheckRuns(app, task, token, current.repoRef, headSha, "park-release");
  if (!read.ok) return false;
  const checkRuns = latestCheckRunsByName(read.runs);
  if (checkRuns.length === 0) return false;
  // Finished and passing only (the merge gate's own definition): a pending
  // (null) or cancelled run is not an answer yet, and a red one is still red.
  if (!checkRuns.every((c) => isPassingCheckConclusion(c.conclusion))) return false;
  const released = app.db
    .update(tasks)
    .set({ autoReturnCapAnnouncedAt: null, ciRerunCount: 0, ...CLEARED_NEEDS_HUMAN })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        eq(tasks.needsHumanReason, reason!),
        eq(tasks.lastReviewedHeadSha, headSha),
      ),
    )
    .run();
  if (released.changes === 0) return false;
  ciRerunRequestedAt.delete(task.id);
  task.autoReturnCapAnnouncedAt = null;
  task.ciRerunCount = 0;
  Object.assign(task, CLEARED_NEEDS_HUMAN);
  app.log.info(
    { taskId: task.id, headSha, reason },
    "task reconcile: the parked red check is green on the same head — lifted the park",
  );
  return true;
}

/**
 * #3604 — a `ci-cancelled` park whose check now passes (a human re-ran it): lift
 * the park before the approval lands. Approving does not clear a review-loop
 * reason, so without this a done task would keep claiming a cancelled check
 * needs a human. CAS'd on the reason, so a park a newer write replaced stays.
 */
export function releaseCancelledCiPark(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
): void {
  if (task.needsHumanReason !== "ci-cancelled") return;
  app.db
    .update(tasks)
    .set({ autoReturnCapAnnouncedAt: null, ...CLEARED_NEEDS_HUMAN })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        eq(tasks.needsHumanReason, "ci-cancelled"),
      ),
    )
    .run();
}

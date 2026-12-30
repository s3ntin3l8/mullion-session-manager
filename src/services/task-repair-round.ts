// The one way a `reviewing` task goes back to its worker for something other
// than a conflict: the open points of the next-step decision in one prompt, for
// one round. The CI handling that is not a round, and the round limit, are here
// too.

import { and, eq, isNull, ne, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import { deriveTaskBranchName } from "./git-worktree.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getPullRequestByNumber } from "./github-write.js";
import { actionsRunIdFromCheckUrl } from "./github.js";
import { resolveBackend, resolveSessionsDirWithFallback } from "./session-backend.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { commandSupportsSeed } from "./task-agent-resolve.js";
import { resolveMaxAutoReturnRounds } from "./task-auto-return-rounds.js";
import { workerCiFailures } from "./task-ci-failures.js";
import {
  holdCancelledCi,
  holdCodeScanningAlerts,
  holdRedCiWithoutProgress,
} from "./task-ci-return-hold.js";
import type { resolveTaskMasterConfig } from "./task-config.js";
import { neutraliseCiHoldCommentText } from "./task-decisions.js";
import { resolveWorkerDelegation } from "./task-delegation.js";
import { postReviewFindingsComment } from "./task-github-sync.js";
import { resolveTaskIssueContextSafe } from "./task-issue-context.js";
import type { NextStepDecision } from "./task-next-step.js";
import type { PrCommentRead } from "./task-pr-comments.js";
import { attemptSelfHealPrTitle } from "./task-pr-title-heal.js";
import { taskCiUnfixablePath, taskCommitTitlePath } from "./task-prompt.js";
import { autoReturnTask } from "./task-reconciler-auto-return.js";
import { buildRepairPrompt, type RepairPoints } from "./task-repair-prompt.js";
import type { fetchCurrentCiStatus } from "./task-review-gate.js";
import { isReturnCurrent } from "./task-review-return-record.js";
import { hasCurrentApproval } from "./task-review-signals.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;
export type CurrentPr = NonNullable<Awaited<ReturnType<typeof fetchCurrentCiStatus>>>;

/** What one visit of the sweep read about the task. */
export interface RepairVisit {
  /** Null without a pull request, or when GitHub could not be read. */
  current: CurrentPr | null;
  comments: PrCommentRead;
  config: ReturnType<typeof resolveTaskMasterConfig>;
}

/**
 * Red or cancelled CI that is nobody's repair round: code-scanning alerts go to
 * a person, a cancelled job is run again. `parked` only on the visit that parks
 * the task, so the rest of the flow still runs on the later ones.
 */
export async function holdCiForHuman(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  current: CurrentPr,
): Promise<"parked" | "cancelled" | null> {
  if (!current.checkRuns?.ok) return null;
  const { alerts, failedWorkflows, latestRuns, split } = workerCiFailures(
    current,
    current.checkRuns.runs,
  );
  if (alerts.length > 0 && (await holdCodeScanningAlerts(app, task, project, current, alerts))) {
    return "parked";
  }
  if (failedWorkflows.length === 0) return null;
  // Every cancelled check on the head, so one re-run budget covers them all.
  const cancelled = new Set([
    ...split.cancelled,
    ...latestRuns.filter((c) => c.conclusion === "cancelled"),
  ]);
  await holdCancelledCi(app, task, project, current, [...cancelled]);
  return "cancelled";
}

/**
 * The CI point of a round, or null when it is not the worker's to fix now: the
 * red title check was fixed here, or the worker already came back for this head
 * without a fix. Mullion then re-runs the jobs or parks the task, but only when
 * no other point is about to start a round (`alone`).
 */
async function resolveCiPoint(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  current: CurrentPr,
  alone: boolean,
): Promise<RepairPoints["ci"] | null> {
  if (!current.checkRuns?.ok) return null;
  const { consideredRuns, redChecks, split, alerts } = workerCiFailures(
    current,
    current.checkRuns.runs,
  );
  const workflowOnly = redChecks.length === 0;
  const { headSha, repoRef, mergeableState } = current;

  if (!workflowOnly) {
    // #1035 — the worker may not edit the title, so a round could not fix it.
    const token = await resolveGitHubToken(app, repoRef, "read");
    const pr =
      token &&
      (await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber!).catch(
        () => null,
      ));
    if (pr && (await attemptSelfHealPrTitle(app, task, repoRef, token, pr.title, consideredRuns))) {
      return null;
    }
  }

  if (task.ciReturnHeadSha === headSha) {
    if (!alone) return null;
    // The runs that OWN the red checks (from each check's own URL), not the
    // latest run per workflow name: a newer green run of the same name would
    // hide an older red one. With no red check, the failed workflow runs.
    const failedRunIds = workflowOnly
      ? split.runIds
      : redChecks.flatMap((c) => actionsRunIdFromCheckUrl(c.url, repoRef) ?? []);
    await holdRedCiWithoutProgress(
      app,
      task,
      project,
      { headSha, repoRef, mergeableState, workflowOnly, failedRunIds: [...new Set(failedRunIds)] },
      // The alerts are named too: a park that outlives the other failure must
      // still say what is holding the head.
      [...(workflowOnly ? split.others : redChecks), ...alerts],
    );
    return null;
  }

  return {
    ci: { headSha, status: current.status, runs: current.runs },
    failingChecks: redChecks.map((c) => ({ name: c.name, detail: c.detail, url: c.url })),
    failingWorkflows: split.others,
  };
}

/** The parts of the prompt for the decision's open points, conflicts excepted:
 * those have their own path. */
async function collectPoints(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  decision: NextStepDecision,
  { current, comments }: RepairVisit,
): Promise<RepairPoints> {
  const open = new Set(decision.sources.map((s) => s.source));
  const points: RepairPoints = {};
  if (open.has("review")) {
    // A row from before the findings were stored on their own has the history.
    points.review = { findings: task.openReviewPoints ?? task.reviewFindings ?? "" };
  }
  if (open.has("pr-comment") && comments.kind === "read") {
    points.prComments = { comments: comments.newComments, withheld: comments.withheld };
  }
  if (open.has("ci") && current) {
    const alone = !points.review && !points.prComments;
    const ci = await resolveCiPoint(app, task, project, current, alone);
    if (ci) points.ci = ci;
  }
  return points;
}

/**
 * Acts on a `repair` decision, or on `round-limit`: all open points go to the
 * worker in one round, or to a person once the rounds are used up. A round that
 * cannot start is recorded by `autoReturnTask`, and the sweep comes back here
 * when the next attempt is due, with the points open by then.
 */
export async function startRepairRound(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  decision: NextStepDecision,
  visit: RepairVisit,
): Promise<void> {
  const { worktreePath, agentCommand, pendingReviewReturn: stored } = task;
  // Its own pass sends a stored prompt (task-review-return.ts).
  if (stored && stored.replay !== false && isReturnCurrent(stored, task)) return;
  if (worktreePath === null || agentCommand === null || !commandSupportsSeed(agentCommand)) {
    // No worker can take the round: a person has to.
    app.db
      .update(tasks)
      .set({ needsHumanReason: "review-return-failed" })
      .where(
        and(eq(tasks.id, task.id), eq(tasks.status, "reviewing"), isNull(tasks.needsHumanReason)),
      )
      .run();
    return;
  }
  const points = await collectPoints(app, task, project, decision, visit);
  const reason = points.review ? "review" : points.ci ? "ci" : points.prComments && "pr-comment";
  if (!reason) return;
  if (decision.step === "human") return parkAtRoundLimit(app, task, project, points, visit);

  // A fix for a red check does not make the reviewed work any less approved. Any
  // other point is work the approval never covered.
  const carryApproval =
    points.ci !== undefined && !points.prComments && !points.review && hasCurrentApproval(task);
  // Built only when the attempt goes ahead (#4488): it asks the worker's host.
  const seedPrompt = async () => {
    const hostId = resolveTaskWorkerHost(app, task);
    const sessionsDir = await resolveSessionsDirWithFallback(app, resolveBackend(app, hostId), {
      taskId: task.id,
      hostId,
    });
    const issueContext = await resolveTaskIssueContextSafe(app, task, project);
    if (points.ci) {
      points.ci.ciUnfixablePath = taskCiUnfixablePath(sessionsDir, task.id, points.ci.ci.headSha);
    }
    return buildRepairPrompt({
      task: { ...task, comments: issueContext?.comments, parent: issueContext?.parent },
      branchName: task.branchName ?? deriveTaskBranchName(task),
      worktreePath,
      budgetMinutes: visit.config.budgetMinutes,
      commitTitlePath: project.conventionalCommitTitles
        ? taskCommitTitlePath(sessionsDir, task.id)
        : undefined,
      agentCommand,
      delegation: resolveWorkerDelegation(app, agentCommand, task, reason),
      issueLabel: app.config.MULLION_TASK_LABEL,
      hasSetupRecipe: Boolean(project.setupRecipe?.trim()),
      approvalCarried: carryApproval,
      points,
    });
  };
  const returned = await autoReturnTask(app, task, project, {
    reason,
    seedPrompt,
    carryApproval,
    // A Re-review during the awaits must win over these points.
    expectedReview: { reviewSessionId: task.reviewSessionId, reviewRunId: task.reviewRunId },
  });
  if (!returned.ok) return;
  // What this round was for, so the next visit can tell a fix from a worker
  // that came back with nothing. `open_review_points` went with the round itself.
  const bookkeeping = {
    ...(points.ci ? { ciReturnHeadSha: points.ci.ci.headSha, ciRerunCount: 0 } : {}),
    ...(points.prComments && visit.comments.kind === "read"
      ? { lastPrReviewCommentAt: visit.comments.newestCommentAt }
      : {}),
  };
  if (Object.keys(bookkeeping).length === 0) return;
  app.db.update(tasks).set(bookkeeping).where(eq(tasks.id, task.id)).run();
}

/** The rounds are used up: a person takes over, told once. */
async function parkAtRoundLimit(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  points: RepairPoints,
  { current, config }: RepairVisit,
): Promise<void> {
  // Before the post, so that a crash in between leaves the card right. The head
  // is the baseline for `reannounceCappedTasksAfterHumanPush`; open findings
  // keep the one of their own review.
  const parked = app.db
    .update(tasks)
    .set({
      autoReturnCapAnnouncedAt: new Date(),
      needsHumanReason: "cap",
      pendingReviewReturn: null,
      ...(current && !points.review ? { lastReviewedHeadSha: current.headSha } : {}),
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        or(
          isNull(tasks.autoReturnCapAnnouncedAt),
          isNull(tasks.needsHumanReason),
          ne(tasks.needsHumanReason, "cap"),
        ),
      ),
    )
    .run();
  if (parked.changes === 0) return;
  const red = points.ci && [
    ...(points.ci.failingChecks ?? []),
    ...(points.ci.failingWorkflows ?? []),
  ];
  const open = [
    points.review && "the review's requested changes",
    red && `failing CI (${neutraliseCiHoldCommentText(red.map((c) => c.name).join(", "))})`,
    points.prComments && "new review comments",
  ].filter(Boolean);
  const cap = resolveMaxAutoReturnRounds(project, config.maxAutoReturnRounds);
  // No `verdict`: this is a notice, not the reviewer's judgement of the diff.
  await postReviewFindingsComment(app, task, project, {
    body: `This task has reached its automatic round cap (${cap}) and still has open points: ${open.join(", ")}. It needs a human to take it from here.`,
  });
}

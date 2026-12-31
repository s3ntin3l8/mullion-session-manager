// When each task action is offered. The single-task controls and the board's
// batch actions both read these, so the two cannot differ.
import type { AppSettings, Project, Task } from "./api/index.js";
import { isFeatureHeld } from "./featureBuild.js";

export const isFinished = (t: Task) =>
  t.status === "done" || t.status === "failed" || t.status === "cancelled";

/** A `ready` task a person started, or one that continues earlier work. */
export const isQueued = (t: Task) => t.status === "ready" && (!!t.queuedAt || !!t.resumeQueued);

export const canClaim = (t: Task, taskMasterEnabled: boolean) =>
  taskMasterEnabled && t.status === "ready" && !t.queuedAt && !isFeatureHeld(t);

/** Continued work stays queued without the mark, so it offers no unclaim. */
export const canUnclaim = (t: Task) => isQueued(t) && !t.resumeQueued;

export const canMoveToBacklog = (t: Task) => t.status === "ready";

export const canMoveToReady = (t: Task) => t.status === "backlog" && t.proposalState !== "proposed";

export const canRetry = (t: Task, taskMasterEnabled: boolean) =>
  taskMasterEnabled && (t.status === "failed" || t.status === "cancelled") && !isFeatureHeld(t);

export const canArchive = (t: Task) => isFinished(t) && t.archivedAt === null;

/** Can be marked "Do next": Ready, queued, or Backlog that may move to Ready. */
export const canDoNext = (t: Task) =>
  t.archivedAt === null &&
  t.proposalState !== "proposed" &&
  !isFeatureHeld(t) &&
  (t.status === "ready" || t.status === "claimed" || canMoveToReady(t));

/** The epic whose "Do next" mark a task carries, when it has none of its own. */
export function epicOfMark(t: Task): number | null {
  const open = t.status === "ready" || t.status === "claimed";
  return open && !t.doNextAt && t.epicDoNextAt != null ? t.parentIssueNumber : null;
}

/** Has a place in a queue that "Bottom of queue" can change. */
export const canReorderQueue = (t: Task) =>
  t.status === "backlog" || t.status === "ready" || t.status === "claimed";

/** The worker, model and host choices are locked once a worker claimed. */
export const isAgentConfigEditable = (t: Task) =>
  t.status === "backlog" ||
  (t.status === "ready" && t.agentCommand === null) ||
  t.status === "failed" ||
  t.status === "cancelled";

/** After the claim, only the reviewer and its model can still change (#4624). */
export const isReviewerOnlyStatus = (t: Task) =>
  t.status === "claimed" || t.status === "in_progress" || t.status === "reviewing";

/** Mirrors services/task-config-edit.ts: not while a review runs or starts. */
export const isReviewerEditable = (t: Task) =>
  isAgentConfigEditable(t) || (isReviewerOnlyStatus(t) && !t.reviewInFlight);

/**
 * A task whose start resumes a branch runs on the host that has it:
 * services/task-config-edit.ts's hostChoiceApplies.
 */
export const canChooseHost = (t: Task) =>
  isAgentConfigEditable(t) &&
  ((!t.resumeQueued && t.status !== "failed" && t.status !== "cancelled") || t.branchName === null);

/** The agents a task's next worker and review run with. */
export function resolveTaskAgents(
  task: Task,
  project: Pick<Project, "defaultAgent" | "defaultReviewAgent"> | undefined,
  settings: AppSettings | null | undefined,
) {
  const projectDefaultAgent =
    project?.defaultAgent || settings?.taskMaster?.defaultAgent || "claude";
  const projectDefaultReviewAgent =
    project?.defaultReviewAgent || settings?.taskMaster?.defaultReviewAgent || "none";
  return {
    projectDefaultAgent,
    projectDefaultReviewAgent,
    workerAgent: task.agent || task.issueAgent || projectDefaultAgent,
    reviewAgent: task.reviewAgent || task.issueReviewAgent || projectDefaultReviewAgent,
  };
}

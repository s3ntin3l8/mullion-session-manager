// Which task-level choices PATCH /api/tasks/:id may still change: the agents,
// the models (#2491) and the host (Task Details → Host). Once a worker has
// claimed the task, the configuration it was started with is the record, so
// they are checked together here. The reviewer is the exception (#4624): it is
// resolved at every review start, so it stays editable between reviews.
import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { getHostRow } from "./host-registry.js";
import { isReviewInFlight } from "./task-reviewer-choice.js";
import type { TaskModelPatchBody } from "./task-model-patch.js";

/** Statuses in which a task's agents, models and host may be edited. */
const EDITABLE_STATUSES: readonly string[] = ["backlog", "ready", "failed", "cancelled"];
/** Statuses in which only the reviewer and its model may be edited. */
const REVIEWER_ONLY_STATUSES: readonly string[] = ["claimed", "in_progress", "reviewing"];

export type TaskConfigEditRefusal = { kind: "conflict" | "bad-request"; message: string };

export function taskConfigEditRefusal(
  app: FastifyInstance,
  existing: typeof tasks.$inferSelect,
  body: TaskModelPatchBody & {
    agent?: string | null;
    reviewAgent?: string | null;
    hostOverride?: string | null;
  },
): TaskConfigEditRefusal | null {
  const worker = body.agent !== undefined;
  const workerModels = body.model !== undefined || body.smallModel !== undefined;
  const reviewer = body.reviewAgent !== undefined;
  const reviewerModel = body.reviewerModel !== undefined;
  const host = body.hostOverride !== undefined;
  const any = worker || workerModels || reviewer || reviewerModel || host;
  if (any && !EDITABLE_STATUSES.includes(existing.status)) {
    const reviewerEditable = REVIEWER_ONLY_STATUSES.includes(existing.status);
    if (!reviewerEditable || worker || workerModels || host) {
      // Where the reviewer is editable, name the locked choice that was sent.
      const agents = worker || (!reviewerEditable && reviewer);
      const models = workerModels || (!reviewerEditable && reviewerModel);
      const what = agents ? "agents" : models ? "models" : "the host";
      return {
        kind: "conflict",
        message: `Cannot edit ${what} for a task in status "${existing.status}"`,
      };
    }
    if (isReviewInFlight(existing)) {
      return {
        kind: "conflict",
        message:
          "Cannot change the reviewer while a review is running or starting — wait for it or stop it",
      };
    }
  }
  // A failed task with a branch is retried by RESUMING that branch on the host
  // it ran on (task-retry-host.ts): a different host there would only make the
  // retry wait for the original one. Clearing a choice stays allowed.
  if (body.hostOverride && !hostChoiceApplies(existing)) {
    return {
      kind: "conflict",
      message:
        "This task's retry resumes its branch on the host it ran on, so a different host cannot be chosen. Start it fresh to place it anew.",
    };
  }
  // The local host is a row too, so one lookup covers every host id.
  if (body.hostOverride && getHostRow(app, body.hostOverride) === undefined) {
    return { kind: "bad-request", message: `Unknown host: ${body.hostOverride}` };
  }
  return null;
}

/**
 * Whether a host choice decides where the task's NEXT worker runs: true unless
 * its start resumes a branch (a failed or cancelled task that has one, or a
 * `ready` one that continues earlier work).
 */
export function hostChoiceApplies(task: {
  status: string;
  branchName: string | null;
  resumeQueued: boolean;
}): boolean {
  const resumes = task.resumeQueued || task.status === "failed" || task.status === "cancelled";
  return !resumes || task.branchName === null;
}

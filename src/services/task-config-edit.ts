// Which task-level choices PATCH /api/tasks/:id may still change: the agents,
// the models (#2491) and the host (Task Details → Host). All three are locked
// on one rule — once a worker has claimed the task, the configuration it was
// started with is the record — so they are checked together here.
import type { FastifyInstance } from "fastify";
import { getHostRow } from "./host-registry.js";
import { hasModelFields, type TaskModelPatchBody } from "./task-model-patch.js";

/** Statuses in which a task's agents, models and host may be edited. */
const EDITABLE_STATUSES: readonly string[] = ["backlog", "ready", "failed", "cancelled"];

export type TaskConfigEditRefusal = { kind: "conflict" | "bad-request"; message: string };

export function taskConfigEditRefusal(
  app: FastifyInstance,
  existing: { status: string; branchName: string | null },
  body: TaskModelPatchBody & {
    agent?: string | null;
    reviewAgent?: string | null;
    hostOverride?: string | null;
  },
): TaskConfigEditRefusal | null {
  const agents = body.agent !== undefined || body.reviewAgent !== undefined;
  const models = hasModelFields(body);
  const host = body.hostOverride !== undefined;
  if ((agents || models || host) && !EDITABLE_STATUSES.includes(existing.status)) {
    const what = agents ? "agents" : models ? "models" : "the host";
    return {
      kind: "conflict",
      message: `Cannot edit ${what} for a task in status "${existing.status}"`,
    };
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
 * Whether a host choice decides where the task's NEXT worker runs: true until
 * the first claim, and for a failed or cancelled task with no branch to resume (one refused
 * at placement, whose claim cleared it). Mirrored by the Details panel.
 */
export function hostChoiceApplies(task: { status: string; branchName: string | null }): boolean {
  return (task.status !== "failed" && task.status !== "cancelled") || task.branchName === null;
}

// Which task-level choices PATCH /api/tasks/:id may still change: the agents,
// the models (#2491) and the host (Task Details → Host). All three are locked
// on one rule — once a worker has claimed the task, the configuration it was
// started with is the record — so they are checked together here.
import type { FastifyInstance } from "fastify";
import { getHostRow } from "./host-registry.js";
import { hasModelFields, type TaskModelPatchBody } from "./task-model-patch.js";

/** Statuses in which a task's agents, models and host may be edited. */
const EDITABLE_STATUSES: readonly string[] = ["backlog", "ready", "failed"];

export type TaskConfigEditRefusal = { kind: "conflict" | "bad-request"; message: string };

export function taskConfigEditRefusal(
  app: FastifyInstance,
  existing: { status: string },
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
  // The local host is a row too, so one lookup covers every host id.
  if (body.hostOverride && getHostRow(app, body.hostOverride) === undefined) {
    return { kind: "bad-request", message: `Unknown host: ${body.hostOverride}` };
  }
  return null;
}

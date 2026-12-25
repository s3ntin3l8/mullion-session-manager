// What the next-step shadow (#4511) last decided per task, and the line saying
// what the current flow did instead. A module of its own with no service
// imports: the auto-return and auto-rebase paths call it, and the rest of the
// shadow reaches back into them.

import type { FastifyInstance } from "fastify";
import type { NextStepDecision } from "./task-next-step.js";

interface LastDecision {
  decision: NextStepDecision;
  /** What the last `decision` line said, to log a change only. */
  logged: string;
  at: number;
}

export const lastDecisions = new Map<number, LastDecision>();
/** Tasks whose shadow failure has been warned about. */
export const warned = new Set<number>();

export function warnOnce(app: FastifyInstance, taskId: number, err: unknown): void {
  if (warned.has(taskId)) return;
  warned.add(taskId);
  try {
    app.log.warn({ err, taskId }, "task next-step (shadow): failed");
  } catch {
    // The shadow must not reach its caller, not even through its own warning.
  }
}

/** What the current flow did, beside the last decision computed for the task. */
export function logActualStep(app: FastifyInstance, taskId: number, actual: string): void {
  try {
    const last = lastDecisions.get(taskId);
    app.log.info(
      {
        taskId,
        actual,
        shadowStep: last?.decision.step ?? null,
        shadowReason: last?.decision.reason ?? null,
        shadowSources: last?.decision.sources ?? null,
        shadowAgeMs: last ? Date.now() - last.at : null,
      },
      "task next-step (shadow): actual",
    );
  } catch (err) {
    warnOnce(app, taskId, err);
  }
}

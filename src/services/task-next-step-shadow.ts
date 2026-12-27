// Runs `decideNextStep` next to the current flow and only writes log lines
// (#4511). Nothing here may change the flow: no network call, no DB write, and
// no error gets out.

import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { decideNextStep } from "./task-next-step.js";
import { lastDecisions, warned, warnOnce } from "./task-next-step-log.js";
import { dropFirstBlocking, firstBlockingTaskIds, nextStepFacts } from "./task-next-step-facts.js";
import type { PrCommentRead } from "./task-pr-comments.js";
import type { fetchCurrentCiStatus } from "./task-review-gate.js";
import { isTaskBusy } from "./task-slow-work.js";

export function resetNextStepShadowForTests(): void {
  for (const taskId of new Set([...lastDecisions.keys(), ...firstBlockingTaskIds()])) {
    dropFirstBlocking(taskId);
  }
  lastDecisions.clear();
  warned.clear();
}

/** Drops the entries of tasks that left `reviewing`. A busy task is kept: its
 * visit is still running and has yet to log what it did. */
export function pruneNextStepShadow(reviewingTaskIds: readonly number[]): void {
  const reviewing = new Set(reviewingTaskIds);
  for (const taskId of new Set([...lastDecisions.keys(), ...firstBlockingTaskIds(), ...warned])) {
    if (reviewing.has(taskId) || isTaskBusy(taskId)) continue;
    lastDecisions.delete(taskId);
    warned.delete(taskId);
    dropFirstBlocking(taskId);
  }
}

export function shadowNextStep(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: NonNullable<Awaited<ReturnType<typeof fetchCurrentCiStatus>>>,
  /** The install-wide `taskMaster.maxAutoReturnRounds`, resolved once per sweep. */
  installRoundsCap: number,
  comments: PrCommentRead | undefined,
): void {
  try {
    const now = Date.now();
    const facts = nextStepFacts(task, project, current, now, installRoundsCap, comments);
    const decision = decideNextStep(facts);
    const logged = JSON.stringify([current.headSha, decision]);
    const changed = lastDecisions.get(task.id)?.logged !== logged;
    lastDecisions.set(task.id, { decision, logged, at: now });
    if (!changed) return;
    app.log.info(
      {
        taskId: task.id,
        headSha: current.headSha,
        ...decision,
        sinceFirstBlockingMs: facts.firstBlockingAt === null ? null : now - facts.firstBlockingAt,
      },
      "task next-step (shadow): decision",
    );
  } catch (err) {
    warnOnce(app, task.id, err);
  }
}

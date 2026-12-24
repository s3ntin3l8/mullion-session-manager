// The reconciler pass over the returns `autoReturnTask` could not make: it
// sends a kept review's prompt to the worker again (#4327), and lets the
// auto-approve sweep retry the others on time (#4488).

import { and, eq, isNotNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { PendingReviewReturn } from "../db/pending-review-return.js";
import { projects, tasks } from "../db/schema.js";
import { postReviewFindingsComment } from "./task-github-sync.js";
import { resolveMaxAutoReturnRounds } from "./task-auto-return-rounds.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { CLOSED_PR_GRACE_MS } from "./task-review-end.js";
import { onTaskHost } from "./session-live-info.js";
import { autoReturnTask } from "./task-reconciler-auto-return.js";
import { resetAutoApproveBackoff } from "./task-reconciler-shared.js";
import { prEndedBeforeReturn } from "./task-reconciler-pr-state.js";
import {
  isHostNotOnline,
  isReturnCurrent,
  isReturnDue,
  sameReviewConditions,
} from "./task-review-return-record.js";
import { runTaskStep } from "./task-slow-work.js";

/** The attempt time a task's sweep backoff was last cleared for, so a trigger
 * that has gone away is not visited on every tick from then on. */
const released = new WeakMap<FastifyInstance, Map<number, number>>();

/** Tasks with an attempt in flight: an overlapping tick leaves them alone. */
const inFlight = new WeakMap<FastifyInstance, Set<number>>();

export async function processPendingReviewReturns(app: FastifyInstance): Promise<void> {
  const busy = inFlight.get(app) ?? new Set<number>();
  inFlight.set(app, busy);
  const ids = app.db
    .select({ id: tasks.id })
    .from(tasks)
    .where(isNotNull(tasks.pendingReviewReturn))
    .all();
  for (const { id } of ids) {
    if (busy.has(id)) continue;
    busy.add(id);
    try {
      // #4335 — a restart terminates the old session, which a slow host may sit on.
      await runTaskStep(app, id, () => processOne(app, id));
    } catch (err) {
      app.log.warn({ err, taskId: id }, "task reconcile: retrying a review return failed");
    } finally {
      busy.delete(id);
    }
  }
}

async function processOne(app: FastifyInstance, taskId: number): Promise<void> {
  // Read per task: an earlier one's attempt can take long enough to change it.
  const row = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(eq(tasks.id, taskId))
    .get();
  const record = row?.task.pendingReviewReturn;
  if (!row || !record) return;
  const { task, project } = row;

  if (!isReturnCurrent(record, task)) {
    app.db
      .update(tasks)
      .set({
        pendingReviewReturn: null,
        ...(task.needsHumanReason === "review-return-failed" ? { needsHumanReason: null } : {}),
      })
      .where(eq(tasks.id, taskId))
      .run();
    return;
  }
  const taskMaster = resolveTaskMasterConfig(app);
  if (record.stopped || !taskMaster.enabled) return;

  const notOnline = isHostNotOnline(app, record.hostId);
  // The heartbeat lags a dropped connection: remember seeing the host down.
  if (notOnline && !record.awaitingHost && !isReturnDue(app, record)) {
    app.db
      .update(tasks)
      .set({ pendingReviewReturn: new PendingReviewReturn({ ...record, awaitingHost: true }) })
      .where(and(eq(tasks.id, taskId), eq(tasks.status, "reviewing")))
      .run();
  }

  // Not replayed: the trigger in the auto-approve sweep makes the attempt. Its
  // own backoff grows on skipped visits, so clear it once the attempt is due.
  if (record.replay === false) {
    const done = released.get(app) ?? new Map<number, number>();
    released.set(app, done);
    if (isReturnDue(app, record) && done.get(taskId) !== record.nextAttemptAt) {
      done.set(taskId, record.nextAttemptAt);
      resetAutoApproveBackoff(taskId);
    }
    return;
  }

  // A suggestions round spends none, so the cap does not apply to it.
  const maxRounds = resolveMaxAutoReturnRounds(project, taskMaster.maxAutoReturnRounds);
  if (record.reason !== "suggestions" && task.autoReturnRounds >= maxRounds) {
    const parked = app.db
      .update(tasks)
      .set({
        pendingReviewReturn: null,
        autoReturnCapAnnouncedAt: new Date(),
        needsHumanReason: "cap",
      })
      .where(and(eq(tasks.id, taskId), eq(tasks.status, "reviewing")))
      .run();
    if (parked.changes > 0) {
      await postReviewFindingsComment(app, task, project, {
        body: `The review's requested changes could not be sent to the worker, and this task has reached its automatic round cap (${maxRounds}) — it needs a human to take it from here.`,
      });
    }
    return;
  }

  if (!isReturnDue(app, record)) return;

  if (await prEndedBeforeReturn(app, task, project)) {
    // Still reviewing: a closed PR is waiting out its grace window. Look again
    // once that is over, not on every tick.
    app.db
      .update(tasks)
      .set({
        pendingReviewReturn: new PendingReviewReturn({
          ...record,
          awaitingHost: false,
          nextAttemptAt: Date.now() + CLOSED_PR_GRACE_MS,
        }),
      })
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.status, "reviewing"),
          isNotNull(tasks.pendingReviewReturn),
          ...sameReviewConditions(record),
        ),
      )
      .run();
    return;
  }

  // Issue #4351 — on a held host this is not an attempt: the record stays as it
  // is, and the first tick after the release sends it.
  await onTaskHost(app, task, () =>
    autoReturnTask(app, task, project, {
      reason: record.reason ?? "review",
      seedPrompt: record.seedPrompt,
      roundStartHeadSha: record.roundStartHeadSha,
      expectedReview: record,
    }),
  );
}

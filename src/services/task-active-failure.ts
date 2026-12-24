import { onTaskHost } from "./session-live-info.js";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects, type sessions } from "../db/schema.js";
import { killSession } from "./session-lifecycle.js";
import type { SessionBackend } from "./session-backend.js";
import { killDiags, removeFailedTaskWorktree } from "./task-gate-failure.js";
import { recordGithubSyncError, syncTaskTransition } from "./task-github-sync.js";
import { recordTaskTransition } from "./task-state.js";
import { preserveTaskBranchOnFailure } from "./task-failure-push.js";
import { workerNotStartedFailure } from "./task-worker-start.js";

/**
 * Shared failure-cleanup path for active (`claimed` / `in_progress`) tasks
 * failed by the reconciler (`budget-exceeded` or `worker-stalled`). Captures
 * diagnostics before killing the session, transitions the row via CAS, records
 * the transition, syncs GitHub, and removes a clean failed worktree.
 */
export async function failActiveTaskWithDiagnostics(
  ...args: Parameters<typeof failOnHost>
): Promise<void> {
  const [app, { task }] = args;
  // Issue #4351 — nothing is failed on a held host; the next tick looks again.
  await onTaskHost(app, task, () => failOnHost(...args));
}

async function failOnHost(
  app: FastifyInstance,
  params: {
    task: typeof tasks.$inferSelect;
    session: typeof sessions.$inferSelect;
    project: typeof projects.$inferSelect;
    hostId: string;
    backend: SessionBackend;
    now: Date;
    failureReason: string;
    via: "budget-exceeded" | "worker-stalled";
    context: Record<string, unknown>;
    label: string;
  },
): Promise<void> {
  const { task, session, project, hostId, backend, now, via, label } = params;
  // The scrollback dies with the PTY, so read it before the kill.
  // Best-effort and bounded: null on any failure or timeout.
  const killDiagnostics = await killDiags(app, task, session, backend, now);
  // #3811 — a worker that never started a turn fails with its startup screen
  // as the reason, not the generic budget/stall wording.
  const notStarted = await workerNotStartedFailure(
    app,
    task.id,
    session.id,
    backend,
    params.failureReason,
    killDiagnostics,
  );
  const failureReason = notStarted?.failureReason ?? params.failureReason;
  const diagnostics = notStarted?.failureDiagnostics ?? killDiagnostics;
  // Preserve the checkout before publishing the failed state. This precedes
  // the CAS, so a concurrent transition can still win while git is running.
  const pushError =
    via === "budget-exceeded"
      ? await preserveTaskBranchOnFailure(app, task, project, hostId)
      : null;
  const updated = app.db
    .update(tasks)
    .set({
      status: "failed",
      failureReason,
      failureDiagnostics: diagnostics,
      completedAt: now,
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.sessionId, session.id),
        inArray(tasks.status, ["claimed", "in_progress"]),
      ),
    )
    .run();
  if (updated.changes === 0) {
    if (pushError) {
      app.log.warn({ taskId: task.id, sessionId: session.id }, pushError);
    }
    return;
  }
  recordTaskTransition(app, {
    taskId: task.id,
    projectId: project.id,
    // Narrowed by the WHERE clause above (`inArray(..., ["claimed", "in_progress"])`).
    from: task.status as "claimed" | "in_progress",
    to: "failed",
    via,
    context: notStarted ? { ...params.context, workerNotStarted: true } : params.context,
  });
  // killSession, not a bare backend.terminate — same reasoning as failReviewingGate:
  // this task just left claimed/in_progress for good, and a bare terminate would
  // leave the session "active" until the 30s reconciler notices, never "killed."
  await killSession(app, session.id).catch((err) => {
    app.log.warn(
      { err, taskId: task.id, sessionId: session.id },
      `task reconcile: failed to kill ${label} session`,
    );
  });
  await syncTaskTransition(
    app,
    { ...task, status: "failed", failureReason, failureDiagnostics: diagnostics, completedAt: now },
    project,
    "failed",
  ).finally(() => {
    if (pushError) recordGithubSyncError(app, task.id, pushError);
  });
  // 6.8/#283 — best-effort; a dirty tree is left in place for inspection.
  await removeFailedTaskWorktree(app, task, project, hostId, `${label} failure`);
}

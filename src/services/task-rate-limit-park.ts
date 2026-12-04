import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { sessions, tasks } from "../db/schema.js";
import { RATE_LIMIT_PARK_REASON } from "../shared/constants.js";
import { killSession } from "./session-lifecycle.js";
import { formatResetUtc, readSessionRateLimitReset } from "./rate-limit-reset.js";
import { failReviewingGate } from "./task-gate-failure.js";
import { resolveBackend } from "./session-backend.js";
import { resolveSessionHostId } from "./session-host.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { isTaskInRateLimitGrace } from "./task-rate-limit-grace.js";
import { recordTaskTransition } from "./task-state.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { getProjectById } from "./project-store.js";

/** Statuses where the turn is already over, so a park cannot kill a live
 * one. `deriveSessionStatus` checks `compacting`, `subagent`, `background`
 * and `working` — and every `awaiting_*` prompt — before `idle`. */
export const PARKABLE_RATE_LIMIT_STATUSES: ReadonlySet<string> = new Set([
  "api_error",
  "finished",
  "idle",
  "needs_input",
]);

type ParkTask = typeof tasks.$inferSelect;

/**
 * #2940 — kill a rate-limited in_progress worker and park the task `ready`
 * until the provider's reset. The reset comes from Codex's rollout or, for agy
 * (#3234), from the "Resets in …" duration in the latest stop_failure event.
 *
 * #3234 — the park is capped at `rateLimitMaxParkHours`, for every source: a
 * reset further out ends the task `failed` with `needsHumanReason:
 * "rate-limited"` (reset and provider text on the row) instead of holding it
 * for days. Returns true when the task left grace either way.
 *
 * Returns false (and changes nothing) when there is no future reset to wait for, terminate failed, or
 * the task is not an in_progress worker still inside grace. Reviewing tasks
 * are never parked. A false result leaves the #2930 grace path alone,
 * including the budget skip.
 *
 * `killSession` flips the row to `killed` before terminate and swallows a
 * terminate error, so its return value is not a success flag. An `active`
 * session is terminated first; a throw leaves the row `active` and the task
 * on grace. Already-dead rows still go through `killSession` (an `exited`
 * row is dismissed to `killed`).
 *
 * #3726 — a MiniMax Token Plan quota (mcode, opencode) states no reset; its
 * reset is the end of the plan's exhausted window, asked of MiniMax
 * (`readSessionRateLimitReset`, minimax-plan-reset.ts).
 *
 * Local sessions only for the Codex rollout and the MiniMax plan: the first
 * is this process's rollout index (the same boundary as
 * `detectCodexRateLimits`), the second this host's mcode sign-in. A
 * remote-host worker without a stated reset is left on grace.
 */
export async function parkRateLimitedTask(
  app: FastifyInstance,
  task: ParkTask,
  sessionId: number,
  projectId: number,
): Promise<boolean> {
  if (task.status !== "in_progress" || task.sessionId === null) return false;
  if (!isTaskInRateLimitGrace(task, resolveTaskMasterConfig(app).rateLimitGraceMinutes))
    return false;

  const row = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
  if (!row) return false;

  const { reset, failure, resetFailure } = await readSessionRateLimitReset(app, row);
  // Quote the event that stated the reset when one did: a newer reset-less
  // soft-limit signal must not replace the text that explains the park.
  const message = (resetFailure ?? failure)?.message ?? task.rateLimitMessage;
  if (reset === null) return false;

  if (row.status === "active") {
    try {
      await resolveBackend(app, resolveSessionHostId(app, row)).terminate(String(sessionId));
    } catch (err) {
      app.log.warn(
        { err, taskId: task.id, sessionId },
        "task rate-limit park: terminate failed, leaving the session on grace",
      );
      return false;
    }
  }

  // #3234 — beyond the cap: the same terminate guard has already run, so a
  // live process is never left under a removed worktree.
  const maxParkMs = resolveTaskMasterConfig(app).rateLimitMaxParkHours * 3_600_000;
  if (reset.getTime() - Date.now() > maxParkMs) {
    return failBeyondCap(app, task, row, projectId, reset, message);
  }

  let killed: Awaited<ReturnType<typeof killSession>>;
  try {
    killed = await killSession(app, sessionId);
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, sessionId },
      "task rate-limit park: kill failed, leaving the session on grace",
    );
    return false;
  }
  if (!killed) return false;

  const updated = app.db
    .update(tasks)
    .set({
      status: "ready",
      sessionId: null,
      claimedAt: null,
      startedAt: null,
      rateLimitUntil: reset,
      rateLimitMessage: message,
      resumeQueued: task.branchName !== null,
      failureReason: RATE_LIMIT_PARK_REASON,
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "in_progress")))
    .run();
  if (updated.changes === 0) return false;

  recordTaskTransition(app, {
    taskId: task.id,
    projectId,
    from: "in_progress",
    to: "ready",
    via: "rate-limit-park",
    context: { sessionId, rateLimitUntil: reset.toISOString(), message },
  });

  // Tell the issue why the task went quiet. Best-effort and never throws
  // (syncTaskTransition swallows GitHub failures), so it cannot undo the park.
  const project = getProjectById(app, projectId);
  if (project) {
    await syncTaskTransition(
      app,
      {
        ...task,
        status: "ready",
        sessionId: null,
        failureReason: RATE_LIMIT_PARK_REASON,
        rateLimitUntil: reset,
      },
      project,
      "rate_limited",
      { resumeAt: reset, message: message ?? undefined },
    );
  }
  return true;
}

/** #3234 — the reset is beyond the park cap: fail the task, naming the quota
 * and when it returns. Runs behind the same guards as the park (in_progress,
 * inside grace, a turn already over, and the session terminated first). Reuses the no-commits
 * failure path, so the WIP is salvaged, the session killed and the issue told.
 * Not a success flag from `failReviewingGate` (it returns void): the row is
 * re-read to see whether the task actually failed. */
async function failBeyondCap(
  app: FastifyInstance,
  task: ParkTask,
  row: typeof sessions.$inferSelect,
  projectId: number,
  reset: Date,
  message: string | null,
): Promise<boolean> {
  const project = getProjectById(app, projectId);
  if (!project) return false;
  const maxHours = resolveTaskMasterConfig(app).rateLimitMaxParkHours;
  const failureReason = `Provider quota exhausted${message ? `: ${message}` : ""} — resets ${formatResetUtc(reset)}, beyond the ${maxHours}h park limit. Retry once the quota is back.`;
  await failReviewingGate(
    app,
    task,
    row,
    project,
    resolveBackend(app, resolveSessionHostId(app, row)),
    "in_progress",
    failureReason,
    new Date(),
    null,
    { needsHumanReason: "rate-limited", rateLimitUntil: reset, rateLimitMessage: message },
  );
  const after = app.db.select().from(tasks).where(eq(tasks.id, task.id)).get();
  return after?.status === "failed" && after.needsHumanReason === "rate-limited";
}

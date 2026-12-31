import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import type { projects } from "../db/schema.js";
import { commandIsOpencode } from "./hook-adapters/index.js";
import {
  claimTargets,
  quarantinedTarget,
  type QuarantinedTargetInfo,
} from "./runway-quarantine.js";
import { broadcastTaskEvent } from "./task-events.js";
import { resolveOpenCodeModel, resolveRoundModel } from "./task-model-resolve.js";

// Issue #4020 — a quota hold's reason starts with the same "Waiting for "
// prefix as blockedHold and workerSlotWaitDetail, so blockedHold must not
// mistake it for its own when clearing a stale blocker hold.
const QUOTA_HOLD_PREFIX = "Waiting for ";
const QUOTA_HOLD_MARKER = " quota: ";
const QUOTA_HOLD_RESET_MARKER = ", resets ";

export function isQuotaHoldDetail(reason: string | null | undefined): boolean {
  if (typeof reason !== "string" || !reason.startsWith(QUOTA_HOLD_PREFIX)) return false;
  const markerIdx = reason.indexOf(QUOTA_HOLD_MARKER, QUOTA_HOLD_PREFIX.length);
  if (markerIdx < 0) return false;
  return reason.indexOf(QUOTA_HOLD_RESET_MARKER, markerIdx + QUOTA_HOLD_MARKER.length) >= 0;
}

export function quotaHoldDetail(info: QuarantinedTargetInfo): string {
  const reason = info.reason ?? "quota exhausted";
  const reset = info.resetAt !== null ? info.resetAt.toISOString() : "when Runway reports room";
  return `${QUOTA_HOLD_PREFIX}${info.target}${QUOTA_HOLD_MARKER}${reason}${QUOTA_HOLD_RESET_MARKER}${reset}`;
}

/**
 * The Runway quota targets one task's claim would spend (including
 * `opencode/<provider>` when the agent is opencode).
 *
 * A queued resume of a parked round is checked against that round's
 * `roundModels` entry, the model it will spawn on. A re-placement that then
 * drops a host-bound seed is only decided later, so it is gated as the round.
 */
export function taskClaimTargets(
  app: FastifyInstance,
  command: string,
  task: Pick<typeof tasks.$inferSelect, "modelOverride" | "body"> &
    Partial<
      Pick<typeof tasks.$inferSelect, "resumeSeedPrompt" | "resumeRoundReason" | "featureMode">
    >,
): string[] {
  const roundReason = task.resumeSeedPrompt ? task.resumeRoundReason : null;
  return claimTargets(
    app,
    command,
    commandIsOpencode(command)
      ? resolveOpenCodeModel(app, {
          taskModel: task.modelOverride ?? null,
          issueBody: task.body,
          role: "implementer",
          roundModel: resolveRoundModel(app, command, roundReason, task.featureMode),
        })
      : null,
  );
}

/**
 * The first quarantined target of a task's command and model override, or null.
 *
 * Shared by `enqueueTask` and dispatch (`dispatchClaimedTask` /
 * `dispatchQueuedRetry`) so claim and dispatch always evaluate identical
 * targets.
 */
export function resolveQuarantinedTaskTarget(
  app: FastifyInstance,
  command: string,
  task: Pick<typeof tasks.$inferSelect, "modelOverride" | "body"> &
    Partial<
      Pick<typeof tasks.$inferSelect, "resumeSeedPrompt" | "resumeRoundReason" | "featureMode">
    >,
): QuarantinedTargetInfo | null {
  return quarantinedTarget(app, taskClaimTargets(app, command, task));
}

/**
 * Issue #4020 — the Runway quota gate of a `ready` or queued task. Returns a
 * "quota-held" outcome for a `ready` one whose agent is quarantined, and for a
 * queued one when that happened after it was queued (`since > queuedAt`), else
 * null (it may start). A manual claim onto an already-quarantined agent keeps running.
 *
 * Clears any stale quota hold when the quarantine has lifted.
 */
export function runwayQuotaHold(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  command: string,
): { ok: false; reason: "quota-held"; detail: string } | null {
  const heldBy = resolveQuarantinedTaskTarget(app, command, task);
  // `tasks.queuedAt` is stored as integer seconds (drizzle `mode: "timestamp"`),
  // while `heldBy.since` carries millisecond precision. Compare in whole
  // seconds so a manual claim within the same second as the quarantine is not
  // mistakenly treated as preceding it.
  // A `ready` task is not queued at all: any quarantine holds it.
  const holds =
    heldBy !== null &&
    (task.status === "ready" ||
      (heldBy.since !== null &&
        task.queuedAt !== null &&
        Math.floor(heldBy.since.getTime() / 1000) > Math.floor(task.queuedAt.getTime() / 1000)));

  if (holds) {
    const detail = quotaHoldDetail(heldBy);
    if (task.failureReason !== detail || !task.dispatchHeld || task.dispatchFailingSince !== null) {
      const written = app.db
        .update(tasks)
        .set({
          failureReason: detail,
          dispatchHeld: true,
          // A weekly quota can stay exhausted for days; never count it toward
          // the 6 h dispatch give-up clock.
          dispatchFailingSince: null,
        })
        .where(and(eq(tasks.id, task.id), eq(tasks.status, "claimed")))
        .run();
      if (written.changes > 0) {
        app.log.info({ taskId: task.id }, `task dispatch: ${detail} — holding the task`);
        broadcastTaskEvent({
          taskId: task.id,
          projectId: project.id,
          kind: "dispatch",
          ts: Date.now(),
        });
      }
    }
    return { ok: false, reason: "quota-held", detail };
  }

  // Quota is clear (or this task is a manual override of an existing
  // quarantine): drop a hold text left by an earlier sweep.
  if (isQuotaHoldDetail(task.failureReason)) {
    const cleared = app.db
      .update(tasks)
      .set({ failureReason: null, dispatchHeld: false, dispatchFailingSince: null })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "claimed")))
      .run();
    if (cleared.changes > 0) {
      broadcastTaskEvent({
        taskId: task.id,
        projectId: project.id,
        kind: "dispatch",
        ts: Date.now(),
      });
    }
  }
  return null;
}

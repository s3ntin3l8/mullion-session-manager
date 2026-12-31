import { and, eq, gt, isNotNull, or } from "drizzle-orm";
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
import { resolveWorkerModel } from "./task-model-resolve.js";
import { getStoredSettings } from "./settings.js";
import { parseProviderSwitch } from "../shared/provider-switch.js";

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
 * step's model, the one it will spawn on. A re-placement that then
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
    commandIsOpencode(command) ? resolveWorkerModel(app, command, task, roundReason) : null,
  );
}

export type ProviderOut = QuarantinedTargetInfo;

/** The latest reset still ahead per provider, from the usage limits Task Master
 * sessions hit: each parked row's own, and those a row carried when it moved on. */
function sessionLimits(app: FastifyInstance): Map<string, { resetAt: Date; since: Date | null }> {
  const found = new Map<string, { resetAt: Date; since: Date | null }>();
  const add = (command: string, resetAt: Date, since: Date | null) => {
    const known = found.get(command);
    if (resetAt.getTime() > Date.now() && (!known || known.resetAt < resetAt)) {
      found.set(command, { resetAt, since });
    }
  };
  const rows = app.db
    .select({
      command: tasks.agentCommand,
      until: tasks.rateLimitUntil,
      since: tasks.lastRateLimitAt,
      providerSwitch: tasks.providerSwitch,
    })
    .from(tasks)
    .where(or(gt(tasks.rateLimitUntil, new Date()), isNotNull(tasks.providerSwitch)))
    .all();
  for (const row of rows) {
    if (row.command !== null && row.until !== null) add(row.command, row.until, row.since);
    for (const [command, limit] of Object.entries(parseProviderSwitch(row.providerSwitch).outs)) {
      add(command, new Date(limit.until), limit.since === null ? null : new Date(limit.since));
    }
  }
  return found;
}

/**
 * Whether a provider is out for this task, and until when (`resetAt: null` =
 * unknown): Runway reports its quota used up or, with fallback on, a Task
 * Master session on it hit a usage limit whose reset is still ahead.
 */
export function providerOut(
  app: FastifyInstance,
  command: string,
  task: Parameters<typeof taskClaimTargets>[2],
): ProviderOut | null {
  const quota = quarantinedTarget(app, taskClaimTargets(app, command, task));
  if (!getStoredSettings(app.db).taskMaster.providerFallback) return quota;
  const limit = sessionLimits(app).get(command);
  if (!limit || (quota && (quota.resetAt === null || quota.resetAt >= limit.resetAt))) {
    return quota;
  }
  return { target: command, reason: "usage limit", ...limit };
}

/**
 * Issue #4020 — the Runway quota gate of a queued task. Returns a "quota-held"
 * outcome while its agent is quarantined, unless a person started it after that
 * began (`since <= queuedAt`), else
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
  const heldBy = providerOut(app, command, task);
  // `tasks.queuedAt` is stored as integer seconds (drizzle `mode: "timestamp"`),
  // while `heldBy.since` carries millisecond precision. Compare in whole
  // seconds so a manual claim within the same second as the quarantine is not
  // mistakenly treated as preceding it.
  // A task no person started is held by any quarantine, and a session's usage
  // limit (fallback on) holds every task.
  const holds =
    heldBy !== null &&
    (heldBy.reason === "usage limit" ||
      task.queuedAt === null ||
      (heldBy.since !== null &&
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
        .where(and(eq(tasks.id, task.id), eq(tasks.status, "ready")))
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
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "ready")))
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

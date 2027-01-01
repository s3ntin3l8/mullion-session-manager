// #4620 — the reconciler's handling of a feature build's orchestrator, in place
// of the plain "ended turn means finished" rule. The rule itself is
// task-feature-turn.ts's `decideFeatureTurn`. Everything a wait depends on is on
// the task row or re-read each tick, so a restart continues where it was.

import { and, eq, inArray, isNull, lte, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { sessionMessages, sessions, tasks } from "../db/schema.js";
import type { SessionInfo } from "./pty-manager.js";
import { findBranchPreview } from "./preview-registry.js";
import { notifyTaskNeedsAttention } from "./push-delivery.js";
import { readSessionRateLimitReset } from "./rate-limit-reset.js";
import { resolveBackend } from "./session-backend.js";
import { resolveSessionHostId } from "./session-host.js";
import { killSession } from "./session-lifecycle-kill.js";
import {
  defaultDeriveStatusInfo,
  deriveSessionStatus,
  turnEndedOnApiError,
  type SessionStatus,
} from "./session-status.js";
import { getStoredSettings } from "./settings.js";
import { broadcastTaskEvent } from "./task-events.js";
import {
  decideFeatureTurn,
  hasDeclaredDone,
  isChildWorking,
  type FeatureTurnDecision,
} from "./task-feature-turn.js";
import { hasPartAwaitingSlot } from "./task-child-slots.js";
import { MAX_WORKER_NUDGES, nudgesThisSpell } from "./task-nudge.js";
import { promptLiveTaskWorker } from "./task-reseed.js";
import { turnFinishedSinceClaim } from "./task-turn-signals.js";

type TaskRow = typeof tasks.$inferSelect;

export type FeatureStopKind = NonNullable<TaskRow["featureStopKind"]>;

/** How long "nothing declared, no child working" must hold before it is acted
 * on: a child that just finished or exited takes a moment to wake its parent. */
export const FEATURE_IDLE_CONFIRM_MS = 60_000;
/** A finished turn this much later than a rate limit means the orchestrator
 * carried on by itself; an earlier one is the failed turn reading as done. */
const LIMIT_RECOVERED_MS = 60_000;
/** How long a prompt may fail to be typed before a person is asked. */
export const FEATURE_UNTYPABLE_MS = 30 * 60_000;
// Clock skew between a remote worker host and this process.
const SKEW_MS = 5_000;

export const FEATURE_LIMIT_PROMPT =
  "The provider's usage limit should have reset. Continue the feature build where you left off.";

export function buildFeatureNudge(): string {
  return (
    "Your turn ended without saying what happens next, and no child session is working. " +
    "If the feature is complete and committed, run `mullion task done`. If a person has to " +
    "look or decide, run `mullion task stop --kind plan|preview|question --note <text>`. " +
    "Otherwise carry on with the work now."
  );
}

// First tick each task was seen with nothing to wait for, keyed by the turn.
const idleSince = new Map<number, { turn: number; since: number }>();

export function resetFeatureWorkerStateForTests(): void {
  idleSince.clear();
}

/** Makes the task wait for a person and tells them. */
export async function recordFeatureStop(
  app: FastifyInstance,
  task: Pick<TaskRow, "id" | "projectId" | "branchName">,
  kind: FeatureStopKind,
  note: string,
  now: Date = new Date(),
): Promise<boolean> {
  const updated = app.db
    .update(tasks)
    .set({
      featureStopKind: kind,
      featureStopNote: note,
      featureStopAt: now,
      featureDoneAt: null,
      featureLimitUntil: null,
      needsHumanReason: "feature-stop",
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "in_progress")))
    .run();
  if (updated.changes === 0) return false;
  // #4971 — end the branch's preview before anyone hears of the stop: the next
  // "Open preview" then starts one from the newest commit.
  if (kind === "preview" && task.branchName) {
    try {
      const sessionId = findBranchPreview(app, task.projectId, task.branchName)?.sessionId;
      if (sessionId != null) await killSession(app, sessionId);
    } catch (err) {
      app.log.warn({ err, taskId: task.id }, "feature build: ending the preview failed");
    }
  }
  broadcastTaskEvent({ taskId: task.id, projectId: task.projectId, kind: "nudge", ts: Date.now() });
  try {
    await notifyTaskNeedsAttention(
      app,
      task.id,
      `Task #${task.id}: the feature build waits for you`,
    );
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "feature build: notification failed");
  }
  return true;
}

const CLEARED_FEATURE_STOP = {
  featureStopKind: null,
  featureStopNote: null,
  featureStopAt: null,
} as const;

/** The stop is answered: a person, a reply, or a keystroke in the terminal. */
function answeredPatch(task: TaskRow, promptedAt: Date) {
  return {
    ...CLEARED_FEATURE_STOP,
    featurePromptedAt: promptedAt,
    nudgeCount: 0,
    ...(task.needsHumanReason === "feature-stop" ? { needsHumanReason: null } : {}),
  };
}

/** Clears the stop `task` was read with, not one declared since. */
export function answerFeatureStop(app: FastifyInstance, task: TaskRow, promptedAt: Date): void {
  if (task.featureStopAt === null) return;
  app.db
    .update(tasks)
    .set(answeredPatch(task, promptedAt))
    .where(and(eq(tasks.id, task.id), eq(tasks.featureStopAt, task.featureStopAt)))
    .run();
  broadcastTaskEvent({ taskId: task.id, projectId: task.projectId, kind: "nudge", ts: Date.now() });
}

/** `mullion task done`: the next turn end hands the task to review. */
export function recordFeatureDone(app: FastifyInstance, task: TaskRow): void {
  app.db
    .update(tasks)
    .set({
      ...CLEARED_FEATURE_STOP,
      featureLimitUntil: null,
      featureDoneAt: new Date(),
      ...(task.needsHumanReason === "feature-stop" ? { needsHumanReason: null } : {}),
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "in_progress")))
    .run();
  broadcastTaskEvent({ taskId: task.id, projectId: task.projectId, kind: "nudge", ts: Date.now() });
}

/**
 * Whether any child session of `parentSessionId` still works or has news the
 * parent has not received. A child on a host that does not answer counts.
 */
export async function hasBusyChildren(
  app: FastifyInstance,
  parentSessionId: number,
  options: { countQueuedNews?: boolean } = {},
): Promise<boolean> {
  if (options.countQueuedNews ?? true) {
    const queued = app.db
      .select({ id: sessionMessages.id })
      .from(sessionMessages)
      .where(
        and(
          eq(sessionMessages.targetSessionId, parentSessionId),
          inArray(sessionMessages.status, ["queued", "delivering"]),
          or(isNull(sessionMessages.notBefore), lte(sessionMessages.notBefore, Date.now())),
        ),
      )
      .limit(1)
      .get();
    if (queued) return true;
    // #4629 — a part that waits for a slot is news still to come.
    if (hasPartAwaitingSlot(app.db, parentSessionId)) return true;
  }

  const children = app.db
    .select()
    .from(sessions)
    .where(and(eq(sessions.parentSessionId, parentSessionId), eq(sessions.status, "active")))
    .all();
  const byHost = new Map<string, typeof children>();
  for (const child of children) {
    const hostId = resolveSessionHostId(app, child);
    byHost.set(hostId, [...(byHost.get(hostId) ?? []), child]);
  }
  const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  for (const [hostId, rows] of byHost) {
    let live: Record<string, SessionInfo | null>;
    try {
      live = await resolveBackend(app, hostId).liveStatus(
        rows.map((r) => String(r.id)),
        idleThresholdMs,
      );
    } catch (err) {
      app.log.warn({ hostId, err }, "feature build: a child's host is unreachable, waiting");
      return true;
    }
    for (const row of rows) {
      const info = live[String(row.id)];
      const { status } = deriveSessionStatus({
        dbStatus: row.status,
        info: defaultDeriveStatusInfo(info ?? null),
      });
      if (isChildWorking(info, status, Date.now(), { waitForJobs: true })) return true;
    }
  }
  return false;
}

/** Whether the orchestrator is in a wait the stall check must leave alone. */
export async function isFeatureWorkerWaiting(
  app: FastifyInstance,
  task: TaskRow,
): Promise<boolean> {
  if (task.featureStopAt !== null || task.featureLimitUntil !== null) return true;
  return task.sessionId !== null && (await hasBusyChildren(app, task.sessionId));
}

interface SweepArgs {
  app: FastifyInstance;
  task: TaskRow;
  session: typeof sessions.$inferSelect;
  info: SessionInfo;
  derivedStatus: SessionStatus;
  shellTail: boolean;
  connectionGivenUp: boolean;
  graceMinutes: number;
  now: Date;
  /** The ordinary handoff to `reviewing`. */
  handoff: () => Promise<void>;
}

/**
 * The orchestrator's session and its children are kept through a rate limit,
 * and it is prompted once when the limit should be over. Returns true while
 * the sweep has nothing else to do for this task.
 */
async function handleRateLimit(args: SweepArgs): Promise<boolean> {
  const { app, task, session, info, derivedStatus, graceMinutes, now } = args;
  const limited = info.errorState === "api_error" && info.errorDetail === "rate_limit";
  const failedAt = info.errorAt ?? now.getTime();
  const isNew =
    limited && (task.featureLimitSeenAt === null || failedAt > task.featureLimitSeenAt.getTime());

  if (isNew) {
    task.featureLimitSeenAt = new Date(failedAt);
    // A turn that failed is never "done". A person's stop already waits.
    task.featureDoneAt = null;
    task.featureLimitUntil =
      task.featureStopAt !== null
        ? null
        : new Date(now.getTime() + Math.max(graceMinutes, 1) * 60_000);
  }
  if (task.featureLimitUntil === null) {
    if (isNew) saveLimit(app, task);
    return false;
  }

  // Carried on by itself (a child's wake, a person): nothing to prompt.
  if (
    !limited &&
    derivedStatus === "finished" &&
    info.workFinishedAt !== null &&
    task.featureLimitSeenAt !== null &&
    info.workFinishedAt > task.featureLimitSeenAt.getTime() + LIMIT_RECOVERED_MS
  ) {
    task.featureLimitUntil = null;
    saveLimit(app, task);
    return false;
  }

  // The stated reset wins over the grace period, also when it is stored late.
  const { reset } = await readSessionRateLimitReset(app, session);
  if (reset !== null) task.featureLimitUntil = reset;
  saveLimit(app, task);
  if (now.getTime() < task.featureLimitUntil.getTime()) return true;

  const outcome = await promptLiveTaskWorker(app, task, FEATURE_LIMIT_PROMPT, "feature limit");
  if (outcome !== "typed") {
    // The budget is paused while this waits, so it must not wait for good.
    const waited = now.getTime() - task.featureLimitUntil.getTime();
    if (outcome === "unsupported" || waited >= FEATURE_UNTYPABLE_MS) {
      await recordFeatureStop(
        app,
        task,
        "question",
        "The usage limit should have reset, but the orchestrator cannot be typed into.",
        now,
      );
    }
  } else {
    app.db
      .update(tasks)
      .set({ featureLimitUntil: null, featurePromptedAt: now })
      .where(eq(tasks.id, task.id))
      .run();
  }
  return true;
}

function saveLimit(app: FastifyInstance, task: TaskRow): void {
  app.db
    .update(tasks)
    .set({
      featureDoneAt: task.featureDoneAt,
      featureLimitUntil: task.featureLimitUntil,
      featureLimitSeenAt: task.featureLimitSeenAt,
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "in_progress")))
    .run();
}

export async function sweepFeatureWorker(args: SweepArgs): Promise<void> {
  const { app, info, derivedStatus, shellTail, connectionGivenUp, now } = args;
  // Re-read: an op or a reply may have landed since the tick's snapshot.
  const task = app.db.select().from(tasks).where(eq(tasks.id, args.task.id)).get();
  if (!task || task.status !== "in_progress" || task.sessionId !== args.task.sessionId) return;
  // Keeps the budget counted at the top of the tick.
  task.budgetUsedMs = args.task.budgetUsedMs;

  // Submitted input, not any key: looking around the terminal answers nothing.
  if (
    task.featureStopAt !== null &&
    typeof info.lastSubmitAt === "number" &&
    info.lastSubmitAt > task.featureStopAt.getTime() + SKEW_MS
  ) {
    answerFeatureStop(app, task, new Date(info.lastSubmitAt));
    return;
  }

  if (await handleRateLimit({ ...args, task })) return;

  const errored = connectionGivenUp || turnEndedOnApiError(derivedStatus);
  if (errored && task.featureDoneAt !== null) {
    task.featureDoneAt = null;
    app.db.update(tasks).set({ featureDoneAt: null }).where(eq(tasks.id, task.id)).run();
  }
  const finished = derivedStatus === "finished" && turnFinishedSinceClaim(info, task);
  if (!errored && !finished && !shellTail) return;
  const endedAt = (errored ? info.errorAt : info.workFinishedAt) ?? 0;
  // The turn that ended before Mullion's last prompt is already answered.
  const promptedAt = Math.max(
    task.featurePromptedAt?.getTime() ?? 0,
    nudgesThisSpell(task) > 0 ? (task.lastNudgedAt?.getTime() ?? 0) : 0,
  );
  if (info.agentTurnInFlight === true || (promptedAt > 0 && endedAt <= promptedAt)) return;

  // `done` is called inside a turn, so only a turn ending after it counts.
  // A child busy again means work was started after it.
  const done =
    !errored &&
    hasDeclaredDone(task) &&
    endedAt >= (task.featureDoneAt?.getTime() ?? 0) - SKEW_MS &&
    !(await hasBusyChildren(app, task.sessionId!, { countQueuedNews: false }));
  const stopped = task.featureStopAt !== null;
  const decision: FeatureTurnDecision = decideFeatureTurn({
    done,
    stopped,
    childrenBusy: !done && !stopped && (await hasBusyChildren(app, task.sessionId!)),
    nudgesSent: connectionGivenUp ? MAX_WORKER_NUDGES : nudgesThisSpell(task),
    maxNudges: MAX_WORKER_NUDGES,
  });

  if (decision === "handoff") return args.handoff();
  if (decision === "wait-person" || decision === "wait-children") {
    idleSince.delete(task.id);
    return;
  }

  const seen = idleSince.get(task.id);
  if (seen?.turn !== endedAt) {
    idleSince.set(task.id, { turn: endedAt, since: now.getTime() });
    return;
  }
  if (now.getTime() - seen.since < FEATURE_IDLE_CONFIRM_MS) return;

  if (decision === "stop-for-person") {
    idleSince.delete(task.id);
    await recordFeatureStop(
      app,
      task,
      "question",
      connectionGivenUp
        ? "The orchestrator lost the model provider and could not be continued."
        : "The orchestrator ended its turn without saying what happens next, " +
            `${MAX_WORKER_NUDGES} reminders did not change that.`,
      now,
    );
    return;
  }

  const outcome = await promptLiveTaskWorker(app, task, buildFeatureNudge(), "feature nudge");
  if (outcome !== "typed") {
    if (outcome === "unsupported" || now.getTime() - seen.since >= FEATURE_UNTYPABLE_MS) {
      idleSince.delete(task.id);
      await recordFeatureStop(
        app,
        task,
        "question",
        "The orchestrator ended its turn without a next step and cannot be typed into.",
        now,
      );
    }
    return;
  }
  idleSince.delete(task.id);
  app.db
    .update(tasks)
    .set({ nudgeCount: nudgesThisSpell(task) + 1, lastNudgedAt: now })
    .where(eq(tasks.id, task.id))
    .run();
  broadcastTaskEvent({ taskId: task.id, projectId: task.projectId, kind: "nudge", ts: Date.now() });
}

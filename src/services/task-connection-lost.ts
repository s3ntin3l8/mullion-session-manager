// A worker whose turn ended because its CLI lost the model provider for a
// moment is not done and has not given up: it sits alive at its prompt. Wait,
// then type a short "continue", up to MAX_CONNECTION_RETRIES times per
// in_progress spell, before the reviewing gate gets to decide (#4360).
//
// The state lives on the task row, not on the session: the session's error
// state is cleared by a TTL, by typing into it and by a restart.

import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import type { SessionInfo } from "./pty-manager.js";
import type { SessionStatus } from "./session-status.js";
import { broadcastTaskEvent } from "./task-events.js";
import { promptLiveTaskWorker } from "./task-reseed.js";

/** Delay before each attempt, measured from the error. */
export const CONNECTION_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 5 * 60_000] as const;

export const MAX_CONNECTION_RETRIES = CONNECTION_RETRY_DELAYS_MS.length;

/** How long to wait on a typed continuation whose old error is still showing. */
const CONTINUATION_PICKUP_MS = 10 * 60_000;

/** Clock skew between a remote worker host and this process. */
const CLOCK_SKEW_TOLERANCE_MS = 5_000;

const TRANSIENT_DETAILS: ReadonlySet<string> = new Set([
  // Claude Code's StopFailure.
  "server_error",
  "overloaded",
  "unknown",
  // opencode's catch-all provider failures. Auth, no-route (unknown model),
  // content-filter, invalid-request and invalid-output are not transient.
  "provider.error",
  "provider.unknown",
]);

// agy has no error type, only the provider's text, which leads with the gRPC
// status: "UNAVAILABLE (code 503): …".
const TRANSIENT_STATUS_TEXT = /^(?:UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED) \(code \d{3}\)/;

/** Whether an API error is worth continuing past. `rate_limit` has its own
 * grace and park paths and never reaches this. */
export function isTransientApiError(errorDetail: string | null): boolean {
  if (errorDetail === null) return false;
  return TRANSIENT_DETAILS.has(errorDetail) || TRANSIENT_STATUS_TEXT.test(errorDetail);
}

export function buildConnectionLostMessage(): string {
  return (
    "The connection to the model was lost. The work in the worktree is intact: " +
    "continue where you stopped."
  );
}

type TaskRow = typeof tasks.$inferSelect;

/** Written with every new `claimedAt`: a lost connection belongs to the spell
 * it happened in, and the skew tolerance below could otherwise carry it over. */
export const NO_LOST_CONNECTION = {
  connectionLostAt: null,
  connectionLostDetail: null,
  connectionRetryPending: false,
} as const;

/** The attempts sent in the task's CURRENT in_progress spell. */
export function connectionRetriesThisSpell(
  task: Pick<TaskRow, "claimedAt" | "connectionRetryCount" | "connectionRetryAt">,
): number {
  if (task.connectionRetryAt === null || task.claimedAt === null) return 0;
  return task.connectionRetryAt.getTime() >= task.claimedAt.getTime()
    ? task.connectionRetryCount
    : 0;
}

function isInSpell(at: number, task: Pick<TaskRow, "claimedAt">): boolean {
  return task.claimedAt !== null && at >= task.claimedAt.getTime() - CLOCK_SKEW_TOLERANCE_MS;
}

/** A lost connection of the CURRENT spell that no continuation has answered. An
 * earlier round's leftover flag must not count. */
export function hasUnansweredLostConnection(
  task: Pick<TaskRow, "claimedAt" | "connectionLostAt" | "connectionRetryPending">,
): boolean {
  return (
    task.connectionRetryPending &&
    task.connectionLostAt !== null &&
    isInSpell(task.connectionLostAt.getTime(), task)
  );
}

/** Writes to the row and to the tick's snapshot, which the gate reads next. */
function save(app: FastifyInstance, task: TaskRow, fields: Partial<TaskRow>): void {
  app.db.update(tasks).set(fields).where(eq(tasks.id, task.id)).run();
  Object.assign(task, fields);
}

function ringBoard(task: TaskRow): void {
  broadcastTaskEvent({ taskId: task.id, projectId: task.projectId, kind: "nudge", ts: Date.now() });
}

/** Something is running in the session, so nothing may be typed into it. Only
 * meaningful without a live API error, which says the turn is over. */
function isTurnRunning(info: SessionInfo, derivedStatus: SessionStatus): boolean {
  return (
    info.agentTurnInFlight === true ||
    info.activity === "working" ||
    derivedStatus === "working" ||
    info.subagentCount > 0 ||
    Boolean(info.toolInFlight)
  );
}

/**
 * `hold` — the sweep has nothing else to do for this task this tick.
 * `give-up` — a lost connection cannot be continued; the reviewing gate decides.
 * `proceed` — nothing to do with a lost connection.
 */
export type ConnectionLostDecision = "hold" | "give-up" | "proceed";

export async function handleLostConnection(
  app: FastifyInstance,
  task: TaskRow,
  info: SessionInfo | null,
  derivedStatus: SessionStatus,
  now: Date,
): Promise<ConnectionLostDecision> {
  if (task.status !== "in_progress" || info === null || info.alive === false) return "proceed";
  const liveError = info.errorState === "api_error";

  if (liveError) {
    // `errorTransient` is the CLI plugin's own verdict, for a failure whose
    // detail is free text (#4399).
    const transient = info.errorTransient === true || isTransientApiError(info.errorDetail);
    if (info.errorDetail === "rate_limit" || !transient) {
      // A different failure superseded the lost connection.
      if (task.connectionLostAt !== null) {
        save(app, task, { connectionLostAt: null, connectionRetryPending: false });
      }
      return "proceed";
    }
    const errorAt = info.errorAt;
    if (
      errorAt !== null &&
      errorAt !== task.connectionLostAt?.getTime() &&
      isInSpell(errorAt, task)
    ) {
      save(app, task, {
        connectionLostAt: new Date(errorAt),
        connectionLostDetail: info.errorDetail,
        connectionRetryPending: true,
      });
    }
  }

  const lostAt = task.connectionLostAt?.getTime();
  if (lostAt === undefined || !isInSpell(lostAt, task)) return "proceed";

  // A hook showed the agent running after the error. It clears the error long
  // before the output is sustained enough for the checks below to see a turn.
  const resumed = (info.turnResumedAt ?? 0) > lostAt;

  if (!liveError) {
    // A turn that ended after the error ended normally: the count starts over.
    if (info.lastTurnEndedAt !== null && info.lastTurnEndedAt > lostAt) {
      save(app, task, {
        connectionRetryCount: 0,
        connectionLostAt: null,
        connectionRetryPending: false,
      });
      ringBoard(task);
      return "proceed";
    }
    // The CLI carried on by itself, or a typed continuation is running.
    if (resumed || isTurnRunning(info, derivedStatus)) return "proceed";
  }

  if (!task.connectionRetryPending) {
    // Typed already. An error still showing is the old one, not a new failure.
    const waited = now.getTime() - (task.connectionRetryAt?.getTime() ?? 0);
    return liveError && waited < CONTINUATION_PICKUP_MS ? "hold" : "proceed";
  }

  const sent = connectionRetriesThisSpell(task);
  if (sent >= MAX_CONNECTION_RETRIES) return "give-up";
  if (now.getTime() < lostAt + CONNECTION_RETRY_DELAYS_MS[sent]) return "hold";

  // Claim the attempt before typing: a second tick, or a Reject, Retry or
  // Cancel that landed since this tick read the row, changes nothing here.
  const before = {
    connectionRetryCount: task.connectionRetryCount,
    connectionRetryAt: task.connectionRetryAt,
    connectionRetryPending: true,
  };
  const claim = {
    connectionRetryCount: sent + 1,
    connectionRetryAt: now,
    connectionRetryPending: false,
  };
  const claimed = app.db
    .update(tasks)
    .set(claim)
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "in_progress"),
        eq(tasks.sessionId, task.sessionId!),
        eq(tasks.claimedAt, task.claimedAt!),
        eq(tasks.connectionRetryPending, true),
        eq(tasks.connectionRetryCount, task.connectionRetryCount),
      ),
    )
    .run();
  if (claimed.changes === 0) return "hold";

  const outcome = await promptLiveTaskWorker(
    app,
    task,
    buildConnectionLostMessage(),
    "task connection lost",
  );
  if (outcome !== "typed") {
    save(app, task, before);
    return "give-up";
  }
  Object.assign(task, claim);
  ringBoard(task);
  app.log.info(
    { taskId: task.id, attempt: sent + 1, max: MAX_CONNECTION_RETRIES },
    "task connection lost: typed a continuation into the worker",
  );
  return "hold";
}

// Claiming: a person's "start this task". It only sets the mark on the `ready`
// row (`queuedAt`); the sweep (task-dispatch.ts) starts the worker when it can.
import { carryProviderLimit } from "./task-provider.js";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { proposalBlocksRun } from "./task-proposal.js";
import { featureBuildHold } from "./task-feature-hold.js";
import { agentChangeModelClears } from "./task-model-patch.js";
import { resolveAgentCommand } from "./task-agent-resolve.js";
import { providerOut } from "./task-runway-hold.js";
import { broadcastTaskEvent } from "./task-events.js";
import { requestStart } from "./task-claim-request.js";

export type ClaimTaskOutcome =
  | { ok: true; task: typeof tasks.$inferSelect }
  | {
      ok: false;
      reason: "not-found" | "not-ready" | "archived" | "feature-held";
      detail?: string;
    };

/**
 * A claim is never refused for a full queue, a quarantined agent or one with no
 * seed channel: a person is present. Only the auto-claim sweep skips those.
 * `agent`/`reviewAgent` overrides are stored on the row for the start to read.
 */
export async function claimTask(
  app: FastifyInstance,
  taskId: number,
  opts: { agent?: string | null; reviewAgent?: string | null } = {},
): Promise<ClaimTaskOutcome> {
  const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  if (!task) return { ok: false, reason: "not-found" };
  const [project] = app.db.select().from(projects).where(eq(projects.id, task.projectId)).all();
  if (!project) return { ok: false, reason: "not-found" };

  // A task from Mullion's own bot that no human has approved (or that was
  // edited after approval) must not start, whoever asks.
  if (proposalBlocksRun(task)) {
    return {
      ok: false,
      reason: "not-ready",
      detail: "Task was filed by Mullion and needs a human Approve before it can run",
    };
  }
  // An archived task that no merge superseded is un-archived by a claim.
  if (task.archivedAt && task.supersededAt !== null) {
    return { ok: false, reason: "archived", detail: "Task is archived and cannot be claimed" };
  }

  const command = resolveAgentCommand(app, {
    taskAgent: opts.agent !== undefined ? opts.agent : task.agent,
    issueBody: task.body,
    projectDefaultAgent: project.defaultAgent,
  });
  // Issue #29 — a human may know the quota recovered: logged, not refused.
  const heldBy = providerOut(app, command, task);
  if (heldBy !== null) {
    app.log.warn(
      { agent: heldBy.target, reason: heldBy.reason },
      "[task-claim] claiming a quarantined agent manually — the provider is out of quota",
    );
  }

  const patch: Partial<typeof tasks.$inferInsert> = {
    queuedAt: new Date(),
    rateLimitUntil: null,
    rateLimitMessage: null,
    ...carryProviderLimit(app, task),
    failureReason: null,
    archivedAt: null,
    dispatchFailingSince: null,
    dispatchHeld: false,
    ...agentChangeModelClears(app, task, project, opts),
  };
  if (opts.agent !== undefined) patch.agent = opts.agent;
  if (opts.reviewAgent !== undefined) patch.reviewAgent = opts.reviewAgent;

  const refused = app.db.transaction((tx): ClaimTaskOutcome | null => {
    const [current] = tx.select().from(tasks).where(eq(tasks.id, taskId)).all();
    if (current?.status !== "ready" || current.queuedAt !== null) {
      const detail =
        current?.status === "ready"
          ? "Task is already queued"
          : `Task is not ready (status: ${current?.status ?? "unknown"})`;
      return { ok: false, reason: "not-ready", detail };
    }
    const featureHeld = featureBuildHold(tx, current);
    if (featureHeld !== null) return { ok: false, reason: "feature-held", detail: featureHeld };
    tx.update(tasks)
      .set(patch)
      .where(and(eq(tasks.id, taskId), eq(tasks.status, "ready"), isNull(tasks.sessionId)))
      .run();
    return null;
  });
  if (refused) return refused;

  broadcastTaskEvent({ taskId, projectId: project.id, kind: "queue", ts: Date.now() });
  requestStart(app);
  const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  return { ok: true, task: row };
}

/**
 * #2292 — the 409 a Retry returns for a task copy that a project merge
 * superseded. It has to explain why, or "Retry did nothing" reads like a bug.
 */
export const SUPERSEDED_RETRY_DETAIL =
  "This task's copy was superseded by a project merge — another task now owns the issue, so retrying it would start a duplicate worker.";

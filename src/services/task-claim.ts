import { and, eq, isNull } from "drizzle-orm";
import { proposalBlocksRun } from "./task-proposal.js";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
// createSessionRecord/withLiveStatus are pure business logic, filed under
// services/ (session-lifecycle.ts/session-live-info.ts) precisely so a
// service can reuse them directly rather than reaching into routes/ — see
// those files' own doc comments for the createSessionRecord/killSession and
// buildLiveInfo/withLiveInfo/withLiveStatus split.
import { featureBuildHold } from "./task-feature-hold.js";
import { modelFamily, resolveTaskModelPatch } from "./task-model-patch.js";

// Re-exported: task-dispatch.ts (the give-up) and task-retry.ts (the
// no-branch refusal) call it through task-claim.ts's own surface.
export { failQueuedTask } from "./task-queue-fail.js";
import { deriveTaskBranchName, deriveWorktreePath } from "./git-worktree.js";
import { abandonedBranchNames, abandonedBranchesOf } from "../shared/abandoned-branches.js";
import { recordTaskTransition } from "./task-state.js";
import {
  resolveAgentCommand,
  commandSupportsSeed,
  workerAgentPinned,
} from "./task-agent-resolve.js";
import { CODEX_TRUST_HOLD_DETAIL } from "./task-codex-trust-hold.js";
export { CODEX_TRUST_HOLD_DETAIL };
import { syncTaskTransition } from "./task-github-sync.js";
import { resolveQuarantinedTaskTarget } from "./task-runway-hold.js";
import { nextBoardOrder } from "./task-store.js";
import { placeInColumn } from "./task-queue-place.js";

export type EnqueueTaskOutcome =
  // `queueNotice` says why the task did not land at `beforeTaskId`.
  | { ok: true; task: typeof tasks.$inferSelect; queueNotice: string | null }
  | {
      ok: false;
      reason:
        | "not-found"
        | "not-ready"
        | "archived"
        | "no-seed-channel"
        | "agent-quarantined"
        | "feature-held";
      detail?: string;
    };

/**
 * Task-claim queueing (rate-limit-storm fix) — `claimTask` used to reserve
 * (cap-check + status flip) and spawn (worktree + session) as one atomic
 * unit, which meant a claim past capacity had to be REJECTED with a 429:
 * there was no state that meant "accepted, but not started yet." Splitting
 * that into `enqueueTask` (this function) and `dispatchClaimedTask` (below)
 * makes "claimed" that state — every manual claim now succeeds
 * unconditionally and waits for `dispatchClaimedTask` to actually spawn it,
 * called either by task-dispatch.ts's opportunistic hook (fires off
 * task-state.ts's recordTaskTransition, see there) or its periodic sweep
 * off the task-watcher tick.
 *
 * `auto` still distinguishes a human clicking Claim from the watcher's
 * autonomous sweep for exactly one thing: a manual claim still queues even
 * when the resolved agent has no seed-delivery channel (the human is
 * present and can paste the prompt in themselves once it starts), but an
 * autonomous claim refuses to even queue rather than eventually spawning an
 * agent with silently no instructions at all.
 *
 * `agent`/`reviewAgent` overrides are persisted onto the row HERE, at
 * enqueue time — not held in a closure until dispatch, which may run in an
 * entirely separate call (a different tick, possibly after a process
 * restart). `dispatchClaimedTask` reads them back off the row exactly the
 * way this function used to read `opts.agent ?? task.agent` at call time.
 *
 * `worktreePath`/`branchName` are stamped here too, before anything is
 * created on disk (independent review, PR #476, predating the queue split)
 * — `plugins/task-watcher.ts`'s boot-time orphan sweep computes "orphan" as
 * "on disk, but not referenced by any non-terminal task's `worktreePath`,"
 * so a task must be DB-visibly claimed with its future path already
 * recorded before that path exists, not after. The queue makes this
 * predicted-but-not-yet-real window last far longer than before (a task can
 * now sit "claimed" for the queue's entire depth, not just the time it
 * takes to spawn) — safe only because `ACTIVE_WORKTREE_STATUSES`
 * (plugins/task-watcher.ts) already includes "claimed".
 */
export async function enqueueTask(
  app: FastifyInstance,
  taskId: number,
  opts: {
    auto: boolean;
    agent?: string | null;
    reviewAgent?: string | null;
    /** Queue directly before this task, while it is still `claimed`. */
    beforeTaskId?: number | null;
    /**
     * #4567 — when auto-claim read who holds which file. A resume is queued as
     * of then, so a task that started since is one it still waits for.
     */
    overlapCheckedAt?: Date;
  },
): Promise<EnqueueTaskOutcome> {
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

  // An archived task is off the board for good (a merged-away project's
  // superseded copy, say) — claiming it would start a duplicate worker. A
  // human's explicit Claim of an archived task that no merge superseded is the
  // exception: it un-archives it (the reservation below clears archivedAt).
  const unarchiveOnClaim = opts.auto !== true && task.supersededAt === null;
  if (task.archivedAt && !unarchiveOnClaim) {
    return { ok: false, reason: "archived", detail: "Task is archived and cannot be claimed" };
  }

  const effectiveAgent = opts.agent !== undefined ? opts.agent : task.agent;
  // Issue #2491 — an agent change made through this path bypasses the PATCH
  // route, so drop a task-level model the new agent family cannot take here.
  const agentChangeModelPatch = agentChangeModelClears(app, task, project, opts);

  const command = resolveAgentCommand(app, {
    taskAgent: effectiveAgent,
    issueBody: task.body,
    projectDefaultAgent: project.defaultAgent,
  });
  const seedCapable = commandSupportsSeed(command);
  if (!seedCapable && opts.auto) {
    return {
      ok: false,
      reason: "no-seed-channel",
      detail: `The resolved agent (${command}) can't receive an initial prompt — refusing to auto-claim with no instructions. Claim manually instead.`,
    };
  }

  // Issue #29 — the Runway quota check, BEFORE anything is reserved.
  //
  // This is the point the whole feature exists for: a task whose agent's
  // provider is out of quota must not be claimed, because claiming it takes
  // a concurrency slot it cannot use and then fails later for a reason the
  // operator cannot see.
  //
  // The agent is known here — `command` is the resolved CLI — and nothing
  // has been persisted yet, so refusing here costs nothing.
  //
  // A MANUAL claim is not refused: a human is present, they may know the
  // quota recovered, and refusing a deliberate act would be worse than
  // letting it fail. It is logged instead.
  //
  // Issue #2054 — opencode spends several providers' quota, so for it the
  // model this claim would run is resolved first and its provider
  // (`opencode/<provider>`) is checked alongside the bare agent.
  const heldBy = resolveQuarantinedTaskTarget(app, command, task);
  if (heldBy !== null) {
    if (opts.auto) {
      return {
        ok: false,
        reason: "agent-quarantined",
        detail: `The resolved agent (${heldBy.target}) is out of quota (${heldBy.reason ?? "quota exhausted"}) — refusing to auto-claim.`,
      };
    }
    app.log.warn(
      { agent: heldBy.target, reason: heldBy.reason },
      "[task-claim] claiming a quarantined agent manually — the provider is out of quota",
    );
  }

  // Derive the branch name through deriveTaskBranchName (git-worktree.ts)
  // so the shape is owned in one place. The id is in the name for
  // uniqueness (issueNumber is nullable — every local task shares NULL),
  // and the title-slug makes the branch self-describing in `git branch`
  // and on the GitHub PR header. Frozen at claim time — title edits after
  // claim do NOT rename the branch.
  //
  // Issue #3229 — a task whose "Start fresh" abandoned a branch gets a name
  // of its own (an `-attempt-<n>` suffix): the abandoned branch keeps the
  // commits on the host it was left on, and this claim must not land on the
  // same name — the claim's orphan-clear would delete that branch, and the
  // only copy of the worker's commits with it.
  const branchName = deriveTaskBranchName(task, {
    avoid: abandonedBranchNames(abandonedBranchesOf(task)),
  });
  const predictedWorktreePath = deriveWorktreePath(project.cwd, branchName);

  let queueNotice: string | null = null;
  const reserved = app.db.transaction((tx) => {
    const [current] = tx.select().from(tasks).where(eq(tasks.id, taskId)).all();
    if (current?.archivedAt && !unarchiveOnClaim)
      return { reserved: false as const, archived: true as const };
    if (!current || current.status !== "ready") {
      return { reserved: false as const, currentStatus: current?.status };
    }
    // #4619 — inside the reservation, so a feature build that starts alongside
    // either sees this claim or is seen by it.
    const featureHeld = featureBuildHold(tx, current);
    if (featureHeld !== null) return { reserved: false as const, featureHeld };
    const keptBranch = current.resumeQueued === true ? current.branchName : null;
    const patch: Partial<typeof tasks.$inferInsert> = {
      status: "claimed",
      // Back of the queue, so nothing already waiting is overtaken. Auto-claim
      // walks "ready" top-down, which keeps the order between those it takes.
      // Only a drop on the board (`beforeTaskId`) asks for another place.
      boardOrder: nextBoardOrder(tx, "claimed"),
      queuedAt: (keptBranch !== null && opts.overlapCheckedAt) || new Date(),
      resumeQueued: keptBranch !== null,
      worktreePath: keptBranch !== null ? current.worktreePath : predictedWorktreePath,
      branchName: keptBranch ?? branchName,
      rateLimitUntil: null,
      rateLimitMessage: null,
      failureReason: null,
      archivedAt: null,
      dispatchFailingSince: null,
      dispatchHeld: false,
      // Issue #3194 — a fresh claim is not waiting for any host: the markers
      // that exempt a waiting retry from the 6-hour give-up (and that offer
      // "Start fresh") are dropped here, so a row that somehow carried them
      // into a new claim cannot ride them into a second wait.
      retryHostId: null,
      retryStrandedOnHost: false,
      // #3809 — a kept branch is a park's resume, and keeps the interrupted
      // round's seed for dispatchQueuedRetry. A fresh claim is a new spell:
      // a marker left on the row must not ride into it.
      ...(keptBranch === null ? { resumeSeedPrompt: null } : {}),
    };
    if (opts.agent !== undefined) patch.agent = opts.agent;
    if (opts.reviewAgent !== undefined) patch.reviewAgent = opts.reviewAgent;
    Object.assign(patch, agentChangeModelPatch);
    tx.update(tasks)
      .set(patch)
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.status, "ready"),
          ...(unarchiveOnClaim ? [] : [isNull(tasks.archivedAt)]),
        ),
      )
      .run();
    // After the status write, which clears the flag. A target that has left
    // the queue leaves the task at the back.
    if (opts.beforeTaskId != null) {
      const target = { beforeTaskId: opts.beforeTaskId };
      queueNotice = placeInColumn(tx, taskId, "claimed", target)?.notice ?? null;
    }
    return { reserved: true as const };
  });

  if (!reserved.reserved) {
    // Archived between the pre-check above and this transaction.
    if ("archived" in reserved) {
      return { ok: false, reason: "archived", detail: "Task is archived and cannot be claimed" };
    }
    if ("featureHeld" in reserved) {
      return { ok: false, reason: "feature-held", detail: reserved.featureHeld };
    }
    return {
      ok: false,
      reason: "not-ready",
      detail: `Task is not ready (status: ${reserved.currentStatus ?? "unknown"})`,
    };
  }

  const [queuedRow] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  recordTaskTransition(app, {
    taskId,
    projectId: project.id,
    from: "ready",
    to: "claimed",
    via: opts.auto ? "auto-claim-queue" : "claim-queue",
    context: { auto: opts.auto },
  });

  // Fire-and-forget, same reasoning as the old claimTask's own sync call
  // (still below, on dispatchClaimedTask's success — this is the "claimed"
  // half only). No sessionId/worktreePath/agentCommand yet — those don't
  // exist until dispatch.
  void syncTaskTransition(app, { ...task, status: "claimed" }, project, "claimed");

  return { ok: true, task: queuedRow, queueNotice };
}

export { capDetail, TASK_LAUNCH_NEEDS, type DispatchTaskOutcome } from "./task-claim-types.js";
export { dispatchClaimedTask } from "./task-claim-dispatch.js";
export { dispatchQueuedRetry, type RetryTaskOutcome } from "./task-claim-retry.js";

/**
 * #2292 — the refusal a Retry returns for a task copy that a project merge
 * superseded. It is a 409 from `POST /api/tasks/:id/retry` (routes/tasks.ts
 * maps the outcome reason).
 *
 * It has to explain WHY, because the row on the board looks like any other
 * `failed` task: without this, "Retry did nothing" reads like a bug.
 *
 * It lives HERE, not beside the merge's own wording (task-supersede.ts):
 * `enqueueRetry` (task-retry.ts), which returns it, already fans out to a
 * long list of modules, and an import added only for one string would widen
 * that coupling for no reason.
 */
export const SUPERSEDED_RETRY_DETAIL =
  "This task's copy was superseded by a project merge — another task now owns the issue, so retrying it would start a duplicate worker.";

// Issue #2491 — the task-level model columns a claim/retry-time agent change
// must clear (an opencode `provider/model` does not fit a codex worker).
// Two triggers: an explicit agent/reviewAgent in `opts` (the PATCH route's
// family rule), and a worker family that no longer matches the one the task
// last ran under (`task.agentCommand`) — e.g. the project default agent
// changed between a failure and a bare retry. An unknown project fails open.
// Only agent fields are passed to the resolver, so its `{ error }` arm is
// unreachable here and is treated as "nothing to clear".
export function agentChangeModelClears(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  opts: { agent?: string | null; reviewAgent?: string | null },
): Partial<typeof tasks.$inferInsert> {
  const patch: Partial<typeof tasks.$inferInsert> = {};
  if (opts.agent !== undefined || opts.reviewAgent !== undefined) {
    const resolved = resolveTaskModelPatch(app, task, project, {
      agent: opts.agent,
      reviewAgent: opts.reviewAgent,
    });
    if ("patch" in resolved) Object.assign(patch, resolved.patch);
  }
  // Drift only happens when no explicit agent pins the worker: a pinned agent
  // means the stored override was validated against it (the PATCH route), so
  // `agentCommand` (the LAST run's worker) being stale must not wipe it.
  const effectiveAgent = opts.agent !== undefined ? opts.agent : task.agent;
  if (
    task.agentCommand !== null &&
    (task.modelOverride || task.smallModelOverride) &&
    !workerAgentPinned(effectiveAgent)
  ) {
    const next = resolveAgentCommand(app, {
      taskAgent: effectiveAgent,
      issueBody: task.body,
      projectDefaultAgent: project.defaultAgent,
    });
    if (modelFamily(next) !== modelFamily(task.agentCommand)) {
      if (task.modelOverride) patch.modelOverride = null;
      if (task.smallModelOverride) patch.smallModelOverride = null;
    }
  }
  return patch;
}

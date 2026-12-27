// The steps a first start (task-claim-dispatch.ts) and a queued retry
// (task-claim-retry.ts) share. Each of those stays its own short flow: where
// they differ on purpose (host choice, holds, worktree, release) is theirs.
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { sessions, tasks, type projects } from "../db/schema.js";
import { describePreparing, takeFailedMaterialize } from "./checkout-materialize.js";
import { codexTrustHold } from "./task-codex-trust-hold.js";
import { claimHostStep, hostUpdatingReason } from "./host-holds.js";
import { getHostRow } from "./host-registry.js";
import { parseHostCwds, projectCwdOnHost } from "./placement.js";
import { createSessionRecord, killSession } from "./session-lifecycle.js";
import {
  resolveSessionHostId,
  taskWorkerSessionName,
  withLiveStatus,
} from "./session-live-info.js";
import { resolveBackend, resolveSessionsDirWithFallback } from "./session-backend.js";
import { getStoredSettings } from "./settings.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { resolveWorkerSpawnModels } from "./task-model-resolve.js";
import { freshBudget } from "./task-budget.js";
import { NO_LOST_CONNECTION } from "./task-connection-lost.js";
import { countSlots } from "./task-slot-usage.js";
import { runwayQuotaHold } from "./task-runway-hold.js";
import { holdQueuedForFeatureBuild } from "./task-feature-hold.js";
import {
  effectivePlacementRequirement,
  serializePlacementRequirement,
} from "./task-placement-resolve.js";
import { commandAgentBin } from "./hook-adapters/index.js";
import {
  commandSupportsSeed,
  resolveAgentCommand,
  resolveReviewAgentCommand,
  resolveSeedDelivered,
} from "./task-agent-resolve.js";
import { recordTaskTransition } from "./task-state.js";
import { projectSlotRefusal } from "./task-project-slots.js";
import { hostSlotRefusal, overloadWaitDetail, workerSlotWaitDetail } from "./task-worker-slots.js";
import { isSlotWaitDetail, PROJECT_SLOT_WAIT_DETAIL } from "../shared/constants.js";
import { sendBackEditedProposal } from "./task-queue-fail.js";
import { proposalBlocksRun } from "./task-proposal.js";
import {
  createStartedOverlapGate,
  recordQueuedOverlapHold,
  type StartedOverlapGate,
} from "./task-file-overlap.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { buildWorkerPrompt, taskCommitTitlePath } from "./task-prompt.js";
import { buildFeatureWorkerPrompt } from "./task-feature-context.js";
import { resolveWorkerDelegation } from "./task-delegation.js";
import { resolveTaskIssueContextSafe } from "./task-issue-context.js";
import { capDetail, type DispatchHooks, type DispatchTaskOutcome } from "./task-claim-types.js";

type Task = typeof tasks.$inferSelect;
type Project = typeof projects.$inferSelect;
type Refusal = Extract<DispatchTaskOutcome, { ok: false }>;

/** A host's display name for a card, its id when none is known. */
export function hostLabel(app: FastifyInstance, hostId: string): string {
  return getHostRow(app, hostId)?.name || hostId;
}

/**
 * The holds on the task itself, ahead of any host work, and the worker command
 * they were judged with.
 */
export function queuedTaskHold(
  app: FastifyInstance,
  task: Task,
  project: Project,
): { command: string; held: null } | { command: null; held: Refusal } {
  const held = (outcome: Refusal) => ({ command: null, held: outcome });
  // Checked on this read: it is the one the prompt is built from.
  if (proposalBlocksRun(task)) return held(sendBackEditedProposal(app, task));
  // #4619 — a sub-issue added to a feature build after it was queued.
  const feature = holdQueuedForFeatureBuild(app, task);
  if (feature !== null) return held({ ok: false, reason: "feature-held", detail: feature });
  // Re-resolved here, not carried from enqueue time, so an edit made while the
  // task sat queued counts.
  const command = resolveAgentCommand(app, {
    taskAgent: task.agent,
    issueBody: task.body,
    projectDefaultAgent: project.defaultAgent,
  });
  // Issue #4020 — a task whose agent's Runway quota ran out after it was queued
  // waits without taking a concurrency slot or spending the give-up clock.
  const quota = runwayQuotaHold(app, task, project, command);
  return quota ? held(quota) : { command, held: null };
}

/** What the task's launch needs of a host. */
export function launchNeeds(app: FastifyInstance, task: Task, project: Project, command: string) {
  // Issue #2240 — the worker's CLI AND the reviewer's must both be on the host
  // the task lands on (the reviewer reads the worker's worktree).
  const reviewCommand = resolveReviewAgentCommand(app, {
    taskReviewAgent: task.reviewAgent,
    issueBody: task.body,
    projectDefaultReviewAgent: project.defaultReviewAgent,
  });
  const requiredAgent = [command, reviewCommand]
    .map((c) => (c === null ? null : commandAgentBin(c)))
    .filter((bin, i, all): bin is string => bin !== null && all.indexOf(bin) === i);
  // Issue #1954 — the task's `Platform:` / `Host:` / `Capability:` requirement,
  // a HARD one on every path.
  const requirement = effectivePlacementRequirement(task);
  const requirementJson = serializePlacementRequirement(requirement);
  return { requiredAgent, requirement, requirementJson };
}

/**
 * The file-overlap hold ahead of any host, checkout or slot work, and the gate
 * the reservation asks again.
 */
export async function checkOverlap(app: FastifyInstance, task: Task, hooks: DispatchHooks) {
  const gate = hooks.fileOverlap ?? createStartedOverlapGate(app);
  const overlapped = await gate.check(task);
  if (overlapped !== null) return { gate, held: holdForOverlap(app, task, overlapped) };
  recordQueuedOverlapHold(app, task, null);
  return { gate, held: null };
}

/** Records a failed checkout on a still-queued row; 0 when the row left the queue. */
export function recordCheckoutFailure(
  app: FastifyInstance,
  task: Task,
  detail: string,
  fields: Partial<typeof tasks.$inferInsert>,
): number {
  return app.db
    .update(tasks)
    .set({ failureReason: detail, dispatchHeld: false, ...fields })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "claimed")))
    .run().changes;
}

/** A start that threw before its session was committed. */
export function startFailed(
  app: FastifyInstance,
  taskId: number,
  err: unknown,
  log: "task dispatch" | "task retry",
): Refusal & { detail: string } {
  app.log.error({ err, taskId }, `${log}: unexpected error, reservation released`);
  const detail = err instanceof Error ? err.message : String(err);
  return { ok: false, reason: "spawn-failed", detail };
}

/**
 * Gives a reservation back, only while no session is on the row: a first start
 * returns to the queue (`claimed`), a retry ends as `failed`.
 */
export function releaseStart(
  app: FastifyInstance,
  task: Task,
  reason: string,
  to: "claimed" | "failed",
  fields: Partial<typeof tasks.$inferInsert>,
): void {
  const updated = app.db
    .update(tasks)
    .set({
      status: to,
      dispatchReservation: null,
      failureReason: reason,
      failureDiagnostics: null,
      ...fields,
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "in_progress"), isNull(tasks.sessionId)))
    .run();
  if (updated.changes === 0) return;
  recordTaskTransition(app, {
    taskId: task.id,
    projectId: task.projectId,
    from: "in_progress",
    to,
    via: to === "claimed" ? "dispatch-release" : "retry-release",
    context: { reason },
  });
}

/** What the chosen host still needs, or the project's path on it. */
export type HostReadiness =
  // `cwd` is null when the project is not mapped on the host.
  | { kind: "ready"; cwd: string | null }
  | { kind: "overloaded"; detail: string }
  | { kind: "updating"; detail: string }
  | { kind: "checkout-failed"; detail: string }
  | { kind: "preparing"; detail: string }
  | { kind: "codex-trust"; outcome: Refusal };

/**
 * The checks between choosing a host and reserving a slot on it. It writes no
 * hold of its own: a first start and a retry record a wait differently.
 */
export function readyHost(
  app: FastifyInstance,
  opts: {
    task: Task;
    project: Project;
    command: string;
    hostId: string;
    needsCheckout: boolean;
    /** Names the step on the held host, e.g. "starting task #12". */
    step: string;
  },
): HostReadiness {
  const { task, project, command, hostId } = opts;
  // Issue #4348 — judged on the host actually dispatched to.
  const overloaded = overloadWaitDetail(app, hostId);
  if (overloaded !== null) return { kind: "overloaded", detail: overloaded };
  // Issue #4351 — a pinned project reaches its host without a placement
  // decision, so the hold is checked here, before anything is sent.
  if (!claimHostStep(hostId, opts.step)) {
    return { kind: "updating", detail: hostUpdatingReason(hostLabel(app, hostId)) };
  }
  // Lazy checkout materialization: the chosen host has no checkout of the
  // project yet. The clone is a background job (never held inside this tick):
  // the claim is held while it runs; the next sweep tick re-places and continues
  // once the path exists. A failed job is reported once, as a failed attempt.
  if (opts.needsCheckout) {
    const failed = takeFailedMaterialize(project.id, hostId);
    if (failed !== null) {
      return {
        kind: "checkout-failed",
        detail: `could not prepare a checkout on ${hostId}: ${failed.detail ?? "the clone failed"}`,
      };
    }
    return { kind: "preparing", detail: describePreparing(hostId) };
  }
  const trustHeld = codexTrustHold(app, task, project, command, hostId);
  if (trustHeld) return { kind: "codex-trust", outcome: trustHeld };
  return { kind: "ready", cwd: projectCwdOnHost(project, hostId, parseHostCwds(project.hostCwds)) };
}

/**
 * Takes the slot: the cap checks and the `claimed -> in_progress` flip succeed
 * or fail together, in one synchronous transaction, so two concurrent dispatch
 * attempts (the opportunistic hook AND the periodic sweep can both fire for the
 * same free slot) can't both win it. Nothing slow is awaited inside it.
 *
 * `claimedAt`/`startedAt` are BOTH stamped here (not `enqueueTask`'s
 * `queuedAt`): the budget clock starts when the current spell does, so time
 * spent queued behind a full cap is not charged against it.
 *
 * The row is "in_progress" with no `sessionId` for as long as the worktree and
 * spawn work takes. A server that stops in between is recovered at the next
 * startup (task-stranded-dispatch.ts), which tells a first start from a retry
 * by `dispatchReservation`.
 *
 * A capacity refusal writes nothing; the caller records its own wait.
 */
export async function reserveStart(
  app: FastifyInstance,
  opts: {
    task: Task;
    hostId: string;
    hooks: DispatchHooks;
    fileOverlap: StartedOverlapGate;
    /** The flow's own condition on the row as it is now. */
    eligible?: (current: Task) => Refusal | null;
    /** The flow's own limit, asked after the project limit. */
    limit?: () => Refusal | null;
    dispatchReservation: "claim" | "retry";
    fields?: Partial<typeof tasks.$inferInsert>;
    /** For the activity feed. */
    context?: Record<string, unknown>;
  },
): Promise<{ reserved: true; task: Task } | { reserved: false; outcome: Refusal }> {
  const { task, hostId, hooks, fileOverlap } = opts;
  const maxConcurrent = resolveTaskMasterConfig(app).maxConcurrent;
  const notQueued: Refusal = { ok: false, reason: "not-queued" };
  const reserve = () =>
    app.db.transaction((tx) => {
      const refuse = (outcome: Refusal) => ({ reserved: false as const, outcome });
      const [current] = tx.select().from(tasks).where(eq(tasks.id, task.id)).all();
      if (!current || current.status !== "claimed" || current.sessionId !== null) {
        return refuse(notQueued);
      }
      const ineligible = opts.eligible?.(current);
      if (ineligible) return refuse(ineligible);
      // Placement and host reads were awaited since the caller's own check.
      if (proposalBlocksRun(current)) return { reserved: false as const, edited: true as const };
      if (countSlots(tx).total >= maxConcurrent) {
        return refuse({
          ok: false,
          reason: "cap",
          limit: maxConcurrent,
          detail: capDetail(maxConcurrent),
        });
      }
      // #4354 — asked again with the slot: another task may have started while
      // this dispatch was placing itself.
      const overlap = fileOverlap.peek(current);
      if (overlap !== null) return { reserved: false as const, overlap: { reason: overlap } };
      // Issue #4215 — the project limit, then the flow's own, between the global
      // and the host one. Project first: a full project's task then keeps the
      // project wait, which never counts as an occupied global slot.
      const projectFull = projectSlotRefusal(tx, current.projectId);
      if (projectFull !== null) {
        const { limit } = projectFull;
        return refuse({
          ok: false,
          reason: "project-cap",
          limit,
          detail: PROJECT_SLOT_WAIT_DETAIL,
        });
      }
      const limited = opts.limit?.();
      if (limited) return refuse(limited);
      // Issue #4016 — the per-host gate, AFTER the global one so a full fleet
      // still answers "cap". Counted here, in the transaction that records the
      // slot (`workerHostId`), so two dispatches cannot both see the host free.
      const hostFull = hostSlotRefusal(tx, hostId);
      if (hostFull !== null) {
        const detail = workerSlotWaitDetail([hostLabel(app, hostId)]);
        return refuse({ ok: false, reason: "host-cap", hostId, limit: hostFull.limit, detail });
      }
      // Issue #4332 — one worktree create per host at a time. After the limits,
      // so a full host still records its capacity wait.
      if (hooks.isHostBusy?.(hostId)) return refuse({ ok: false, reason: "host-busy" });
      tx.update(tasks)
        .set({
          status: "in_progress",
          claimedAt: new Date(),
          featureWorkerIdle: false,
          ...freshBudget(),
          ...NO_LOST_CONNECTION,
          startedAt: new Date(),
          workerHostId: hostId,
          dispatchReservation: opts.dispatchReservation,
          // A capacity wait ends with the reservation that resolves it.
          ...(isSlotWaitDetail(current.failureReason)
            ? { failureReason: null, dispatchHeld: false, dispatchFailingSince: null }
            : {}),
          ...opts.fields,
        })
        .where(and(eq(tasks.id, task.id), eq(tasks.status, "claimed")))
        .run();
      return { reserved: true as const, task: current };
    });
  let reservation = reserve();
  // A task started whose files are not read yet: read them and ask again.
  while ("overlap" in reservation && reservation.overlap?.reason === undefined) {
    // The row as it is now: an edited issue may name other files.
    const [current] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    await fileOverlap.check(current ?? task);
    reservation = reserve();
  }
  if (reservation.reserved) {
    hooks.onReserved?.(hostId);
    recordTaskTransition(app, {
      taskId: task.id,
      projectId: task.projectId,
      from: "claimed",
      to: "in_progress",
      via: opts.dispatchReservation === "claim" ? "dispatch" : "retry-dispatch",
      context: opts.context,
    });
    return reservation;
  }
  if ("edited" in reservation) {
    return { reserved: false, outcome: sendBackEditedProposal(app, task) };
  }
  if ("overlap" in reservation) {
    const detail = reservation.overlap!.reason!;
    return { reserved: false, outcome: holdForOverlap(app, task, detail) };
  }
  return reservation;
}

/** #4354 — records a file-overlap hold and answers with it. */
function holdForOverlap(app: FastifyInstance, task: Task, detail: string): Refusal {
  recordQueuedOverlapHold(app, task, detail);
  return { ok: false, reason: "file-overlap-held", detail };
}

/** The worker's initial prompt, in the feature-build variant for a feature task. */
export async function startPrompt(
  app: FastifyInstance,
  opts: {
    task: Task;
    project: Project;
    command: string;
    hostId: string;
    branchName: string;
    worktreePath: string;
    mode: "claim" | "retry";
    reusedWorktree?: boolean;
  },
): Promise<string> {
  const { task, project, command, hostId, branchName } = opts;
  const taskMaster = resolveTaskMasterConfig(app);
  // #939/#1016 — resolved once per spawn, fail-open (a GitHub hiccup here
  // degrades to the plain title+body prompt, never blocks the start).
  const issueContext = await resolveTaskIssueContextSafe(app, task, project);
  const promptOptions = {
    task: {
      ...task,
      comments: issueContext?.comments,
      parent: issueContext?.parent,
      siblings: issueContext?.siblings,
    },
    branchName,
    worktreePath: opts.worktreePath,
    budgetMinutes: taskMaster.budgetMinutes,
    mode: opts.mode,
    hasSetupRecipe: Boolean(project.setupRecipe?.trim()),
    reusedWorktree: opts.reusedWorktree,
    agentCommand: command,
    delegation: resolveWorkerDelegation(app, command, task),
    issueLabel: app.config.MULLION_TASK_LABEL,
    // #778 — resolved against the sessions dir of the host the session RUNS
    // on (issue #1724), not the project's; see task-reconciler.ts's
    // spawnReviewAgentNow for the full rationale.
    commitTitlePath: project.conventionalCommitTitles
      ? taskCommitTitlePath(
          await resolveSessionsDirWithFallback(app, resolveBackend(app, hostId), {
            taskId: task.id,
            hostId,
          }),
          task.id,
        )
      : undefined,
  };
  return task.featureMode
    ? buildFeatureWorkerPrompt(app, project, {
        ...promptOptions,
        budgetHours: taskMaster.featureBudgetHours,
      })
    : buildWorkerPrompt(promptOptions);
}

/**
 * Spawns the worker and commits it to the reserved row. A spawn that failed
 * gives the reservation back through `release`, with the real cause.
 */
export async function startWorkerSession(
  app: FastifyInstance,
  opts: {
    task: Task;
    project: Project;
    command: string;
    hostId: string;
    /** A first start creates the worktree; a retry runs in the one it resumed. */
    where: { worktree: { baseRef: string; branchName: string } } | { cwd: string };
    prompt: string;
    roundReason: NonNullable<Parameters<typeof createSessionRecord>[1]["roundReason"]>;
    /** Picks the round's model; absent for a fresh or plain retry. */
    modelRound?: Parameters<typeof resolveWorkerSpawnModels>[3];
    placementReason: string;
    /** Prefixes an unknown outcome's detail on the row. */
    unknownPrefix: string;
    /** The flow's own row fields, written with the session. */
    fields: Partial<typeof tasks.$inferInsert>;
    release: (reason: string) => void | Promise<void>;
    /** Ends a killed launch (#4436) where `release` would queue it again. */
    onKilled?: (reason: string) => void;
    /** The row names the session now: the caller must not release after this. */
    onCommitted: () => void;
    log: "task dispatch" | "task retry";
  },
): Promise<DispatchTaskOutcome> {
  const { task, project, command, hostId, log } = opts;
  const taskId = task.id;
  const seedCapable = commandSupportsSeed(command);
  // Issue #2491 — a model picked after a failure reaches the retried worker,
  // and `tasks.model` records what this attempt ran with.
  const { model, smallModel } = resolveWorkerSpawnModels(app, command, task, opts.modelRound);
  const result = await createSessionRecord(app, {
    projectId: project.id,
    command,
    ...opts.where,
    // `initialPrompt`, not stashSeed: additionalContext never submits a turn,
    // and an unattended agent would sit there.
    initialPrompt: seedCapable ? opts.prompt : undefined,
    skipPermissions: resolveTaskMasterConfig(app).skipPermissions,
    // #9 — named and locked so this session reads as "task #N's worker"
    // anywhere it's shown, instead of the bare launch command (indistinguishable
    // from a manually-launched session of the same agent). `nameLocked: true`
    // deviates from this column's documented default intent (schema.ts): a live
    // OSC title update would defeat a name that identifies the task.
    name: taskWorkerSessionName(taskId),
    nameLocked: true,
    model,
    smallModel,
    // Issue #1724 — the host decided by the caller, so the worktree, the
    // session and the row all agree on one host and one explanation.
    hostId,
    placementReason: opts.placementReason,
    // Marks an unattended Task Master worker, so the opencode and codex adapters
    // deny skills that gate on a human in the loop (brainstorming /
    // writing-plans / finishing-a-development-branch).
    taskId,
    roundReason: opts.roundReason,
    // Issue #1724 / roadmap 8.10 — the placement policy scores an unattended
    // session differently: no local bonus.
    unattended: true,
  });
  const written = {
    dispatchReservation: null,
    agentCommand: command,
    model: model ?? null,
    smallModel: smallModel ?? null,
    // Issue #1997 — it started: whatever the queue said was wrong no longer is.
    dispatchFailingSince: null,
    dispatchHeld: false,
    ...opts.fields,
  };

  if (!result.ok) {
    const detail = "detail" in result ? result.detail : undefined;
    const because = (prefix: string, bare: string) => (detail ? `${prefix}${detail}` : bare);
    // Issue #1959 keeps git's own reason for a failed worktree; a host's refusal
    // (#2569 / #3441: nothing was created) is the cause as it stands.
    const reason =
      result.reason === "worktree-failed"
        ? because(`worktree creation failed on host ${hostId}: `, "worktree creation failed")
        : result.reason === "outcome-unknown"
          ? because(opts.unknownPrefix, "session spawn outcome unknown")
          : result.reason === "host-unsupported" ||
              result.reason === "host-awaiting-approval" ||
              result.reason === "host-updating" ||
              result.reason === "killed-during-launch"
            ? result.detail
            : because("session spawn failed: ", "session spawn failed");
    // #2621 — the spawn may have landed, so releasing would let the next
    // dispatch delete the kept worktree (and force-delete the branch) under a
    // live agent, then spawn a second worker. Adopt the kept session row
    // instead: if the agent started it is the worker; if not, the ordinary
    // dead-session handling takes over.
    const kept =
      result.reason === "outcome-unknown" && result.sessionId !== undefined
        ? app.db.select().from(sessions).where(eq(sessions.id, result.sessionId)).get()
        : undefined;
    if (result.reason === "killed-during-launch" && opts.onKilled) {
      opts.onKilled(reason);
    } else if (kept === undefined) {
      await opts.release(reason);
    } else {
      const adopted = app.db
        .update(tasks)
        .set({
          ...written,
          sessionId: kept.id,
          worktreePath: kept.cwd,
          seedDelivered: false,
          failureReason: reason,
        })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "in_progress"), isNull(tasks.sessionId)))
        .run();
      opts.onCommitted();
      if (adopted.changes === 0) {
        // The task left "in_progress" while the spawn was in flight: nothing
        // points at the kept row, so reap it rather than leave an untracked,
        // possibly live unattended agent.
        app.log.warn(
          { taskId, sessionId: kept.id },
          `${log}: task changed while its worker was spawning — killing the orphaned session`,
        );
        await killSession(app, kept.id);
      } else {
        app.log.warn(
          { taskId, sessionId: kept.id, hostId },
          `${log}: spawn outcome unknown, adopted the kept session`,
        );
      }
    }
    return {
      ok: false,
      reason: result.reason === "worktree-failed" ? "worktree-failed" : "spawn-failed",
      detail: reason,
    };
  }

  // Issue #1724 — the host that RAN the spawn is the one whose version skew
  // matters here.
  const seedDelivered = resolveSeedDelivered(seedCapable, hostId, result.initialPromptApplied);
  if (seedCapable && !seedDelivered) {
    app.log.warn(
      { taskId, hostId, command },
      `${log}: sent an initial prompt to a remote host but it wasn't confirmed applied — possible version skew (the remote agent build may not support initialPrompt yet)`,
    );
  }
  const patch = {
    ...written,
    sessionId: result.row.id,
    worktreePath: result.row.cwd,
    seedDelivered,
    failureReason: null,
  };
  app.db.update(tasks).set(patch).where(eq(tasks.id, taskId)).run();
  opts.onCommitted();

  // Fire-and-forget.
  void syncTaskTransition(
    app,
    { ...task, startedAt: new Date(), ...patch, status: "in_progress" },
    project,
    "in_progress",
  );

  // Issue #1722 / roadmap 8.8 — the SESSION's host: the row exists now, and the
  // live status has to come from the host this session actually runs on.
  const session = await withLiveStatus(
    app,
    result.row,
    getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000,
    resolveSessionHostId(app, result.row),
  );
  return { ok: true, session, seedDelivered };
}

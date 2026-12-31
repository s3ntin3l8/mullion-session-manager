// #4916 — "can this task start now?", asked in one place by both start paths (a
// first start, task-claim-dispatch.ts, and a queued retry, task-claim-retry.ts).
// Cheap database checks come first. The reservation transaction
// (`reserveStart`) asks the limits again and stays the authority.
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, type tasks } from "../db/schema.js";
import { PROJECT_SLOT_WAIT_DETAIL, RATE_LIMIT_PARK_REASON } from "../shared/constants.js";
import type { ProviderChange } from "../shared/provider-switch.js";
import { hostUpdatingReason, isHostHeld } from "./host-holds.js";
import { ensureRemoteHostProtocols } from "./host-agents.js";
import { getHostRow } from "./host-registry.js";
import { commandRequiredBin } from "./hook-adapters/index.js";
import {
  describeTarget,
  resolvePlacement,
  resolveTargetHost,
  type PlacementDecision,
} from "./placement.js";
import { getStoredSettings } from "./settings.js";
import { resolveReviewAgentCommand } from "./task-agent-resolve.js";
import { chooseProvider, mayChangeProvider } from "./task-provider.js";
import { blockedHold } from "./task-blocker-check.js";
import {
  capDetail,
  TASK_LAUNCH_NEEDS,
  type DispatchTaskOutcome,
  type BlockerReads,
} from "./task-claim-types.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { holdQueuedForFeatureBuild } from "./task-feature-hold.js";
import { isParkResume, recordOverlapHold, type OverlapGate } from "./task-file-overlap.js";
import {
  describeRequirementSource,
  effectivePlacementRequirement,
  serializePlacementRequirement,
} from "./task-placement-resolve.js";
import { projectSlotRefusal } from "./task-project-slots.js";
import { proposalBlocksRun } from "./task-proposal.js";
import { reviewCapDetail, reviewCapReached } from "./task-review-cap.js";
import { providerOut, runwayQuotaHold } from "./task-runway-hold.js";
import { countSlots, type SlotUsage } from "./task-slot-usage.js";
import { withWaitKind } from "./task-wait-kind.js";
import { hostSlotRefusal, overloadWaitDetail, workerSlotWaitDetail } from "./task-worker-slots.js";

type Task = typeof tasks.$inferSelect;
type Project = typeof projects.$inferSelect;
type Refusal = Extract<DispatchTaskOutcome, { ok: false }>;

/**
 * Why a task waits. `record` says what a start still has to write for it:
 * a capacity wait (`slot`), a wait for a host (`host`, which has the 6-hour
 * give-up), sending an edited proposal back, or nothing (the check that found
 * it wrote it already).
 */
export type StartWait =
  { record: "none" | "slot" | "host"; outcome: Refusal } | { record: "edited" };

export type StartCheck =
  | { ok: false; wait: StartWait }
  | {
      ok: true;
      command: string;
      /** Set when this start runs on another provider than the task's own. */
      switched: ProviderChange | null;
      /** Set for a first start that was placed. */
      placement: PlacementDecision | null;
      /** No host can ever take it: the start fails the task with this. */
      refusal?: string;
    };

/** A host's display name for a card, its id when none is known. */
export function hostLabel(app: FastifyInstance, hostId: string): string {
  return getHostRow(app, hostId)?.name || hostId;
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
    .map((c) => (c === null ? null : commandRequiredBin(c)))
    .filter((bin, i, all): bin is string => bin !== null && all.indexOf(bin) === i);
  // Issue #1954 — the task's `Platform:` / `Host:` / `Capability:` requirement,
  // a HARD one on every path.
  const requirement = effectivePlacementRequirement(task);
  const requirementJson = serializePlacementRequirement(requirement);
  return { requiredAgent, requirement, requirementJson };
}

type Db = Parameters<typeof projectSlotRefusal>[0];

/** The fleet-wide worker limit. */
export function totalWait(app: FastifyInstance, used: SlotUsage): Refusal | null {
  const limit = resolveTaskMasterConfig(app).maxConcurrent;
  if (used.total < limit) return null;
  return { ok: false, reason: "cap", limit, detail: capDetail(limit) };
}

/**
 * The project limit, then the review limit. Project first: a full project's
 * task then keeps the project wait.
 */
export function limitWait(
  app: FastifyInstance,
  db: Db,
  task: { projectId: number; resumeQueued: boolean },
  used: SlotUsage & { review?: number },
): Refusal | null {
  const projectFull = projectSlotRefusal(db, task.projectId, used);
  if (projectFull !== null) {
    const { limit } = projectFull;
    return { ok: false, reason: "project-cap", limit, detail: PROJECT_SLOT_WAIT_DETAIL };
  }
  // Issue #4239 — fresh starts only: a queued retry is not held back.
  const full = task.resumeQueued ? null : reviewCapReached(app, used.review);
  if (full === null) return null;
  const detail = reviewCapDetail(full.inReview, full.limit);
  return { ok: false, reason: "review-cap", limit: full.limit, detail };
}

/** Why this host takes no task right now: updating, overloaded or full. */
export function hostWait(app: FastifyInstance, hostId: string, used: SlotUsage): Refusal | null {
  if (isHostHeld(hostId)) {
    const detail = hostUpdatingReason(hostLabel(app, hostId));
    return { ok: false, reason: "host-updating", detail };
  }
  // Issue #4348 — judged on the host actually dispatched to.
  const overloaded = overloadWaitDetail(app, hostId);
  const full = overloaded === null ? hostSlotRefusal(app.db, hostId, used) : null;
  if (overloaded === null && full === null) return null;
  const detail = overloaded ?? workerSlotWaitDetail([hostLabel(app, hostId)]);
  return { ok: false, reason: "host-cap", hostId, limit: full?.limit, detail };
}

type FirstPlacement =
  { placement: PlacementDecision } | { wait: "slot" | "host"; detail: string } | { refuse: string };

/**
 * Where a first start runs. In-memory readings only: no network call.
 *
 * Issue #1954 — a task can REQUIRE a platform or host (`Platform:` / `Host:`
 * in the issue body). That is the one case where "placement never blocks a
 * spawn" does not hold: a task that needs Xcode, started on the Linux
 * fallback, would just fail later. So a requirement goes through
 * `resolveTargetHost` (online, not parked, has capacity, has this project's
 * path in `hostCwds` — the same eligibility as automatic placement, then the
 * usual load scoring among the matches), works for a `pinned` project too,
 * and is REFUSED, with a recorded reason, when nothing matches. A task with
 * no requirement is decided by the project's own placement.
 */
function placeFirstStart(
  app: FastifyInstance,
  task: Task,
  project: Project,
  command: string,
  used: SlotUsage,
): FirstPlacement {
  const { requiredAgent, requirement } = launchNeeds(app, task, project, command);
  const needs = { ...TASK_LAUNCH_NEEDS, slots: { usage: used } };
  const slot = (detail: string): FirstPlacement => ({ wait: "slot", detail });
  const host = (detail: string): FirstPlacement => ({ wait: "host", detail });
  const refuse = (detail: string): FirstPlacement => ({ refuse: detail });

  if (requirement !== null) {
    const targeted = resolveTargetHost(app, {
      project,
      target: requirement,
      unattended: true,
      // Same words as the Details panel's preview, so the recorded placement
      // reason names the source the operator was shown.
      requestedBy: task.hostOverride !== null ? "the task's host choice" : "the task's requirement",
      requiredAgent,
      ...needs,
    });
    if (targeted.ok) return { placement: targeted.decision };
    // Issue #4016 — every host the task may use is at its worker limit: a
    // capacity wait (no 6h give-up), also for a task pinned to the host.
    if (targeted.slotsFull !== undefined) {
      return slot(workerSlotWaitDetail(targeted.slotsFull, targeted.overloaded));
    }
    // Issue #4351 — a capacity wait too: no 6h give-up.
    if (targeted.updating !== undefined) {
      return slot(hostUpdatingReason(targeted.updating.join(", ")));
    }
    const requires = `this task requires ${describeTarget(app, requirement)} (from ${describeRequirementSource(requirement, task.hostOverride)})`;
    // Issue #2006 — the requirement cannot be met RIGHT NOW, but a host that
    // could meet it exists (it is offline, parked, or has no capacity reading
    // yet): the task waits instead of failing. The text is stable (no times in
    // it) so an unchanged hold writes and broadcasts nothing on later ticks.
    if (targeted.transient) {
      return host(
        targeted.unreadable
          ? `${requires}, but the hosts could not be checked just now. It will be tried again shortly.`
          : `${requires}, and a matching host is registered but not eligible right now (offline, parked, ` +
              "or no capacity reading yet). It will start once one is.",
      );
    }
    return refuse(
      `${requires}, but no eligible host matches: a host ` +
        "has to be online, not parked, report its capacity, have a path for this project " +
        "(Edit project → Also lives on) or a projects root it can clone a Git project into, " +
        `and have the agent CLIs the task needs. Placement said: ${targeted.detail}. ` +
        "Fix that, then move the task back to ready.",
    );
  }

  const auto = resolvePlacement(app, { project, unattended: true, requiredAgent, ...needs });
  if (auto.updating !== undefined) return slot(hostUpdatingReason(auto.updating.join(", ")));
  if (auto.slotsFull !== undefined) {
    return slot(workerSlotWaitDetail(auto.slotsFull, auto.overloaded));
  }
  // Issue #2241 — the project's platform flag leaves no host. Same rule as a
  // directive: hold while a host that satisfies it could come online, fail
  // otherwise. (A task WITH a directive never gets here: it overrides the flags.)
  if (auto.refusal !== undefined) {
    if (auto.refusal.transient) {
      return host(
        auto.refusal.unreadable
          ? `this project's placement flags restrict where tasks may run, but the hosts could not be checked just now. It will be tried again shortly.`
          : `this project's placement flags restrict where tasks may run, and a host that satisfies them is registered but not eligible right now (offline, parked, or no capacity reading yet). It will start once one is.`,
      );
    }
    return refuse(
      `${auto.refusal.detail}. Change the flags (Edit project → Placement), or add a matching host with a path for this project (or, for a Git project, a projects root to clone it into), then move the task back to ready.`,
    );
  }
  return { placement: auto };
}

/** Whether auto-claim takes new tasks at all; a project can still opt out. */
function autoClaimRuns(app: FastifyInstance): boolean {
  if (getStoredSettings(app.db).taskMaster.autoClaimPaused) return false;
  return resolveTaskMasterConfig(app).enabled;
}

/**
 * Whether a `ready` task is in the start queue: a person started it, it
 * continues earlier work, or auto-claim takes it.
 */
export function isInStartQueue(
  app: FastifyInstance,
  task: Pick<Task, "status" | "archivedAt" | "queuedAt" | "failureReason"> &
    Parameters<typeof isParkResume>[0] &
    Parameters<typeof mayChangeProvider>[1],
  project: Project,
  autoClaim = () => autoClaimRuns(app),
): boolean {
  if (task.status !== "ready" || task.archivedAt !== null) return false;
  // #2940 — a parked task waits for the reset, unless another provider may take it.
  const parked = task.rateLimitUntil !== null && task.rateLimitUntil.getTime() > Date.now();
  if (parked && !mayChangeProvider(app, task)) return false;
  if (task.queuedAt !== null || task.resumeQueued || isParkResume(task)) return true;
  return project.autoClaim !== false && autoClaim();
}

/**
 * Whether a queued task can start now. A hold it finds is written on the row.
 * The slot limits are left to the reservation, after the holds below.
 *
 * A first start is also placed on a host; a queued retry's host is chosen by
 * task-retry-host.ts.
 */
export async function startCheck(
  app: FastifyInstance,
  task: Task,
  project: Project,
  opts: { overlap: OverlapGate; blockers?: BlockerReads },
): Promise<StartCheck> {
  const wait = (record: "none" | "slot" | "host", outcome: Refusal): StartCheck => ({
    ok: false,
    wait: { record, outcome },
  });

  // Checked on this read: it is the one the prompt is built from.
  if (proposalBlocksRun(task)) return { ok: false, wait: { record: "edited" } };
  // #4619 — a sub-issue added to a feature build after it was queued.
  const feature = holdQueuedForFeatureBuild(app, task);
  if (feature !== null) return wait("none", { ok: false, reason: "feature-held", detail: feature });
  // Resolved here, so an edit made while the task sat queued counts.
  const { command, switched } = chooseProvider(app, task, project);
  // A parked task waits out the limit of the provider it ran on, also when the
  // chosen one is out for longer. Nothing is written: the park reason stays.
  if (task.rateLimitUntil && task.rateLimitUntil > new Date()) {
    const out = command === task.agentCommand ? null : providerOut(app, command, task);
    const later = out !== null && !(out.resetAt && out.resetAt <= task.rateLimitUntil);
    if (command === task.agentCommand || later) {
      return wait("none", { ok: false, reason: "quota-held", detail: RATE_LIMIT_PARK_REASON });
    }
  }
  const quota = runwayQuotaHold(app, task, project, command);
  if (quota !== null) return wait("none", quota);

  // Issue #2364 — a retry or resume does not ask for blockers.
  if (!task.resumeQueued) {
    const blocked = await blockedHold(app, task, project, opts.blockers);
    if (blocked !== null) return wait("none", blocked);
  }
  // #4354 — after the blocker gate, so an open blocker is the reason shown.
  const overlapped = await opts.overlap.check(task);
  recordOverlapHold(app, task, overlapped);
  if (overlapped !== null) {
    return wait("none", { ok: false, reason: "file-overlap-held", detail: overlapped });
  }

  const yes = { ok: true as const, command, switched, placement: null };
  if (task.resumeQueued) return yes;

  // Issue #2596 — read any unread host protocol (bounded) before placement.
  await ensureRemoteHostProtocols(app, { target: effectivePlacementRequirement(task) });
  const used = countSlots(app.db);
  const full = (detail: string): StartCheck =>
    wait("slot", { ok: false, reason: "placement-held", detail });
  const placed = placeFirstStart(app, task, project, command, used);
  if ("refuse" in placed) return { ...yes, refusal: placed.refuse };
  if ("wait" in placed) {
    if (placed.wait === "slot") return full(placed.detail);
    return wait("host", { ok: false, reason: "placement-held", detail: placed.detail });
  }
  const { hostId } = placed.placement;
  const busy = hostWait(app, hostId, used);
  if (busy !== null) {
    // Only a host at its worker limit is "host-cap" for a first start.
    return busy.limit === undefined ? full(busy.detail!) : wait("slot", busy);
  }
  const health = app.hostHeartbeatTracker?.getHealth(hostId).status ?? "online";
  // With the heartbeat off a status never changes again, so it holds nothing.
  if (health !== "online" && app.hostCapacityTracker?.heartbeatSeconds !== 0) {
    const detail = `host ${hostLabel(app, hostId)} is not online. It will start once it is online.`;
    return wait("host", { ok: false, reason: "placement-held", detail });
  }
  return { ...yes, placement: placed.placement };
}

/**
 * Whether a claim made now waits for a slot: of the fleet, the project, or the
 * host a pinned project runs on. An auto-placed task's host is not known yet.
 */
export function claimFindsNoSlot(
  app: FastifyInstance,
  task: { projectId: number; resumeQueued: boolean },
): boolean {
  const used = countSlots(app.db);
  if (totalWait(app, used) ?? limitWait(app, app.db, task, used)) return true;
  const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get();
  return project?.placement === "pinned" && hostWait(app, project.hostId, used) !== null;
}

/**
 * `withWaitKind`, plus what the row alone cannot show: whether the task is in
 * the start queue, and the wait for a worker slot while every one is taken,
 * which the sweep writes nothing for.
 */
export function queueWaitKind(app: FastifyInstance) {
  const full = totalWait(app, countSlots(app.db)) !== null;
  const byId = new Map(
    app.db
      .select()
      .from(projects)
      .all()
      .map((p) => [p.id, p]),
  );
  // Read once: the list must not run one query per task.
  let runs: boolean | undefined;
  const autoClaim = () => (runs ??= autoClaimRuns(app));
  return <
    T extends Parameters<typeof withWaitKind>[0] &
      Parameters<typeof isInStartQueue>[1] & { projectId: number },
  >(
    row: T,
  ) => {
    const project = byId.get(row.projectId);
    const startQueue = project !== undefined && isInStartQueue(app, row, project, autoClaim);
    const out = { ...withWaitKind(row), startQueue };
    if (full && startQueue && out.waitKind === null) out.waitKind = "slot";
    return out;
  };
}

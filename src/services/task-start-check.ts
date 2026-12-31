// #4916 — "can this task start now?", asked in one place. The auto-claim sweep
// takes a `ready` task only on a yes, and both start paths (a first start,
// task-claim-dispatch.ts, and a queued retry, task-claim-retry.ts) ask it for a
// queued one. Cheap database checks come first. The reservation transaction
// (`reserveStart`) asks the limits again and stays the authority.
import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { PROJECT_SLOT_WAIT_DETAIL } from "../shared/constants.js";
import { hostUpdatingReason, isHostHeld } from "./host-holds.js";
import { ensureRemoteHostProtocols } from "./host-agents.js";
import { getHostRow } from "./host-registry.js";
import { commandRequiredBin } from "./hook-adapters/index.js";
import {
  describeTarget,
  previewPlacement,
  resolvePlacement,
  resolveTargetHost,
  type PlacementDecision,
} from "./placement.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { resolveAgentCommand, resolveReviewAgentCommand } from "./task-agent-resolve.js";
import { blockedHold, type BlockerReads } from "./task-blocker-check.js";
import { capDetail, TASK_LAUNCH_NEEDS, type DispatchTaskOutcome } from "./task-claim-types.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { holdQueuedForFeatureBuild } from "./task-feature-hold.js";
import { recordOverlapHold, type OverlapGate } from "./task-file-overlap.js";
import {
  describeRequirementSource,
  effectivePlacementRequirement,
  serializePlacementRequirement,
} from "./task-placement-resolve.js";
import { projectSlotRefusal } from "./task-project-slots.js";
import { proposalBlocksRun } from "./task-proposal.js";
import { countReviewLoad, reviewCapDetail, reviewCapReached } from "./task-review-cap.js";
import { runwayQuotaHold } from "./task-runway-hold.js";
import { countSlots, type SlotUsage } from "./task-slot-usage.js";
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
      /** The host it would run on; null when this check did not choose one. */
      hostId: string | null;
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

/** The slots one claim sweep counts against, with the reviews they will need. */
export type SweepUsage = SlotUsage & { review: number };

export function sweepUsage(app: FastifyInstance): SweepUsage {
  return { ...countSlots(app.db), review: countReviewLoad(app) };
}

/** Counts a task this sweep took, for the ones after it. */
export function takeSlot(
  usage: SweepUsage,
  task: { projectId: number; resumeQueued: boolean },
  hostId: string | null,
): void {
  usage.total++;
  usage.byProject.set(task.projectId, (usage.byProject.get(task.projectId) ?? 0) + 1);
  if (hostId !== null) usage.byHost.set(hostId, (usage.byHost.get(hostId) ?? 0) + 1);
  if (!task.resumeQueued) usage.review++;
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
  /** Log the choice: a start's, not the sweep's probe. */
  announce: boolean,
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
      announce,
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

  const place = announce ? resolvePlacement : previewPlacement;
  const auto = place(app, { project, unattended: true, requiredAgent, ...needs });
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

/**
 * Whether `task` (a `ready` or queued row) can start now. A hold it finds is
 * written on a queued row; on a `ready` one only a file overlap is.
 *
 * A first start is also placed on a host. A queued retry's host is chosen by
 * task-retry-host.ts at its start, so there only the sweep looks at a host:
 * the one its branch is on.
 */
export async function startCheck(
  app: FastifyInstance,
  task: Task,
  project: Project,
  opts: {
    overlap: OverlapGate;
    /** `false`: the caller has judged them from the row. */
    blockers?: BlockerReads | false;
    /** The claim sweep's own count; a start reads the live one. */
    usage?: SweepUsage;
    /** "Do next": taken even while the slots are full. */
    queueWhenFull?: boolean;
    /** A start, not the sweep: it may read a remote host's protocol. */
    atStart?: boolean;
  },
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
  // Re-resolved here, not carried from enqueue time, so an edit made while the
  // task sat queued counts.
  const command = resolveAgentCommand(app, {
    taskAgent: task.agent,
    issueBody: task.body,
    projectDefaultAgent: project.defaultAgent,
  });
  const quota = runwayQuotaHold(app, task, project, command);
  if (quota !== null) return wait("none", quota);

  const used = opts.usage ?? countSlots(app.db);
  // A start leaves the slot limits to its reservation, after the holds below
  // and on the host.
  if (!opts.atStart) {
    const total = opts.queueWhenFull ? null : totalWait(app, used);
    if (total !== null) return wait("none", total);
    const limited = limitWait(app, app.db, task, used);
    if (limited !== null) return wait("slot", limited);
  }

  // Issue #2364 — a retry or resume does not ask for blockers.
  if (!task.resumeQueued && opts.blockers !== false) {
    const blocked = await blockedHold(app, task, project, opts.blockers);
    if (blocked !== null) return wait("none", blocked);
  }
  // #4354 — after the blocker gate, so an open blocker is the reason shown.
  const overlapped = await opts.overlap.check(task);
  recordOverlapHold(app, task, overlapped);
  if (overlapped !== null) {
    return wait("none", { ok: false, reason: "file-overlap-held", detail: overlapped });
  }

  const yes = { ok: true as const, command, hostId: null, placement: null };
  const full = (detail: string): StartCheck =>
    opts.queueWhenFull ? yes : wait("slot", { ok: false, reason: "placement-held", detail });

  if (task.resumeQueued) {
    if (opts.atStart) return yes;
    const hostId = resolveTaskWorkerHost(app, task, { hostId: project.hostId });
    const busy = hostWait(app, hostId, used);
    return busy === null || opts.queueWhenFull ? { ...yes, hostId } : wait("slot", busy);
  }

  // Issue #2596 — read any unread host protocol (bounded) before placement.
  if (opts.atStart) {
    await ensureRemoteHostProtocols(app, { target: effectivePlacementRequirement(task) });
  }
  const placed = placeFirstStart(app, task, project, command, used, opts.atStart === true);
  if ("refuse" in placed) return { ...yes, refusal: placed.refuse };
  if ("wait" in placed) {
    if (placed.wait === "slot") return full(placed.detail);
    return wait("host", { ok: false, reason: "placement-held", detail: placed.detail });
  }
  const { hostId } = placed.placement;
  const busy = hostWait(app, hostId, used);
  if (busy !== null && !opts.queueWhenFull) {
    // Only a host at its worker limit is "host-cap" for a first start.
    return busy.limit === undefined ? full(busy.detail!) : wait("slot", busy);
  }
  const health = app.hostHeartbeatTracker?.getHealth(hostId).status ?? "online";
  // With the heartbeat off every remote host stays "pending": unknown, not down.
  const unchecked = health === "pending" && app.hostCapacityTracker?.heartbeatSeconds === 0;
  if (health !== "online" && !unchecked) {
    const detail = `host ${hostLabel(app, hostId)} is not online. It will start once it is online.`;
    return wait("host", { ok: false, reason: "placement-held", detail });
  }
  return { ...yes, hostId, placement: placed.placement };
}

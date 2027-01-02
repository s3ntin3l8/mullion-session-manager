// Issue #4159 — gathers claimPacing's signals for one auto-claim sweep, and
// remembers why a ready task was passed over so its status line can say so.

import { and, eq, gt, isNull, notInArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { listHosts } from "./host-registry.js";
import { isSlotWaitDetail, LOCAL_HOST_ID } from "../shared/constants.js";
import { agentQuotaPercent } from "./runway-quarantine.js";
import { getStoredSettings } from "./settings.js";
import { resolveAgentCommand } from "./task-agent-resolve.js";
import { primaryLoad } from "./task-claim-pacing-load.js";
import { claimPacing, type HostPacingSignal } from "./task-claim-pacing.js";
import { broadcastTaskEvent } from "./task-events.js";
import { previewTaskPlacement } from "./task-placement-preview.js";
import { taskClaimTargets } from "./task-runway-hold.js";
import { chooseProvider } from "./task-provider.js";

/** A remote host's report older than this no longer limits it. */
const MAX_CAPACITY_AGE_MS = 5 * 60_000;

/** Why each ready task was last passed over. In memory: it is a live reading,
 * rebuilt by every sweep. Keyed by `app.db`, which the routes' encapsulated
 * instances share with the watcher's, unlike `app` itself. */
type Reasons = Map<number, { projectId: number; reason: string }>;
const reasons = new WeakMap<FastifyInstance["db"], Reasons>();

export function claimPacingReason(app: FastifyInstance, taskId: number): string | null {
  return reasons.get(app.db)?.get(taskId)?.reason ?? null;
}

function publish(app: FastifyInstance, next: Reasons) {
  const previous = reasons.get(app.db);
  reasons.set(app.db, next);
  for (const [taskId, { projectId }] of new Map([...(previous ?? []), ...next])) {
    if (previous?.get(taskId)?.reason === next.get(taskId)?.reason) continue;
    broadcastTaskEvent({ taskId, projectId, kind: "dispatch", ts: Date.now() });
  }
}

function hostSignals(app: FastifyInstance, now: number): HostPacingSignal[] {
  return listHosts(app).flatMap((host): HostPacingSignal[] => {
    // The primary is measured on demand, so its reading is always fresh.
    if (host.id === LOCAL_HOST_ID) {
      const load = primaryLoad(app);
      return load === null ? [] : [{ hostId: host.id, name: null, ...load }];
    }
    const entry = app.hostCapacityTracker?.get(host.id);
    if (!entry || Math.abs(now - entry.sampledAt) > MAX_CAPACITY_AGE_MS) return [];
    const { loadAverage1m, logicalCores, loadSource } = entry.capacity;
    if (logicalCores <= 0) return [];
    const name = host.name || host.id;
    const loadPerCore = loadAverage1m / logicalCores;
    return [{ hostId: host.id, name, loadPerCore, loadSource }];
  });
}

/** Each agent's rate-limited tasks, as their reset times. */
function rateLimitsByAgent(app: FastifyInstance, now: number): Map<string, number[]> {
  const rows = app.db
    .select({
      agent: tasks.agent,
      agentCommand: tasks.agentCommand,
      body: tasks.body,
      rateLimitUntil: tasks.rateLimitUntil,
      defaultAgent: projects.defaultAgent,
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        gt(tasks.rateLimitUntil, new Date(now)),
        notInArray(tasks.status, ["done", "failed", "cancelled"]),
        isNull(tasks.archivedAt),
      ),
    )
    .all();
  const byAgent = new Map<string, number[]>();
  for (const row of rows) {
    const agent =
      row.agentCommand ??
      resolveAgentCommand(app, {
        taskAgent: row.agent,
        issueBody: row.body,
        projectDefaultAgent: row.defaultAgent,
      });
    byAgent.set(agent, [...(byAgent.get(agent) ?? []), row.rateLimitUntil!.getTime()]);
  }
  return byAgent;
}

export interface PacedCandidate {
  /** True when this sweep must not claim the task. */
  held: boolean;
  /** Call once the task was claimed, so it counts against its agent's allowance. */
  claimed: () => void;
}

function gatherSignals(app: FastifyInstance, remaining: number) {
  const now = Date.now();
  const settings = getStoredSettings(app.db).taskMaster.pacing;
  const hosts = hostSignals(app, now);
  // Placement is only worked out when some host is loaded enough to matter.
  const anyHostLoaded = claimPacing({ remaining, now, hosts, agents: [] }, settings).hosts.size > 0;
  return { now, settings, hosts, anyHostLoaded, rateLimits: rateLimitsByAgent(app, now) };
}

/** One sweep's pacing. `check` each new candidate, then `finish`. */
export function startClaimPacing(app: FastifyInstance, remaining: number) {
  // Read on the first candidate only: most sweeps have none.
  let gathered: ReturnType<typeof gatherSignals> | undefined;
  const claimedByAgent = new Map<string, number>();
  const held: Reasons = new Map();

  return {
    check(taskId: number): PacedCandidate {
      const unpaced = { held: false, claimed: () => {} };
      const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
      if (!task) return unpaced;
      const [project] = app.db.select().from(projects).where(eq(projects.id, task.projectId)).all();
      if (!project) return unpaced;
      gathered ??= gatherSignals(app, remaining);
      const { now, settings, hosts, anyHostLoaded, rateLimits } = gathered;
      const { command, switched } = chooseProvider(app, task, project);
      const targets = taskClaimTargets(app, command, task);
      // Where the task would run; unknown (it would wait for a host, or cannot
      // be worked out) limits nothing, so pacing never stops the sweep.
      let hostId: string | null = null;
      try {
        if (anyHostLoaded) {
          const on = switched ? { ...task, agent: command } : task;
          hostId = previewTaskPlacement(app, on, project).hostId;
        }
      } catch (err) {
        app.log.warn({ err, taskId }, "[task-claim-pacing] could not work out the task's host");
      }
      const pacing = claimPacing(
        {
          remaining,
          now,
          hosts,
          agents: targets.map((agent) => ({
            agent,
            quotaPercent: agentQuotaPercent(app, agent),
            rateLimitedUntil: rateLimits.get(agent) ?? [],
          })),
        },
        settings,
      );
      const limit =
        (hostId === null ? undefined : pacing.hosts.get(hostId)) ??
        targets
          .map((agent) => ({ agent, allowance: pacing.agents.get(agent) }))
          .find(
            ({ agent, allowance }) =>
              allowance !== undefined && (claimedByAgent.get(agent) ?? 0) >= allowance.allowed,
          )?.allowance;
      if (limit) {
        // The start check never runs for a paced task, so an old slot wait is dropped here.
        if (isSlotWaitDetail(task.failureReason)) {
          app.db
            .update(tasks)
            .set({ failureReason: null, dispatchHeld: false, dispatchFailingSince: null })
            .where(and(eq(tasks.id, taskId), eq(tasks.status, "ready")))
            .run();
          broadcastTaskEvent({ taskId, projectId: task.projectId, kind: "dispatch", ts: now });
        }
        held.set(taskId, { projectId: task.projectId, reason: limit.reason });
        return { held: true, claimed: () => {} };
      }
      return {
        held: false,
        claimed: () => {
          for (const agent of targets) {
            claimedByAgent.set(agent, (claimedByAgent.get(agent) ?? 0) + 1);
          }
        },
      };
    },
    finish(): void {
      publish(app, held);
    },
  };
}

/** For a sweep that claims nothing for another reason: no task is being paced. */
export function clearClaimPacing(app: FastifyInstance): void {
  publish(app, new Map());
}

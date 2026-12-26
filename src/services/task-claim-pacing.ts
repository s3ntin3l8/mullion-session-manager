// Issue #4159 — how many NEW tasks auto-claim may take, from signals Mullion
// already measures. Pure: task-claim-pacing-sweep.ts gathers the signals.
// Pacing only ever lowers a sweep's claim count; `maxConcurrent`,
// `autoClaimPaused` and the Runway quota quarantine are decided elsewhere.

export interface ClaimPacingSettings {
  maxLoadPerCore: number;
  quotaSlowdownPercent: number;
  rateLimitParkThreshold: number;
}

export interface HostPacingSignal {
  hostId: string;
  /** The host's name for the reason text; null for the primary's own host. */
  name: string | null;
  /** 1-minute load per core, from a fresh capacity report only. */
  loadPerCore: number;
  /** What the load was read from; unset for an agent that does not say. */
  loadSource?: "loadavg" | "busy-cores";
}

export interface AgentPacingSignal {
  /** A claim target: an agent, or `opencode/<provider>`. */
  agent: string;
  /** How much of the provider's window is used, when Runway says. */
  quotaPercent: number | null;
  /** The `rateLimitUntil` (epoch ms) of this agent's tasks. */
  rateLimitedUntil: readonly number[];
}

export interface ClaimPacingSignals {
  /** Free `maxConcurrent` slots this sweep. */
  remaining: number;
  now: number;
  hosts: readonly HostPacingSignal[];
  agents: readonly AgentPacingSignal[];
}

/** How many new claims this sweep may make, and why it is fewer than the free slots. */
export interface ClaimAllowance {
  allowed: number;
  reason: string;
}

/** Only LIMITED hosts and agents are listed; any other may use every free slot. */
export interface ClaimPacing {
  hosts: Map<string, ClaimAllowance>;
  agents: Map<string, ClaimAllowance>;
}

/**
 * The most busy cores per core a host is claimed onto. Busy cores cannot exceed
 * the core count, so the default limit of 1 would almost never be reached.
 */
const MAX_BUSY_CORES_PER_CORE = 0.95;

export function claimPacing(
  signals: ClaimPacingSignals,
  settings: ClaimPacingSettings,
): ClaimPacing {
  const remaining = Math.max(0, signals.remaining);
  const hosts = new Map<string, ClaimAllowance>();
  for (const host of signals.hosts) {
    const max =
      host.loadSource === "busy-cores"
        ? Math.min(settings.maxLoadPerCore, MAX_BUSY_CORES_PER_CORE)
        : settings.maxLoadPerCore;
    if (host.loadPerCore < max) continue;
    const where = host.name === null ? "host" : `host ${host.name}`;
    hosts.set(host.hostId, {
      allowed: 0,
      reason: `${where} load ${host.loadPerCore.toFixed(1)} per core`,
    });
  }

  const agents = new Map<string, ClaimAllowance>();
  for (const { agent, quotaPercent, rateLimitedUntil } of signals.agents) {
    const parked = rateLimitedUntil.filter((until) => until > signals.now).length;
    if (parked >= settings.rateLimitParkThreshold) {
      const tasks = parked === 1 ? "task" : "tasks";
      agents.set(agent, {
        allowed: 0,
        reason: `${parked} ${agent} ${tasks} waiting on a rate limit`,
      });
    } else if (quotaPercent !== null && quotaPercent >= settings.quotaSlowdownPercent) {
      agents.set(agent, {
        allowed: Math.min(1, remaining),
        reason: `${agent} quota at ${Math.floor(quotaPercent)}%`,
      });
    }
  }
  return { hosts, agents };
}

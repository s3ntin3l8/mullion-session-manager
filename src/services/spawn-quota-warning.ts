// Issue #4202 — tells a parent that a child spawn fanned out onto a nearly
// used provider quota. A warning only: nothing is blocked or queued.
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { sessions } from "../db/schema.js";
import { commandAgentBin } from "./hook-adapters/index.js";
import {
  fetchRunwayLimits,
  isCardWindowReset,
  isRunwayConfigured,
  peekRunwayLimits,
} from "./runway-client.js";
import { claimTargets, targetsFromMap } from "./runway-quarantine.js";
import { getStoredSettings } from "./settings.js";

export interface SpawnQuotaWindow {
  windowType: string;
  pctUsed: number;
  resetAt: string | null;
}

export interface SpawnQuotaWarning {
  agent: string;
  liveChildrenOnAgent: number;
  windows: SpawnQuotaWindow[];
  message: string;
}

// One warm-up at a time: the client's cache expiry only moves once a fetch
// resolves, so a burst of spawns would otherwise send one request each.
const warming = new WeakSet<FastifyInstance>();

function warmRunwayCache(app: FastifyInstance): void {
  if (warming.has(app)) return;
  warming.add(app);
  void fetchRunwayLimits(app)
    .catch(() => {})
    .finally(() => warming.delete(app));
}

function describeWindow(window: SpawnQuotaWindow): string {
  let reset = "";
  if (window.resetAt !== null) {
    // A bare time of day is ambiguous for a window that resets days away.
    const far = Date.parse(window.resetAt) - Date.now() >= 24 * 60 * 60_000;
    const day = far ? `${window.resetAt.slice(0, 10)} ` : "";
    reset = ` (resets ${day}${window.resetAt.slice(11, 16)}Z)`;
  }
  return `${Math.round(window.pctUsed)}% used in its ${window.windowType} window${reset}`;
}

/**
 * The warning for the child `childId`, just spawned by `parentId`, or
 * undefined. Synchronous on purpose: it reads the cached Runway snapshot and
 * only STARTS a refresh, so a spawn never waits on Runway. It never throws.
 */
export function spawnQuotaWarning(
  app: FastifyInstance,
  parentId: number,
  childId: number,
): SpawnQuotaWarning | undefined {
  try {
    const settings = getStoredSettings(app.db);
    const threshold = settings.sessions.fanOutQuotaWarnPercent;
    if (threshold <= 0 || !isRunwayConfigured(app)) return undefined;

    // Nothing else refreshes the cache on an install without Task Master, so
    // each spawn warms it for the next one. A no-op while it is still fresh.
    const limits = peekRunwayLimits(app);
    warmRunwayCache(app);
    if (limits === null) return undefined;

    const live = app.db
      .select({ id: sessions.id, command: sessions.command, model: sessions.model })
      .from(sessions)
      .where(and(eq(sessions.parentSessionId, parentId), eq(sessions.status, "active")))
      .all();
    const child = live.find((row) => row.id === childId);
    const agent = child === undefined ? null : commandAgentBin(child.command);
    if (child === undefined || agent === null) return undefined;
    const liveChildrenOnAgent = live.filter((row) => commandAgentBin(row.command) === agent).length;
    if (liveChildrenOnAgent < 2) return undefined;

    const targets = new Set(claimTargets(app, agent, child.model));
    const windows: SpawnQuotaWindow[] = limits.cards.flatMap((card) => {
      if (card.stale || card.isUnlimited || card.pctUsed === null) return [];
      if (card.pctUsed < threshold || isCardWindowReset(card)) return [];
      const mapped = targetsFromMap(settings.runway.providerMap, card.providerId);
      if (!mapped.some((target) => targets.has(target))) return [];
      return [
        {
          windowType: card.windowType,
          pctUsed: card.pctUsed,
          resetAt: card.resetAt?.toISOString() ?? null,
        },
      ];
    });
    if (windows.length === 0) return undefined;

    // The message names the fullest window; `windows` lists them all.
    const fullest = windows.reduce((a, b) => (b.pctUsed > a.pctUsed ? b : a));
    return {
      agent,
      liveChildrenOnAgent,
      windows,
      message:
        `${liveChildrenOnAgent} live children share this agent's quota, which is ` +
        `${describeWindow(fullest)}. Consider fewer parallel children.`,
    };
  } catch (err) {
    app.log.warn({ err }, "[sessions] could not compute the spawn quota warning");
    return undefined;
  }
}

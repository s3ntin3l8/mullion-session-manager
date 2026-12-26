// The periodic checks that must run on the host that owns a session, whatever
// its role (#4609). `plugins/pty.ts` calls this from the primary's reconcile
// timer and from an agent host's own timer, so a check added here runs
// everywhere. Nothing here may read `app.db`: an agent host has none, which is
// why the caller supplies the staleness thresholds.
import type { FastifyInstance } from "fastify";
import { detectClaudeUsageLimits } from "./claude-usage-limit.js";
import { detectCodexRateLimits } from "./codex-rate-limit.js";

export interface StaleStateLimits {
  staleErrorMs: number;
  staleBusyMs: number;
}

export function runHostSessionSweeps(
  app: FastifyInstance,
  readLimits: () => StaleStateLimits,
): void {
  // Usage limits that no hook reports, read off a file on this host: Codex's
  // rollout (#1734) and Claude Code's soft-limit transcript line (#3806).
  detectCodexRateLimits(app).catch((err) => {
    app.log.error({ err }, "codex rate-limit sweep failed");
  });
  detectClaudeUsageLimits(app).catch((err) => {
    app.log.error({ err }, "claude usage-limit sweep failed");
  });

  // Synchronous, unlike the sweeps above: a throw (e.g. the primary's settings
  // read landing after the DB closed) would otherwise become an uncaught
  // exception straight out of a Timeout callback. One missed tick is harmless.
  try {
    const { staleErrorMs, staleBusyMs } = readLimits();
    const clearedErrors = app.pty.sweepStaleErrors(staleErrorMs);
    if (clearedErrors.length > 0) {
      app.log.info({ sessionIds: clearedErrors }, "cleared stale errorState past its TTL");
    }
    // Issue #320 — blocked latches (permission/plan/gate/promote/elicitation)
    // use staleErrorMs; busy latches (compact/subagent/tool in flight) use the
    // longer staleBusyMs.
    const clearedBlocked = app.pty.sweepStaleStates(staleErrorMs, staleBusyMs);
    if (clearedBlocked.length > 0) {
      app.log.info(
        { sessionIds: clearedBlocked },
        "cleared stale blocked/busy states past their TTL",
      );
    }
  } catch (err) {
    app.log.error({ err }, "stale-state sweep failed");
  }
}

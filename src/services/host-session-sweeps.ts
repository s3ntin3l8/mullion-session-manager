// The periodic checks that must run on the host that owns a session, whatever
// its role (#4609). `plugins/pty.ts` calls this from the primary's reconcile
// timer and from an agent host's own timer, so a check added here runs
// everywhere. Nothing here may read `app.db`: an agent host has none.
import type { FastifyInstance } from "fastify";
import { detectClaudeUsageLimits } from "./claude-usage-limit.js";
import { detectCodexRateLimits } from "./codex-rate-limit.js";

/** How long an unresolved error, or a blocked latch, stays on a session. */
const STALE_ERROR_MS = 30 * 60_000;
/** The same for a busy latch: a compaction, subagent run or tool call can
 * legitimately take much longer than an unresolved error should sit unnoticed. */
const STALE_BUSY_MS = 2 * 60 * 60_000;

export function runHostSessionSweeps(app: FastifyInstance): void {
  // Usage limits that no hook reports, read off a file on this host: Codex's
  // rollout (#1734) and Claude Code's soft-limit transcript line (#3806).
  detectCodexRateLimits(app).catch((err) => {
    app.log.error({ err }, "codex rate-limit sweep failed");
  });
  detectClaudeUsageLimits(app).catch((err) => {
    app.log.error({ err }, "claude usage-limit sweep failed");
  });

  // Synchronous, unlike the sweeps above: a throw would otherwise become an
  // uncaught exception straight out of a Timeout callback. One missed tick is
  // harmless.
  try {
    const clearedErrors = app.pty.sweepStaleErrors(STALE_ERROR_MS);
    if (clearedErrors.length > 0) {
      app.log.info({ sessionIds: clearedErrors }, "cleared stale errorState past its TTL");
    }
    // Issue #320 — blocked latches (permission/plan/gate/promote/elicitation)
    // use STALE_ERROR_MS; busy latches (compact/subagent/tool in flight) use the
    // longer STALE_BUSY_MS.
    const clearedBlocked = app.pty.sweepStaleStates(STALE_ERROR_MS, STALE_BUSY_MS);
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

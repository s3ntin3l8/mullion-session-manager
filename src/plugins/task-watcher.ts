import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { startTaskWatcher } from "../services/task-watcher.js";
import { recoverStrandedDispatches } from "../services/task-stranded-dispatch.js";
import { resolveTaskMasterConfig } from "../services/task-config.js";
import { createTaskWorktreeSweep } from "../services/task-worktree-sweep.js";

/** #2220 — how often finished tasks' leftover worktrees are swept. */
export const TASK_WORKTREE_SWEEP_INTERVAL_MS = 30 * 60_000;
/** The first pass, soon after boot, once agent hosts have had time to connect. */
export const TASK_WORKTREE_FIRST_SWEEP_DELAY_MS = 2 * 60_000;

// Phase 2.5 Task Master, Thin Slice (issue #214/#227). Registered whenever
// this is the primary role (mirrors githubPRPollerPlugin) — no longer
// gated on MULLION_TASK_MASTER_ENABLED at registration time.
//
// Settings UI follow-up (Task Master enable/disable is now runtime-
// toggleable, see task-config.ts): the plugin always registers so a toggle
// flip takes effect without a restart. The timer still always starts;
// startTaskWatcher's pollOnce() checks the *resolved* enabled state
// (env default, overridable via settings.taskMaster.enabled) at the top of
// every sweep and skips GitHub ingest + auto-claim entirely when it's off,
// same short-circuit shape as the pre-existing autoClaimPaused check. This
// is a deliberate behavior change from the old "flag off = plugin never
// registers, zero timers, zero DB queries" contract: a disabled install now
// runs a cheap timer that does one settings SELECT per tick and nothing
// else. GET /api/tasks stays unconditional either way — it always served
// the local board regardless of this plugin once 6.9 shipped (see
// routes/tasks.ts's own doc comment).
export const taskWatcherPlugin = fp(async (app: FastifyInstance) => {
  if (app.config.MULLION_ROLE !== "primary") return;

  let cleanup: (() => void) | null = null;
  let firstSweep: NodeJS.Timeout | undefined;
  let sweepTimer: NodeJS.Timeout | undefined;
  const sweepWorktrees = createTaskWorktreeSweep(app);

  // The resolved enabled state (not the raw env var), read on every tick,
  // matching pollOnce()'s own gate, so a runtime toggle takes effect.
  function sweep() {
    if (!resolveTaskMasterConfig(app).enabled) return;
    void sweepWorktrees().catch((err) => {
      app.log.warn({ err }, "task-watcher: task worktree sweep threw");
    });
  }

  app.addHook("onReady", () => {
    // Timers, so a slow or hung filesystem never delays `listen()`.
    firstSweep = setTimeout(sweep, TASK_WORKTREE_FIRST_SWEEP_DELAY_MS);
    firstSweep.unref();
    sweepTimer = setInterval(sweep, TASK_WORKTREE_SWEEP_INTERVAL_MS);
    sweepTimer.unref();
    // #4408 — before the first dispatch sweep, while nothing is in flight.
    // Not awaited: ending a left-over worker can mean a slow remote host.
    void recoverStrandedDispatches(app).catch((err) => {
      app.log.warn({ err }, "task-watcher: stranded dispatch recovery threw");
    });
    cleanup = startTaskWatcher(app);
  });

  app.addHook("onClose", () => {
    if (firstSweep) clearTimeout(firstSweep);
    if (sweepTimer) clearInterval(sweepTimer);
    if (cleanup) cleanup();
  });
});

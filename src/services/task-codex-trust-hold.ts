import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import type { projects } from "../db/schema.js";
import { LOCAL_HOST_ID } from "../shared/constants.js";
import type { CodexHookTrust } from "../shared/types.js";
import { getCodexHookTrust } from "./hook-adapters/codex-trust.js";
import { commandAgentBin } from "./hook-adapters/index.js";
import { refreshRemoteHostAgents } from "./host-agents.js";
import { broadcastTaskEvent } from "./task-events.js";
import { hostLabel } from "./task-start-check.js";

export const CODEX_TRUST_HOLD_DETAIL =
  "Codex is waiting for /hooks trust — open codex once and approve Mullion's hooks";

/** Whether a `failureReason` is this hold's text, for the local or a remote host. */
export function isCodexTrustHoldDetail(reason: string | null): boolean {
  return reason?.startsWith(CODEX_TRUST_HOLD_DETAIL) ?? false;
}

/**
 * How old a held remote host's CLI list may get before it is read again. Well
 * above the task poll interval, so a hold does not read the host on every sweep.
 */
const HELD_REREAD_MS = 5 * 60_000;

/** Codex's hook trust on the host; undefined when that host has not reported it. */
function hostCodexTrust(app: FastifyInstance, hostId: string): CodexHookTrust | undefined {
  if (hostId === LOCAL_HOST_ID) return getCodexHookTrust();
  return app.hostAgentTracker?.cliList(hostId).clis?.find((c) => c.id === "agent:codex")?.hookTrust;
}

/**
 * Issue #3341 — the Codex `/hooks` trust gate for a task that is already
 * `ready`. Returns a "codex-trust-held" outcome while the resolved agent is
 * codex and the placement host's hook trust is `"pending"`, else null
 * (dispatch proceeds, also when a remote host's state is unknown). Fails open
 * (logs a warning and dispatches) if the trust check throws.
 */
export function codexTrustHold(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  command: string,
  workerHostId: string,
): { ok: false; reason: "codex-trust-held"; detail: string } | null {
  if (commandAgentBin(command) === "codex") {
    let trust: CodexHookTrust | undefined;
    try {
      trust = hostCodexTrust(app, workerHostId);
    } catch (err) {
      app.log.warn(
        { err, taskId: task.id },
        "task dispatch: getCodexHookTrust failed — dispatching anyway",
      );
    }
    if (trust === "pending") {
      let detail = CODEX_TRUST_HOLD_DETAIL;
      if (workerHostId !== LOCAL_HOST_ID) {
        detail += ` on host ${hostLabel(app, workerHostId)}`;
        // So that approving releases the task before the full re-read interval.
        if (app.hostAgentTracker?.isStale(workerHostId, HELD_REREAD_MS)) {
          void refreshRemoteHostAgents(app, workerHostId).catch((err: unknown) => {
            app.log.debug({ err, hostId: workerHostId }, "task dispatch: agent re-read failed");
          });
        }
      }
      if (
        task.failureReason !== detail ||
        !task.dispatchHeld ||
        task.dispatchFailingSince !== null
      ) {
        const written = app.db
          .update(tasks)
          .set({
            failureReason: detail,
            dispatchHeld: true,
            dispatchFailingSince: null,
          })
          .where(and(eq(tasks.id, task.id), eq(tasks.status, "ready")))
          .run();
        if (written.changes > 0) {
          app.log.info({ taskId: task.id }, `task dispatch: ${detail} — holding the task`);
          broadcastTaskEvent({
            taskId: task.id,
            projectId: project.id,
            kind: "dispatch",
            ts: Date.now(),
          });
        }
      }
      return { ok: false, reason: "codex-trust-held", detail };
    }
  }
  // Gate is clear (or no longer codex): drop a hold text left by an earlier sweep.
  if (isCodexTrustHoldDetail(task.failureReason)) {
    const cleared = app.db
      .update(tasks)
      .set({ failureReason: null, dispatchHeld: false, dispatchFailingSince: null })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "ready")))
      .run();
    if (cleared.changes > 0) {
      broadcastTaskEvent({
        taskId: task.id,
        projectId: project.id,
        kind: "dispatch",
        ts: Date.now(),
      });
    }
  }
  return null;
}

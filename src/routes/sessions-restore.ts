// POST /api/sessions/:id/restore — bring back a session the host's REBOOT killed.
//
// The reconciler (session-reconciler.ts) records `interruptedAt` on a row it
// flips to "exited" when the host's boot id changed under the session. This
// route is the human's answer to that: it relaunches the session as a
// REPLACEMENT (a new row, like promote — a session's token, state file and
// scope were torn down with the old one, so its id is not reused), in the same
// project and cwd, resuming the agent's own conversation where the CLI can.
//
// The replacement runs on the session's own host, never another: the
// conversation and the working directory only exist there.
import type { FastifyInstance } from "fastify";
import { resolveBackend } from "../services/session-backend.js";
import { HostAwaitingApprovalError } from "../services/remote-host-errors.js";
import {
  getSessionRow,
  handOverRestoredSession,
  lastSessionTitles,
  type SessionRow,
} from "../services/session-store.js";
import { decideSessionGithubRole } from "../services/session-github-role.js";
import { createSessionRecord } from "../services/session-lifecycle.js";
import { runsInBackground } from "../services/session-adopt.js";
import { adapterCanRestoreConversation } from "../services/hook-adapters/index.js";
import { getStoredSettings } from "../services/settings.js";
import { resolveSessionHostId, withLiveStatus } from "../services/session-live-info.js";

// Tolerant: a corrupt `env` column must not block replacing the session.
function parseEnv(raw: string | null): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a REPLACEMENT session (promote, restore) launches with from the row it
 * replaces. Where it runs and what conversation it resumes stay the caller's.
 */
export function replacementLaunchOptions(app: FastifyInstance, row: SessionRow) {
  return {
    projectId: row.projectId,
    command: row.command,
    name: row.name ?? undefined,
    nameLocked: row.nameLocked,
    skipPermissions: row.skipPermissions ?? undefined,
    promptsOn: row.promptsOn ? true : undefined,
    model: row.model ?? undefined,
    smallModel: row.smallModel ?? undefined,
    env: parseEnv(row.env),
    // A replaced child relaunches with the constraints it had.
    background: runsInBackground(row) ? true : undefined,
    // #4628 — and with the GitHub access it had.
    githubRole: decideSessionGithubRole(app, row),
  };
}

export async function sessionsRestoreRoute(app: FastifyInstance) {
  // Two overlapping restores of one row would both pass the checks below and
  // start two replacements. In-memory is enough: it only has to cover this
  // process's own overlapping requests.
  const restoring = new Set<number>();

  app.post<{ Params: { id: string } }>(
    "/api/sessions/:id/restore",
    {
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      },
    },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
      if (restoring.has(sessionId)) return reply.conflict("Session is already being restored");
      restoring.add(sessionId);
      try {
        const row = getSessionRow(app.db, sessionId);
        if (!row) return reply.notFound();
        if (row.status !== "exited" || row.interruptedAt === null) {
          return reply.conflict("Session was not interrupted by a host reboot");
        }
        const hostId = resolveSessionHostId(app, row);
        // The reconciler already tried to reclaim an isolated session's
        // worktree when it exited; if that succeeded the directory is gone, and
        // a relaunch there would fail in a way that reads as a Mullion fault.
        if (row.cwd) {
          let exists: boolean;
          try {
            exists = await resolveBackend(app, hostId).cwdExists(row.cwd);
          } catch (err) {
            if (err instanceof HostAwaitingApprovalError) throw err;
            app.log.warn({ err, sessionId, hostId }, "restore: could not check the directory");
            return reply.badGateway("Could not reach the session's host to restore it");
          }
          if (!exists) {
            return reply.conflict(`The session's working directory is gone: ${row.cwd}`);
          }
        }

        const resumeAgentSessionId =
          // A leading `-` would be read by the CLI as an option, not an id (the
          // promote path rejects the same; shellQuote only stops the shell).
          row.restoreAgentSessionId &&
          !row.restoreAgentSessionId.startsWith("-") &&
          adapterCanRestoreConversation(row.command)
            ? row.restoreAgentSessionId
            : undefined;

        const created = await createSessionRecord(app, {
          ...replacementLaunchOptions(app, row),
          // Until the agent sets its title again, which not every one does.
          name: lastSessionTitles(app.db, [row]).get(sessionId) ?? row.name ?? undefined,
          cwd: row.cwd ?? undefined,
          hostId,
          placementReason: `restored on ${hostId}, where the interrupted session ran`,
          kind: "terminal",
          resumeAgentSessionId,
        });
        if (!created.ok) {
          // Nothing is left running, and the reason says why.
          if (
            created.reason === "host-unsupported" ||
            created.reason === "host-updating" ||
            created.reason === "host-awaiting-approval" ||
            created.reason === "killed-during-launch"
          ) {
            return reply.conflict(created.detail);
          }
          return reply.badGateway(
            created.reason === "outcome-unknown"
              ? `The restore may have started; check session ${created.sessionId ?? "list"} before retrying`
              : "Failed to relaunch the session",
          );
        }

        // One transaction: the replacement takes the old row's worktree, and
        // the old row is dismissed and its offer spent. Partial state (a live
        // replacement while the old row still offers a restore) cannot exist.
        handOverRestoredSession(app.db, sessionId, created.row.id);

        reply.code(201);
        const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
        const live = await withLiveStatus(
          app,
          getSessionRow(app.db, created.row.id) ?? created.row,
          idleThresholdMs,
          hostId,
        );
        // `resumed`: the agent's own conversation was reopened, not just the
        // command relaunched — what the UI tells the human happened.
        return { ...live, restoredFrom: sessionId, resumed: resumeAgentSessionId !== undefined };
      } finally {
        restoring.delete(sessionId);
      }
    },
  );
}

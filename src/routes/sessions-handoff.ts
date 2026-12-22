// Issue #3990 — POST /api/sessions/:id/handoff
//
// Starts a new session in the source session's project, host, and working
// directory, seeded with a trimmed excerpt of the source's transcript. The
// source keeps running. When the source works in a Mullion-managed worktree,
// the new session shares the directory without owning it (no worktree /
// isolate / ownedWorktree is passed).
import type { FastifyInstance } from "fastify";
import { getSessionRow } from "../services/session-store.js";
import { createSessionRecord } from "../services/session-lifecycle.js";
import { getAdapterTranscriptFormat } from "../services/hook-adapters/index.js";
import { commandSupportsSeed, resolveSeedDelivered } from "../services/task-agent-resolve.js";
import { getStoredSettings } from "../services/settings.js";
import { resolveSessionHostId, withLiveStatus } from "../services/session-live-info.js";
import {
  buildHandoffSeed,
  readHandoffTranscript,
  type HandoffMode,
} from "../services/session-handoff.js";

interface HandoffSessionBody {
  command: string;
  mode: HandoffMode;
  note?: string;
}

const handoffSessionSchema = {
  params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
  body: {
    type: "object",
    required: ["command", "mode"],
    additionalProperties: false,
    properties: {
      command: { type: "string", minLength: 1 },
      mode: { type: "string", enum: ["side", "continue"] },
      note: { type: "string" },
    },
  },
} as const;

export async function sessionsHandoffRoute(app: FastifyInstance) {
  app.post<{ Params: { id: string }; Body: HandoffSessionBody }>(
    "/api/sessions/:id/handoff",
    { schema: handoffSessionSchema },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();

      if (getAdapterTranscriptFormat(row.command) === null) {
        return reply.code(501).send({
          error: "this agent CLI does not expose a readable transcript (not-supported)",
        });
      }

      const srcHostId = resolveSessionHostId(app, row);
      const transcript = await readHandoffTranscript(app, srcHostId, sessionId);
      if (!transcript.ok) {
        return reply.code(transcript.status).send({ error: transcript.error });
      }

      const { command, mode, note } = request.body;
      const { seed } = buildHandoffSeed({
        sourceSessionId: sessionId,
        entries: transcript.entries,
        mode,
        note,
        truncatedFromRead: transcript.truncatedFromRead,
      });

      // Same initialPrompt vs seedPrompt choice as POST /api/sessions — never both.
      const deliverAsInitialPrompt = commandSupportsSeed(command);
      const result = await createSessionRecord(app, {
        projectId: row.projectId,
        command,
        hostId: srcHostId,
        cwd: row.cwd ?? undefined,
        kind: "terminal",
        placementReason:
          mode === "side"
            ? `side session started from session ${sessionId}`
            : `handed off from session ${sessionId}`,
        transcriptSourceSessionId: sessionId,
        initialPrompt: deliverAsInitialPrompt ? seed : undefined,
        seedPrompt: deliverAsInitialPrompt ? undefined : seed,
      });

      if (!result.ok) {
        if (result.reason === "unknown-project") return reply.badRequest("Unknown projectId");
        if (result.reason === "host-unknown-project") {
          return reply.badRequest(
            result.detail ?? "The host this session runs on has no path for this project",
          );
        }
        if (result.reason === "host-unsupported" || result.reason === "host-awaiting-approval") {
          return reply.conflict(result.detail);
        }
        if (result.reason === "outcome-unknown") {
          return reply.code(503).send({
            statusCode: 503,
            error: "Service Unavailable",
            message: `The handoff may have started; check session ${result.sessionId ?? "list"} before retrying`,
            sessionId: result.sessionId,
          });
        }
        return reply.badGateway(
          (result.reason === "spawn-failed" ? result.detail : undefined) ??
            "Failed to spawn session on host",
        );
      }

      reply.code(201);
      const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
      const sessionHostId = result.row.hostId ?? result.project.hostId;
      const liveStatus = await withLiveStatus(app, result.row, idleThresholdMs, sessionHostId);
      const seedDelivered = resolveSeedDelivered(
        deliverAsInitialPrompt,
        sessionHostId,
        result.initialPromptApplied,
      );
      return {
        ...liveStatus,
        handedOffFrom: sessionId,
        mode,
        initialPromptApplied: seedDelivered,
      };
    },
  );
}

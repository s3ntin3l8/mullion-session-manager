// Issue #3990 — POST /api/sessions/:id/handoff
//
// Starts a session seeded with the source transcript. Same-directory handoffs
// share the source checkout. A targeted continue imports a separate worktree.
import type { FastifyInstance } from "fastify";
import { getSessionRow } from "../services/session-store.js";
import { createSessionRecord } from "../services/session-lifecycle.js";
import { runsInBackground } from "../services/session-adopt.js";
import { decideSessionGithubRole } from "../services/session-github-role.js";
import { commandAgentBin, getAdapterTranscriptFormat } from "../services/hook-adapters/index.js";
import { commandSupportsSeed, resolveSeedDelivered } from "../services/task-agent-resolve.js";
import { getStoredSettings } from "../services/settings.js";
import { resolveSessionHostId, withLiveStatus } from "../services/session-live-info.js";
import { buildHandoffSeed, readHandoffTranscript } from "../services/session-handoff.js";
import type { BuildHandoffSeedInput, HandoffMode } from "../services/session-handoff.js";
import type { CreateSessionParams } from "../services/session-lifecycle-types.js";

interface HandoffSessionBody {
  command: string;
  mode: HandoffMode;
  note?: string;
  targetHostId?: string;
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
      targetHostId: { type: "string", minLength: 1, maxLength: 128 },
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

      const { command, mode, note, targetHostId } = request.body;
      if (targetHostId !== undefined && mode === "side") {
        return reply.badRequest('targetHostId requires mode "continue"');
      }

      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();

      if (getAdapterTranscriptFormat(row.command) === null) {
        return reply.code(501).send({
          error: "this agent CLI does not expose a readable transcript (not-supported)",
        });
      }

      // The same CLI keeps the source's permission mode; another one follows its
      // own setting. Never taken from the request.
      const bin = commandAgentBin(command);
      const skipPermissions =
        bin === commandAgentBin(row.command)
          ? (row.skipPermissions ?? undefined)
          : bin !== null && getStoredSettings(app.db).launchers.skipPermissionsAgents.includes(bin);

      const srcHostId = resolveSessionHostId(app, row);
      const transcript = await readHandoffTranscript(app, srcHostId, sessionId);
      if (!transcript.ok) {
        return reply.code(transcript.status).send({ error: transcript.error });
      }

      const seedInput: BuildHandoffSeedInput = {
        sourceSessionId: sessionId,
        entries: transcript.entries,
        mode,
        note,
        truncatedFromRead: transcript.truncatedFromRead,
      };

      // Same initialPrompt vs seedPrompt choice as POST /api/sessions — never both.
      const deliverAsInitialPrompt = commandSupportsSeed(command);
      const promptDelivery = deliverAsInitialPrompt ? "initialPrompt" : "seedPrompt";
      const checkout: Pick<
        CreateSessionParams,
        "hostId" | "cwd" | "target" | "worktreeHandoff" | "initialPrompt" | "seedPrompt"
      > =
        targetHostId === undefined
          ? {
              hostId: srcHostId,
              cwd: row.cwd ?? undefined,
              [promptDelivery]: buildHandoffSeed(seedInput).seed,
            }
          : {
              target: { hostId: targetHostId },
              worktreeHandoff: {
                sourceHostId: srcHostId,
                sourceCwd: row.cwd,
                seedInput,
                promptDelivery,
              },
            };
      const result = await createSessionRecord(app, {
        projectId: row.projectId,
        command,
        ...checkout,
        kind: "terminal",
        skipPermissions,
        placementReason:
          mode === "side"
            ? `side session started from session ${sessionId}`
            : `handed off from session ${sessionId}`,
        transcriptSourceSessionId: sessionId,
        // Continuing a child keeps its priority, as restore and promote do.
        background: runsInBackground(row) ? true : undefined,
        githubRole: decideSessionGithubRole(app, row),
      });

      if (!result.ok) {
        if (result.reason === "unknown-project") return reply.badRequest("Unknown projectId");
        if (result.reason === "host-unknown-project") {
          return reply.badRequest(
            result.detail ?? "The host this session runs on has no path for this project",
          );
        }
        if (
          result.reason === "no-target-host" ||
          result.reason === "host-unsupported" ||
          result.reason === "host-awaiting-approval" ||
          result.reason === "host-updating" ||
          result.reason === "killed-during-launch"
        ) {
          return reply.conflict(result.detail);
        }
        if (result.reason === "handoff-source-not-a-repo") {
          return reply.unprocessableEntity(result.detail);
        }
        if (result.reason === "worktree-failed") {
          return reply.badGateway(result.detail ?? "Failed to transfer the source worktree");
        }
        if (result.reason === "outcome-unknown") {
          return reply.code(503).send({
            statusCode: 503,
            error: "Service Unavailable",
            message:
              targetHostId !== undefined && result.sessionId === undefined
                ? (result.detail ?? "The worktree transfer outcome is unknown")
                : `The handoff may have started; check session ${result.sessionId ?? "list"} before retrying`,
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

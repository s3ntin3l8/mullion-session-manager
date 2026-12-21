// /api/sessions/:id/queued-prompts — a human queues a prompt for a session (#3978).
//
// The dashboard can type into a live terminal over /ws/terminal, but cannot hand text to a
// session that is busy. These routes put it on the durable message queue
// (services/session-message-queue.ts) with source "human": an idle target gets it at once,
// a busy or blocked one when it is next ready (never while a permission dialog is up — the
// queue's check and deliverPrompt's before-submit check both refuse to type over one), and
// never while the human is typing in that terminal (services/human-typing.ts). It is typed
// as written, with no "Message from session N" frame.
//
// Authentication is the app-wide /api gate (plugins/auth.ts): the deployment token or a
// dashboard cookie. A session's own hook token is not accepted there, and no control-socket
// op forwards to these routes, so a session cannot queue a prompt for itself or another.
// There is no sender session, so no cross-project check applies.
import type { FastifyInstance } from "fastify";
import { getAdapterPromptFraming } from "../services/hook-adapters/index.js";
import { MAX_PROMPT_BYTES, sanitizePromptText } from "../services/hook-adapters/shared.js";
import { getSessionRow } from "../services/session-store.js";
import { MAX_LONG_MESSAGE_TTL_MS, type QueuedMessage } from "../services/session-message-queue.js";
import { messageState, refuseIfBlockedOrGone } from "../plugins/control-socket-support.js";

/** How long a queued prompt may wait for its target, when the caller names no TTL. */
export const DEFAULT_QUEUED_PROMPT_TTL_SECONDS = 24 * 60 * 60;
const MAX_TTL_SECONDS = MAX_LONG_MESSAGE_TTL_MS / 1000;

interface SessionParams {
  id: string;
}
interface MessageParams extends SessionParams {
  messageId: string;
}

const textSchema = { type: "string" } as const;

function view(message: QueuedMessage) {
  return {
    id: message.id,
    source: message.source,
    text: message.text,
    status: message.status,
    ...(message.reason !== undefined ? { reason: message.reason } : {}),
    createdAt: message.createdAt,
    expiresAt: message.expiresAt,
    ...(message.notBefore !== undefined ? { notBefore: message.notBefore } : {}),
    ...(message.finishedAt !== undefined ? { finishedAt: message.finishedAt } : {}),
  };
}

export async function sessionQueuedPromptsRoute(app: FastifyInstance) {
  /** The error reply for text that cannot be queued, else null. */
  function textProblem(text: string): { status: number; message: string } | null {
    if (Buffer.byteLength(text, "utf8") > MAX_PROMPT_BYTES) {
      return { status: 413, message: `'text' exceeds ${MAX_PROMPT_BYTES} bytes` };
    }
    // What would actually be typed: control characters alone must not become a bare Enter.
    if (sanitizePromptText(text).trim().length === 0) {
      return { status: 400, message: "'text' is required" };
    }
    return null;
  }

  function parseId(raw: string): number | null {
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  /** The queued message `messageId`, only if it is for session `sessionId`. */
  function messageOf(params: MessageParams): QueuedMessage | undefined {
    const message = messageState(app).queue.get(params.messageId);
    return message && String(message.targetSessionId) === String(Number(params.id))
      ? message
      : undefined;
  }

  app.post<{ Params: SessionParams; Body: { text: string; ttlSeconds?: number } }>(
    "/api/sessions/:id/queued-prompts",
    {
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        body: {
          type: "object",
          required: ["text"],
          additionalProperties: false,
          properties: {
            text: textSchema,
            ttlSeconds: { type: "integer", minimum: 1, maximum: MAX_TTL_SECONDS },
          },
        },
      },
    },
    async (request, reply) => {
      const sessionId = parseId(request.params.id);
      if (sessionId === null) return reply.badRequest("Invalid session id");
      const { text, ttlSeconds } = request.body;
      const problem = textProblem(text);
      if (problem) return reply.status(problem.status).send({ message: problem.message });
      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound("Session not found");
      if (row.status !== "active") return reply.conflict("The session is gone");
      // The same lookup the typing uses: an agent with no prompt framing (a shell, gemini)
      // can never receive this, so say so now rather than let the message expire.
      if (getAdapterPromptFraming(row.command, "x", { bracketedPaste: false }) === null) {
        return reply
          .status(501)
          .send({ message: "prompt delivery is not supported for this session's agent" });
      }
      // Busy and blocked are fine (the message waits); gone is not.
      const refusal = await refuseIfBlockedOrGone(app, String(sessionId));
      if (refusal && !refusal.ok) {
        if (refusal.status === 404) return reply.notFound("Session not found");
        if (/^agent_gone\b/.test(refusal.error ?? "")) return reply.conflict("The session is gone");
      }
      const queued = messageState(app).queue.enqueue({
        source: "human",
        fromSessionId: null,
        targetSessionId: sessionId,
        text,
        ttlMs: (ttlSeconds ?? DEFAULT_QUEUED_PROMPT_TTL_SECONDS) * 1000,
      });
      if (!queued) return reply.tooManyRequests("Too many prompts are already waiting");
      return reply.status(202).send(view(queued));
    },
  );

  app.get<{ Params: SessionParams }>(
    "/api/sessions/:id/queued-prompts",
    {
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      },
    },
    async (request, reply) => {
      const sessionId = parseId(request.params.id);
      if (sessionId === null) return reply.badRequest("Invalid session id");
      if (!getSessionRow(app.db, sessionId)) return reply.notFound("Session not found");
      return { messages: messageState(app).queue.listFor(sessionId).map(view) };
    },
  );

  app.patch<{ Params: MessageParams; Body: { text: string } }>(
    "/api/sessions/:id/queued-prompts/:messageId",
    {
      schema: {
        params: {
          type: "object",
          required: ["id", "messageId"],
          properties: { id: { type: "string" }, messageId: { type: "string" } },
        },
        body: {
          type: "object",
          required: ["text"],
          additionalProperties: false,
          properties: { text: textSchema },
        },
      },
    },
    async (request, reply) => {
      const problem = textProblem(request.body.text);
      if (problem) return reply.status(problem.status).send({ message: problem.message });
      if (!messageOf(request.params)) return reply.notFound("Queued prompt not found");
      const updated = messageState(app).queue.update(request.params.messageId, request.body.text);
      if (!updated) return reply.conflict("The prompt is no longer waiting");
      return view(updated);
    },
  );

  app.delete<{ Params: MessageParams }>(
    "/api/sessions/:id/queued-prompts/:messageId",
    {
      schema: {
        params: {
          type: "object",
          required: ["id", "messageId"],
          properties: { id: { type: "string" }, messageId: { type: "string" } },
        },
      },
    },
    async (request, reply) => {
      if (!messageOf(request.params)) return reply.notFound("Queued prompt not found");
      if (!messageState(app).queue.cancel(request.params.messageId)) {
        return reply.conflict("The prompt is no longer waiting");
      }
      return reply.status(204).send();
    },
  );
}

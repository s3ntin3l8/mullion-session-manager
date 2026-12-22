/**
 * Shared resolvers and the output-wait body for the control-socket OPS partials
 * (issue #3889). This module does not import OPS.
 */
import { compileOutputMatcher } from "../services/output-wait.js";
import { parseWaitTimeout } from "../services/session-wait.js";
import { resolveBackend } from "../services/session-backend.js";
import {
  extractIdField,
  sessionRowIsActive,
  resolveTargetSessionId,
  resolveOwnedSessionId,
  resolveTranscriptSessionId,
  resolveTargetProjectId,
} from "../services/control-session-authority.js";
import type { DeclaredResolver, OpContext, ReplyPayload, Route } from "./control-socket-core.js";
import { bad, owned, pinned, unscoped, MAX_WAITS_PER_CONNECTION } from "./control-socket-core.js";
import { NOT_LOCAL_MESSAGE, adoptLocalChild, childHostId } from "./control-socket-support.js";

/** The shared body of `sessions.wait_for_output` / `docks.wait_for_output`:
 * the caller has already pinned `id` to a session it may wait on. */
export async function waitOutputFor(
  { app, conn, body, reply }: OpContext,
  id: string,
): Promise<void> {
  const matcher = compileOutputMatcher(body?.match, body?.regex);
  if (!matcher.ok) {
    reply(bad(400, matcher.error));
    return;
  }
  const timeout = parseWaitTimeout(body?.timeoutMs);
  if (!timeout.ok) {
    reply(bad(400, timeout.error));
    return;
  }
  const afterOffset = body?.afterOffset;
  if (
    afterOffset !== undefined &&
    (typeof afterOffset !== "number" || !Number.isInteger(afterOffset) || afterOffset < 0)
  ) {
    reply(bad(400, "'afterOffset' must be a non-negative integer"));
    return;
  }
  const afterSeq = body?.afterSeq;
  if (
    afterSeq !== undefined &&
    (typeof afterSeq !== "number" || !Number.isInteger(afterSeq) || afterSeq < 0)
  ) {
    reply(bad(400, "'afterSeq' must be a non-negative integer"));
    return;
  }
  if ((conn.activeWaits ?? 0) >= MAX_WAITS_PER_CONNECTION) {
    reply(bad(429, "too many pending waits on this connection"));
    return;
  }
  const unverifiable = await adoptLocalChild(app, id);
  if (unverifiable) {
    reply(unverifiable);
    return;
  }
  const controller = new AbortController();
  const onClose = () => controller.abort();
  const offClose = conn.onClose(onClose);
  conn.activeWaits = (conn.activeWaits ?? 0) + 1;
  try {
    const callerActive = () => conn.scope !== "session" || sessionRowIsActive(app, conn.sessionId!);
    // The wait runs on the child's own host (issue #1951): the PTY lives
    // there. A local child is one in-process wait; a remote one is a loop
    // of bounded waits (SessionBackend.waitOutput).
    const outcome = await resolveBackend(app, childHostId(app, id)).waitOutput(id, {
      match: body?.match as string,
      regex: body?.regex === true,
      timeoutMs: timeout.timeoutMs,
      ...(afterOffset !== undefined ? { afterOffset } : {}),
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      signal: controller.signal,
      // The caller must stay active for the whole wait, same as sessions.wait.
      alive: callerActive,
    });
    if ("aborted" in outcome) return;
    if ("notRunning" in outcome) {
      reply(bad(409, NOT_LOCAL_MESSAGE));
      return;
    }
    if ("failed" in outcome) {
      reply(bad(outcome.status, outcome.error));
      return;
    }
    if ("gone" in outcome && !callerActive()) {
      reply(bad(403, "this session is no longer active"));
      return;
    }
    reply({ ok: true, status: 200, result: outcome });
  } finally {
    conn.activeWaits -= 1;
    offClose();
  }
}

type Resolver = DeclaredResolver;

/** Resolver wrapper: pins the target session (resolveTargetSessionId). */
export const onSession = (fn: (id: string, ctx: OpContext) => Route | ReplyPayload): Resolver =>
  pinned((ctx) => {
    const target = resolveTargetSessionId(ctx.conn, ctx.body);
    return target.ok ? fn(target.id, ctx) : target.reply;
  });

/** Resolver wrapper: own session or one of its children (resolveOwnedSessionId). */
export const onOwnedSession = (
  fn: (id: string, ctx: OpContext) => Route | ReplyPayload | Promise<Route | ReplyPayload>,
): Resolver =>
  owned((ctx) => {
    const target = resolveOwnedSessionId(ctx.app, ctx.conn, ctx.body);
    return target.ok ? fn(target.id, ctx) : target.reply;
  });

/** Resolver wrapper: own session, one of its children, or its handoff transcript source. */
export const onTranscriptSession = (
  fn: (id: string, ctx: OpContext) => Route | ReplyPayload | Promise<Route | ReplyPayload>,
): Resolver =>
  owned((ctx) => {
    const target = resolveTranscriptSessionId(ctx.app, ctx.conn, ctx.body);
    return target.ok ? fn(target.id, ctx) : target.reply;
  });

/** Resolver wrapper: pins the target project (resolveTargetProjectId). */
export const onProject = (fn: (id: string, ctx: OpContext) => Route | ReplyPayload): Resolver =>
  pinned((ctx) => {
    const target = resolveTargetProjectId(ctx.app, ctx.conn, ctx.body);
    return target.ok ? fn(target.id, ctx) : target.reply;
  });

/** Resolver wrapper: a required explicit id field, 400 when absent. Does NOT
 * pin — the caller names the resource (see device.action's own comment). */
export const onField = (
  key: string,
  fn: (id: string, ctx: OpContext) => Route | ReplyPayload,
): Resolver =>
  unscoped((ctx) => {
    const id = extractIdField(ctx.body, key);
    return id === null ? bad(400, `'${key}' is required`) : fn(id, ctx);
  });

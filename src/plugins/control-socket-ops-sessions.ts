/**
 * Session ops from the control-socket `OPS` table (move-only slice, issue #3889).
 * `control-socket-ops.ts` spreads `sessionOps` back into `OPS`.
 */
import { resolveAndAttach } from "../routes/terminal.js";
import { SPAWN_REQUEST_ID_MAX, spawnRequestLedger } from "../services/spawn-request-ledger.js";
import { isAuthEnabled } from "../services/auth.js";
import { microphoneOf } from "../services/microphone.js";
import { parseChildrenQuery } from "../services/session-children-view.js";
import { and, eq } from "drizzle-orm";
import { projects, sessions } from "../db/schema.js";
import { crossProjectAllowed } from "../services/cross-project.js";
import { DEFAULT_MESSAGE_TTL_MS, provenanceLabel } from "../services/session-message-queue.js";
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import { resolveBackend } from "../services/session-backend.js";
import { deliverPrompt } from "../services/session-prompt.js";
import { spawnQuotaWarning } from "../services/spawn-quota-warning.js";
import { adoptSurvivingSession } from "../services/session-adopt.js";
import { MAX_PROMPT_BYTES, sanitizePromptText } from "../services/hook-adapters/shared.js";
import {
  extractIdField,
  sessionRowIsActive,
  resolveTargetSessionId,
  resolveOwnedSessionId,
  resolveParentSessionId,
} from "../services/control-session-authority.js";
import { createWhenCheckoutReady } from "./control-socket-checkout-wait.js";
import {
  CONTROL_SOCKET_VIA_HEADER,
  CONTROL_SOCKET_VIA_TOKEN,
} from "../services/internal-request.js";
import type { OpSpec, ReplyPayload } from "./control-socket-core.js";
import {
  bad,
  buildAuthHeaders,
  buildQueryUrl,
  injectAndShape,
  json,
  jsonHeaders,
  owned,
  pinned,
  requireChannel,
  routeOp,
  newStreamChannel,
  trackStreamChannel,
  MAX_WAITS_PER_CONNECTION,
} from "./control-socket-core.js";
import type { WaitBodyOpts } from "./control-socket-support.js";
import {
  CROSS_PROJECT_DISABLED,
  MAX_MESSAGE_BYTES,
  MAX_MESSAGE_TTL_SECONDS,
  MESSAGES_PER_MINUTE,
  MESSAGE_REFUSED,
  NOT_LOCAL_MESSAGE,
  SESSION_SPAWN_CHILD_FIELDS,
  adoptLocalChild,
  childHostId,
  describeMessage,
  enc,
  messageRefusal,
  messageState,
  parseWaitBody,
  projectCoordinates,
  refuseIfBlockedOrGone,
  relayQuery,
  resolveSpawnTarget,
  runWait,
} from "./control-socket-support.js";
import {
  waitOutputFor,
  onSession,
  onOwnedSession,
  onTranscriptSession,
} from "./control-socket-ops-support.js";
import { markChildrenKilledByParent } from "../services/child-finish-notifier.js";

export const sessionOps: Record<string, OpSpec> = {
  // Phase 4 (#187) — single-session inspect. Reachable at session scope
  // with no `sessionId` at all (defaults to the connection's own pinned
  // session — see resolveTargetSessionId), which is the shape an agent
  // running inside that session actually uses.
  "sessions.get": routeOp(
    ["full", "session"],
    onOwnedSession(async (id, { app }) => {
      // Reads `alive`/`stateRestored`/`hookEmits` off the live PTY, so a
      // survivor of a restart must be re-adopted first (#2271). A read stays
      // usable when that fails: a dead, unverifiable or erroring scope just
      // reads as not alive, unlike the ops that need the PTY and refuse.
      await adoptSurvivingSession(app, id).catch(() => undefined);
      return { method: "GET", url: `/api/sessions/${enc(id)}` };
    }),
  ),
  // The caller's own children (live and exited) with their derived status —
  // the parent→child orchestration listing. Session scope is pinned to its
  // OWN id as the parent (a session can only enumerate its own children);
  // full scope names the parent via `sessionId`. Optional filters and a
  // compact view: session-children-view.ts. With none, the rows are the
  // route's own.
  "sessions.children": routeOp(
    ["full", "session"],
    pinned(async ({ app, conn, body }) => {
      const target = resolveTargetSessionId(conn, body);
      if (!target.ok) return target.reply;
      // Same "caller must still be active" rule as every other op that
      // looks at a child (resolveOwnedSessionId) — a killed parent's
      // lingering hook token must not keep enumerating its children.
      if (conn.scope === "session" && !sessionRowIsActive(app, target.id)) {
        return bad(403, "this session is no longer active");
      }
      const parsed = parseChildrenQuery(body);
      if (!parsed.ok) return bad(400, parsed.error);
      // Children that survived a Mullion restart are alive in their scopes
      // but untracked until something attaches (#2271): re-adopt them so the
      // listing reports their real status. One failure must not sink the list.
      const activeChildren = app.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.parentSessionId, Number(target.id)), eq(sessions.status, "active")))
        .all();
      // Only untracked ones: a listing must cost what the adoption does.
      await Promise.allSettled(
        activeChildren
          .filter((c) => !app.pty.get(String(c.id))?.isAlive)
          .map((c) => adoptSurvivingSession(app, String(c.id))),
      );
      return {
        method: "GET",
        url: buildQueryUrl("/api/sessions", {
          parentSessionId: target.id,
          status: parsed.query.status,
        }),
        shape: parsed.query.shape,
      };
    }),
  ),
  // Server-owned wait (services/session-wait.ts): blocks THIS request — not
  // the agent's own turn budget — until the target's derived status matches
  // `until` (statuses and/or severities; default = anything needing
  // attention), or `timeoutMs` (default 10 min, max 1 h) elapses. At session
  // scope the target must be a CHILD (waiting on yourself can only time out).
  // The handler stays pending, so the dispatch loop counts it against
  // MAX_INFLIGHT_OPS for as long as it waits; a closed socket aborts it.
  // `afterSeq` is the stale-latch guard (see WaitOptions); the reply carries
  // the session's current `eventSeq` so a caller can chain it into the next
  // wait.
  //
  // Deliberately a raw OpSpec rather than routeOp(): a long-lived, cancellable
  // handler can't be expressed as a Route to forward. That means routeOp's
  // compile-time scope guard (#1546) does not cover it, so this handler must
  // do its own pin work — it resolves its target through
  // resolveOwnedSessionId({childOnly:true}) FIRST, before any other work, and
  // test/plugins/control-socket.test.ts's sessions.wait block asserts the
  // self / stranger / no-target 403s that guard exists for.
  "sessions.wait": {
    scopes: ["full", "session"],
    handler: async ({ app, conn, body, reply }) => {
      const target = resolveOwnedSessionId(app, conn, body, { childOnly: true });
      if (!target.ok) {
        reply(target.reply);
        return;
      }
      const parsed = parseWaitBody(body, { allowAfterSeq: true });
      if (!parsed.ok) {
        reply(parsed.reply);
        return;
      }
      const unverifiable = await adoptLocalChild(app, target.id);
      if (unverifiable) {
        reply(unverifiable);
        return;
      }
      // null == the peer hung up mid-wait; there is nobody to reply to.
      const result = await runWait(app, conn, target.id, parsed.opts);
      if (result) reply(result);
    },
  },
  // Waits until a CHILD prints some text (issue #1625) — the output-content
  // sibling of sessions.wait. Body: `sessionId` (a child), `match` (<= 256
  // chars; a literal substring unless `regex: true`, in which case it must
  // have no backreferences/lookarounds and star height <= 1 — see
  // services/output-wait.ts), `timeoutMs` (default 10 min, clamped to 1 h) and
  // `afterOffset` (a `sessions.prompt` reply's `outputOffset`, taken after the
  // prompt was typed and submitted: output printed since then still counts, so a
  // fast reply is not missed — but a TUI may redraw the submitted prompt into its
  // transcript, so do not match on text the prompt contains; omitted means only
  // output from now on). Matches against the last 16 KiB of ANSI-stripped
  // output. A child on another host is waited on THERE, in bounded chunks
  // (SessionBackend.waitOutput, #1951); 409 only when it has no live process.
  // Resolves `{matched, text, line}`, `{timedOut:true}` or `{gone:true}`.
  // A raw OpSpec like sessions.wait, so it does its own pinning FIRST.
  "sessions.wait_for_output": {
    scopes: ["full", "session"],
    handler: async (ctx) => {
      const target = resolveOwnedSessionId(ctx.app, ctx.conn, ctx.body, { childOnly: true });
      if (!target.ok) {
        ctx.reply(target.reply);
        return;
      }
      await waitOutputFor(ctx, target.id);
    },
  },
  // Types a prompt into a running CHILD agent and (optionally) waits for its
  // turn to end — the "lead agent drives a worker" primitive. Body:
  // `sessionId` (a child at session scope), `text` (<= 32 KB), `submit`
  // (default true; false pastes without pressing Enter), `wait` (true, or
  // {until?, timeoutMs?} — see sessions.wait). Refuses rather than guesses:
  //   - 409 if the child is `blocked` (typing would ANSWER a permission /
  //     plan / question dialog) or gone;
  //   - 501 if the child's agent has no opt-in `submitPrompt` framing
  //     (hook-adapters/*: claude-code, codex, opencode; plain shells, agy and
  //     unknown CLIs don't);
  //   - 503 if the bytes could not be delivered (write backpressure).
  // The input goes through Session.writeAgentInput, NOT write(): a parent's
  // prompt must not read as the human acknowledging the child's pending
  // attention. It still starts a new turn (Session.beginAgentTurn) so a
  // following wait can't match the previous turn's `finished`.
  // Issue #2270 — hand a note to an already-running top-level session in ANOTHER
  // project. Session scope only (full scope has sessions.prompt). Allowed when the
  // caller's project is a coordinator that reaches the target's project AND that
  // project accepts messages from it (off by default); anything else is one uniform
  // 403. The text is QUEUED, not typed: it is delivered, framed with its source, once
  // the target is idle and not on a dialog, or expires. `wait: true` holds the reply
  // until it is delivered, refused or expired.
  "sessions.message": {
    scopes: ["session"],
    handler: async ({ app, conn, body, reply }) => {
      const targetRef = extractIdField(body, "sessionId");
      if (targetRef === null) {
        reply(bad(400, "'sessionId' is required (the session to message)"));
        return;
      }
      const text = body?.text;
      if (typeof text !== "string") {
        reply(bad(400, "'text' is required"));
        return;
      }
      if (Buffer.byteLength(text, "utf8") > MAX_MESSAGE_BYTES) {
        reply(bad(413, `'text' exceeds ${MAX_MESSAGE_BYTES} bytes`));
        return;
      }
      if (sanitizePromptText(text).trim().length === 0) {
        reply(bad(400, "'text' is required"));
        return;
      }
      const ttlSeconds = body?.ttlSeconds;
      if (
        ttlSeconds !== undefined &&
        (typeof ttlSeconds !== "number" ||
          !Number.isInteger(ttlSeconds) ||
          ttlSeconds < 1 ||
          ttlSeconds > MAX_MESSAGE_TTL_SECONDS)
      ) {
        reply(bad(400, `'ttlSeconds' must be an integer from 1 to ${MAX_MESSAGE_TTL_SECONDS}`));
        return;
      }
      const wait = body?.wait;
      if (wait !== undefined && typeof wait !== "boolean") {
        reply(bad(400, "'wait' must be a boolean"));
        return;
      }
      const callerId = Number(conn.sessionId);
      if (!sessionRowIsActive(app, conn.sessionId!)) {
        reply({ ok: false, status: 403, error: "this session is no longer active" });
        return;
      }
      const { queue, limiter } = messageState(app);
      // Counted before the authorization below, so probing for a consenting session
      // is bounded too.
      if (!limiter.take(String(callerId))) {
        reply(bad(429, `at most ${MESSAGES_PER_MINUTE} messages per minute per session`));
        return;
      }
      const targetId = Number(targetRef);
      const refusal = Number.isInteger(targetId)
        ? messageRefusal(app, callerId, targetId)
        : MESSAGE_REFUSED;
      if (refusal !== null) {
        reply({ ok: false, status: 403, error: refusal });
        return;
      }
      if (wait === true && (conn.activeWaits ?? 0) >= MAX_WAITS_PER_CONNECTION) {
        reply(bad(429, "too many pending waits on this connection"));
        return;
      }
      const [callerRow] = app.db
        .select({ name: projects.name })
        .from(sessions)
        .innerJoin(projects, eq(sessions.projectId, projects.id))
        .where(eq(sessions.id, callerId))
        .all();
      const message = queue.enqueue({
        fromSessionId: callerId,
        fromLabel: provenanceLabel(callerRow?.name ?? "?"),
        targetSessionId: targetId,
        text,
        ttlMs: (ttlSeconds ?? DEFAULT_MESSAGE_TTL_MS / 1000) * 1000,
      });
      if (message === null) {
        reply(bad(429, "too many messages are already waiting for that session"));
        return;
      }
      if (wait !== true) {
        reply({ ok: true, status: 202, result: describeMessage(message) });
        return;
      }
      conn.activeWaits += 1;
      const aborter = new AbortController();
      const offClose = conn.onClose(() => aborter.abort());
      try {
        const settled = await queue.waitUntilSettled(message.id, aborter.signal);
        if (!aborter.signal.aborted) {
          // `undefined`: the record was evicted (the retention cap) between settling and
          // this poll. Say so rather than leave the client waiting on its socket timeout.
          reply(
            settled
              ? { ok: true, status: 200, result: describeMessage(settled) }
              : bad(404, "the message was forgotten before its outcome could be read"),
          );
        }
      } finally {
        conn.activeWaits -= 1;
        offClose();
      }
    },
  },
  // The delivery status of a message the caller sent: queued, delivered, expired or
  // refused. Only the sender can ask; an unknown id, someone else's, and a message the
  // primary forgot (a restart, or an hour after it finished) are all the same 404.
  "sessions.message_status": {
    scopes: ["session"],
    handler: ({ app, conn, body, reply }) => {
      const messageId = body?.messageId;
      if (typeof messageId !== "string" || messageId.length === 0) {
        reply(bad(400, "'messageId' is required"));
        return;
      }
      const message = messageState(app).queue.get(messageId);
      if (!message || message.fromSessionId !== Number(conn.sessionId)) {
        reply(bad(404, "unknown message (it may have been forgotten after a restart)"));
        return;
      }
      reply({ ok: true, status: 200, result: describeMessage(message) });
    },
  },
  "sessions.prompt": {
    scopes: ["full", "session"],
    handler: async ({ app, conn, body, reply }) => {
      const target = resolveOwnedSessionId(app, conn, body, { childOnly: true });
      if (!target.ok) {
        reply(target.reply);
        return;
      }
      const text = body?.text;
      if (typeof text !== "string") {
        reply(bad(400, "'text' is required"));
        return;
      }
      if (Buffer.byteLength(text, "utf8") > MAX_PROMPT_BYTES) {
        reply(bad(413, `'text' exceeds ${MAX_PROMPT_BYTES} bytes`));
        return;
      }
      // Validate what will actually be TYPED: text that is only control
      // characters sanitizes to nothing and must not become a bare Enter.
      if (sanitizePromptText(text).trim().length === 0) {
        reply(bad(400, "'text' is required"));
        return;
      }
      const submit = body?.submit;
      if (submit !== undefined && typeof submit !== "boolean") {
        reply(bad(400, "'submit' must be a boolean"));
        return;
      }
      const shouldSubmit = submit !== false;
      let waitOpts: Omit<WaitBodyOpts, "afterSeq"> | null = null;
      const waitArg = body?.wait;
      if (waitArg !== undefined && waitArg !== false) {
        // Strict like `submit`: only `true` or an options object. null / 0 /
        // [] / "yes" must not fall through to a default 10-minute wait.
        if (
          waitArg !== true &&
          (typeof waitArg !== "object" || waitArg === null || Array.isArray(waitArg))
        ) {
          reply(bad(400, "'wait' must be a boolean or an object"));
          return;
        }
        if (!shouldSubmit) {
          reply(bad(400, "'wait' requires 'submit' (nothing to wait for otherwise)"));
          return;
        }
        const parsed = parseWaitBody(waitArg === true ? {} : (waitArg as Record<string, unknown>), {
          allowAfterSeq: false,
        });
        if (!parsed.ok) {
          reply(parsed.reply);
          return;
        }
        waitOpts = parsed.opts;
        if ((conn.activeWaits ?? 0) >= MAX_WAITS_PER_CONNECTION) {
          reply(bad(429, "too many pending waits on this connection"));
          return;
        }
      }

      const id = target.id;
      const hostId = childHostId(app, id);
      let outputOffset: number;
      let afterSeq: number | undefined;
      if (hostId !== LOCAL_HOST_ID) {
        // Issue #1951 — a child on another host: its PTY is there, so the
        // delivery runs there (SessionBackend.prompt). What the primary can
        // still decide itself is whether typing is wise at all, from a fresh
        // read of the child's status (issue #1962: also its in-flight turn,
        // which only that host knows — the `agent_busy` refusal of a wait).
        const refusal = await refuseIfBlockedOrGone(app, id, { refuseBusy: waitOpts !== null });
        if (refusal) {
          reply(refusal);
          return;
        }
        const outcome = await resolveBackend(app, hostId).prompt(id, {
          text,
          submit: shouldSubmit,
        });
        if (!outcome.ok) {
          reply(bad(outcome.status, outcome.error));
          return;
        }
        ({ outputOffset, afterSeq } = outcome);
      } else {
        const unverifiable = await adoptLocalChild(app, id);
        if (unverifiable) {
          reply(unverifiable);
          return;
        }
        // One prompt at a time per session, and the typing itself, live in
        // services/session-prompt.ts so a remote child's host runs the SAME
        // code. The two checks are this op's derived-status gate: asked
        // before anything is typed, and again before Enter.
        const delivery = await deliverPrompt(app, id, {
          text,
          submit: shouldSubmit,
          notRunning: NOT_LOCAL_MESSAGE,
          check: async (stage) => {
            const refusal = await refuseIfBlockedOrGone(
              app,
              id,
              stage === "before"
                ? { refuseBusy: waitOpts !== null }
                : {
                    note: " — the text was typed but NOT submitted and may still be in its input box",
                  },
            );
            return refusal && !refusal.ok
              ? { status: refusal.status ?? 500, error: refusal.error ?? "refused" }
              : null;
          },
        });
        if (!delivery.ok) {
          reply(bad(delivery.status, delivery.error));
          return;
        }
        ({ afterSeq, outputOffset } = delivery);
      }

      // `afterSeq` is also handed back so wait_for_output can start its window
      // where the child begins answering (#3159); absent from an old agent.
      const delivered = {
        delivered: true,
        submitted: shouldSubmit,
        outputOffset,
        ...(afterSeq !== undefined ? { afterSeq } : {}),
      };
      if (waitOpts === null) {
        reply({ ok: true, status: 200, result: delivered });
        return;
      }
      // `afterSeq` is the HOST's event head right after the turn began; a
      // remote host that predates it sends none, which runs the wait without
      // the "a new turn started" guard (see runWait).
      const waited = await runWait(app, conn, id, { ...waitOpts, afterSeq }, { expectGuard: true });
      if (waited === null) return;
      // The prompt WAS delivered; a failed wait is reported alongside, not
      // as a failure of the whole op.
      reply({
        ok: true,
        status: 200,
        result: {
          ...delivered,
          wait: waited.ok ? waited.result : { error: waited.error, status: waited.status },
        },
      });
    },
  },
  // Full scope only (deliberately, not just because REST requires a
  // projectId a session-scoped connection wouldn't have handy) — an agent
  // inside a session has no business spawning an unrelated one.
  "sessions.create": {
    scopes: ["full"],
    handler: async ({ app, reply, body }) => {
      // A first create on a host with no checkout answers 202 and makes no
      // session; wait for the clone and re-submit rather than hand that back.
      reply(
        await createWhenCheckoutReady(app, () =>
          injectAndShape(app, {
            method: "POST",
            url: "/api/sessions",
            headers: { ...jsonHeaders(app), [CONTROL_SOCKET_VIA_HEADER]: CONTROL_SOCKET_VIA_TOKEN },
            payload: JSON.stringify(body),
          }),
        ),
      );
    },
  },
  // Phase 5 (Track B, issue #193 5.3b) — the narrow, session-scoped path to
  // a REAL child session (own PTY, own dtach socket), as opposed to
  // sessions.create's full-scope-only restriction above ("an agent inside a
  // session has no business spawning an UNRELATED one" — a same-project
  // child of the caller's own session is precisely the case that leaves
  // open). Same-project (unless the parent's project is a coordinator, #2110)
  // and one-level-of-nesting are enforced in
  // createSessionRecord (services/session-lifecycle.ts), not here — this handler's
  // only job is resolving WHICH session is the parent, deriving that
  // parent's own project via a real GET (never trusting a body-supplied
  // projectId), and stamping both onto the forwarded POST /api/sessions
  // body. `worktree`/`worktreeRefresh` are stripped from the caller's body
  // deliberately: createSessionRecord's cwd-containment check for a child
  // spawn assumes no worktree was requested (see that function's comment).
  "sessions.spawn_child": {
    scopes: ["full", "session"],
    handler: async ({ app, conn, body, reply }) => {
      const parent = resolveParentSessionId(conn, body);
      if (!parent.ok) {
        reply(parent.reply);
        return;
      }
      const parentLookup = await injectAndShape(app, {
        method: "GET",
        url: `/api/sessions/${encodeURIComponent(parent.id)}`,
        headers: buildAuthHeaders(app),
      });
      if (!parentLookup.ok) {
        reply(parentLookup);
        return;
      }
      const parentProjectId = (parentLookup.result as { projectId?: unknown } | undefined)
        ?.projectId;
      if (typeof parentProjectId !== "number") {
        reply({ ok: false, status: 400, error: "unable to resolve the parent session's project" });
        return;
      }
      // A session-scoped connection outlives its session's own intent: a hook
      // token stays valid until the process is reaped, so re-check the ROW
      // (the source of intent; the in-memory PtyManager map can lack a live
      // session) and refuse to let a killed/exited parent keep spawning (#1518).
      if (conn.scope === "session" && !sessionRowIsActive(app, parent.id)) {
        reply({ ok: false, status: 403, error: "the parent session is no longer active" });
        return;
      }
      const {
        sessionId: _sessionId,
        parentSessionId: _parentSessionId,
        projectId: _projectId,
        // Issue #2110 — read below; never forwarded (the forwarded projectId is
        // the resolved target, set explicitly).
        project: projectRef,
        // Issue #3976 — the idempotency key; read below, never forwarded.
        requestId,
        worktree: _worktree,
        worktreeRefresh: _worktreeRefresh,
        ...fullRest
      } = body ?? {};
      if (
        requestId !== undefined &&
        (typeof requestId !== "string" ||
          requestId.length < 1 ||
          requestId.length > SPAWN_REQUEST_ID_MAX)
      ) {
        reply(bad(400, `'requestId' must be a string of 1-${SPAWN_REQUEST_ID_MAX} characters`));
        return;
      }
      // Issue #2110 — a coordinator names the project to spawn into. Staying
      // in the parent's own project (by its numeric id) needs no permission; any OTHER project
      // needs the parent's project to be a coordinator. createSessionRecord's
      // validateParent enforces the same rule again for every caller.
      let childProjectId = parentProjectId;
      if (projectRef !== undefined && projectRef !== null) {
        if (!projectCoordinates(app, parentProjectId)) {
          // Not a coordinator. The only `project` accepted is the parent's OWN
          // id (a no-op); anything else is the same 403 whether or not such a
          // project exists, decided BEFORE any lookup, so a session without the
          // setting cannot use the 404/403/409 difference to probe which
          // projects and names exist.
          const ownRef =
            typeof projectRef === "number" ||
            (typeof projectRef === "string" && /^\d+$/.test(projectRef.trim()))
              ? Number(projectRef)
              : Number.NaN;
          if (ownRef !== parentProjectId) {
            reply({ ok: false, status: 403, error: CROSS_PROJECT_DISABLED });
            return;
          }
        } else {
          const [sourceProject] = app.db
            .select()
            .from(projects)
            .where(eq(projects.id, parentProjectId))
            .all();
          const target = resolveSpawnTarget(app, projectRef, {
            allowed: (candidate) =>
              candidate.id === parentProjectId || crossProjectAllowed(sourceProject, candidate),
            uniform: conn.scope === "session",
          });
          if (!target.ok) {
            reply(target.reply);
            return;
          }
          childProjectId = target.id;
        }
      }
      // Session scope forwards an explicit ALLOWLIST (#1518), not a denylist:
      // a field newly added to POST /api/sessions' schema (as `env` once was)
      // must not silently widen what a session-scoped caller can set.
      // `kind`, `env`, `nameLocked` etc. are privilege- or visibility-adjacent
      // and stay full-scope only (a full-scope caller has that power
      // directly). `seedPrompt` grants nothing `command` doesn't already (a
      // session-scoped caller fully controls its child's first turn via
      // `command` itself).
      //
      // Issue #1733 — `skipPermissions` IS forwarded now, so a delegated
      // child inherits the parent's unattended permission posture instead of
      // stalling on a prompt nobody is watching. It is CAPPED by the parent's
      // own value, so the field can only narrow: a session-scoped caller can
      // ask for a MORE permissive child and will not get one.
      //
      // The cap is applied HERE, where the connection's scope is known, and
      // not in createSessionRecord — because full scope keeps its own power
      // over a child (the repo pins that: a full-scope caller setting
      // `skipPermissions` on a child of a prompting parent still gets it),
      // and a full-scope caller can already set the flag on the parent
      // itself. Session scope is the only path where the cap is a security
      // boundary rather than a policy.
      const rest: Record<string, unknown> =
        conn.scope === "session"
          ? (() => {
              const forwarded = Object.fromEntries(
                Object.entries(fullRest).filter(([key]) =>
                  SESSION_SPAWN_CHILD_FIELDS.includes(key),
                ),
              );
              // The parent's own posture is the ceiling. `requested` may only
              // narrow it: unset means "inherit", and an explicit true still
              // cannot exceed what the parent has.
              //
              // A NON-boolean value ("true", 1) is neither unset nor `true`,
              // so it narrows to false — the fail-closed reading. The socket
              // body is not schema-validated before this point (only
              // POST /api/sessions would 400 it), so this is the only place
              // a nonsense value can be caught.
              const parentSkipPermissions =
                (parentLookup.result as { skipPermissions?: unknown } | undefined)
                  ?.skipPermissions === true;
              const requested = forwarded.skipPermissions;
              forwarded.skipPermissions =
                (requested === undefined ? true : requested === true) && parentSkipPermissions;
              return forwarded;
            })()
          : fullRest;
      // A name the spawner chose is pinned: unlocked, the agent's own terminal
      // title replaces it in the sidebar within seconds (issue #2112). A
      // full-scope caller that sends an explicit `nameLocked` keeps its value;
      // session scope can't send one (SESSION_SPAWN_CHILD_FIELDS).
      const pinName =
        typeof rest.name === "string" && rest.name.trim() !== "" && rest.nameLocked === undefined;
      const payload = {
        ...rest,
        ...(pinName ? { nameLocked: true } : {}),
        // #2211 — an explicit non-true `skipPermissions` asks for prompts.
        // Read from the request, so an omitted value still just inherits.
        ...(fullRest.skipPermissions !== undefined && fullRest.skipPermissions !== true
          ? { promptsOn: true }
          : {}),
        projectId: childProjectId,
        parentSessionId: Number(parent.id),
      };
      app.log.info(
        {
          parentSessionId: parent.id,
          projectId: childProjectId,
          crossProject: childProjectId !== parentProjectId,
          scope: conn.scope,
        },
        "sessions.spawn_child",
      );
      const create = async (): Promise<ReplyPayload> => {
        const created = await createWhenCheckoutReady(app, () =>
          injectAndShape(app, {
            method: "POST",
            url: "/api/sessions",
            headers: { ...jsonHeaders(app), [CONTROL_SOCKET_VIA_HEADER]: CONTROL_SOCKET_VIA_TOKEN },
            payload: JSON.stringify(payload),
          }),
        );
        // The MCP/CLI clients surface only the text of a failure, so name the
        // kept session in it (#3976).
        if (!created.ok) {
          return created.sessionId !== undefined
            ? { ...created, error: `${created.error} (session ${created.sessionId})` }
            : created;
        }
        // Issue #4202 — computed inside `create`, so the ledger replays the
        // first answer rather than recomputing it for a retried requestId.
        const result = created.result as { id: number };
        const quotaWarning = spawnQuotaWarning(app, Number(parent.id), result.id);
        return quotaWarning ? { ...created, result: { ...result, quotaWarning } } : created;
      };
      if (requestId === undefined) {
        reply(await create());
        return;
      }
      const outcome = await spawnRequestLedger(app).run(
        parent.id,
        requestId as string,
        { command: rest.command, initialPrompt: rest.seedPrompt },
        create,
      );
      reply(
        outcome.kind === "mismatch"
          ? {
              ok: false,
              status: 409,
              error:
                "this requestId was already used with a different command or initialPrompt; use a new requestId",
            }
          : outcome.reply,
      );
    },
  },
  // Full scope: any session, `body.sessionId` required (no implicit "self").
  // Session scope: a CHILD of the caller's own session only — a session may
  // never kill itself or an unrelated session through this socket
  // (resolveOwnedSessionId's `childOnly`). A child has no children of its own
  // (one level of nesting), so `body.cascade` is moot there but still
  // validated. `body.cascade` ("detach"|"kill", default "detach" — see
  // services/session-lifecycle.ts's killSession) rides through as a querystring on the
  // proxied DELETE, same transport reasoning as that route's own comment.
  "sessions.kill": routeOp(
    ["full", "session"],
    owned(({ app, conn, body }) => {
      const target = resolveOwnedSessionId(app, conn, body, { childOnly: true });
      if (!target.ok) return target.reply;
      const cascade = body?.cascade;
      if (cascade !== undefined && cascade !== "detach" && cascade !== "kill") {
        return bad(400, "'cascade' must be 'detach' or 'kill'");
      }
      const query = cascade !== undefined ? { cascade } : undefined;
      // #3971 — a parent killing its own child already knows it is gone.
      if (conn.scope === "session") markChildrenKilledByParent(app, [Number(target.id)]);
      return { method: "DELETE", url: buildQueryUrl(`/api/sessions/${enc(target.id)}`, query) };
    }),
  ),
  // `sessions.detach` is the end of an attach stream, hence the longer name.
  "sessions.detach_child": routeOp(
    ["full", "session"],
    owned(({ app, conn, body }) => {
      const target = resolveOwnedSessionId(app, conn, body, { childOnly: true });
      if (!target.ok) return target.reply;
      return {
        method: "PATCH",
        url: `/api/sessions/${enc(target.id)}`,
        // An agent letting go of its own child does not get its place back.
        payload: json({ parentSessionId: null, keepSlot: conn.scope === "session" }),
        // Not the whole row: its command and env can carry credentials.
        shape: () => ({ detached: Number(target.id) }),
      };
    }),
  ),
  // Reachable at session scope (an agent renaming its own session), same
  // target-id shape as sessions.get above.
  "sessions.rename": routeOp(
    ["full", "session"],
    onSession((id, { body }) =>
      typeof body?.name !== "string" || body.name.length === 0
        ? bad(400, "'name' is required")
        : { method: "PATCH", url: `/api/sessions/${enc(id)}`, payload: json({ name: body.name }) },
    ),
  ),
  // Reachable at session scope — same target-id shape as sessions.get.
  "sessions.scrollback": routeOp(
    ["full", "session"],
    onOwnedSession((id, ctx) => ({
      method: "GET",
      // mode:"rendered" asks for the terminal screen as plain text (issue
      // #2112) instead of the raw byte stream; anything else stays raw.
      url: `/api/sessions/${enc(id)}/scrollback${ctx.body?.mode === "rendered" ? "?mode=rendered" : ""}`,
    })),
  ),
  // Issue #2268 — the session's conversation as plain text, from the agent CLI's
  // own transcript. Same target-id shape and reach as sessions.scrollback: own
  // session and own children at session scope. `afterSeq` is the opaque cursor a
  // previous page returned (`nextSeq`); `tools: true` keeps tool calls and
  // results in full instead of a one-line summary.
  "sessions.transcript": routeOp(
    ["full", "session"],
    onTranscriptSession((id, ctx) => {
      const { afterSeq, limit, tools } = ctx.body ?? {};
      if (
        afterSeq !== undefined &&
        (typeof afterSeq !== "number" || !Number.isInteger(afterSeq) || afterSeq < 0)
      ) {
        return bad(400, "'afterSeq' must be a non-negative integer");
      }
      if (
        limit !== undefined &&
        (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 500)
      ) {
        return bad(400, "'limit' must be an integer from 1 to 500");
      }
      if (tools !== undefined && typeof tools !== "boolean") {
        return bad(400, "'tools' must be a boolean");
      }
      return {
        method: "GET",
        url: `/api/sessions/${enc(id)}/transcript${relayQuery({
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(tools === true ? { tools: "1" } : {}),
        })}`,
      };
    }),
  ),
  // Phase 4 (#186) — opens a multiplexed PTY I/O stream on this connection,
  // keyed by this request's own `id`: attachSocketToSession/
  // proxyToRemoteAttach (terminal.ts) write scrollback replay and live
  // output as unsolicited `{id, type:"data", b64}`/`{id, type:"exited"}`
  // frames on the SAME `id`, entirely outside this `reply()` envelope — see
  // resolveAndAttach's own doc comment for why this function, not a
  // reimplementation, is what both this op and /ws/terminal call. Only a
  // FAILED attach gets a `reply()` — a successful one has no separate ack at
  // all (see the handler's own comment for why one would be confusingly
  // out of order): the scrollback replay's own `{id,type:"data"}` frame,
  // sent synchronously inside resolveAndAttach before this handler returns,
  // IS the success signal, and it's unconditional (getScrollback()'s
  // synthesized preamble is never actually empty) so it always arrives even
  // for a session that's produced no real output yet.
  "sessions.attach": {
    scopes: ["full", "session"],
    handler: ({ app, conn, id, body, reply }) => {
      const target = resolveTargetSessionId(conn, body);
      if (!target.ok) {
        reply(target.reply);
        return;
      }
      // Same fallback shape as /ws/terminal's own query-param defaults
      // (terminal.ts) — a caller that doesn't care about real dimensions
      // yet (e.g. a one-shot `mullion logs`) doesn't have to supply them.
      const cols = Number(body?.cols) || 80;
      const rows = Number(body?.rows) || 24;

      // No explicit `reply({ok:true})` on success: resolveAndAttach's own
      // attachSocketToSession call synchronously writes the scrollback
      // replay as a `{id,type:"data",b64}` frame on this same id BEFORE
      // this handler gets a chance to run any code after it returns — an
      // ack sent after that would be confusingly out of order (data before
      // its own "attach succeeded" acknowledgment). getScrollback()'s
      // synthesized alt-screen preamble is unconditional (pty-manager.ts),
      // so that first data frame always arrives regardless of whether the
      // session has actually produced any real output yet — it IS the
      // success signal, matching the wire protocol's own documented shape
      // (docs/socket-api.md): only a failure gets a `reply()`.
      const channel = newStreamChannel(conn, id, reply);
      if (!channel) return;
      const result = resolveAndAttach(app, channel, { sessionId: Number(target.id), cols, rows });
      if (!result.ok) {
        reply({ ok: false, status: result.status, error: result.error });
        return;
      }
      trackStreamChannel(conn, id, channel);
    },
  },
  // Issue #1117 — the audio a browser shares with this session, for the
  // recorder its CLI started (src/hooks/mic-bin/). Own session only; a full
  // scope connection may name one only where auth is off, which is the only
  // way a session's own token arrives as full scope.
  "sessions.microphone": {
    scopes: ["full", "session"],
    handler: ({ app, conn, id, body, reply }) => {
      if (conn.scope === "full" && isAuthEnabled(app.config)) {
        reply(bad(403, "only a session may record its own microphone"));
        return;
      }
      const target = resolveTargetSessionId(conn, body);
      if (!target.ok) {
        reply(target.reply);
        return;
      }
      const channel = newStreamChannel(conn, id, reply);
      if (!channel) return;
      const microphone = microphoneOf(app, Number(target.id));
      if (!microphone) {
        reply(bad(409, "this session is not open in any browser, so there is no microphone"));
        return;
      }
      trackStreamChannel(conn, id, channel);
      reply({ ok: true, status: 200 });
      microphone.record(channel);
    },
  },
  // Client→server keystrokes for an already-open sessions.attach stream —
  // deliberately silent on success (no reply): acking every single input
  // frame would be a reply flood for interactive typing. Errors still
  // reply, so a caller can tell a broken/detached stream apart from normal
  // fire-and-forget input.
  "sessions.input": {
    scopes: ["full", "session"],
    handler: ({ conn, id, body, reply }) => {
      const channel = requireChannel(conn, id, reply);
      if (!channel) return;
      const b64 = typeof body?.b64 === "string" ? body.b64 : null;
      if (b64 === null) {
        reply({ ok: false, status: 400, error: "'b64' is required" });
        return;
      }
      // isBinary: true routes into attachSocketToSession's own binary-frame
      // branch (raw keystroke bytes → session.write()), not its JSON
      // control-message branch.
      channel.emitMessage(Buffer.from(b64, "base64"), true);
    },
  },
  // Same "silent on success, reply on error" posture as sessions.input —
  // delivered as attachSocketToSession's own `{"type":"resize",...}` text
  // control frame, so the resize logic itself lives in exactly one place.
  "sessions.resize": {
    scopes: ["full", "session"],
    handler: ({ conn, id, body, reply }) => {
      const channel = requireChannel(conn, id, reply);
      if (!channel) return;
      const cols = body?.cols;
      const rows = body?.rows;
      // Number.isFinite, not just typeof === "number": NaN/Infinity are
      // both `typeof "number"` too, and would otherwise sail past this
      // check only to get silently swallowed downstream — JSON.stringify
      // renders them as `null`, which attachSocketToSession's own
      // isResizeMessage (terminal.ts) then rejects as not a resize message
      // at all, dropping the request with no error ever reported back
      // (Hermes review, PR #399).
      if (
        typeof cols !== "number" ||
        typeof rows !== "number" ||
        !Number.isFinite(cols) ||
        !Number.isFinite(rows)
      ) {
        reply({ ok: false, status: 400, error: "'cols' and 'rows' are required" });
        return;
      }
      channel.emitMessage(Buffer.from(JSON.stringify({ type: "resize", cols, rows })), false);
    },
  },
  // Ends one stream without affecting the connection or any other stream
  // multiplexed on it — the session itself is never killed (matching
  // /ws/terminal's own "socket close ≠ session death" posture); use
  // sessions.kill for that.
  "sessions.detach": {
    scopes: ["full", "session"],
    handler: ({ conn, id, reply }) => {
      const channel = requireChannel(conn, id, reply);
      if (!channel) return;
      // notify: false — the reply() below already tells this caller the
      // stream ended; a redundant unsolicited {id,type:"closed"} frame
      // would arrive on the wire ahead of this very reply (close() runs
      // synchronously here) and is exactly the "confusingly out of order"
      // shape sessions.attach's own success path avoids for the same
      // reason. The close listener registered in sessions.attach above
      // still fires and removes this entry from openChannels regardless.
      channel.close(false);
      reply({ ok: true, status: 200 });
    },
  },
};

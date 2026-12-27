import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { chmodSync, unlinkSync } from "node:fs";
import { parseHookMessage } from "../services/hook-protocol.js";
import { isPipePath } from "../cli/ipc-path.mjs";
import { restrictPipeToCurrentUser } from "../cli/pipe-acl.mjs";
import type {
  ReviewGateHookMessage,
  BrowserActionHookMessage,
  SessionStartHookMessage,
  IssueCreatedHookMessage,
} from "../services/hook-protocol.js";
import type { Page } from "playwright";
import { eq } from "drizzle-orm";
import { sessions } from "../db/schema.js";
// The browser actions live in a service, not in routes/browser-automation.ts:
// a plugin importing a route inverts the layering (issue #2413).
import {
  executeBrowserAction,
  executeBrowserFind,
  resolveSearchRoot,
} from "../services/browser-automation-actions.js";
import type { AgentAction, FindElementsBody } from "../services/browser-automation-actions.js";
import type { BrowserTarget } from "../services/browser-manager.js";
import { resolveSessionBrowserTarget } from "../services/browser-target.js";
import {
  sessionBrowserTarget,
  touchSessionBrowserTarget,
} from "../services/session-browser-targets.js";
import { agentServesHost } from "../services/agent-identity.js";
import { recordSessionBrowserBinding } from "../services/session-browsers.js";
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import {
  agentGuideSourceExists,
  buildAgentGuideBlock,
  sessionAgentGuidePath,
} from "../services/agent-guide.js";
import { readSessionBriefing } from "../services/project-briefing.js";
import { readSessionWorkflowConventions } from "../services/workflow-conventions.js";
import { isAuthEnabled } from "../services/auth.js";
import { commandIsMcode } from "../services/hook-adapters/index.js";
import { reclaimSocketPath } from "../services/unix-socket.js";
import { buildGithubTokenReply, getSessionGithubAuth } from "../services/session-github-token.js";
import { recoverLocalSessionGithubAuth } from "../services/session-github-auth.js";
import { HookDeliveryRegistry } from "../services/hook-deliveries.js";
import { recordCreatedIssue } from "../services/task-follow-up.js";

// The promote decision's type lives in src/shared/promote-decision.ts: two
// SERVICES resolve the pending promote (session-backend.ts,
// remote-host-client.ts), and a service importing a plugin inverts the
// layering (issue #2413). Re-exported here so every existing importer keeps
// its path.
import type { PromoteDecision } from "../shared/promote-decision.js";
export type { PromoteDecision };

// Phase 2's structured agent-hook channel (issue #172) — a second,
// structured channel alongside the existing PTY-parsed one (attention-detect.ts):
// agents write newline-delimited JSON to this ONE shared Unix socket
// (PtyManager.hookSocketPath, injected into every session as
// MULLION_HOOK_SOCKET — see pty-manager.ts's Session.bootstrapMaster()) and
// this listener attributes each connection to a session via a handshake
// token (MULLION_HOOK_TOKEN), validated through app.pty.resolveToken().
//
// Every line after a successful handshake is validated against the wire
// protocol (issue #173, see hook-protocol.ts) — a malformed line gets a
// `{"error":...}` reply and the connection stays open (only a failed
// *handshake*, or an oversized/unterminated line, closes the connection
// outright); a valid one is routed into the Phase 1 notification event
// model via PtyManager.emitHookEvent() (issue #176, see pty-manager.ts's
// Session.emitHookEvent for the per-kind mapping).
//
// No impact on an agent that never connects: the socket exists (like the
// dtach sockets already do) but sits idle otherwise.

// The longest line a connection may buffer while waiting for its terminator, so
// a chatty or malicious peer cannot grow this process's memory without bound.
// A handshake is tiny, so a peer gets the larger limit only once its token has
// resolved. That one fits any message the senders produce: they shorten each
// text field to 128 KiB (see forwarder-core.mjs's boundMessage).
const MAX_HANDSHAKE_LINE_CHARS = 64 * 1024;
const MAX_LINE_CHARS = 1024 * 1024;

// Permission approval (Phase 2, issue #178, rescoped by #264 from a
// PreToolUse/Bash gate to a PermissionRequest-based one — see
// forwarder-core.mjs's mapClaudeCodePermissionRequest for why). A
// `review_gate {state: "waiting"}` message keeps its connection open (see
// handleConnection below) instead of the fire-and-forget notify-then-close
// every other hook kind uses; this map tracks those open connections per
// session so a later decision (POST /api/sessions/:id/review-gate, routed
// here via app.resolveHookGate) knows which socket to write the reply to.
//
// Correlated by gateId (issue: correlate concurrent permission gates),
// NOT one-slot-per-session anymore. The one-gate-per-session model this
// replaces (PR #839) resolved a second concurrent PermissionRequest
// immediately to "no_response" — falling through to the agent's own native
// prompt for that specific tool call — while leaving the first gate's
// pending state "completely undisturbed". Live evidence from a stuck
// Codex session (branchDAM, session 566) showed what "undisturbed" meant
// in practice: the first gate had NO affordance in the terminal at all
// (Codex was already rendering the SECOND, fallen-through prompt), so a
// user who answered what was actually in front of them had no way to know
// a different tool call was still parked, unanswerable except from the
// Mullion UI, for up to GATE_TIMEOUT_MS. Both turns aborted. Threading a
// gateId through the wire protocol (forwarder.mjs generates one per
// blocked hook process — see its own comment) removes the need for that
// "undisturbed" tradeoff entirely: every concurrent gate for a session is
// now held and independently resolvable via its own `PendingGate` entry
// in the nested map below, keyed session -> gateId.
interface PendingGate {
  socket: net.Socket;
  timer: NodeJS.Timeout;
  /** The prompt this gate was registered with — kept here (not just on
   * Session.pendingGates) so a resolution log line can identify which gate
   * resolved without a second lookup. */
  prompt: string;
}

// Must stay comfortably below every gating adapter's own hook-level
// `timeout` (claude-code.ts's PermissionRequest entry sets 300s) — the whole
// point of owning a server-side timeout here, rather than relying solely on
// the forwarder's own internal one, is that Mullion controls the outcome and
// can update gateState accordingly; if the agent's own hook timeout fired
// first instead, its on-expiry behavior is per-agent and only confirmed for
// Claude Code (see the plan's PR9 timeout note).
//
// Hermes review, PR #839 — this timeout resolves to "no_response" (issue
// #264 rescope), NOT a fail-closed deny: nobody ever answering must fall
// through to the agent's own native prompt, the same as if Mullion weren't
// involved at all. In practice this server-side timer is mostly a backstop:
// the forwarder's own internal one (forwarder.mjs's GATE_TIMEOUT_MS, 280s)
// fires ~10s earlier and reaches the same "no_response" outcome first.
export const GATE_TIMEOUT_MS = 290_000;

// Issue #271, option 2 — the same "register an open connection, resolve it
// later" shape as PendingGate above, for a `promote_request` message: the
// `promote_to_worktree` MCP tool call stays blocked until a human resolves
// it via POST /api/sessions/:id/promote or .../promote/decline (deliberately
// blocking, not fire-and-forget — see the roadmap's "deterministic
// isolation, not a nudge the model could race past" reasoning). One promote
// request at a time per session, same reasoning as PendingGate: a second
// concurrent request is denied immediately rather than silently overwriting
// the first's pending state.
interface PendingPromote {
  socket: net.Socket;
  timer: NodeJS.Timeout;
}

// A human decision here waits on a person, not an agent's own tool-call
// budget — generous, but still bounded so a forgotten promote dialog
// doesn't wedge the model's tool call (and the MCP client it's running
// under) forever. Same magnitude as GATE_TIMEOUT_MS for the same reason:
// comfortably below a plausible client-side MCP tool timeout, so Mullion
// controls the fail-closed decision rather than the client's own timeout
// handling doing something unpredictable.
export const PROMOTE_TIMEOUT_MS = 290_000;

// Issue #405, redesigned by #949 — the short SessionStart push composed
// alongside (never in place of) the existing promote-flow seed — see the
// "session_start" branch below. `buildAgentGuideBlock` (and the
// `buildAgentGuidePointer` sentence it wraps) now live in agent-guide.ts,
// not here — opencode.ts's prepareLaunch needs the identical builder for
// its own tier-0 push (issue #949), and a service-layer function is the
// right shared home for both consumers, not a re-import from this fastify
// plugin. See that module's own doc comments for what the block contains
// and why a push still exists at all now that #940 gave every CLI a real
// `host` skill to pull instead.
//
// This reaches Claude Code, Codex, and agy sessions this way (issue #437,
// landing per-agent): forwarder-core.mjs's formatSessionStartOutput
// switches on `agent` and, as of this writing, produces a real reply for
// `"claude-code"`, `"codex"`, and `"agy"` (agy's own dialect is confirmed
// live against a real SessionStart firing, issue #715 — see that case's own
// doc comment) — opencode still falls through to `default: return {}`, silently dropping
// whatever additionalContext this plugin sends back (verified by reading
// forwarder-core.mjs directly, not assumed).
//
// opencode is NOT left without a mechanism, though — it gets a materially
// different one (issue #437c, revised by #949's own tier-0 file,
// hook-adapters/opencode.ts's prepareLaunch): the identical tier-0 block
// this file builds, written to its own small per-session file and loaded
// via opencode's `instructions` config, not this live hook reply. See that
// adapter's own doc comment for why a dedicated small file, not the full
// per-session guide copy `instructions` used to point at.

/** Writes a decision back to a still-open promote connection and clears its
 * bookkeeping — shared by the server-side timeout below and
 * app.resolvePendingPromote (called from POST /api/sessions/:id/promote and
 * .../promote/decline). Returns false, touching nothing, if no promote
 * request is currently pending for this session. */
function resolvePendingPromote(
  app: FastifyInstance,
  pendingPromotes: Map<string, PendingPromote>,
  sessionId: string,
  decision: PromoteDecision,
): boolean {
  const pending = pendingPromotes.get(sessionId);
  if (!pending) return false;
  clearTimeout(pending.timer);
  pendingPromotes.delete(sessionId);
  if (pending.socket.writable) {
    pending.socket.write(`${JSON.stringify(decision)}\n`);
  }
  app.pty.resolvePromote(sessionId, decision.decision);
  return true;
}

/** Writes a decision back to a still-open gate connection and clears its
 * bookkeeping — shared by the server-side timeout above and
 * app.resolveHookGate (called from POST /api/sessions/:id/review-gate).
 * Returns false, touching nothing, if no gate matching `gateId` is currently
 * pending for this session (already resolved, timed out, or the connection
 * died — see the `close` handler below) so the caller can report "nothing to
 * resolve" rather than silently no-op.
 *
 * `gateId`, not just `sessionId` (issue: correlate concurrent permission
 * gates): a session can now have more than one entry in `pendingGates` at
 * once, so resolving one must never touch another still-waiting gate for
 * the same session — see PendingGate's own doc comment for why this
 * replaced the older one-slot-per-session model.
 *
 * `decision` accepts a third value, "no_response" (issue #264 rescope), used
 * by the server-side timeout below and by hooksPlugin's graceful-shutdown
 * onClose handler — a real human decision from POST
 * /api/sessions/:id/review-gate is always "approved"/"denied". "no_response"
 * is written to the socket verbatim here (the forwarder's
 * formatGateDecision maps it to a bare `{}`, falling through to the agent's
 * own native prompt rather than denying the tool call outright), and
 * reported to app.pty.resolveGate/SessionInfo.gateState as "lapsed" (issue
 * #840/#844) — a distinct fourth state from "denied", since nobody actually
 * decided anything; the agent fell through to its own prompt instead. */
function resolvePendingGate(
  app: FastifyInstance,
  pendingGates: Map<string, Map<string, PendingGate>>,
  sessionId: string,
  gateId: string,
  decision: { decision: "approved" | "denied" | "no_response"; reason?: string },
): boolean {
  const forSession = pendingGates.get(sessionId);
  const pending = forSession?.get(gateId);
  if (!forSession || !pending) return false;
  clearTimeout(pending.timer);
  forSession.delete(gateId);
  if (forSession.size === 0) pendingGates.delete(sessionId);
  if (pending.socket.writable) {
    pending.socket.write(`${JSON.stringify(decision)}\n`);
  }
  app.pty.resolveGate(
    sessionId,
    gateId,
    decision.decision === "no_response" ? "lapsed" : decision.decision,
    decision.reason,
  );
  return true;
}

/** #2246 — answer a session's `github_token` ask with its OWN entry (the
 * session id is the handshake's, never the message's). Lookup, local recovery
 * and reply live here so the connection handler holds no branch on the
 * credential itself; a miss still gets an actionable `{error}` reply. */
async function replyWithSessionGithubToken(
  app: FastifyInstance,
  socket: net.Socket,
  sessionId: string,
): Promise<void> {
  const held = await Promise.resolve(getSessionGithubAuth(sessionId))
    .then(async (found) => {
      // An expired entry is as good as none for a local session: re-derive it.
      if (found && (found.expiresAt === undefined || found.expiresAt > Date.now())) return found;
      return (await recoverLocalSessionGithubAuth(app, sessionId)) ?? found;
    })
    .catch((err: unknown) => {
      app.log.warn({ err, sessionId }, "could not recover a session's GitHub token");
      return undefined;
    });
  if (socket.writable) socket.write(`${JSON.stringify(buildGithubTokenReply(held))}\n`);
}

function handleConnection(
  app: FastifyInstance,
  socket: net.Socket,
  pendingGates: Map<string, Map<string, PendingGate>>,
  pendingPromotes: Map<string, PendingPromote>,
  deliveries: HookDeliveryRegistry,
): void {
  let buffer = "";
  // null until the handshake line resolves to a real session id — every
  // subsequent line on this connection is attributed to it. A connection
  // that never completes a valid handshake never gets to send anything else
  // (see the `continue`/`return` shape below).
  let sessionId: string | null = null;
  // Issue #3174 — the delivery id this connection carries, or null for an
  // ordinary fire-and-forget connection. A delivery connection is one whose
  // handshake names a delivery id: the forwarder only does that for a `Stop`
  // (see forwarder.mjs's deliverStop), the one hook whose loss is visible
  // (a headless Task Master worker that has finished looks unfinished until
  // its budget expires).
  //
  // A delivery connection gets an explicit outcome on the wire, so the
  // forwarder can tell "refused, nothing landed" (retry) from "delivered"
  // (stop) — a plain fire-and-forget connection cannot: the socket closes
  // the same way whether the handshake was refused or the message landed.
  //
  //   {"ack":"accepted"}  — the handshake resolved; the messages follow
  //   {"ack":"delivered"} — one message was dispatched (written once per
  //                        dispatched message, so the client can count them)
  //   {"ack":"refused"}   — the handshake was refused; NOTHING was dispatched
  //
  // A connection WITHOUT a delivery id never sees any of those lines: its
  // behaviour is exactly what it was before this issue (see the refusal
  // branch below).
  let deliveryId: string | null = null;
  // The index of the message currently being handled on this connection —
  // the second half of the at-most-once key (see HookDeliveryRegistry). A
  // retry re-sends the SAME messages in the SAME order, so the index of a
  // given message is stable across attempts.
  let deliveryIndex = 0;
  // Issue: correlate concurrent permission gates — set the moment THIS
  // connection registers a gate (at most one per connection: a single
  // forwarder process sends at most one `review_gate` message). Captured
  // here, at `handleConnection`'s own scope, rather than re-derived by
  // searching `pendingGates` for `.socket === socket` in the `close`
  // handler below — this connection already knows its own gateId the
  // moment it registers one.
  let gateIdOnThisConnection: string | null = null;
  // Issue: mcode support — the gate id to auto-approve once the session has
  // registered it (see the skip-permissions auto-approve block below). Set
  // when the gate message arrives; acted on AFTER emitHookEvent, because the
  // session-level gate registry only learns about the gate there.
  let autoApproveGateId: string | null = null;

  socket.setEncoding("utf8");
  socket.on("data", async (chunk: string) => {
    // A refused peer may keep its side open and go on writing: drain it unread,
    // so nothing accumulates.
    if (socket.writableEnded) return;
    socket.pause();
    try {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");

        if (line.trim() === "") continue;

        if (sessionId === null) {
          let handshake: unknown;
          try {
            handshake = JSON.parse(line);
          } catch {
            app.log.warn("malformed hook handshake, closing connection");
            socket.destroy();
            return;
          }
          const token =
            typeof handshake === "object" &&
            handshake !== null &&
            typeof (handshake as { token?: unknown }).token === "string"
              ? (handshake as { token: string }).token
              : null;
          // Issue #3174 — a delivery connection names the delivery it is
          // making, so the socket can acknowledge it and refuse it
          // explicitly (see this function's own comment). A handshake
          // without one is an ordinary fire-and-forget connection and keeps
          // exactly the behaviour it had before this issue.
          const claimedDelivery =
            typeof handshake === "object" &&
            handshake !== null &&
            typeof (handshake as { deliveryId?: unknown }).deliveryId === "string" &&
            (handshake as { deliveryId: string }).deliveryId.length > 0
              ? (handshake as { deliveryId: string }).deliveryId
              : null;
          const resolved = token !== null ? app.pty.resolveToken(token) : undefined;
          if (resolved === undefined) {
            // Log only a short, non-secret prefix — enough to correlate
            // repeated warnings from the same stale session without exposing
            // the token itself. Distinguishing "no token at all" from "a
            // token that doesn't match anything" matters for diagnosis: the
            // latter, recurring for the same prefix, is exactly what a
            // session whose hookToken predates a Mullion restart looks like
            // (see loadOrCreateHookToken() in pty-manager.ts) — previously
            // indistinguishable from a malicious/misconfigured probe.
            const hint =
              token === null
                ? "no token presented"
                : `token ${token.slice(0, 8)}… not tracked by any live session (stale pre-restart token?)`;
            app.log.warn(
              `hook connection presented an unknown or invalid token, closing (${hint})`,
            );
            if (claimedDelivery !== null) {
              // Issue #3174 — a delivery connection is told the handshake was
              // refused, so it can retry the delivery instead of dropping it
              // (nothing was dispatched — the refusal happens before any
              // message on this connection is looked at). `end()` rather than
              // `destroy()` so the reply is actually flushed to the client
              // before the socket goes away.
              if (socket.writable) {
                socket.write(`${JSON.stringify({ ack: "refused" })}\n`);
              }
              socket.end();
            } else {
              socket.destroy();
            }
            return;
          }
          sessionId = resolved;
          if (claimedDelivery !== null) {
            deliveryId = claimedDelivery;
            // The handshake resolved: say so, so the client knows this server
            // speaks the delivery protocol and that a later retry of this
            // delivery is safe (see forwarder.mjs's own comment on why a
            // delivery that got no answer at all is NOT retried).
            if (socket.writable) socket.write(`${JSON.stringify({ ack: "accepted" })}\n`);
          }
          continue;
        }

        // Issue #3174 — the at-most-once key for this message: the delivery
        // id plus the message's index on this connection. A retry re-sends the
        // same messages in the same order, so the index is stable across
        // attempts and the pair identifies ONE message of ONE delivery.
        const deliveryKey = deliveryId !== null ? `${deliveryId}#${deliveryIndex++}` : null;

        const result = parseHookMessage(line);
        if (!result.ok) {
          // Malformed *message* (as opposed to a malformed *handshake*, which
          // closes the connection above) gets an error reply but keeps the
          // connection open — a single bad line from an otherwise-well-behaved
          // agent shouldn't force it to reconnect and re-handshake.
          if (socket.writable) {
            socket.write(`${JSON.stringify({ error: result.error })}\n`);
          }
          app.log.warn({ sessionId, error: result.error }, "malformed hook message");
          continue;
        }

        app.log.debug({ sessionId, message: result.message }, "hook message received");

        // Issue #178 — a blocking gate is the one message kind that keeps its
        // connection open rather than fire-and-forget (see forwarder.mjs's
        // runGate): register it so a later decision knows where to reply.
        // Issue: correlate concurrent permission gates — a second concurrent
        // waiting gate for the same session used to be denied immediately
        // (PR #839) rather than overwriting the first's pending state; it
        // now gets its OWN entry, keyed by gateId, instead. See PendingGate's
        // doc comment above for why that changed.
        // HookMessage's `UnknownHookMessage` fallback has a `kind: string`
        // (not a literal) plus a `[key: string]: unknown` index signature, so
        // TS can't discriminate `result.message` down to just
        // ReviewGateHookMessage from `kind === "review_gate"` alone — an
        // explicit cast (matching pty-manager.ts's Session.emitHookEvent) is
        // clearer than relying on `unknown === "waiting"` happening to
        // type-check. Safe: the protocol layer's validateReviewGate
        // (hook-protocol.ts) only ever produces a real ReviewGateHookMessage
        // for this kind, never UnknownHookMessage.
        if (
          result.message.kind === "review_gate" &&
          (result.message as ReviewGateHookMessage).state === "waiting"
        ) {
          // A `const` capture, not the outer `let sessionId` directly: the
          // setTimeout callback below is a separate function scope, and TS
          // doesn't carry the `sessionId !== null` narrowing established
          // above across that boundary for a mutable `let`.
          const sid: string = sessionId;
          const gateMessage = result.message as ReviewGateHookMessage;
          // Falls back to a freshly generated id only for a payload that
          // somehow arrives with none at all (an older forwarder build
          // predating gate correlation, or a malformed/hand-crafted
          // message) — forwarder.mjs's own build always sets one. A
          // synthesized id here is never independently resolvable by a
          // client that doesn't know it, but it still gets its own
          // PendingGate entry rather than colliding with anything else.
          const gid: string = gateMessage.gateId ?? randomUUID();
          // Mutates the SAME object `result.message` below still points at
          // (this cast is a narrowing, not a copy) so a synthesized
          // fallback id becomes canonical on the message BEFORE
          // app.pty.emitHookEvent(sessionId, result.message) runs further
          // down — otherwise pty-manager.ts's Session would independently
          // synthesize a DIFFERENT id for its own per-gate bookkeeping, and
          // the two "the same gate" ids would silently diverge.
          gateMessage.gateId = gid;
          // Same "const capture for the setTimeout closure" reasoning as
          // `sid` above.
          const timer = setTimeout(() => {
            app.log.warn(
              { sessionId: sid, gateId: gid },
              "review gate timed out waiting for a decision — falling through to the agent's own prompt",
            );
            resolvePendingGate(app, pendingGates, sid, gid, {
              decision: "no_response",
              reason: "timed out waiting for a decision",
            });
          }, GATE_TIMEOUT_MS);
          let forSession = pendingGates.get(sid);
          if (!forSession) {
            forSession = new Map<string, PendingGate>();
            pendingGates.set(sid, forSession);
          }
          forSession.set(gid, { socket, timer, prompt: gateMessage.prompt });
          gateIdOnThisConnection = gid;

          // Issue: mcode support — skip-permissions auto-approve.
          //
          // The other four agents get their permission bypass from their own
          // CLI flag (getSkipPermissionFlag in launch-plan.ts appends e.g.
          // `--dangerously-skip-permissions`), so their gates never even
          // reach Mullion. mcode's TUI has NO `--permission` option
          // (verified empirically against mcode 0.6.12), and its
          // `permissionMode` lives in the HOST-GLOBAL
          // ~/.minimax/config.yaml — which Mullion must never mutate, or the
          // bypass would leak into every non-Mullion mcode on the host. So
          // for mcode the bypass is delivered HERE instead: the agent asks
          // Mullion (via mcode's PermissionRequest plugin hook), and Mullion
          // answers "allow" instead of leaving the gate waiting for a human.
          //
          // SCOPED TO mcode (Hermes review, PR #1793): this is mcode's
          // bypass mechanism, not a general one. The other agents' gates
          // never reach here in the first place (their own CLI flag already
          // bypasses them), but an agent that DOES raise a gate — or a
          // future one whose CLI flag stops covering every case — must not
          // have its gate silently auto-approved just because the session
          // was spawned with skip-permissions. So the auto-approve requires
          // the session to actually BE an mcode session.
          //
          // The decision itself is per-session by construction — it is scoped
          // to the session that asked for the bypass — and it is the only
          // mechanism available: relocating the whole mcode data dir per
          // session (to get a per-session config.yaml) breaks auth
          // entirely, because mcode's OAuth identity is bound to its data
          // dir. See the mcode adapter's header for the full spike record.
          //
          // The actual resolve happens AFTER emitHookEvent below (see
          // autoApproveGateId), because the session-level gate registry only
          // learns about this gate there — resolving first would be a no-op
          // against a gate the session does not know about yet, and the
          // session would be left showing "waiting" forever.
          const session = app.pty.get(sid);
          if (session?.skipPermissions === true && commandIsMcode(session.command)) {
            app.log.info(
              { sessionId: sid, gateId: gid },
              "auto-approving review gate — mcode session spawned with skip-permissions",
            );
            autoApproveGateId = gid;
          }
        }

        // Issue #271 — a `session_start` message is answered immediately, on
        // this same connection, rather than routed through emitHookEvent (it
        // has no Session-level state of its own — see
        // Session.emitHookEvent's "session_start" case). The stashed seed
        // (if any) is always already present by the time SessionStart fires
        // — but only because of issue #678's fix: session-lifecycle.ts's
        // createSessionRecord now stashes it BEFORE calling
        // resolveBackend(...).spawn(...), not after. Before that fix, POST
        // /api/sessions/:id/promote stashed the seed only after
        // createSessionRecord had already returned success — i.e. after the
        // new session's PTY had already spawned — so a fast-starting agent
        // could fire SessionStart before the stash ever landed, silently
        // dropping the seed. See PtyManager.stashSeed's own doc comment.
        if (result.message.kind === "session_start") {
          // Follow-up to #275 (gap #1): SessionStart is Claude Code's own
          // genuinely-first hook at cold start, and — because it's answered
          // here rather than through emitHookEvent — would otherwise never
          // latch Session.hooksProven, leaving a brand-new session's own
          // startup splash render exposed to the exact false positive #275
          // fixed. See Session.markHooksProven's doc comment.
          app.pty.markHooksProven(sessionId);
          // Issue #1734 — Codex's `SessionStart` payload carries the session's
          // rollout file path (`transcript_path`). Codex's hook payloads carry
          // no error, status or usage field at all, and codex does not fire
          // `Stop` for a turn that failed — so the rollout file is the only
          // place a provider rate limit is visible for codex, and this is
          // what lets the backend read it. Absent for every other CLI.
          //
          // The explicit cast matches this file's own idiom (see the
          // review_gate case above): HookMessage's `UnknownHookMessage`
          // fallback has a `kind: string` plus a `[key: string]: unknown`
          // index signature, so TS cannot narrow `result.message` to just
          // SessionStartHookMessage from `kind === "session_start"` alone.
          // Safe: the protocol layer's validator only ever produces a real
          // SessionStartHookMessage for this kind.
          const sessionStart = result.message as SessionStartHookMessage;
          if (sessionStart.transcriptPath !== undefined) {
            app.pty.setCodexTranscriptPath(sessionId, sessionStart.transcriptPath);
          }
          const seed = app.pty.consumeSeed(sessionId);
          // Issue #405 — composed alongside the seed above, never in place
          // of it: consumeSeed() is single-use and already serves the
          // promote-to-worktree flow above, so this pointer is generated
          // fresh on every call instead of being stashed/consumed itself.
          //
          // Issue #884 — reads the SESSION's own already-resolved
          // injectAgentGuide/injectProjectBriefing (pty-manager.ts) rather
          // than independently re-deriving the global setting via
          // getStoredSettings, as this used to. That's the only way a
          // per-project override (projects.injectAgentGuide/
          // injectProjectBriefing, schema.ts) can reach this gate on ANY
          // host — an agent-role process has no settings DB of its own to
          // read at all (app.db is absent there; see app.ts's role branch),
          // so the OLD code's `app.db ? getStoredSettings(app.db) :
          // DEFAULT_SETTINGS` always silently used DEFAULT_SETTINGS on a
          // remote host regardless of what an operator configured on the
          // primary — session-lifecycle.ts's createSessionRecord now
          // resolves the effective value ONCE, on the primary, and threads
          // it through the spawn body to every host, closing that gap as a
          // side effect. Trade-off, accepted: a global toggle flipped
          // mid-session no longer applies without a respawn (previously
          // true only on the primary anyway, never on a remote host).
          // `?? true`: fails open, matching the pre-#884 default — but a
          // miss here means `session_start` outraced `app.pty` losing track
          // of the session between the hook handshake and this message (the
          // session was killed in that window), not a normal case, so it's
          // logged rather than silently assumed impossible.
          const session = app.pty.get(sessionId);
          if (!session) {
            app.log.warn(
              { sessionId },
              "session_start fired for a session app.pty no longer tracks — falling back to the default inject settings",
            );
          }
          const effectiveInjectAgentGuide = session?.injectAgentGuide ?? true;
          const effectiveInjectProjectBriefing = session?.injectProjectBriefing ?? true;
          const sessionsDir = app.pty.sessionsDir;
          const guidePath = sessionAgentGuidePath(sessionsDir, sessionId);
          // agentGuideSourceExists(), not just the setting: a checkout/
          // install that hasn't shipped docs/agent-guide.md (see
          // agent-guide.ts) must never send an agent to read a path that
          // isn't there. Checked against the shipped SOURCE doc rather than
          // this specific session's own copy — see agentGuideSourceExists's
          // own doc comment for why (the per-session write and this
          // SessionStart reply race on different clocks; the source's
          // presence doesn't).
          const guideBlock =
            effectiveInjectAgentGuide && agentGuideSourceExists()
              ? buildAgentGuideBlock(guidePath, isAuthEnabled(app.config), app.browserEnabled)
              : null;
          // Issue #937 — this Mullion install's own workflow-conventions
          // text (settings.sessions.workflowConventionsText), gated by BOTH
          // the project's own injectWorkflowConventions column and the
          // global text's non-emptiness — but that gating already happened
          // on the primary (session-lifecycle.ts's createSessionRecord), so
          // there is no separate boolean to read off `session` here, unlike
          // guideBlock/briefing above: readSessionWorkflowConventions
          // reading `null` IS the "nothing to inject" signal, covering both
          // gates at once. See writeSessionWorkflowConventions's own doc
          // comment (workflow-conventions.ts) for why that file is written/
          // unlinked that way.
          const workflowConventionsBlock = readSessionWorkflowConventions(sessionsDir, sessionId);
          // Independent of injectAgentGuide — a different owner (the
          // PROJECT's own pinned note, not Mullion's doc) and a different
          // clock (this reads the per-session copy writeSessionBriefing
          // already wrote at spawn time, same as the opencode adapter's own
          // existsSync check does — see project-briefing.ts). Placed last
          // in additionalContext: issue #942's pre-implementation gap
          // review settled the full, four-item order across #949/#937/#942
          // as `[seed, tier-0 push (#949), workflow-conventions (#937),
          // pinned note]` — seed first (it's "what to do right now" for a
          // promote-flow launch), tier-0 next (Mullion mechanics
          // orientation), workflow-conventions next (stable "how we work"
          // policy), the pinned note last. `guideBlock` above IS that
          // tier-0 push (#949 landed, `buildAgentGuideBlock` in
          // agent-guide.ts); `workflowConventionsBlock` immediately above IS
          // #937's slot — the note is last either way, not because it's the
          // operative instruction set (it never competes with AGENTS.md,
          // which every CLI already reads natively) but because it's meant
          // to be the MOST EMPHASIZED, timely note, and recency in a small
          // context block favors that.
          const briefing = effectiveInjectProjectBriefing
            ? readSessionBriefing(sessionsDir, sessionId)
            : null;
          const additionalContext = [seed, guideBlock, workflowConventionsBlock, briefing]
            .filter(Boolean)
            .join("\n\n");
          if (socket.writable) {
            socket.write(`${JSON.stringify({ additionalContext })}\n`);
          }
          continue;
        }

        // Issue #271 — a `promote_request` keeps its connection open, same
        // shape as the review_gate branch above: register it so a later
        // decision knows where to reply, and deny a second concurrent
        // request for the same session immediately rather than overwrite the
        // first's pending state.
        if (result.message.kind === "promote_request") {
          const sid: string = sessionId;
          if (pendingPromotes.has(sid)) {
            app.log.warn(
              { sessionId: sid },
              "a promote request is already pending for this session, denying the newest one immediately",
            );
            if (socket.writable) {
              socket.write(
                `${JSON.stringify({
                  decision: "declined",
                  reason: "another promote request is already pending for this session",
                })}\n`,
              );
            }
            continue;
          }
          const timer = setTimeout(() => {
            app.log.warn({ sessionId: sid }, "promote request timed out waiting for a decision");
            resolvePendingPromote(app, pendingPromotes, sid, {
              decision: "declined",
              reason: "timed out waiting for a decision",
            });
          }, PROMOTE_TIMEOUT_MS);
          pendingPromotes.set(sid, { socket, timer });
        }

        if (result.message.kind === "browser_action") {
          const msg = result.message as BrowserActionHookMessage;
          const session = app.pty.get(sessionId);
          let projectId = session?.projectId;
          if (!projectId && app.db) {
            const [row] = app.db
              .select()
              .from(sessions)
              .where(eq(sessions.id, Number(sessionId)))
              .all();
            projectId = row?.projectId;
          }

          if (!projectId) {
            if (socket.writable) {
              socket.write(
                `${JSON.stringify({ error: `No project found for session ${sessionId}` })}\n`,
              );
            }
            continue;
          }

          if (!app.browserEnabled) {
            if (socket.writable) {
              socket.write(`${JSON.stringify({ error: "Browser feature is disabled" })}\n`);
            }
            continue;
          }

          // The session's own execution target (issue #2448). The primary
          // resolves it through the shared resolver, so the agent drives the
          // browser the panel shows. An agent host has no DB to resolve with:
          // it uses exactly the target the primary sent when it launched the
          // session (issue #2639) and never derives one from the session's
          // cwd, which would land on a different pool entry than the panel's.
          let target: BrowserTarget;
          if (app.db) {
            const resolved = await resolveSessionBrowserTarget(app, projectId, Number(sessionId));
            if (!resolved.ok || resolved.target.hostId !== LOCAL_HOST_ID) {
              if (socket.writable) {
                socket.write(
                  `${JSON.stringify({
                    error: resolved.ok
                      ? "This session's browser runs on another host; use the session browser API."
                      : resolved.message,
                    ...(!resolved.ok && resolved.code ? { code: resolved.code } : {}),
                  })}\n`,
                );
              }
              continue;
            }
            target = resolved.target;
            recordSessionBrowserBinding(app, Number(sessionId), target);
          } else {
            const sent = sessionBrowserTarget(sessionId, app.config.SESSIONS_DIR);
            const refusal = !sent
              ? "This session has no browser target: the primary that launched it did not send one. Restart the session from an up-to-date primary."
              : !agentServesHost(app.config.SESSIONS_DIR, sent.hostId)
                ? "This session's browser target belongs to another host"
                : null;
            if (!sent || refusal) {
              if (socket.writable) socket.write(`${JSON.stringify({ error: refusal })}\n`);
              continue;
            }
            target = sent;
            touchSessionBrowserTarget(sessionId, app.config.SESSIONS_DIR);
          }

          let page: Page;
          try {
            const managed = await app.browser.getOrLaunch(target);
            page = managed.page;
          } catch (err) {
            if (socket.writable) {
              socket.write(`${JSON.stringify({ error: (err as Error).message })}\n`);
            }
            continue;
          }

          try {
            let actionResult: unknown;
            if (msg.action === "find") {
              // `find`'s own schema (findElementsSchema) constrains `value` to a
              // plain string — only the general action path's "select" ever
              // carries the array form (AgentAction's `value: string | string[]`,
              // which is why BrowserActionHookMessage widened to match it).
              const findBody: FindElementsBody = {
                by: msg.by!,
                value: msg.value as string,
                name: msg.name,
                limit: msg.limit,
                frame: msg.frame,
              };
              // Issue #382 — this hook-socket path (the MCP use_browser/
              // browser_action tools) is a second call site for
              // executeBrowserFind, alongside the REST route
              // (src/services/browser-automation-actions.ts) — resolve `frame` here
              // too, or a frame-scoped `find` sent through the MCP tool
              // would silently search the whole page instead.
              const root = await resolveSearchRoot(page, msg.frame);
              actionResult = await executeBrowserFind(app, root, findBody);
            } else {
              const actionBody: AgentAction = msg as unknown as AgentAction;
              actionResult = await executeBrowserAction(app, page, actionBody, target, sessionId);
            }

            if (socket.writable) {
              socket.write(`${JSON.stringify(actionResult)}\n`);
            }
          } catch (err) {
            if (socket.writable) {
              socket.write(`${JSON.stringify({ error: (err as Error).message })}\n`);
            }
          }
          continue;
        }

        // #2246 — a session's git credential helper / `gh` wrapper asking for
        // ITS OWN GitHub token. Answered inline from the in-memory store and
        // never emitted as a session event; `sessionId` came from the
        // handshake token, so another session's entry is unreachable. Always
        // replies at once (a miss is an actionable `{error}`, never a hang).
        if (result.message.kind === "github_token") {
          await replyWithSessionGithubToken(app, socket, sessionId);
          continue;
        }

        // Issue #4170 — no reply and no session event.
        if (result.message.kind === "issue_created") {
          recordCreatedIssue(app, sessionId, (result.message as IssueCreatedHookMessage).url);
          continue;
        }

        // Issue #3174 — the at-most-once gate. A delivery that already landed
        // on an earlier attempt (its acknowledgement was simply lost on the
        // way back) must NOT reach the session a second time — a duplicate
        // `progress`/`done` would re-latch the session's "turn ended" state
        // over whatever the agent has started since. The claim is the ledger
        // check; a false return means "already delivered", so the dispatch is
        // skipped — but the delivery is still acknowledged, so the client
        // stops retrying.
        if (deliveryKey !== null && !deliveries.claim(sessionId, deliveryKey)) {
          if (socket.writable) socket.write(`${JSON.stringify({ ack: "delivered" })}\n`);
          continue;
        }

        app.pty.emitHookEvent(sessionId, result.message);

        // One acknowledgement per dispatched message: the client counts them
        // to know that every message of its delivery landed.
        if (deliveryKey !== null && socket.writable) {
          socket.write(`${JSON.stringify({ ack: "delivered" })}\n`);
        }

        // Issue: mcode support — skip-permissions auto-approve, applied now
        // that the session has registered the gate (emitHookEvent above is
        // what adds it to the session's live gate registry). Resolving here
        // rather than at message-arrival time is what makes the session's
        // gateState flip to "approved" instead of staying stuck on
        // "waiting" — the exact end state a human approval produces, minus
        // the wait.
        if (autoApproveGateId !== null && sessionId !== null) {
          const gidToApprove = autoApproveGateId;
          autoApproveGateId = null;
          resolvePendingGate(app, pendingGates, sessionId, gidToApprove, {
            decision: "approved",
            reason: "Mullion session spawned with skip-permissions",
          });
        }
      }

      // Checked once the complete lines are gone, so only the unterminated one
      // counts: several normal messages can arrive in one read.
      if (buffer.length > (sessionId === null ? MAX_HANDSHAKE_LINE_CHARS : MAX_LINE_CHARS)) {
        app.log.warn(
          {
            sessionId,
            bytesReceived: Buffer.byteLength(buffer, "utf8"),
            remoteAddress: socket.remoteAddress ?? "unix",
          },
          "hook connection sent an oversized line without a terminator, closing",
        );
        socket.destroy();
      }
    } catch (err) {
      // An escaped throw is an unhandled rejection, which ends the process (#4453).
      app.log.error({ err, sessionId }, "hook message handling failed, closing connection");
      socket.destroy();
    } finally {
      socket.resume();
    }
  });

  socket.on("error", (err) => {
    app.log.debug({ err, sessionId }, "hook connection error");
  });

  // A gate connection that closes WITHOUT a decision ever being written
  // (the forwarder process crashed, or something severed the connection)
  // must still resolve the gate rather than leave gateState stuck on
  // "waiting" forever. Uses `gateIdOnThisConnection`, captured at
  // registration time (issue: correlate concurrent permission gates), so
  // this only ever resolves the ONE gate THIS connection registered — never
  // a different, concurrent gate for the same session sitting in the
  // nested `pendingGates` map alongside it. resolvePendingGate() already
  // deletes the map entry as part of writing a real decision, so the
  // ordinary resolved-then-closed path is already a no-op by the time this
  // fires (it looks the gateId up again and finds nothing).
  //
  // "no_response", NOT "denied" (concurrent-gates investigation, live
  // session 566 on branchDAM): nobody actually decided anything here either
  // — same as the GATE_TIMEOUT_MS branch above, which already uses
  // "no_response" — so this must resolve to gateState "lapsed", not a
  // human-looking "denied". Using "denied" previously contradicted this
  // very comment's own "same as the timeout above" claim: the timeout path
  // maps to "lapsed" via resolvePendingGate's "no_response" → "lapsed"
  // translation, but "denied" here bypassed it and left session state files
  // latched on a decision no human ever made.
  socket.on("close", () => {
    if (sessionId === null) return;
    if (gateIdOnThisConnection !== null) {
      resolvePendingGate(app, pendingGates, sessionId, gateIdOnThisConnection, {
        decision: "no_response",
        reason: "hook connection closed before a decision was made",
      });
    }
    // Deliberately still "declined" here, NOT the review-gate reasoning
    // above: promoteState has no "lapsed"-equivalent value at all
    // ("idle" | "pending" | "accepted" | "declined" — pty-manager.ts) — a
    // promote request that nobody answers is meant to fail closed, unlike a
    // permission gate which is meant to fall through to the agent's own
    // prompt. Guarded the same way (by socket identity, not just session
    // id) so this never clobbers a different, newer pending promote for the
    // same session.
    if (pendingPromotes.get(sessionId)?.socket === socket) {
      resolvePendingPromote(app, pendingPromotes, sessionId, {
        decision: "declined",
        reason: "hook connection closed before a decision was made",
      });
    }
  });
}

export const hooksPlugin = fp(async (app: FastifyInstance) => {
  const socketPath = app.pty.hookSocketPath;

  // Removes a genuinely stale socket file (a prior process that exited
  // without running this plugin's onClose — crash, kill -9 — leaves one
  // behind, and net.Server.listen() refuses to bind an already-existing
  // path even though nothing is actually listening on it anymore) but
  // throws instead of unlinking if something IS still live at this path —
  // see unix-socket.ts's own doc comment for the incident this prevents
  // (this socket path is injected into every spawned session, so a stray
  // dev backend started from inside one inherits it and would otherwise
  // silently hijack the real listener).
  await reclaimSocketPath(socketPath);

  // One Map per app instance (not module-level) — see PendingGate's doc
  // comment above. Shared by every connection this server ever accepts, and
  // by app.resolveHookGate below.
  const pendingGates = new Map<string, Map<string, PendingGate>>();
  const pendingPromotes = new Map<string, PendingPromote>();
  // Issue #3174 — the at-most-once ledger for retried deliveries. One per app
  // instance (not module-level), like the maps above: it belongs to this
  // server's lifetime, and a fresh server has no delivery to deduplicate
  // against anyway.
  const deliveries = new HookDeliveryRegistry();

  const openSockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
    handleConnection(app, socket, pendingGates, pendingPromotes, deliveries);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  // 0600: this socket accepts session-attributed agent messages (eventually
  // review-gate decisions, issue #178) — filesystem perms are the first
  // line of defense alongside the per-session handshake token above. See
  // the roadmap's "Security & trust" design note. A named pipe (Windows,
  // cli/ipc-path.mjs) has no mode bits — its access is an ACL, which
  // restrictPipeToCurrentUser narrows to this user and SYSTEM (#2065; a
  // no-op for a unix socket), with the handshake token still behind it.
  if (!isPipePath(socketPath)) chmodSync(socketPath, 0o600);
  await restrictPipeToCurrentUser(socketPath, { log: (msg) => app.log.warn(`hooks: ${msg}`) });

  app.decorate("hookServer", server);

  // Issue #178 — the seam POST /api/sessions/:id/review-gate (via
  // session-backend.ts's LocalBackend, and /internal/sessions/:id/review-gate
  // for a remote host's own agent process) calls to deliver a real decision.
  // Returns false if no gate is currently pending for this session (already
  // resolved, timed out, or its connection died — see resolvePendingGate's
  // doc comment) so the route can report "nothing to resolve" instead of a
  // false success.
  app.decorate(
    "resolveHookGate",
    (
      sessionId: string,
      gateId: string | undefined,
      decision: "approved" | "denied",
      reason?: string,
    ): boolean => {
      // Issue: correlate concurrent permission gates — an explicit gateId
      // resolves THAT gate; omitting it (the pre-correlation route contract
      // — see routes/sessions.ts's reviewGateSchema) resolves the OLDEST
      // still-pending gate for the session, same "first come, first
      // answered" ordering the single-gate model had by construction (there
      // was only ever one). Map iteration order is insertion order, so
      // `.keys().next().value` is the oldest.
      const resolvedGateId = gateId ?? pendingGates.get(sessionId)?.keys().next().value;
      if (resolvedGateId === undefined) return false;
      return resolvePendingGate(app, pendingGates, sessionId, resolvedGateId, {
        decision,
        reason,
      });
    },
  );

  // Issue #271 — the seam POST /api/sessions/:id/promote and
  // .../promote/decline (via session-backend.ts's LocalBackend, and
  // /internal/sessions/:id/promote for a remote host's own agent process)
  // call to deliver a real decision to a pending promote_request.
  app.decorate("resolvePendingPromote", (sessionId: string, decision: PromoteDecision): boolean =>
    resolvePendingPromote(app, pendingPromotes, sessionId, decision),
  );

  // CodeQL (js/missing-rate-limiting) flags this hook: it performs a
  // filesystem access (unlinkSync) with no rate-limit decorator of its own.
  // Reviewed — not applicable, same category as the identical flag on
  // src/plugins/auth.ts's onRequest hook: `onClose` runs exactly once, at
  // graceful shutdown, triggered by this process's own lifecycle
  // (app.close()) — never per-request, never on any attacker-reachable
  // trigger a rate limiter could meaningfully throttle.
  app.addHook("onClose", async () => {
    // Issue #844 — resolve every gate still pending to "lapsed" BEFORE
    // destroying its socket, not after. This is a graceful stop, not a
    // forwarder failure: the wire reply is "no_response" (same as the
    // timeout/duplicate-gate paths above), so the agent falls through to its
    // own native prompt exactly as it would on a live timeout — but without
    // this, `socket.destroy()` below would instead trip the `close` handler,
    // which fail-closes to "denied" (correct for a genuine dropped
    // connection, wrong here: Mullion closed the socket on purpose). Getting
    // this right matters more than it looks — a "denied" persisted here is
    // what a restored session would boot back up showing, misrepresenting a
    // graceful restart as a real human denial. Snapshot the (sessionId,
    // gateId) pairs first: resolvePendingGate() deletes from `pendingGates`
    // (and its per-session sub-map) as it resolves each one, so iterating
    // the live nested map while mutating it would skip entries.
    const pendingGatePairs: Array<[string, string]> = [];
    for (const [sid, forSession] of pendingGates) {
      for (const gid of forSession.keys()) pendingGatePairs.push([sid, gid]);
    }
    for (const [sid, gid] of pendingGatePairs) {
      resolvePendingGate(app, pendingGates, sid, gid, {
        decision: "no_response",
        reason: "Mullion is shutting down",
      });
    }
    for (const socket of openSockets) socket.destroy();
    openSockets.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    // Any gate/promote still pending at shutdown would otherwise leak its
    // timer past process lifetime (harmless once the process exits, but
    // real inside a single long-lived test run — see hooks-gates.test.ts). Gates
    // are already resolved and removed by the loop above; this remains for
    // promotes (untouched by issue #844) and as a defensive no-op for gates.
    for (const forSession of pendingGates.values()) {
      for (const pending of forSession.values()) clearTimeout(pending.timer);
    }
    pendingGates.clear();
    for (const pending of pendingPromotes.values()) clearTimeout(pending.timer);
    pendingPromotes.clear();
    try {
      // A named pipe vanishes with its server; there is no file to remove.
      if (!isPipePath(socketPath)) unlinkSync(socketPath);
    } catch {
      // Already gone is fine.
    }
  });
});

declare module "fastify" {
  interface FastifyInstance {
    hookServer: net.Server;
    resolveHookGate: (
      sessionId: string,
      gateId: string | undefined,
      decision: "approved" | "denied",
      reason?: string,
    ) => boolean;
    resolvePendingPromote: (sessionId: string, decision: PromoteDecision) => boolean;
  }
}

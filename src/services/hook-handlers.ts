// PR 33a (Wave 6 of the refactoring roadmap) — extracts the 24-case switch
// out of Session.emitHookEvent (pty-manager.ts) into a lookup table keyed by
// hook kind. Each handler below is a byte-for-byte relocation of its former
// switch case's body (including every cast-and-comment pair, moved
// verbatim — those comments encode real latch semantics, e.g.
// `turnEndPingSent`/"absent ≠ cleared", not decoration), rewritten to read
// and write through the narrow `SessionHookContext` facade instead of a full
// `Session` instance.
//
// `SessionHookContext` is deliberately NOT `Session` itself:
// session-hook-context.ts's `buildHookContext()` constructs one of these
// (once per Session, lazily, from emitHookEvent()) as a thin accessor
// facade (get/set pairs proxying Session's hook-driven state fields, methods
// forwarding to Session's own methods) — see that function's own doc
// comment for why a plain `this` can't satisfy this interface (TypeScript
// rejects assigning a class with private members to a structurally-matching
// external interface). The set of members below is exactly the union of
// what the 24 handlers collectively touch — still a small fraction of
// Session's full surface (PTY spawn/attach/resize/kill, systemd unit
// management, the byte-driven attention machine, scrollback, state-file
// persistence, etc. are all absent here).
//
// The attention STATE MACHINE itself (advanceAttention/applyAttentionTransition
// and friends) was the separate, coupled follow-up per the roadmap item's own
// note — not touched by this PR, but landed as PR 33b: it now lives on a
// composed `AttentionTracker` instance (attention-tracker.ts), reached from
// here exactly the same way as before — `SessionHookContext`'s
// emitAttentionSignalWithExtras/clearIfConfirmedKind/resolveDeferredTurnEnd/
// setBackgroundTasks members, and the lastTurnEndedAt/turnEndPingSent/
// backgroundTasks/backgroundTasksAt get/set pairs, are still proxied by
// session-hook-context.ts's `buildHookContext()` — onto `session.attention.*`
// rather than onto Session's own fields directly. This file's handlers are unchanged either
// way: they only ever went through the ctx facade, never Session's fields
// directly. bumpSubagentActivity/recordSubagentStart/recordSubagentStop
// stayed on Session — they never touch attention state, despite being
// reached through this same ctx (see attention-tracker.ts's own header
// comment for that boundary call).

import type {
  HookMessage,
  HookMessageKind,
  NotificationHookMessage,
  ProgressHookMessage,
  FileChangeHookMessage,
  ReviewGateHookMessage,
  PromoteRequestHookMessage,
  PermissionRequestHookMessage,
  StopFailureHookMessage,
  ToolStartHookMessage,
  ToolFailureHookMessage,
  SessionEndHookMessage,
  PlanReadyHookMessage,
  GitBranchHookMessage,
  CwdChangedHookMessage,
  AgentSessionHookMessage,
  CompactHookMessage,
  SubagentHookMessage,
  ElicitationHookMessage,
  QuestionHookMessage,
  TodoHookMessage,
  SessionDiffHookMessage,
  ToolDoneHookMessage,
  TurnStartHookMessage,
  BackgroundTask,
} from "./hook-protocol.js";
import type { ToolInFlight } from "./session-types.js";
import { turnEndMeansWorkFinished } from "./hook-protocol.js";
import type { AttentionSignalKind } from "./attention-detect.js";
import type { NotificationEvent } from "../shared/types.js";
import { isPathGitIgnoredCached } from "./git-ignore.js";
import { randomUUID } from "node:crypto";

/**
 * Narrow view of `Session` that the hook handlers below operate over — see
 * this file's header comment for why this exists instead of `Session`
 * itself. Every member here is read and/or written by at least one handler;
 * nothing is included "just in case."
 */
export interface SessionHookContext {
  /** The clock of the emitHookEvent() call being dispatched (its `now`
   * argument, `Date.now()` by default). Handlers stamp latches (`*At`) with
   * this, never a fresh Date.now(), so a caller that pins `now` gets latch
   * ages measured against the same clock it sweeps with (the facade passes it
   * on to the tracker's setBackgroundTasks/emitAttentionSignal* too).
   *
   * SYNCHRONOUS ONLY: emitHookEvent restores the previous clock (0 outside
   * any dispatch) in its `finally`, so a read inside a promise or timer
   * callback gets a stale value and a latch stamped with it is stale on
   * sight. Capture `const now = ctx.now` before going async. */
  readonly now: number;
  readonly id: string;
  readonly cwd: string;
  liveCwd: string | null;
  liveBranch: string | null;
  /** The agent CLI's own conversation id. opencode reports it through the
   * "agent_session" hook (issue #271 follow-up; see hook-protocol.ts), Codex
   * through the same one on `SessionStart`, Claude Code and grok on every `cwd_changed`
   * (its `session_id`). `null` for every other agent, and before the first
   * report. */
  agentSessionId: string | null;
  /** Issue #2268 — Claude Code's conversation file, kept live by the
   * `cwd_changed` hook (which carries `transcriptPath`). `null` for every
   * other agent and before the first hook. */
  agentTranscriptPath: string | null;
  fileChangeQueue: Promise<void>;
  readonly gitIgnoreDirCache: Map<string, boolean>;

  // "lapsed" (issue #264/#840/#844) is never assigned FROM this file's own
  // "review_gate" handler (a forwarder never sends it — see
  // Session.resolveGate's doc comment), but the accessor pair backing this
  // field on the Session side is the same private field Session.resolveGate
  // writes "lapsed" to, so the type here has to admit it too.
  gateState: "idle" | "waiting" | "approved" | "denied" | "lapsed";
  gatePrompt: string | null;
  gateAt: number | null;

  promoteState: "idle" | "pending" | "accepted" | "declined";
  promoteSummary: string | null;
  promoteSuggestedBaseRef: string | null;
  promoteAt: number | null;

  permissionState: "idle" | "pending";
  permissionAt: number | null;
  pendingPermissionTool: string | null;

  planState: "idle" | "pending";
  planAt: number | null;

  questionState: "idle" | "pending";
  questionHeader: string | null;
  questionAt: number | null;

  elicitationState: "idle" | "pending";
  elicitationServer: string | null;
  elicitationAt: number | null;

  toolInFlight: ToolInFlight | null;

  errorState: "idle" | "api_error" | "tool_failure";
  errorAt: number | null;
  errorDetail: string | null;
  errorTransient: boolean;

  lastAssistantMessage: string | null;
  currentTodo: { content: string; status: string } | null;
  lastTurnEndedAt: number | null;
  turnResumedAt: number | null;
  turnOpen: boolean;
  turnEndHandled: boolean;
  turnEndPingSent: boolean;
  /**
   * Issue #1735 — who authored the current turn, as the CLI's turn-start
   * hook reported it. `null` means "unknown", and an unknown source LATCHES
   * the turn end (today's behaviour). See
   * hook-protocol.ts's turnSourceEndsTurn for the rule.
   */
  turnPromptSource: string | null;
  /**
   * Issue #1735 — the timestamp of the last turn end that meant "the
   * agent's work is done". See AttentionTracker.workFinishedAt's own doc
   * comment; the reconciler's worker->review gate reads this one.
   */
  workFinishedAt: number | null;

  backgroundTasks: BackgroundTask[];
  backgroundTasksAt: number | null;

  compactState: "idle" | "compacting";
  compactAt: number | null;

  subagentCount: number;
  subagentCountAt: number | null;

  endedReason: string | null;
  exitCode: number | null;

  emitEvent(kind: NotificationEvent["kind"], payload: Record<string, unknown>): void;
  // Deliberately a NARROWER subset than attention-tracker.ts's own
  // identically-shaped Extract<> — that one also includes "agentIdle",
  // which is never reached through this facade: it's only ever raised by
  // resolveDeferredTurnEnd() (called directly on the tracker, not through
  // ctx). No handler in this file needs to raise it, so it's correctly
  // absent here — don't "fix" this asymmetry by widening it to match.
  emitAttentionSignalWithExtras(
    kind: Extract<
      AttentionSignalKind,
      | "hookNotification"
      | "reviewGate"
      | "promoteRequest"
      | "permissionRequest"
      | "planReady"
      | "elicitation"
      | "question"
      | "toolFailure"
      | "apiError"
    >,
    extras: Record<string, unknown>,
  ): void;
  // The settle-window counterpart to emitAttentionSignalWithExtras just
  // above — see attention-tracker.ts's ATTENTION_SETTLE_MS/
  // emitAttentionSignalDeferred for the full rationale. Narrower still:
  // only permission_request routes through here today (tool_failure/
  // stop_failure keep their emitEvent immediate and defer just the
  // attention signal with an empty alsoEmit — see those cases below).
  // `agentIdle` is, same as emitAttentionSignalWithExtras above, reached
  // only via resolveDeferredTurnEnd(), never through this facade.
  emitAttentionSignalDeferred(
    kind: Extract<AttentionSignalKind, "permissionRequest" | "toolFailure" | "apiError">,
    extras: Record<string, unknown>,
    alsoEmit?: { kind: NotificationEvent["kind"]; payload: Record<string, unknown> }[],
  ): void;
  // Cancels a still-settling deferred emit with nothing emitted — the
  // `progress` case's `phase !== "done"` branch below uses this to cancel a
  // pending `agentIdle` ping the moment the agent resumes work, which is
  // the measured "465 of 517 turn-ends were flaps" case
  // resolveDeferredTurnEnd()'s own doc comment describes.
  cancelDeferred(kind: AttentionSignalKind): void;
  // Marks the session's state file dirty (SessionStateFile.schedule()) with
  // no NotificationEvent attached. Needed specifically because
  // emitAttentionSignalDeferred above does NOT call ctx.emitEvent()
  // immediately — emitEvent() is the ONLY thing that otherwise dirties the
  // state file (see pty-manager.ts's own emitEvent()) — so a handler that
  // sets session fields (permissionState/permissionAt/pendingPermissionTool
  // today) but defers its NotificationEvent must dirty the file itself, or
  // a restart/kill within the settle window would silently persist stale
  // (idle) state despite the session being live-blocked the whole time.
  markStateDirty(): void;
  clearIfConfirmedKind(kind: AttentionSignalKind): void;
  /** Fix: sticky needs_input — see AttentionTracker.clearAttention()'s own
   * doc comment for why `turn_start` needs this over `clearIfConfirmedKind`. */
  clearAttention(): void;
  resolveDeferredTurnEnd(): void;
  setBackgroundTasks(tasks: BackgroundTask[]): void;
  bumpSubagentActivity(agentId: string, kind: "file_change" | "tool_failure"): void;
  recordSubagentStart(
    agentId: string,
    agentType: string | null,
    now: number,
    transcriptPath?: string,
  ): void;
  recordSubagentStop(
    agentId: string,
    summary: string | null,
    now: number,
    transcriptPath?: string,
  ): boolean;
  interruptSubagents(now: number): void;
  /** Issue: correlate concurrent permission gates — see
   * Session.registerPendingGate/resolveGate's own doc comments. Exposed
   * here so the "review_gate" case below can register a newly-waiting gate
   * and resolve an anomalous approved/denied one arriving directly over the
   * hook channel (no shipped forwarder does this; see that case's own
   * comment) without duplicating either method's bookkeeping. */
  registerPendingGate(gateId: string, prompt: string): void;
  resolveGate(gateId: string, decision: "approved" | "denied" | "lapsed", reason?: string): void;
  /** The ids of every currently-waiting gate, oldest first — used by the
   * "review_gate" case's anomalous approved/denied-over-the-wire branch to
   * fall back to "the oldest one" when the message carries no gateId of
   * its own. */
  pendingGateIds(): string[];
}

export type HookHandler = (ctx: SessionHookContext, message: HookMessage) => void;

/**
 * Keyed by `HookMessageKind`. A plain `Map` rather than an object literal —
 * `message.kind` is attacker/adapter-controlled text (that's the whole point
 * of `UnknownHookMessage`'s fallback shape), so an object-literal lookup
 * (`HOOK_HANDLERS[message.kind]`) would walk the prototype chain for a kind
 * like `"constructor"`/`"toString"`/`"__proto__"` and could invoke an
 * unrelated `Object.prototype` member. `Map.get` has no such hazard. A kind
 * with no entry (`"browser_action"`, which no case ever handled, or any
 * future/unrecognized kind) yields `undefined` — Session.emitHookEvent
 * (pty-manager.ts) treats that as a silent no-op, same as the original
 * switch's `default: return`.
 */
// Issue #903 — Claude Code's generic Notification hook ("Claude needs your
// permission") fires ALONGSIDE a structured ask this session already latched
// via its own dedicated hook (PermissionRequest -> permission_request/
// question, the plan-mode dialog -> plan_ready, ...). Both reach the
// notification panel as their own row, so one dialog produced two: a
// content-free "Claude Code — Claude needs your permission" stacked on top
// of (or, since these are two independent hook subprocesses racing each
// other, sometimes below) the specific "Needs answer: <header>" row that
// already says the same thing better.
//
// A bare "is a latch pending right now" check is unsafe on its own: several
// of these latches are known to get stuck pending past their own dialog
// (see the "Fix: sticky needs_input (D4)" comment on the `progress:done`
// case below, and the live incident it names — 2026-08-14, session 331 —
// plus clearStaleBlockedIfOlderThan's whole reason for existing). Suppressing
// on a stale latch wouldn't just mis-render a status dot, it would silently
// drop every future notification for that session until the staleness sweep
// clears it — worse than the duplicate row this is fixing. Bounding the
// check to a short recency window keeps it scoped to "this notification's
// own dialog", not "any dialog this session ever raised" — but the bound has
// to be measured from when the latch was RAISED (what `*At` actually
// records), not from "now" relative to a fixed reference, and a dialog can
// stay genuinely pending — unanswered, not stale — for much longer than any
// reasonable window. So this is a best-effort content-correlation proxy, not
// a guarantee: a truly unrelated notification arriving from some OTHER
// channel while an unrelated ask is still within its first few seconds of
// being raised would also be (wrongly) suppressed. Kept short — matching
// ATTENTION_SETTLE_MS's own `permissionRequest`/`toolFailure`/`apiError`
// precedent (2000ms, below) — specifically to minimize that window, since
// the two hooks this is actually correlating (the generic Notification and
// its paired structured ask) fire within milliseconds of each other in
// practice, per the "just now"/"just now" timestamps in the reported case.
//
// Deliberately NOT solved by delaying hookNotification itself through
// ATTENTION_SETTLE_MS (attention-tracker.ts) — that file's own doc comment
// on the constant already reasons through exactly this case and rejects it:
// hookNotification fires alongside a specific kind that already carries its
// own settle window, so delaying hookNotification too "would just duplicate
// the specific kind's own window for no benefit". It also wouldn't fix the
// ordering below.
//
// Known limitation (code review) — this only catches ONE race ordering: the
// structured ask's own hook setting its latch BEFORE the generic Notification
// hook is processed. If the generic Notification arrives and is processed
// FIRST (before the paired latch is set), this check sees an idle latch and
// does not suppress — the original duplicate-row symptom reappears for that
// ordering. Both are independent forwarder subprocesses with no ordering
// guarantee (see the doc comment above), so this is a real, accepted gap,
// not an oversight — see
// test/services/pty-manager-hook-notification.test.ts's own test documenting it.
const RECENT_STRUCTURED_ASK_MS = 2_000;

// Code review (issue #903) — this hand-enumerates every current "structured
// ask" state/timestamp pair; nothing (type-level or otherwise) enforces it
// stays in sync with SessionHookContext. A future 7th latch added the same
// way `gateState`/`promoteState`/etc. were will silently NOT participate in
// this suppression unless it's added here too — the original duplicate-row
// symptom would then reappear for just that one ask kind. Update this
// alongside any new `*State: "pending"`/`*At` pair.
function hasRecentStructuredAsk(ctx: SessionHookContext): boolean {
  const now = ctx.now;
  const recent = (at: number | null) => at !== null && now - at < RECENT_STRUCTURED_ASK_MS;
  return (
    (ctx.questionState === "pending" && recent(ctx.questionAt)) ||
    (ctx.permissionState === "pending" && recent(ctx.permissionAt)) ||
    (ctx.planState === "pending" && recent(ctx.planAt)) ||
    (ctx.promoteState === "pending" && recent(ctx.promoteAt)) ||
    (ctx.elicitationState === "pending" && recent(ctx.elicitationAt)) ||
    (ctx.gateState === "waiting" && recent(ctx.gateAt))
  );
}

export const HOOK_HANDLERS: ReadonlyMap<string, HookHandler> = new Map<string, HookHandler>([
  [
    "notification",
    (ctx, message) => {
      // Unlike the original switch case (narrowed to `NotificationHookMessage
      // | UnknownHookMessage` by the switch's own discriminant check on
      // `message.kind`), a standalone handler function gets no such
      // narrowing — `message` here is the full `HookMessage` union, most of
      // whose members lack `title`/`body`. Cast is new to this extraction
      // (the original case had none), safe for the same reason every other
      // per-kind cast in this file is: HOOK_HANDLERS is only ever indexed by
      // a kind matching this literal, so the runtime value is always really
      // a NotificationHookMessage.
      const notification = message as NotificationHookMessage;
      // Issue #903 — see hasRecentStructuredAsk's own doc comment above.
      if (hasRecentStructuredAsk(ctx)) return;
      ctx.emitAttentionSignalWithExtras("hookNotification", {
        title: notification.title,
        body: notification.body,
      });
    },
  ],
  [
    "progress",
    (ctx, message) => {
      // Same TS-narrowing gap the review_gate/promote_request cases below
      // document: `UnknownHookMessage`'s `kind: string` (not a literal)
      // means the switch can't exclude it here, so a plain `message.<field>`
      // read stays widened rather than narrowing to ProgressHookMessage.
      // Safe to assert narrow — hook-protocol.ts's validateProgress only
      // ever produces a real ProgressHookMessage for this kind.
      const progress = message as ProgressHookMessage;
      const extras: Record<string, unknown> = { phase: progress.phase };
      if (progress.lastAssistantMessage !== undefined) {
        extras.lastAssistantMessage = progress.lastAssistantMessage;
        // Rich statuses — latched on the session, not just this event's
        // extras, and cleared when the next turn begins; see
        // SessionInfo.lastAssistantMessage's doc comment.
        ctx.lastAssistantMessage = progress.lastAssistantMessage;
      } else if (progress.phase !== "done" && ctx.lastTurnEndedAt !== null) {
        // Issue #3970 — work resuming after a turn end (an adapter that sends
        // no turn_start) starts a new turn: drop the previous turn's message.
        ctx.lastAssistantMessage = null;
      }
      // Issue #428 — present-only update: a message with no
      // `backgroundTasks` field (e.g. Claude Code's `idle_prompt`
      // notification path, mapped to `phase: "done"` with nothing else)
      // must NOT wipe a previously-latched outstanding set. `absent ≠
      // cleared` — only overwrite when the hook actually reported a list.
      if (progress.backgroundTasks !== undefined) {
        extras.backgroundTasks = progress.backgroundTasks;
        ctx.setBackgroundTasks(progress.backgroundTasks);
      }
      if (progress.detail !== undefined) {
        extras.detail = progress.detail;
      }
      // Claude Code's `idle_prompt` follows a StopFailure about a minute later.
      // The turn already ended, on the error: it is not a second, completed one.
      const idleAfterError = progress.source === "idle_prompt" && ctx.errorState === "api_error";
      // It also follows a normal Stop by about a minute. Ending that turn again would repeat
      // the "Finished" ping (and a parent's child message). It still ends a turn with no Stop.
      const idleAfterTurnEnd = progress.source === "idle_prompt" && ctx.turnEndHandled;
      const endsTurn = progress.phase === "done" && !idleAfterError && !idleAfterTurnEnd;
      if (endsTurn && !progress.terminatedByError) extras.turnCompleted = true;
      // Issue #4197 — the agent loop moved on: no tool call is still running.
      ctx.toolInFlight = null;
      ctx.emitEvent("status_change", extras);
      // "done" is the agent's own authoritative "my turn is over" signal
      // (Claude Code's Stop hook, opencode's session.idle, codex/agy's
      // Stop — see forwarder-core.mjs/opencode-plugin.js) — the latch
      // below always fires on it. The ATTENTION signal is gated: firing
      // `agentIdle` (and hence a desktop notification/"needs_input") the
      // moment Stop arrives is wrong when `backgroundTasks` (issue #428)
      // still reports outstanding work — a background `Agent`/`Task` call
      // this same turn hasn't returned yet. See resolveDeferredTurnEnd()
      // for where the deferred ping actually fires once that work drains.
      // Set before the branch below, which can return early.
      ctx.turnOpen = progress.phase !== "done";
      if (progress.phase === "done") {
        // The agent's turn ending is the authoritative signal that any
        // pending permission request, plan review, or error condition has
        // been resolved (by the agent itself or by a human's intervening
        // action that ended the turn). Clear these sticky states so the
        // sidebar doesn't permanently show "Needs permission" / "Plan
        // ready" / "API error" after the agent has moved on. Unconditional
        // — none of these are affected by outstanding background work.
        //
        // Fix: sticky needs_input (D4) — each latch clear below is now
        // paired with clearIfConfirmedKind() for the attention-machine kind
        // it owns, same reasoning as clearStaleBlockedIfOlderThan's own
        // latch-paired clears (pty-manager.ts). Without this, nulling
        // planAt/permissionAt/questionAt HERE put the orphan they can
        // create — a confirmed kind surviving its own now-idle latch —
        // permanently out of that sweep's reach: it only clears a latch
        // that's still stale-and-set, and this path sets it to idle+null in
        // the same statement. A live incident (2026-08-14, session 331)
        // reached exactly this state.
        ctx.permissionState = "idle";
        ctx.permissionAt = null;
        ctx.pendingPermissionTool = null;
        ctx.clearIfConfirmedKind("permissionRequest");
        ctx.planState = "idle";
        ctx.planAt = null;
        ctx.clearIfConfirmedKind("planReady");
        ctx.questionState = "idle";
        ctx.questionHeader = null;
        ctx.questionAt = null;
        ctx.clearIfConfirmedKind("question");
        // Everything below ends the turn or clears the error: neither applies.
        if (idleAfterError) return;
        if (idleAfterTurnEnd) {
          // A tool failure reported after the turn end (a background agent's) is still over.
          ctx.errorState = "idle";
          ctx.errorAt = null;
          ctx.errorDetail = null;
          ctx.cancelDeferred("toolFailure");
          return;
        }
        ctx.turnEndHandled = true;
        // Rich statuses — latches the `finished` status (see
        // SessionInfo.lastTurnEndedAt's doc comment for why this must be a
        // latch rather than read off attentionState.confirmedKind). Stays
        // an honest "the Stop hook fired" signal even while background
        // work is outstanding — session-status.ts's deriveSessionStatus is
        // where the two axes combine, not here.
        //
        // Issue #1735 — this latch is UNCONDITIONAL. It also drives the
        // session's derived `finished` status, `agentTurnInFlight` (and
        // through it the control socket's 409 for a busy agent) and the
        // "Finished" ping — a machine-woken turn ends just as really as a
        // human's, and holding the latch back for one would break all
        // three.
        //
        // What the turn source decides is NOT this latch but the SEPARATE
        // `workFinishedAt` one below: whether that turn end means the
        // agent's WORK is done, which is the only thing the reconciler's
        // `in_progress -> reviewing` gate cares about.
        ctx.lastTurnEndedAt = ctx.now;
        // A fresh latch is a NEW turn-end occurrence that deserves its
        // own single ping, even if a PRIOR latch's ping already fired and
        // the user hasn't typed anything since (Hermes review, PR #453 —
        // see turnEndPingSent's own doc comment).
        ctx.turnEndPingSent = false;
        ctx.resolveDeferredTurnEnd();

        // Issue #1735 — the reconciler's gate.
        //
        // `workFinishedAt` is the timestamp of the last turn end that meant
        // "the agent's work is done". It is set only when the turn end
        // qualifies: a human's turn always does, and a machine-woken one
        // does only when nothing is scheduled to wake the session again
        // (Claude Code's `session_crons`).
        //
        // Both halves matter. The source alone cannot tell a mid-loop turn
        // from the loop's FINAL one — both are `loop_wakeup` — and
        // `session_crons` alone cannot tell a peer-delivered message (a
        // `system` turn) from an auto-continuation.
        if (turnEndMeansWorkFinished(ctx.turnPromptSource, progress.wakeupsPending === true)) {
          ctx.workFinishedAt = ctx.lastTurnEndedAt;
        }
      } else {
        // Settle-window cancel for `agentIdle` (attention-tracker.ts's
        // ATTENTION_SETTLE_MS) — a non-"done" phase (thinking/generating)
        // means the agent resumed work, which is exactly the measured flap
        // (465 of 517 real turn-ends: a background Task/Agent call reopened
        // the same turn within ~3s of Stop). Cancels a still-settling
        // deferred ping with nothing emitted; a no-op if none is pending.
        // Unconditional (not gated on backgroundTasks below) — any genuine
        // progress at all is evidence the turn isn't really over yet.
        //
        // Safe with turnEndPingSent's one-shot guard: cancelling here never
        // needs to reset it, because the NEXT "done" branch above always
        // resets it to false unconditionally before calling
        // resolveDeferredTurnEnd() again (see that field's own doc comment
        // in attention-tracker.ts) — so a cancelled ping's latch doesn't
        // permanently block a later genuine one.
        ctx.cancelDeferred("agentIdle");
        if (progress.backgroundTasks !== undefined) {
          // Issue #428 — a non-"done" progress message isn't expected to
          // carry `backgroundTasks` per Claude Code's documented shape (only
          // Stop/SubagentStop do), but if a future/other adapter ever
          // reports a drain this way, resolve a still-latched prior Stop
          // rather than requiring the next "done" to catch it. Deliberately
          // NOT called on every plain thinking/generating message with no
          // `backgroundTasks` field — lastTurnEndedAt only clears via
          // turn_start/write()'s genuine-input check, and re-checking it on
          // every unrelated progress tick would risk re-firing `agentIdle`
          // for an agent whose forwarder never sends turn_start. (The
          // cancelDeferred() just above already handled the "agent resumed
          // work" case for THIS message; this handles the separate "a
          // prior Stop's outstanding tasks just drained" case, which only
          // ever proceeds past resolveDeferredTurnEnd()'s own guards when
          // turnEndPingSent is still false — i.e. nothing was scheduled to
          // cancel in the first place.)
          ctx.resolveDeferredTurnEnd();
        }
      }
      if (progress.phase !== "done") {
        ctx.turnResumedAt = ctx.now;
        ctx.turnEndHandled = false;
      }
      // Any progress signal (thinking/generating/done) proves the agent
      // loop is alive and advancing — a previous tool failure was either
      // handled or superseded by the agent's own recovery, so the error
      // state is no longer current.
      ctx.errorState = "idle";
      ctx.errorAt = null;
      ctx.errorDetail = null;
      // Settle-window cancel for toolFailure/apiError, same reasoning as
      // agentIdle's cancelDeferred() above: pty-manager.ts's onData only
      // cancels these on actual PTY output bytes, but recovery can also
      // arrive purely over the hook channel (no output in between) — e.g. a
      // forwarder that reports "generating" again before any bytes reach
      // the terminal. Without this, the deferred ping still fires 2s later
      // reporting a failure ctx.errorState here has already cleared,
      // leaving the notification-worthiness check (keyed on sessionStatus
      // at *emit* time, not schedule time) racing against a state that's
      // already moved on. No-op if neither is pending.
      ctx.cancelDeferred("toolFailure");
      ctx.cancelDeferred("apiError");
    },
  ],
  [
    "file_change",
    (ctx, message) => {
      // Issue: sidebar worktree display's Part B — a git-ignored path (most
      // commonly something under this repo's own `.claude/`, per that
      // issue's motivating case) shouldn't surface as a Row 4 chip.
      // `message.path` isn't normalized by the forwarder (Claude Code always
      // sends an absolute path; Codex's apply_patch-derived one can be
      // EITHER relative or absolute, depending on what the model already
      // knew about its cwd when it wrote the patch — confirmed live, issue
      // #846 — see forwarder-core.mjs) — isPathGitIgnoredCached resolves it
      // against `root` itself. `root` prefers the live cwd (a worktree the
      // shell has since `cd`'d into) over the static spawn cwd, same
      // precedence as everywhere else liveCwd overrides cwd.
      // `UnknownHookMessage`'s fallback shape (`kind: string`) means TS
      // can't discriminate this down to `FileChangeHookMessage` from
      // `message.kind` alone — same explicit-cast gap the `review_gate`
      // case below documents; safe for the same reason (hook-protocol.ts's
      // validateFileChange only ever produces a real FileChangeHookMessage
      // for this kind).
      const fileChange = message as FileChangeHookMessage;
      const root = ctx.liveCwd ?? ctx.cwd;
      const { path: filePath, action, agentId } = fileChange;
      ctx.fileChangeQueue = ctx.fileChangeQueue
        .then(async () => {
          // B8(3) — memoized (gitIgnoreDirCache, this session's whole
          // lifetime) instead of a fresh `git check-ignore` subprocess
          // spawn every single call — see isPathGitIgnoredCached's own
          // doc comment for exactly what is and isn't safe to cache.
          const ignored = await isPathGitIgnoredCached(root, filePath, ctx.gitIgnoreDirCache);
          if (ignored) return;
          // Phase 5 (Track A) — attribute to the subagent that made this
          // change, if the hook carried one. Skipped for an ignored path
          // so the registry's fileChanges count matches what actually
          // surfaces in the sidebar/timeline.
          if (agentId !== undefined) ctx.bumpSubagentActivity(agentId, "file_change");
          ctx.emitEvent("file_change", { path: filePath, action, agentId: agentId ?? null });
        })
        // isPathGitIgnoredCached itself never rejects, but a listener this
        // event fans out to (emitEvent's eventListeners) might throw
        // synchronously — without this, that would leave
        // `fileChangeQueue` permanently rejected, silently dropping every
        // later file_change for this session (each new `.then()` on an
        // already-rejected promise stays rejected too).
        .catch((err) => {
          console.error(`[pty-manager] session ${ctx.id} file_change filter failed:`, err);
        });
    },
  ],
  [
    "review_gate",
    (ctx, message) => {
      // HookMessage's `UnknownHookMessage` fallback has a `kind: string`
      // (not a literal) plus a `[key: string]: unknown` index signature,
      // so TS can't discriminate `message` down to just
      // ReviewGateHookMessage from `message.kind === "review_gate"`
      // alone — reading `.state`/`.prompt` off the still-widened union
      // resolves to `unknown`. Safe to assert narrow here: the protocol
      // layer's validateReviewGate (hook-protocol.ts) only ever produces
      // a real ReviewGateHookMessage for this kind, never
      // UnknownHookMessage.
      const gate = message as ReviewGateHookMessage;
      if (gate.state === "waiting") {
        // gateId always present for a real forwarder-originated waiting
        // gate (forwarder.mjs generates one per blocked hook process — see
        // its own comment) — falls back to a freshly generated id only for
        // a payload that somehow arrives with none at all (an older
        // forwarder build predating gate correlation, or a
        // malformed/hand-crafted message). A synthesized id here is never
        // independently resolvable by a client that doesn't know it, but
        // it still gets its own registerPendingGate entry rather than
        // colliding with anything else.
        const gateId =
          typeof gate.gateId === "string" && gate.gateId.length > 0 ? gate.gateId : randomUUID();
        ctx.registerPendingGate(gateId, gate.prompt);
        ctx.emitEvent("review_gate", { state: "waiting", prompt: gate.prompt, gateId });
        ctx.emitAttentionSignalWithExtras("reviewGate", { prompt: gate.prompt });
      } else {
        // An "approved"/"denied" state ARRIVING OVER THE HOOK CHANNEL
        // itself — as opposed to via ctx.resolveGate() below, which is
        // Mullion's own authoritative decision path reached from
        // hooks.ts's resolvePendingGate once POST
        // /api/sessions/:id/review-gate or the server-side timeout
        // delivers a real outcome — is an anomalous, defensive wire case:
        // no shipped forwarder ever sends this (see
        // Session.resolveGate's own doc comment: the forwarder that
        // receives a decision prints it to the agent's stdout and exits,
        // it never sends a follow-up review_gate line). Delegates to the
        // SAME resolveGate() rather than duplicating its bookkeeping
        // (badge-clearing, derived-scalar update) here. Resolves the
        // gateId if given, else the oldest still-pending gate — same
        // "no id means the oldest" fallback POST
        // /api/sessions/:id/review-gate itself uses (routes/sessions.ts's
        // reviewGateSchema).
        const gateId = gate.gateId ?? ctx.pendingGateIds()[0];
        if (gateId !== undefined) ctx.resolveGate(gateId, gate.state);
      }
    },
  ],
  [
    "promote_request",
    (ctx, message) => {
      // Same TS-narrowing reasoning as the review_gate case above: safe to
      // assert narrow since hook-protocol.ts's validatePromoteRequest only
      // ever produces a real PromoteRequestHookMessage for this kind.
      const promote = message as PromoteRequestHookMessage;
      ctx.promoteState = "pending";
      ctx.promoteAt = ctx.now;
      ctx.promoteSummary = promote.summary;
      ctx.promoteSuggestedBaseRef = promote.suggestedBaseRef ?? null;
      ctx.emitEvent("promote_request", {
        summary: promote.summary,
        suggestedBaseRef: promote.suggestedBaseRef ?? null,
      });
      ctx.emitAttentionSignalWithExtras("promoteRequest", { summary: promote.summary });
    },
  ],
  [
    "session_start",
    () => {
      // Answered directly by hooks.ts (it needs app.pty.consumeSeed, which
      // this Session-scoped method has no access to) — never reaches here.
      // See markHooksProven() below for how THIS kind still latches
      // `hooksProven`, despite bypassing this method entirely.
    },
  ],
  [
    "notification_resolved",
    (ctx) => {
      // Follow-up to #275 (gap #2) — opencode's permission.replied,
      // resolving a hookNotification-confirmed flag with no keystroke of
      // its own (an auto-approved permission) — see
      // NotificationResolvedHookMessage's doc comment in hook-protocol.ts.
      ctx.clearIfConfirmedKind("hookNotification");
    },
  ],
  [
    "permission_request",
    (ctx, message) => {
      const pr = message as PermissionRequestHookMessage;
      // Hermes review, PR #675 — Claude Code's PreToolUse ExitPlanMode hook
      // reliably fires BEFORE this one for the same dialog (48ms apart in
      // the incident this PR traces; PreToolUse is evaluated ahead of the
      // permission check in Claude Code's own hook order), so by the time
      // this arrives, `plan_ready` has normally already set planState
      // pending with the real plan text. Treat that as redundant rather
      // than a second, plan-less signal that would outrank "Plan ready"
      // with "Needs permission" — see mapClaudeCodePermissionRequest's own
      // doc comment in forwarder-core.mjs for why this dedup lives here
      // (where planState is visible) rather than in the stateless
      // forwarder. If plan_ready never arrives at all (the hook missing,
      // pre-#675 hooks.json, a future Claude Code change), planState stays
      // idle and this falls through to the normal handling below — a
      // fallback "Needs permission" beats no signal at all.
      if (pr.tool === "ExitPlanMode" && ctx.planState === "pending") {
        return;
      }
      // permissionState/permissionAt/pendingPermissionTool are set
      // immediately, not deferred — session status (session-status.ts's
      // awaiting_permission) is derived live off these, so the sidebar
      // stays truthful the moment the agent is actually blocked, even while
      // the NOTIFICATION for it is still settling below.
      ctx.permissionState = "pending";
      ctx.permissionAt = ctx.now;
      ctx.pendingPermissionTool = pr.tool;
      // The settle window below means ctx.emitEvent() won't run for
      // possibly 2s — normally the thing that dirties the state file (see
      // markStateDirty's own doc comment) — so mark it dirty explicitly
      // here, right alongside the fields above, or a kill()/restart inside
      // that window would persist a stale `permissionState: "idle"` despite
      // the session being live-blocked the whole time.
      ctx.markStateDirty();
      // Settle-window fix — 537 of 538 permission requests measured over 7
      // days of real session_events were auto-approved by the agent's own
      // trust config in a mean of 26ms, well before a human could ever see
      // them (opencode's external_directory glob prompts, mostly). Both the
      // permission_request row AND the attention ping are deferred together
      // (alsoEmit) so a phantom permission produces neither a bell ring nor
      // a timeline row — see attention-tracker.ts's
      // emitAttentionSignalDeferred for the full ordering/cancellation
      // contract. Cancelled by permission_resolved/tool_done below (via
      // ctx.clearIfConfirmedKind("permissionRequest"), which now also
      // cancels a merely-pending deferred entry, not just a confirmed one).
      ctx.emitAttentionSignalDeferred("permissionRequest", { tool: pr.tool, summary: pr.summary }, [
        { kind: "permission_request", payload: { tool: pr.tool, summary: pr.summary } },
      ]);
    },
  ],
  [
    "stop_failure",
    (ctx, message) => {
      const sf = message as StopFailureHookMessage;
      ctx.toolInFlight = null;
      ctx.turnOpen = false;
      ctx.errorState = "api_error";
      ctx.errorAt = ctx.now;
      // Rich statuses — the short, stable label (see errorType's doc
      // comment in hook-protocol.ts), falling back to the free-text detail
      // when the adapter couldn't classify the failure.
      //
      // Issue #2505 — and to the failing hook's own `error` TEXT when it
      // sent neither. Claude Code's StopFailure and agy's Stop carry the
      // provider's message in `error` and classify only the failures they
      // recognize (Claude Code's own `error_type`, agy's RESOURCE_EXHAUSTED
      // quota wording), so an unrecognized provider error used to arrive
      // with NO detail at all — and the "no commits" failure reason
      // (task-reconciler.ts's checkReviewingGate, which quotes this detail)
      // had nothing to show, so a provider error read as "the agent gave
      // up". The `rate_limit` label still wins over the text: it is the
      // exact string the grace window matches on
      // (task-rate-limit-grace.ts).
      ctx.errorDetail = sf.errorType ?? sf.errorDetails ?? (sf.error || null);
      ctx.errorTransient = sf.transient === true;
      // Issue #1364 self-review finding — for Claude Code, Stop and
      // StopFailure are two SEPARATE hook registrations (forwarder-core.mjs's
      // mapClaudeCodeEvent), so a real StopFailure never has an accompanying
      // "done" progress message for the same turn, and lastTurnEndedAt
      // (SessionInfo's own doc comment, pty-manager.ts) is never set while a
      // stop_failure is live — exactly what
      // isRateLimitGraceActive/task-rate-limit-grace.ts's whole design
      // depends on ("A `stop_failure` never sets `lastTurnEndedAt`", per
      // task-reconciler.ts's own comment on the outer reconcile gate). agy
      // breaks that by construction: mapAgyEvent's Stop case bundles ONE
      // `progress: done` (which latches lastTurnEndedAt, unconditionally,
      // whenever phase === "done") together with the `stop_failure` for the
      // very same error-terminated turn, and forwarder.mjs's
      // writeHandshakeAndMessages sends them as separate lines in that
      // array's order — so the "done" handler above always runs and sets
      // lastTurnEndedAt BEFORE this handler runs. Left uncorrected, once
      // `staleErrorSeconds` (default 30 min — shorter than agy's own
      // observed ~55-minute quota reset) TTLs `errorState` back to idle,
      // the session would already read as `finished` from the stale
      // lastTurnEndedAt latch, bypassing the grace window entirely and
      // silently reintroducing the exact "treated as a genuine completion
      // with zero real progress" failure mode issue #722 built this whole
      // mechanism to prevent — just for agy specifically. Clearing it here
      // is adapter-agnostic and a no-op for every OTHER adapter (Claude
      // Code/Codex/opencode never set it before their own StopFailure/
      // equivalent fires), so this restores the invariant unconditionally
      // rather than special-casing agy.
      ctx.lastTurnEndedAt = null;
      // Second self-review pass — clearing lastTurnEndedAt alone fixes
      // STATUS derivation but not the NOTIFICATION layer: the same
      // preceding `progress: done` that just latched it also unconditionally
      // called resolveDeferredTurnEnd() (attention-tracker.ts), which
      // schedules an "agentIdle" ping ~3s out (ATTENTION_SETTLE_MS) with no
      // re-check of anything at drain time — drainDeferred() fires purely
      // off `dueAt`. Left uncancelled, the session would still emit a
      // "turn finished" agentIdle ping on top of the "apiError" one this
      // handler emits below, even though `lastTurnEndedAt` now correctly
      // reads "not finished." Same cancellation the `progress` case's own
      // non-"done" branch already does when the agent resumes work
      // (`ctx.cancelDeferred("agentIdle")` above) — a stop_failure is
      // exactly as much a retraction of "the turn is over" as that is.
      // Safe to call whether or not anything is actually pending
      // (`cancelDeferred`'s own doc comment, attention-tracker.ts), so this
      // is a no-op for every adapter that never scheduled one in the first
      // place.
      ctx.cancelDeferred("agentIdle");
      // #4200 — the subagents died with the turn, and send no SubagentStop.
      ctx.interruptSubagents(ctx.now);
      // The NotificationEvent itself stays immediate — the user wants
      // failures in the timeline as history regardless of whether the agent
      // then recovers on its own. Only the ATTENTION ping is deferred (D1
      // below is about which kind, not whether it settles).
      ctx.emitEvent("stop_failure", {
        error: sf.error,
        errorDetails: sf.errorDetails ?? null,
        ...(sf.errorType ? { errorType: sf.errorType } : {}),
        ...(sf.resetAt ? { resetAt: sf.resetAt } : {}),
      });
      // Fix: sticky needs_input (D1) — `apiError`, not `hookNotification`:
      // this is turbulence the agent's own next turn resolves, not "blocked
      // pending a human decision" — see attention-detect.ts's
      // OUTPUT_IMMUNE_KINDS doc comment for why raising the generic immune
      // kind here used to leave `needs_input` stuck on a working session.
      // Settle-window fix — measured 140/140 real tool/API failures over 7
      // days cleared on the agent's own very next PTY output chunk (see
      // pty-manager.ts onData's cancelDeferred("apiError") call); this
      // defers the ping so a failure the agent recovers from in ~2s never
      // rings at all.
      ctx.emitAttentionSignalDeferred("apiError", {
        title: "API Error",
        body: sf.error,
      });
    },
  ],
  [
    "tool_failure",
    (ctx, message) => {
      const tf = message as ToolFailureHookMessage;
      ctx.toolInFlight = null;
      ctx.errorState = "tool_failure";
      ctx.errorAt = ctx.now;
      // Rich statuses — prefer the adapter's own summary; fall back to
      // just naming the failing tool.
      ctx.errorDetail = tf.summary ?? tf.tool;
      // Phase 5 (Track A) — attribute to the subagent that hit this
      // failure, if the hook carried one.
      if (tf.agentId !== undefined) ctx.bumpSubagentActivity(tf.agentId, "tool_failure");
      ctx.emitEvent("tool_failure", {
        tool: tf.tool,
        error: tf.error,
        summary: tf.summary ?? null,
        agentId: tf.agentId ?? null,
      });
      // Fix: sticky needs_input (D1) — see stop_failure's own comment above.
      // Settle-window fix — same reasoning and same measured 140/140
      // recovery-by-output rate as stop_failure's apiError above.
      ctx.emitAttentionSignalDeferred("toolFailure", {
        title: `Tool failed: ${tf.tool}`,
        body: tf.error,
      });
    },
  ],
  [
    "session_end",
    (ctx, message) => {
      const se = message as SessionEndHookMessage;
      ctx.toolInFlight = null;
      ctx.turnOpen = false;
      ctx.endedReason = se.reason;
      ctx.exitCode = se.exitCode ?? null;
      ctx.interruptSubagents(ctx.now);
      ctx.emitEvent("session_end", { reason: se.reason, exitCode: se.exitCode ?? null });
    },
  ],
  [
    "plan_ready",
    (ctx, message) => {
      const plan = message as PlanReadyHookMessage;
      // Hermes review, PR #675 — the symmetric case of permission_request's
      // own dedup above: PreToolUse/PermissionRequest normally arrive in
      // this order, but if they were ever reordered, the ExitPlanMode
      // fallback permission_request's own handler would already have set
      // permissionState pending (planState was still idle when it ran).
      // Supersede that fallback now that the real plan_ready has arrived —
      // it was never a genuine, unrelated permission request to begin with.
      if (ctx.permissionState === "pending" && ctx.pendingPermissionTool === "ExitPlanMode") {
        ctx.permissionState = "idle";
        ctx.permissionAt = null;
        ctx.pendingPermissionTool = null;
        ctx.clearIfConfirmedKind("permissionRequest");
      }
      ctx.planState = "pending";
      ctx.planAt = ctx.now;
      ctx.emitEvent("plan_ready", {
        plan: plan.plan,
        filePath: plan.filePath ?? null,
        summary: plan.summary ?? null,
      });
      ctx.emitAttentionSignalWithExtras("planReady", {
        summary: plan.summary ?? plan.plan.slice(0, 100),
      });
    },
  ],
  [
    "git_branch",
    (ctx, message) => {
      // Issue: sidebar worktree detection — an agent reports its current
      // branch (opencode's vcs.branch.updated, or a Bash tool intercept
      // detecting git worktree add from any agent). Same TS-narrowing
      // reasoning as the review_gate case above.
      const gitBranch = message as GitBranchHookMessage;
      ctx.liveBranch = gitBranch.branch;
      // When the hook also carries a worktree path, update _liveCwd so
      // the cwd-resolution pipeline (resolveSessionCwdTargets,
      // getGitStatus) can resolve the branch from the worktree's actual
      // git state on the next poll cycle.
      if (gitBranch.worktree && gitBranch.worktree !== ctx.liveCwd) {
        ctx.liveCwd = gitBranch.worktree;
      }
      ctx.emitEvent("status_change", { phase: "done" });
    },
  ],
  [
    "agent_session",
    (ctx, message) => {
      // Issue #271 follow-up — a plain live-field write, same posture as
      // liveCwd/liveBranch: no attention signal, no emitted event, since
      // this is backend-internal plumbing for a later promote's transfer
      // decision, never surfaced to the frontend directly.
      const agentSession = message as AgentSessionHookMessage;
      // Not an id that starts with `-`: it would reach a CLI's argv as an option.
      const { sessionId } = agentSession;
      if (!sessionId.startsWith("-") && sessionId !== ctx.agentSessionId) {
        ctx.agentSessionId = sessionId;
        // No event follows, and an idle session must not lose it (or keep the
        // one from before a `/clear`) across a restart.
        ctx.markStateDirty();
      }
    },
  ],
  [
    "cwd_changed",
    (ctx, message) => {
      // Issue: sidebar worktree detection — an agent reports a working
      // directory change via structured hooks instead of OSC 7 (Claude
      // Code's CwdChanged, agy's PreToolUse Cwd, Codex's common cwd).
      // Update _liveCwd so the cwd-resolution pipeline (resolveSessionCwdTargets,
      // readGitBranch, getGitStatus) picks up the new location. Emit a
      // status_change event so consumers don't need to wait for the next
      // polling cycle to see the updated directory.
      const cwdMsg = message as CwdChangedHookMessage;
      if (
        cwdMsg.transcriptPath !== undefined &&
        cwdMsg.transcriptPath !== ctx.agentTranscriptPath
      ) {
        ctx.agentTranscriptPath = cwdMsg.transcriptPath;
        // #3946 — no event need follow, and a restart must still find it.
        ctx.markStateDirty();
      }
      // Not an id that starts with `-`: it would reach a CLI's argv as an option.
      if (
        cwdMsg.sessionId !== undefined &&
        !cwdMsg.sessionId.startsWith("-") &&
        cwdMsg.sessionId !== ctx.agentSessionId
      ) {
        ctx.agentSessionId = cwdMsg.sessionId;
        // A /clear or /resume changes the id without changing the cwd, so no
        // event follows to flush it; a restore must not resume the old one.
        ctx.markStateDirty();
      }
      if (cwdMsg.cwd !== ctx.liveCwd) {
        ctx.liveCwd = cwdMsg.cwd;
        ctx.emitEvent("status_change", { phase: "done" });
      }
    },
  ],
  [
    "turn_start",
    (ctx, message) => {
      const turnStart = message as TurnStartHookMessage;
      // Issue: extend surfaced session statuses — a deterministic "a new
      // turn genuinely started" signal (Claude Code's UserPromptSubmit,
      // remapped — see forwarder-core.mjs). Releases every observational
      // "awaiting_*" latch and the `finished` latch, same set
      // progress:done already releases (permissionState/planState) plus
      // the ones only this event can authoritatively clear
      // (elicitationState, lastTurnEndedAt).
      //
      // Fix: sticky needs_input (D2/D4) — UNLIKE progress:done, this DOES
      // force-clear the attention machine's confirmedKind (ctx.clearAttention()
      // below). The prior comment here argued session-status.ts's precedence
      // order was what protected against a stale confirmedKind — that
      // premise is exactly what a live incident falsified: every one of the
      // per-state latches above can go idle (as they do here) while
      // confirmedKind stays orphaned (e.g. a specific immune kind stolen by
      // a co-fired generic hookNotification — see attention-detect.ts's
      // GENERIC_IMMUNE_KINDS), and `needs_input` outranks `working` in
      // deriveSessionStatus. UserPromptSubmit is as authoritative a "the
      // human just gave input" signal as a real keystroke, so clear it the
      // same way write() does.
      ctx.clearAttention();
      ctx.toolInFlight = null;
      ctx.permissionState = "idle";
      ctx.permissionAt = null;
      ctx.pendingPermissionTool = null;
      ctx.planState = "idle";
      ctx.planAt = null;
      ctx.elicitationState = "idle";
      ctx.elicitationServer = null;
      ctx.elicitationAt = null;
      ctx.questionState = "idle";
      ctx.questionHeader = null;
      ctx.questionAt = null;
      ctx.errorState = "idle";
      ctx.errorAt = null;
      ctx.errorDetail = null;
      ctx.lastTurnEndedAt = null;
      ctx.turnResumedAt = ctx.now;
      ctx.turnOpen = true;
      ctx.turnEndHandled = false;
      // Issue #3970 — the previous turn's final message is superseded.
      ctx.lastAssistantMessage = null;
      // Issue #1735 — the "the work is done" signal is released with the
      // "a turn ended" one: a new turn means the previous turn's end is no
      // longer the current answer.
      ctx.workFinishedAt = null;
      ctx.turnEndPingSent = false;
      // Issue #428 — a new turn invalidates the previous Stop's
      // backgroundTasks snapshot; Claude Code re-sends the full list on
      // the next Stop regardless, so there's nothing to preserve here.
      ctx.backgroundTasks = [];
      ctx.backgroundTasksAt = null;
      // Issue #1735 — who authored THIS turn, latched for the turn-end
      // check below. Carried only when the CLI sent one: an absent source
      // means "unknown", and an unknown source latches (today's behaviour).
      ctx.turnPromptSource = turnStart.promptSource ?? null;
      ctx.emitEvent("status_change", {
        phase: "generating",
        // Issue #1735 — the timeline shows which kind of turn this was.
        promptSource: ctx.turnPromptSource,
      });
    },
  ],
  [
    "compact",
    (ctx, message) => {
      const compact = message as CompactHookMessage;
      ctx.compactState = compact.state === "started" ? "compacting" : "idle";
      if (compact.state === "started") {
        ctx.compactAt = ctx.now;
      } else {
        ctx.compactAt = null;
      }
      ctx.emitEvent("status_change", {
        compacting: ctx.compactState === "compacting",
        trigger: compact.trigger ?? null,
      });
    },
  ],
  [
    "subagent",
    (ctx, message) => {
      const subagent = message as SubagentHookMessage;
      // Phase 5 (Track A) — the registry is purely additive: it's only
      // populated when the hook carried an agentId (OpenCode's own
      // "subagent" events never do), so subagentCount below stays the
      // authoritative running count regardless of registry coverage.
      let lateStop = false;
      if (subagent.agentId !== undefined) {
        if (subagent.state === "started") {
          ctx.recordSubagentStart(
            subagent.agentId,
            subagent.agentType ?? null,
            ctx.now,
            subagent.transcriptPath,
          );
        } else {
          lateStop = ctx.recordSubagentStop(
            subagent.agentId,
            subagent.summary ?? null,
            ctx.now,
            subagent.transcriptPath,
          );
        }
      }
      // Clamped at 0 defensively — a SubagentStop this session never saw a
      // matching SubagentStart for (e.g. one that started just before this
      // process restarted) must not drive the count negative.
      if (!lateStop) {
        ctx.subagentCount = Math.max(
          0,
          ctx.subagentCount + (subagent.state === "started" ? 1 : -1),
        );
      }
      if (subagent.state === "started" && ctx.subagentCount > 0) {
        ctx.subagentCountAt = ctx.now;
      } else if (subagent.state !== "started" && ctx.subagentCount === 0) {
        ctx.subagentCountAt = null;
      }
      const subagentExtras: Record<string, unknown> = {
        subagentCount: ctx.subagentCount,
        agentType: subagent.agentType ?? null,
        agentId: subagent.agentId ?? null,
        // Named distinctly from the stale-blocked-clear branch's own
        // `state: "subagentCount"` (which names the FIELD that was
        // cleared, not a transition) — this one is the subagent's own
        // started/finished transition, so eventDescriptions.ts can
        // render it without the two meanings colliding on one key.
        subagentState: subagent.state,
      };
      // Issue #428 — SubagentStop is the ONLY drain signal for a
      // background subagent's own outstanding work: the parent's turn has
      // already ended by the time this fires (that's the whole point of a
      // background Agent/Task call), so no further "progress" message
      // will ever report the list shrinking. Same present-only-update
      // guard as the "progress" case — and the same reason
      // resolveDeferredTurnEnd() is called ONLY inside this guard, not
      // unconditionally for every subagent message: a plain
      // "started"/"finished" event with no backgroundTasks field (the
      // ordinary case) changes nothing about outstanding work, so calling
      // it unconditionally would re-fire `agentIdle` for an
      // already-resolved turn end the moment any unrelated subagent
      // activity arrives afterward (Hermes review, PR #453).
      let carriesBackgroundTasks = false;
      if (subagent.backgroundTasks !== undefined) {
        carriesBackgroundTasks = true;
        subagentExtras.backgroundTasks = subagent.backgroundTasks;
        ctx.setBackgroundTasks(subagent.backgroundTasks);
      }
      ctx.emitEvent("status_change", subagentExtras);
      if (carriesBackgroundTasks) ctx.resolveDeferredTurnEnd();
    },
  ],
  [
    "elicitation",
    (ctx, message) => {
      const elicitation = message as ElicitationHookMessage;
      if (elicitation.state === "started") {
        ctx.elicitationState = "pending";
        ctx.elicitationAt = ctx.now;
        ctx.elicitationServer = elicitation.server ?? null;
        ctx.emitEvent("elicitation", { state: "started", server: elicitation.server ?? null });
        ctx.emitAttentionSignalWithExtras("elicitation", { server: elicitation.server ?? null });
      } else {
        ctx.elicitationState = "idle";
        ctx.elicitationServer = null;
        ctx.elicitationAt = null;
        ctx.emitEvent("elicitation", { state: "finished" });
        // Same "resolution over the hook channel itself is as
        // authoritative as a REST decision" reasoning as review_gate's own
        // non-waiting branch above.
        ctx.clearIfConfirmedKind("elicitation");
      }
    },
  ],
  [
    "question",
    (ctx, message) => {
      const q = message as QuestionHookMessage;
      if (q.state === "started") {
        ctx.questionState = "pending";
        ctx.questionHeader = q.header ?? null;
        ctx.questionAt = ctx.now;
        ctx.emitEvent("question", {
          state: "started",
          header: q.header ?? null,
          summary: q.summary ?? null,
        });
        ctx.emitAttentionSignalWithExtras("question", { header: q.header ?? null });
      } else {
        ctx.questionState = "idle";
        ctx.questionHeader = null;
        ctx.questionAt = null;
        ctx.emitEvent("question", { state: "finished" });
        ctx.clearIfConfirmedKind("question");
      }
    },
  ],
  [
    "todo",
    (ctx, message) => {
      const todo = message as TodoHookMessage;
      ctx.emitEvent("todo", {
        content: todo.content,
        status: todo.status,
        priority: todo.priority,
      });
      // Sidebar now-line — mirrors eventDescriptions.ts's sessionContextMap
      // tracking: pending/in_progress sets the live currentTodo field,
      // completed/cancelled clears it unconditionally (content-agnostic —
      // TodoWrite's own completion fallback, forwarder-core.mjs's
      // mapClaudeCodePostToolUse, can report a DIFFERENT item's content than
      // whatever this is currently tracking, so a content match would miss).
      if (todo.status === "pending" || todo.status === "in_progress") {
        ctx.currentTodo = { content: todo.content, status: todo.status };
      } else {
        ctx.currentTodo = null;
      }
    },
  ],
  [
    "session_diff",
    (ctx, message) => {
      const sd = message as SessionDiffHookMessage;
      ctx.emitEvent("session_diff", { files: sd.files });
    },
  ],
  [
    "permission_resolved",
    (ctx) => {
      // See PermissionResolvedHookMessage's doc comment (hook-protocol.ts)
      // — a possible EXTRA release path for a pending permission_request,
      // never asserted as the only one (Claude Code's PermissionDenied can
      // fire with no preceding PermissionRequest at all, per its own
      // docs). Safe to clear unconditionally either way: if nothing was
      // pending, this is a no-op.
      // A denied call never runs, and may report no other end.
      ctx.toolInFlight = null;
      ctx.permissionState = "idle";
      ctx.permissionAt = null;
      ctx.pendingPermissionTool = null;
      ctx.clearIfConfirmedKind("permissionRequest");
      // The clear above may emit no event, so flush the cleared latch here.
      ctx.markStateDirty();
    },
  ],
  [
    "plan_resolved",
    (ctx) => {
      ctx.planState = "idle";
      ctx.planAt = null;
      ctx.clearIfConfirmedKind("planReady");
    },
  ],
  [
    "tool_start",
    (ctx, message) => {
      const ts = message as ToolStartHookMessage;
      // One latch: a parallel call replaces it, and the first end clears it.
      ctx.toolInFlight = { tool: ts.tool, summary: ts.summary ?? null, startedAt: ctx.now };
      // No event: one per tool call would crowd the timeline.
      ctx.markStateDirty();
    },
  ],
  [
    "tool_done",
    (ctx, message) => {
      // Fix: status-clearing-semantics — a completed tool call is forward-
      // progress evidence: it means the agent is running again, which
      // clears a stale errorState (same "the agent recovered" reasoning
      // the "progress" case above already applies), and — matched by tool
      // NAME, since Claude Code has no dedicated "permission granted" hook
      // — can release a pending permission/plan that was waiting on THIS
      // tool specifically.
      //
      // Deliberately NOT a release for gateState/promoteState (Mullion's
      // own dialogs, resolved over REST — see resolveGate/resolvePromote)
      // or elicitationState (already correctly resolved by
      // ElicitationResult — see that case above); touching either here
      // would be premature, since the agent can genuinely still be
      // parked inside one of those while an unrelated tool_done arrives.
      const td = message as ToolDoneHookMessage;
      ctx.turnResumedAt = ctx.now;
      ctx.turnOpen = true;
      if (ctx.toolInFlight !== null) {
        ctx.toolInFlight = null;
        ctx.markStateDirty();
      }
      let changed = false;
      if (ctx.errorState !== "idle") {
        ctx.errorState = "idle";
        ctx.errorAt = null;
        ctx.errorDetail = null;
        changed = true;
      }
      // Tool-name matching, not a request id (the hook payloads don't
      // carry one). Accepted residual edge: two same-named tools in one
      // parallel batch (e.g. two concurrent Bash calls, one awaiting
      // permission, one completing) can release early. Narrowing further
      // would need a permission-request id Claude Code doesn't send.
      if (
        ctx.permissionState === "pending" &&
        (ctx.pendingPermissionTool === null || ctx.pendingPermissionTool === td.tool)
      ) {
        ctx.permissionState = "idle";
        ctx.permissionAt = null;
        ctx.pendingPermissionTool = null;
        ctx.clearIfConfirmedKind("permissionRequest");
        changed = true;
      }
      // ExitPlanMode resolving its own plan is the release path — see the
      // PostToolUse matcher's own comment in hook-adapters/claude-code.ts
      // for why this is unverified as an actual Claude Code behavior; the
      // progress:done release above still backstops planState regardless.
      if (td.tool === "ExitPlanMode" && ctx.planState === "pending") {
        ctx.planState = "idle";
        ctx.planAt = null;
        ctx.clearIfConfirmedKind("planReady");
        changed = true;
      }
      // Fix: AskUserQuestion mislabelled (D3) — the `question` counterpart
      // to the ExitPlanMode release just above. Live evidence this hook
      // actually fires for AskUserQuestion: PermissionRequest hook
      // 2026-08-14 session 331, tool_done immediately followed it. Without
      // this release, questionState (and its confirmedKind — `question` is
      // in OUTPUT_IMMUNE_KINDS) would stay latched until progress:done/
      // turn_start backstops it — a fresh D2-shaped orphan.
      if (td.tool === "AskUserQuestion" && ctx.questionState === "pending") {
        ctx.questionState = "idle";
        ctx.questionHeader = null;
        ctx.questionAt = null;
        ctx.clearIfConfirmedKind("question");
        changed = true;
      }
      if (changed) ctx.emitEvent("status_change", { reason: "tool_done", tool: td.tool });
    },
  ],
]);

export type { HookMessageKind };

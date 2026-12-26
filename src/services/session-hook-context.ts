// Builds the narrow `SessionHookContext` facade the HOOK_HANDLERS table
// (hook-handlers.ts) operates over — split out of pty-manager.ts's Session
// class (#2403). Deliberately imports nothing from pty-manager.ts: the slice
// of a Session it reads is declared below as `HookContextSource`, which
// Session satisfies structurally, so no import cycle (not even a type-only
// one) is introduced.

import type { AttentionTracker } from "./attention-tracker.js";
import type { GateRegistry } from "./gate-registry.js";
import type { SessionHookContext } from "./hook-handlers.js";
import { defineErrorHookAccessors, type SessionErrorState } from "./session-error-state.js";

type Ctx = SessionHookContext;

/** The slice of a Session the facade proxies onto. These are Session's own
 * hook-driven state fields: they are non-private on Session ONLY so this
 * module can proxy them; nothing else should read or write them directly. */
export interface HookContextSource {
  readonly id: string;
  readonly cwd: string;
  _liveCwd: string | null;
  _liveBranch: string | null;
  _agentSessionId: string | null;
  _agentTranscriptPath: string | null;
  fileChangeQueue: Promise<void>;
  readonly gitIgnoreDirCache: Ctx["gitIgnoreDirCache"];
  readonly gates: GateRegistry;
  readonly attention: AttentionTracker;
  readonly error: SessionErrorState;
  /** The clock of the emitHookEvent() call being dispatched. */
  readonly hookNow: number;
  promoteState: Ctx["promoteState"];
  promoteSummary: Ctx["promoteSummary"];
  promoteSuggestedBaseRef: Ctx["promoteSuggestedBaseRef"];
  promoteAt: Ctx["promoteAt"];
  permissionState: Ctx["permissionState"];
  permissionAt: Ctx["permissionAt"];
  pendingPermissionTool: Ctx["pendingPermissionTool"];
  planState: Ctx["planState"];
  planAt: Ctx["planAt"];
  questionState: Ctx["questionState"];
  questionHeader: Ctx["questionHeader"];
  questionAt: Ctx["questionAt"];
  elicitationState: Ctx["elicitationState"];
  elicitationServer: Ctx["elicitationServer"];
  elicitationAt: Ctx["elicitationAt"];
  lastAssistantMessage: Ctx["lastAssistantMessage"];
  currentTodo: Ctx["currentTodo"];
  toolInFlight: Ctx["toolInFlight"];
  compactState: Ctx["compactState"];
  compactAt: Ctx["compactAt"];
  subagentCount: Ctx["subagentCount"];
  subagentCountAt: Ctx["subagentCountAt"];
  endedReason: Ctx["endedReason"];
  exitCode: Ctx["exitCode"];
  registerPendingGate(gateId: string, prompt: string, now: number): void;
  resolveGate(gateId: string, decision: "approved" | "denied" | "lapsed", reason?: string): void;
  pendingGateIds(): string[];
}

/** The Session capabilities that stay private on Session (its event emitter,
 * its state-file scheduler, its subagent registry) — handed in as bound
 * callbacks, the same way Session.storedStateHost() hands them to
 * session-state-persistence.ts, rather than widened. */
export interface HookContextOps {
  emitEvent: Ctx["emitEvent"];
  markStateDirty: Ctx["markStateDirty"];
  bumpSubagentActivity: Ctx["bumpSubagentActivity"];
  recordSubagentStart: Ctx["recordSubagentStart"];
  recordSubagentStop: Ctx["recordSubagentStop"];
  interruptSubagents: Ctx["interruptSubagents"];
}

/**
 * PR 33a (Wave 6) — builds the narrow `SessionHookContext` facade the
 * HOOK_HANDLERS table (hook-handlers.ts) operates over, once per Session
 * (Session.emitHookEvent builds it lazily). A plain Session can't be passed
 * directly: TypeScript refuses to assign a class instance to a
 * structurally-matching external interface when the class has private
 * members the interface doesn't know about (confirmed empirically —
 * `Session` is "not assignable" to `SessionHookContext` with `this` passed
 * raw). Each accessor here is a thin proxy onto the real Session field or
 * method — this is the ONE place that boundary is crossed, so every handler
 * in hook-handlers.ts stays provably scoped to just what's declared on
 * SessionHookContext, not Session's full surface.
 */
export function buildHookContext(
  session: HookContextSource,
  ops: HookContextOps,
): SessionHookContext {
  // The error* fields are defined onto this object (they live
  // on session.error). A spread would copy values and drop the setters. The
  // base is built first so its type is not contextually forced to
  // SessionHookContext before those accessors exist.
  const base: Omit<
    SessionHookContext,
    "errorState" | "errorAt" | "errorDetail" | "errorTransient"
  > = {
    get id() {
      return session.id;
    },
    get cwd() {
      return session.cwd;
    },
    get liveCwd() {
      return session._liveCwd;
    },
    set liveCwd(v: string | null) {
      session._liveCwd = v;
    },
    get liveBranch() {
      return session._liveBranch;
    },
    set liveBranch(v: string | null) {
      session._liveBranch = v;
    },
    get agentSessionId() {
      return session._agentSessionId;
    },
    set agentSessionId(v: string | null) {
      session._agentSessionId = v;
    },
    get agentTranscriptPath() {
      return session._agentTranscriptPath;
    },
    set agentTranscriptPath(v: string | null) {
      session._agentTranscriptPath = v;
    },
    get fileChangeQueue() {
      return session.fileChangeQueue;
    },
    set fileChangeQueue(v: Promise<void>) {
      session.fileChangeQueue = v;
    },
    get gitIgnoreDirCache() {
      return session.gitIgnoreDirCache;
    },
    get gateState() {
      return session.gates.state;
    },
    set gateState(v) {
      session.gates.state = v;
    },
    get gatePrompt() {
      return session.gates.prompt;
    },
    set gatePrompt(v) {
      session.gates.prompt = v;
    },
    get gateAt() {
      return session.gates.at;
    },
    set gateAt(v) {
      session.gates.at = v;
    },
    get promoteState() {
      return session.promoteState;
    },
    set promoteState(v) {
      session.promoteState = v;
    },
    get promoteSummary() {
      return session.promoteSummary;
    },
    set promoteSummary(v) {
      session.promoteSummary = v;
    },
    get promoteSuggestedBaseRef() {
      return session.promoteSuggestedBaseRef;
    },
    set promoteSuggestedBaseRef(v) {
      session.promoteSuggestedBaseRef = v;
    },
    get promoteAt() {
      return session.promoteAt;
    },
    set promoteAt(v) {
      session.promoteAt = v;
    },
    get permissionState() {
      return session.permissionState;
    },
    set permissionState(v) {
      session.permissionState = v;
    },
    get now() {
      return session.hookNow;
    },
    get permissionAt() {
      return session.permissionAt;
    },
    set permissionAt(v) {
      session.permissionAt = v;
    },
    get pendingPermissionTool() {
      return session.pendingPermissionTool;
    },
    set pendingPermissionTool(v) {
      session.pendingPermissionTool = v;
    },
    get planState() {
      return session.planState;
    },
    set planState(v) {
      session.planState = v;
    },
    get planAt() {
      return session.planAt;
    },
    set planAt(v) {
      session.planAt = v;
    },
    get questionState() {
      return session.questionState;
    },
    set questionState(v) {
      session.questionState = v;
    },
    get questionHeader() {
      return session.questionHeader;
    },
    set questionHeader(v) {
      session.questionHeader = v;
    },
    get questionAt() {
      return session.questionAt;
    },
    set questionAt(v) {
      session.questionAt = v;
    },
    get elicitationState() {
      return session.elicitationState;
    },
    set elicitationState(v) {
      session.elicitationState = v;
    },
    get elicitationServer() {
      return session.elicitationServer;
    },
    set elicitationServer(v) {
      session.elicitationServer = v;
    },
    get elicitationAt() {
      return session.elicitationAt;
    },
    set elicitationAt(v) {
      session.elicitationAt = v;
    },
    get lastAssistantMessage() {
      return session.lastAssistantMessage;
    },
    set lastAssistantMessage(v) {
      session.lastAssistantMessage = v;
    },
    get currentTodo() {
      return session.currentTodo;
    },
    set currentTodo(v) {
      session.currentTodo = v;
    },
    get turnResumedAt() {
      return session.attention.turnResumedAt;
    },
    set turnResumedAt(v) {
      session.attention.turnResumedAt = v;
    },
    get turnOpen() {
      return session.attention.turnOpen;
    },
    set turnOpen(v) {
      session.attention.turnOpen = v;
    },
    get lastTurnEndedAt() {
      return session.attention.lastTurnEndedAt;
    },
    set lastTurnEndedAt(v) {
      session.attention.lastTurnEndedAt = v;
    },
    // Issue #1735 — who authored the current turn. See
    // AttentionTracker.turnPromptSource's own doc comment.
    get turnPromptSource() {
      return session.attention.turnPromptSource;
    },
    set turnPromptSource(v) {
      session.attention.turnPromptSource = v;
    },
    // Issue #1735 — the last turn end that meant "the agent's work is
    // done". See AttentionTracker.workFinishedAt's own doc comment.
    get workFinishedAt() {
      return session.attention.workFinishedAt;
    },
    set workFinishedAt(v) {
      session.attention.workFinishedAt = v;
    },
    get turnEndHandled() {
      return session.attention.turnEndHandled;
    },
    set turnEndHandled(v) {
      session.attention.turnEndHandled = v;
    },
    get turnEndPingSent() {
      return session.attention.turnEndPingSent;
    },
    set turnEndPingSent(v) {
      session.attention.turnEndPingSent = v;
    },
    get backgroundTasks() {
      return session.attention.backgroundTasks;
    },
    set backgroundTasks(v) {
      session.attention.backgroundTasks = v;
    },
    get backgroundTasksAt() {
      return session.attention.backgroundTasksAt;
    },
    set backgroundTasksAt(v) {
      session.attention.backgroundTasksAt = v;
    },
    get toolInFlight() {
      return session.toolInFlight;
    },
    set toolInFlight(v) {
      session.toolInFlight = v;
    },
    get compactState() {
      return session.compactState;
    },
    set compactState(v) {
      session.compactState = v;
    },
    get compactAt() {
      return session.compactAt;
    },
    set compactAt(v) {
      session.compactAt = v;
    },
    get subagentCount() {
      return session.subagentCount;
    },
    set subagentCount(v) {
      session.subagentCount = v;
    },
    get subagentCountAt() {
      return session.subagentCountAt;
    },
    set subagentCountAt(v) {
      session.subagentCountAt = v;
    },
    get endedReason() {
      return session.endedReason;
    },
    set endedReason(v) {
      session.endedReason = v;
    },
    get exitCode() {
      return session.exitCode;
    },
    set exitCode(v) {
      session.exitCode = v;
    },
    emitEvent: (kind, payload) => ops.emitEvent(kind, payload),
    emitAttentionSignalWithExtras: (kind, extras) =>
      session.attention.emitAttentionSignalWithExtras(kind, extras, session.hookNow),
    emitAttentionSignalDeferred: (kind, extras, alsoEmit) =>
      session.attention.emitAttentionSignalDeferred(kind, extras, alsoEmit, session.hookNow),
    cancelDeferred: (kind) => session.attention.cancelDeferred(kind),
    markStateDirty: () => ops.markStateDirty(),
    clearIfConfirmedKind: (kind) => session.attention.clearIfConfirmedKind(kind, session.hookNow),
    clearAttention: () => session.attention.clearAttention(session.hookNow),
    resolveDeferredTurnEnd: () => session.attention.resolveDeferredTurnEnd(session.hookNow),
    setBackgroundTasks: (tasks) => session.attention.setBackgroundTasks(tasks, session.hookNow),
    bumpSubagentActivity: (agentId, kind) => ops.bumpSubagentActivity(agentId, kind),
    recordSubagentStart: (agentId, agentType, now, transcriptPath) =>
      ops.recordSubagentStart(agentId, agentType, now, transcriptPath),
    recordSubagentStop: (agentId, summary, now, transcriptPath) =>
      ops.recordSubagentStop(agentId, summary, now, transcriptPath),
    interruptSubagents: (now) => ops.interruptSubagents(now),
    registerPendingGate: (gid, prompt) => session.registerPendingGate(gid, prompt, session.hookNow),
    resolveGate: (gateId, decision, reason) => session.resolveGate(gateId, decision, reason),
    pendingGateIds: () => session.pendingGateIds(),
  };
  return defineErrorHookAccessors(base, session.error);
}

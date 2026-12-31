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

/** Fields a Session holds under the name the handlers use. */
const SESSION_KEYS = [
  "fileChangeQueue",
  "promoteState",
  "promoteSummary",
  "promoteSuggestedBaseRef",
  "promoteAt",
  "permissionState",
  "permissionAt",
  "pendingPermissionTool",
  "planState",
  "planAt",
  "questionState",
  "questionHeader",
  "questionAt",
  "elicitationState",
  "elicitationServer",
  "elicitationAt",
  "lastAssistantMessage",
  "currentTodo",
  "toolInFlight",
  "compactState",
  "compactAt",
  "subagentCount",
  "subagentCountAt",
  "endedReason",
  "exitCode",
] as const satisfies readonly (keyof Ctx)[];

/** Fields that live on `session.attention`, under the same name. */
const ATTENTION_KEYS = [
  "turnResumedAt",
  "turnOpen",
  "lastTurnEndedAt",
  "turnPromptSource",
  "workFinishedAt",
  "turnEndHandled",
  "turnEndPingSent",
  "backgroundTasks",
  "backgroundTasksAt",
] as const satisfies readonly (keyof Ctx & keyof AttentionTracker)[];

type ForwardedKey = (typeof SESSION_KEYS)[number] | (typeof ATTENTION_KEYS)[number];

/** The slice of a Session the facade proxies onto. These are Session's own
 * hook-driven state fields: they are non-private on Session ONLY so this
 * module can proxy them; nothing else should read or write them directly. */
export interface HookContextSource extends Pick<
  Ctx,
  (typeof SESSION_KEYS)[number] | "id" | "cwd" | "gitIgnoreDirCache"
> {
  _liveCwd: string | null;
  _liveBranch: string | null;
  _agentSessionId: string | null;
  _agentTranscriptPath: string | null;
  readonly gates: GateRegistry;
  readonly attention: AttentionTracker;
  readonly error: SessionErrorState;
  /** The clock of the emitHookEvent() call being dispatched. */
  readonly hookNow: number;
  registerPendingGate(gateId: string, prompt: string, now: number): void;
  resolveGate(gateId: string, decision: "approved" | "denied" | "lapsed", reason?: string): void;
  pendingGateIds(): string[];
}

/** The Session capabilities that stay private on Session (its event emitter,
 * its state-file scheduler, its subagent registry) — handed in as bound
 * callbacks, the same way Session.storedStateHost() hands them to
 * session-state-persistence.ts, rather than widened. */
export type HookContextOps = Pick<
  Ctx,
  | "emitEvent"
  | "markStateDirty"
  | "bumpSubagentActivity"
  | "recordSubagentStart"
  | "recordSubagentStop"
  | "interruptSubagents"
>;

/** Defines a live get/set pair on `target` for each of `source`'s `keys`. */
function forward<T extends object, S extends object, K extends keyof S>(
  target: T,
  source: S,
  keys: readonly K[],
): T & Pick<S, K> {
  for (const key of keys) {
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get: () => source[key],
      set: (value: S[K]) => {
        source[key] = value;
      },
    });
  }
  return target as T & Pick<S, K>;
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
  // The forwarded and error* fields are defined onto this object: a spread
  // would copy values and drop the setters. The Omit keeps this complete — a
  // context member that is in no key list and not written out here is a type error.
  const base: Omit<
    SessionHookContext,
    ForwardedKey | "errorState" | "errorAt" | "errorDetail" | "errorTransient"
  > = {
    ...ops,
    // Readonly on the Session, so plain values: a write here cannot reach it.
    id: session.id,
    cwd: session.cwd,
    gitIgnoreDirCache: session.gitIgnoreDirCache,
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
    get now() {
      return session.hookNow;
    },
    emitAttentionSignalWithExtras: (kind, extras) =>
      session.attention.emitAttentionSignalWithExtras(kind, extras, session.hookNow),
    emitAttentionSignalDeferred: (kind, extras, alsoEmit) =>
      session.attention.emitAttentionSignalDeferred(kind, extras, alsoEmit, session.hookNow),
    cancelDeferred: (kind) => session.attention.cancelDeferred(kind),
    clearIfConfirmedKind: (kind) => session.attention.clearIfConfirmedKind(kind, session.hookNow),
    clearAttention: () => session.attention.clearAttention(session.hookNow),
    resolveDeferredTurnEnd: () => session.attention.resolveDeferredTurnEnd(session.hookNow),
    setBackgroundTasks: (tasks) => session.attention.setBackgroundTasks(tasks, session.hookNow),
    registerPendingGate: (gid, prompt) => session.registerPendingGate(gid, prompt, session.hookNow),
    resolveGate: (gateId, decision, reason) => session.resolveGate(gateId, decision, reason),
    pendingGateIds: () => session.pendingGateIds(),
  };
  const withSession = forward(base, session, SESSION_KEYS);
  const withAttention = forward(withSession, session.attention, ATTENTION_KEYS);
  return defineErrorHookAccessors(withAttention, session.error);
}

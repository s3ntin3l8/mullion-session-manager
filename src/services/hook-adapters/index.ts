import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type {
  AgentVersionProbe,
  HookAdapterContext,
  HookAgentAdapter,
  PromptFraming,
} from "./types.js";
import type { HookMessageKind } from "../hook-protocol.js";
import { claudeCodeAdapter } from "./claude-code.js";
import { openCodeAdapter } from "./opencode.js";
import { codexAdapter } from "./codex.js";
import { agyAdapter } from "./agy.js";
import { mcodeAdapter } from "./mcode.js";
import { grokAdapter } from "./grok.js";
import { delegationApplies, type DelegationContext } from "./delegation.js";

export type {
  AgentVersionProbe,
  HookAdapterContext,
  HookAgentAdapter,
  HookLaunchPlan,
} from "./types.js";
export { resolveForwarderPath, resolveOpenCodePluginPath } from "./shared.js";

// Registered in dependency-sequence order per the plan (Claude Code in PR4;
// OpenCode in PR5; Codex in PR6; agy here in PR7 — all reusing this same
// framework, Claude Code/Codex/agy also sharing the forwarder). Order only
// matters in that the first match wins — each adapter's `matches()` is
// conservative enough that two adapters matching the same command is not
// expected to happen in practice.
//
// Issue: mcode support — mcode (MiniMax Code) is added last. Its `matches()`
// is anchored to the program token `mcode` and it never matches any of the
// other four agents' binaries, so ordering is irrelevant for it in practice.
const ADAPTERS: HookAgentAdapter[] = [
  claudeCodeAdapter,
  openCodeAdapter,
  codexAdapter,
  agyAdapter,
  mcodeAdapter,
  grokAdapter,
];

export interface AppliedHooks {
  /** The command to actually spawn — unchanged unless an adapter's
   * `commandTransform` ran. */
  command: string;
  /** Env vars to merge into the session's env (in addition to
   * MULLION_HOOK_SOCKET/MULLION_HOOK_TOKEN, which the caller sets itself). */
  envAdditions: Record<string, string>;
  /** Whether an adapter actually matched AND its launch plan applied
   * successfully — false for both "no adapter matched this command" and the
   * catch-and-fall-back-to-unhooked-launch path below. Session (pty-manager.ts)
   * uses this to know whether it can trust this agent's own hook-sourced
   * "done"/"needs attention" signals (Stop/session.idle/Notification) rather
   * than falling back to the byte-driven silence heuristic, which can't tell
   * a real "went quiet after work" apart from a hook agent's own startup
   * splash render. */
  matched: boolean;
  /** The matched hook adapter's static `emits` capability list. Empty
   * for shells/unmatched/catch-fallback commands. Computed once at
   * launch from the same adapter.matches() call that decides
   * whether to wire hooks. */
  emits: readonly HookMessageKind[];
}

/**
 * Returns the static emits list for the first adapter matching `command`,
 * or [] if no adapter matches. Pure lookup (no I/O, no side effects), so
 * it's safe to call from Session's constructor for the reattach path where
 * bootstrapMaster() is skipped.
 */
export function getAdapterEmits(command: string): readonly HookMessageKind[] {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  return adapter?.emits ?? [];
}

/**
 * The version probe for the first adapter matching `command`, or null when no
 * adapter registers one (or none matches — gemini/pi have no adapter at all).
 * Issue #3812: agent-detect asks this rather than hard-coding each CLI's
 * version output. Pure lookup, no I/O.
 */
export function getAdapterVersionProbe(command: string): AgentVersionProbe | null {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  return adapter?.versionProbe ?? null;
}

/**
 * Returns the argv suffix that starts the first adapter matching `command`
 * with `prompt` as its initial turn, or `null` when no adapter matches, or
 * the matched adapter has no `initialPromptArgs` (currently only agents with
 * no adapter at all — `gemini`/`pi` — lack this; every registered
 * adapter, including opencode, has one). Same pure lookup shape as
 * getAdapterEmits above — no I/O, safe to call from a hot path. Task
 * Master's worker/review-agent spawns (task-claim.ts, task-reconciler.ts)
 * and routes/sessions.ts's promote handler call this instead of stashing
 * the prompt for a SessionStart hook to pick up, since `additionalContext`
 * injects context without ever submitting a turn — see those files' own
 * doc comments.
 */
export function getAdapterInitialPromptArgs(command: string, prompt: string): string | null {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  return adapter?.initialPromptArgs?.(prompt) ?? null;
}

/**
 * Whether the adapter matching `command` can receive an initial prompt via
 * argv at all — a capability check, not a call, so it doesn't need a real
 * prompt string on hand (task-agent-resolve.ts's commandSupportsSeed uses
 * this to decide, ahead of ever building a prompt, whether an autonomous
 * claim can proceed). Same pure lookup shape as getAdapterEmits/
 * getAdapterInitialPromptArgs above.
 */
export function adapterHasInitialPromptArgs(command: string): boolean {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  return adapter?.initialPromptArgs !== undefined;
}

/**
 * sessions.prompt — how to type `text` into the already-running agent that
 * `command` resolves to, or `null` when the matched adapter (or no adapter,
 * e.g. a plain shell or `gemini`) has no opt-in `submitPrompt`. Pure lookup,
 * same shape as getAdapterInitialPromptArgs above — and the sanctioned way
 * for callers to branch on the agent family without parsing `command`.
 */
export function getAdapterPromptFraming(
  command: string,
  text: string,
  ctx: { bracketedPaste: boolean },
): PromptFraming | null {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  return adapter?.submitPrompt?.(text, ctx) ?? null;
}

/**
 * The raw bytes that cancel the current turn of the agent `command` resolves
 * to (sessions.interrupt), or `null` when its adapter declares none (or no
 * adapter matches). Same pure lookup shape as getAdapterPromptFraming.
 */
export function getAdapterInterruptSequence(command: string): string | null {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  return adapter?.interruptSequence ?? null;
}

/**
 * Issue #2268 — the transcript file format of the agent that `command` resolves
 * to, or `null` when its adapter reports none (or no adapter matches). Pure
 * lookup, the sanctioned way for session-transcript.ts to branch on the agent
 * family without parsing `command`.
 */
export function getAdapterTranscriptFormat(command: string): "claude-code" | "codex" | null {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  return adapter?.transcriptFormat ?? null;
}

/**
 * Issue #271 follow-up — returns the argv suffix that resumes the first
 * adapter matching `command` at an existing agent-native session id, or
 * `null` when no adapter matches, or the matched adapter has neither
 * `resumeSessionArgs` nor `restoreSessionArgs` for this command. Same pure
 * lookup shape as getAdapterInitialPromptArgs above.
 */
export function getAdapterResumeSessionArgs(
  command: string,
  agentSessionId: string,
): string | null {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  return (
    adapter?.resumeSessionArgs?.(agentSessionId) ??
    adapter?.restoreSessionArgs?.(agentSessionId, command) ??
    null
  );
}

/**
 * Whether a session on `command` can reopen its own agent conversation after a
 * host reboot — the capability the restore flow reports to the UI ("resumes" vs
 * "relaunches fresh"). Deliberately NOT `adapterHasResumeSessionArgs`, which is
 * the promote handler's history-transfer gate. The answer depends on the whole
 * command: an adapter may decline one it cannot safely append to (Codex).
 */
export function adapterCanRestoreConversation(command: string): boolean {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  if (adapter?.resumeSessionArgs !== undefined) return true;
  // The id only fills in the suffix; whether there is one depends on `command`.
  return (adapter?.restoreSessionArgs?.("id", command) ?? null) !== null;
}

/**
 * The CLI-specific paragraph telling a Task Master worker how to delegate
 * part of its task to the install's configured Delegate model, or `null`
 * when no adapter matches (a plain shell), the matched adapter has no
 * `delegationHint`, no delegate model is configured, or the delegate would
 * not be cheaper than the model the worker already runs (see
 * delegation.ts's delegationApplies — an `opusplan` worker is effectively
 * Sonnet, so delegating to Sonnet saves nothing).
 *
 * Same pure lookup shape as getAdapterPromptFraming above, and the
 * SANCTIONED way for callers to branch on the agent family without parsing
 * `command` themselves — the repo's "sessions.command is an opaque blob"
 * invariant (see AGENTS.md) lists this file's helpers as the only place
 * that inspection is allowed outside the adapters themselves.
 *
 * Why a per-CLI paragraph rather than one generic one: the CLIs expose
 * delegation differently, and a sentence that named the wrong tool (or the
 * wrong way of choosing the child's model) would be actively misleading.
 * Claude Code's Task tool takes a `subagent_type` and an optional per-call
 * `model` that overrides the subagent definition's own `model:` frontmatter;
 * Codex's `spawn_agent` takes a per-child model and reasoning effort;
 * opencode's subagent tool takes an `agent` (the subagent type) and, on
 * 2.x, an optional per-call `model` ("providerID/modelID" or
 * "providerID/modelID#variant"); agy's `invoke_subagent` takes a spec with
 * a model and a modelTier.
 */
export function getAdapterDelegationHint(command: string, ctx: DelegationContext): string | null {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  if (!adapter?.delegationHint) return null;
  if (!delegationApplies(ctx, adapter.modelTier)) return null;
  return adapter.delegationHint(ctx.delegateModel as string);
}

/**
 * Whether the adapter matching `command` can resume an existing agent-native
 * session by id at all — a capability check, not a call. Used by
 * opencode-session-transfer.ts to decide, ahead of running any subprocess,
 * whether attempting a full-history transfer for this command is even worth
 * trying. Same pure lookup shape as adapterHasInitialPromptArgs above.
 */
export function adapterHasResumeSessionArgs(command: string): boolean {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  return adapter?.resumeSessionArgs !== undefined;
}

/**
 * Issue #957 follow-up — whether `command` would resolve to the opencode
 * adapter specifically. Distinct from a generic "some adapter matches"
 * check (which would be true for Claude Code/Codex/agy too), because
 * opencode-specific config (the `OPENCODE_CONFIG_CONTENT.model` and
 * `OPENCODE_CONFIG_CONTENT.small_model` keys, issue #957 + #958) is only
 * meaningful when the spawned agent is opencode — handing Claude Code a
 * `model` field renders a misleading model badge for an agent that won't
 * actually use it. Used by the manual-spawn route and by Task Master
 * worker/review spawns to gate the opencode default-model resolution.
 * Pure lookup, no I/O.
 */
export function commandIsOpencode(command: string): boolean {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  return adapter === openCodeAdapter;
}

/**
 * Issue: mcode support — whether `command` would resolve to the mcode adapter
 * specifically. Distinct from a generic "some adapter matches" check (which
 * would be true for Claude Code/Codex/agy too), because mcode's
 * skip-permissions bypass is delivered a way no other agent's is: mcode has
 * no `--permission` CLI flag, so Mullion's own hook server auto-approves the
 * agent's `PermissionRequest` instead (see src/plugins/hooks.ts). That
 * auto-approve must apply to mcode sessions ONLY — an unrelated agent's gate
 * must still wait for a human, even in a session that was spawned with
 * skip-permissions. Pure lookup, no I/O. Same shape as commandIsOpencode
 * above.
 */
export function commandIsMcode(command: string): boolean {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  return adapter === mcodeAdapter;
}

export type ModelInjectingCli = "claude-code" | "codex" | "agy" | "mcode" | "grok";

/**
 * Which non-opencode CLI (if any) `command` resolves to, for the CLIs whose
 * adapters inject `--model`. `null` for opencode (see commandIsOpencode),
 * shells, and unmatched commands. Pure lookup, no I/O.
 */
export function commandModelCli(command: string): ModelInjectingCli | null {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  if (adapter === claudeCodeAdapter) return "claude-code";
  if (adapter === codexAdapter) return "codex";
  if (adapter === agyAdapter) return "agy";
  // Issue: mcode support — mcode takes `-m <provider/model>` too.
  if (adapter === mcodeAdapter) return "mcode";
  if (adapter === grokAdapter) return "grok";
  return null;
}

/**
 * The short alias (`-m`) a model-injecting CLI accepts for `--model`, or
 * `undefined` for one with only the long flag. Codex, mcode and grok take `-m`; this
 * is the single place that says so for code that reads a command's own model
 * flag (the same `shortFlag` their adapters hand to `buildModelFlag`).
 */
export function commandModelShortFlag(command: string): string | undefined {
  const cli = commandModelCli(command);
  return cli === "codex" || cli === "mcode" || cli === "grok" ? "-m" : undefined;
}

/**
 * The CLI binary (a `KNOWN_AGENTS` entry — `claude`, not `claude-code`) that
 * `command` launches, so placement can ask whether a host has it installed.
 * `null` for a shell, a KNOWN_AGENTS binary with no adapter (gemini, pi) and
 * anything unmatched: no CLI to require. Pure lookup, no I/O.
 */
export function commandAgentBin(command: string): string | null {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  if (adapter === claudeCodeAdapter) return "claude";
  if (adapter === openCodeAdapter) return "opencode";
  if (adapter === codexAdapter) return "codex";
  if (adapter === agyAdapter) return "agy";
  if (adapter === mcodeAdapter) return "mcode";
  if (adapter === grokAdapter) return "grok";
  return null;
}

/**
 * Finds the first adapter matching `command`, runs its launch plan's I/O
 * side effects (settings-file writes, managed installs), and returns the
 * possibly-transformed command plus any env additions. Deliberately
 * defensive: any adapter failure (a write error, a throwing managedInstall)
 * is logged and swallowed rather than propagated — a broken hook-config
 * write must never prevent a session from spawning at all, since hooks are
 * a pure enhancement and every agent works exactly as before without them.
 */
export function applyHookAdapters(
  command: string,
  ctx: HookAdapterContext,
  log: { error: (obj: unknown, msg: string) => void } = console,
): AppliedHooks {
  const adapter = ADAPTERS.find((candidate) => candidate.matches(command));
  if (!adapter) {
    return { command, envAdditions: {}, matched: false, emits: [] };
  }

  try {
    const plan = adapter.prepareLaunch(ctx);
    for (const file of plan.settingsFiles ?? []) {
      // recursive: true — OpenCode's adapter (issue #175) writes into a
      // nested <sessionId>.opencode-config/plugin/ scratch directory that
      // doesn't exist yet; Claude Code's flat <sessionId>.hooks.json under
      // an already-existing sessionsDir made this a no-op before now.
      mkdirSync(path.dirname(file.path), { recursive: true });
      writeFileSync(file.path, file.contents, { mode: 0o600 });
    }
    if (plan.managedInstall) {
      // Fire-and-forget from this synchronous seam's point of view: a
      // managed install (Codex, agy) touches the agent's own REAL config
      // location, not this session's spawn.
      // `Promise.resolve().then(() => plan.managedInstall())`, NOT
      // `Promise.resolve(plan.managedInstall())` — the call itself must
      // happen inside the microtask, so an adapter whose managedInstall
      // throws SYNCHRONOUSLY (rather than returning a rejected promise)
      // still only ever produces a rejection here, not an exception that
      // unwinds into this function's own outer try/catch below and
      // discards an otherwise-successful commandTransform/envAdditions.
      Promise.resolve()
        .then(() => plan.managedInstall?.())
        .catch((err: unknown) => {
          log.error({ err, adapter: adapter.name }, "hook adapter managed install failed");
        });
    }
    return {
      command: plan.commandTransform ? plan.commandTransform(command) : command,
      envAdditions: plan.envAdditions ?? {},
      matched: true,
      emits: adapter.emits,
    };
  } catch (err) {
    log.error({ err, adapter: adapter.name }, "hook adapter failed, launching without hooks");
    return { command, envAdditions: {}, matched: false, emits: [] };
  }
}

// PR 32 (Wave 6 of the refactoring roadmap) — extracted from
// Session.bootstrapMaster() in pty-manager.ts. This module composes the
// argv/env for a session's dtach master launch; it does NOT spawn anything
// itself. See pty-manager.ts's Session.bootstrapMaster() for the actual
// `systemd-run` spawn, which is untouched by this extraction and stays
// there since it owns the real OS process (and the reject/resolve wiring
// around its `exit`/`error` events).
//
// NOT a pure function despite "composition" in the name above: like the
// code it was extracted from, buildLaunchPlan() performs the same
// spawn-time disk writes bootstrapMaster() always has (writeSessionAgentGuide,
// and — via applyHookAdapters — an adapter's own settingsFiles writes and
// fire-and-forget managedInstall). Those are kept in this exact sequence,
// not split out into a separate "run the side effects" step, because of the
// issue #437c ordering constraint below: the opencode adapter's
// prepareLaunch reads the per-session agent-guide file straight off disk,
// so that write must already be complete by the time applyHookAdapters
// runs. Splitting the I/O out would just move that ordering hazard onto
// every caller instead of keeping it as one documented invariant here.
import type { McpServerEntry } from "../shared/types.js";
import { toolNodePath } from "./agent-exe.js";
import os from "node:os";
import { mkdirSync, readFileSync } from "node:fs";
import type { HookMessageKind } from "./hook-protocol.js";
import path from "node:path";
import { buildGitConfigEnv, buildSessionEnv, foldWindowsPathEnv } from "./session-env.js";
import type { SessionGithubMode } from "./session-github-token.js";
import { githubCredentialHelperCommand, githubWrapperBinDir } from "./session-github-helper.js";
import { HOST_MICROPHONE_ENV_KEY } from "./session-env-keys.js";
import { resolveHooksDir } from "./hook-adapters/shared.js";
import { ensureWindowsGhLauncher } from "./windows-gh-launcher.js";
import type { GitIdentity } from "./git-env.js";
import { applyShellIntegrationEnv } from "./shell-integration.js";
import { sessionWorkersPath, writeSessionWorkersFile } from "./session-workers-file.js";
import { writeSessionAgentGuide } from "./agent-guide.js";
import { writeSessionBriefing } from "./project-briefing.js";
import { writeSessionWorkflowConventions } from "./workflow-conventions.js";
import { conventionsUseWtDirectory } from "./mullion-scaffold.js";
import { sessionTmpDirPath } from "./session-files-cleanup.js";
import {
  applyHookAdapters,
  getAdapterInitialPromptArgs,
  getAdapterResumeSessionArgs,
  resolveForwarderPath,
} from "./hook-adapters/index.js";
// Issue #1715 — the scope seam (src/services/scope/) owns scope NAMING now;
// this module composes the PROGRAM to run and the constraints to apply to it,
// and the backend decides how to supervise it. See LaunchPlan below.
import type { ScopeConstraints, ScopeLaunchSpec } from "./scope/types.js";
import {
  getAvailableHostCores,
  computeTaskMasterCpuQuota,
  getHostCpuQuota,
  getHostMemoryHigh,
  isValidMemoryHigh,
} from "./host-resources.js";
import { sessionShell } from "./session-shell.js";
import { isPipePath } from "../cli/ipc-path.mjs";
import { windowsPromptCommand } from "./windows-prompt-file.js";

// dtach sets the socket's owner-execute bit when it has an attached client.
// Wait before starting even the login shell, whose startup files can print.
// Use a five-second deadline and cap the poll count in case the clock moves
// backward. The subshell keeps the wait's variables out of the session env.
const WAIT_FOR_DTACH_CLIENT =
  "(deadline=$(($(/bin/date +%s) + 5)); i=0; " +
  'while [ ! -x "$0" ] && [ "$i" -lt 100 ] && [ "$(/bin/date +%s)" -lt "$deadline" ]; do ' +
  '/bin/sleep 0.05 || break; i=$((i + 1)); done); exec "$@"';

/** Offset added to the server's `oom_score_adj` for session process trees. */
export const OOM_SCORE_ADJ_OFFSET = 200;
/** Linux maximum value for `/proc/self/oom_score_adj`. */
export const OOM_SCORE_ADJ_MAX = 1000;

/**
 * Computes the session's target `oom_score_adj` from the server's current
 * value (`serverScore + 200`, capped at `1000`). Returns `null` when the
 * server score is unavailable or already at the cap.
 */
export function computeSessionOomScoreAdj(serverScore: number | null): number | null {
  if (serverScore === null || !Number.isFinite(serverScore)) return null;
  const clamped = Math.max(-1000, Math.min(OOM_SCORE_ADJ_MAX, Math.trunc(serverScore)));
  const target = Math.min(OOM_SCORE_ADJ_MAX, clamped + OOM_SCORE_ADJ_OFFSET);
  return target > clamped ? target : null;
}

/**
 * Reads the current process's `/proc/self/oom_score_adj` on Linux.
 * Returns `null` on non-Linux hosts or when procfs is unreadable.
 */
export function readServerOomScoreAdj(
  readFile: (filePath: string, encoding: "utf8") => string = readFileSync,
  platform: NodeJS.Platform = process.platform,
): number | null {
  if (platform !== "linux") return null;
  try {
    const raw = readFile("/proc/self/oom_score_adj", "utf8").trim();
    if (!/^-?\d+$/.test(raw)) return null;
    return Number.parseInt(raw, 10);
  } catch {
    return null;
  }
}

/**
 * Builds the `/bin/sh -c` wrapper script executed by dtach's master. When a
 * target `oom_score_adj` is supplied, raises `/proc/self/oom_score_adj` in the
 * shell process itself (inherited by `exec "$@"`) with a silent no-op fallback
 * if procfs is missing or read-only.
 */
export function buildDtachWrapperScript(oomScoreAdj: number | null): string {
  if (oomScoreAdj === null) return WAIT_FOR_DTACH_CLIENT;
  return (
    `if [ -w /proc/self/oom_score_adj ]; then ` +
    `echo ${oomScoreAdj} > /proc/self/oom_score_adj 2>/dev/null || true; ` +
    `fi; ${WAIT_FOR_DTACH_CLIENT}`
  );
}

// Per-agent skip-permissions flag lookup. Anchored at the start of the
// trimmed command (optionally path-qualified), same conservative "no
// partial/substring match" posture as agent-detect.ts's KNOWN_AGENTS probing
// and the hook adapters' matches() regexen. Only matches unchained, simple
// invocations (no shell metacharacters) so the flag is never appended to the
// wrong part of a pipeline or chain.
/** Exported for the agents route to expose to the frontend (re-exported via
 * pty-manager.ts, this module's original home before PR 32's extraction). */
export const SKIP_PERMISSION_FLAGS: Record<string, string> = {
  claude: "--dangerously-skip-permissions",
  codex: "--dangerously-bypass-approvals-and-sandbox",
  opencode: "--auto",
  // `--mode accept-edits` alongside the permission flag, not just the
  // permission flag alone (Task Master trial 220921 / PR #743's incident):
  // agy has a SEPARATE, sticky, global execution mode
  // (~/.gemini/antigravity-cli/settings.json's `agentMode`) that
  // `--dangerously-skip-permissions` does nothing to override — a host left
  // in "plan" mode (the trial's actual state) makes agy refuse every
  // `write_to_file`, including the review agent's own findings-file write,
  // with no error surfaced anywhere Mullion can see. Verified live on this
  // host: `agy --dangerously-skip-permissions --mode accept-edits -i='…'`,
  // the exact argv shape `initialPromptArgs` below produces, both skips the
  // permission prompts AND successfully writes a file on its first attempt
  // (a plan-mode session's Create only ever succeeds by accident, falling
  // back to a shell heredoc plan mode happens to still allow — see the
  // trial's own scrollback). `--mode` takes an explicit session-scoped
  // value per `agy --help`, so this never depends on — or mutates — the
  // user's own global `agentMode` default.
  agy: "--dangerously-skip-permissions --mode accept-edits",
  // Approvals only; the adapter adds `--trust` (hook-adapters/grok.ts).
  grok: "--always-approve",
  // Issue: mcode support — DELIBERATELY ABSENT.
  //
  // mcode's TUI has NO permission flag at all (verified empirically against
  // mcode 0.6.12: `mcode --permission off` fails with "error: unknown option
  // '--permission'"; only the one-shot `mcode exec` subcommand accepts
  // `--permission`). Adding a bogus entry here would append an invalid flag
  // to the launch command and fail the session outright.
  //
  // mcode's skip-permissions is delivered a different way instead: its
  // `permissionMode` lives in the HOST-GLOBAL ~/.minimax/config.yaml, which
  // Mullion must never mutate (it would leak the bypass into every
  // non-Mullion mcode on the host), and relocating the whole mcode data dir
  // per session breaks auth entirely (mcode's OAuth identity is bound to its
  // data dir — verified live: every MINIMAX_DATA_DIR relocation, including a
  // full `cp -a` copy with its own physical sqlite, fails with "Sign in to
  // MiniMax to use Agent features").
  //
  // So mcode's bypass is implemented where it can be genuinely per-session:
  // Mullion's own hook server auto-approves the agent's PermissionRequest
  // instead of raising a review gate (see plugins/hooks.ts's skip-permissions
  // auto-approve, and hook-adapters/mcode.ts's header). The `skipPermissions`
  // flag still reaches that code path unchanged — it is the SAME spawn option
  // every other agent uses, just consumed by a different mechanism.
};

/** Exported for tests (and re-exported via pty-manager.ts). */
export function getSkipPermissionFlag(command: string): string | null {
  const trimmed = command.trim();
  for (const [bin, flag] of Object.entries(SKIP_PERMISSION_FLAGS)) {
    if (new RegExp(`^(?:\\S*/)?${bin}(?:\\s|$)`).test(trimmed) && !/[;&|<>]/.test(trimmed)) {
      return flag;
    }
  }
  return null;
}

/**
 * The subset of Session's own fields buildLaunchPlan() needs. Deliberately a
 * plain object literal built by the caller (bootstrapMaster), not the
 * `Session` instance itself — keeps this module decoupled from Session's own
 * class shape/visibility and makes the seam's inputs explicit and greppable,
 * which is the whole point of extracting this in the first place.
 */
export interface LaunchPlanSession {
  readonly id: string;
  readonly cwd: string;
  readonly command: string;
  readonly socketPath: string;
  readonly hookToken: string;
  readonly hookSocketPath: string;
  readonly controlSocketPath: string;
  readonly controlUnavailable?: boolean;
  readonly sessionsDir: string;
  /** MULLION_SSH_AUTH_SOCK (src/plugins/env.ts) — the path injected as this
   * session's SSH_AUTH_SOCK, or "" (the default) to leave whatever value the
   * session already inherited untouched. See buildLaunchPlan's injection of
   * this below and session-env.ts's "Deliberately NOT stripped" comment for
   * why SSH_AUTH_SOCK itself isn't in SERVER_ENV_KEYS. */
  readonly sshAuthSock: string;
  /** Issue #949 — see HookAdapterContext.authEnabled's own doc comment
   * (hook-adapters/types.ts) — threaded through unchanged to that ctx field
   * below, the same pass-through posture as injectAgentGuide/
   * injectMullionBundle. */
  readonly authEnabled: boolean;
  /** See HookAdapterContext.browserEnabled (hook-adapters/types.ts) — passed
   * through unchanged to that ctx field below. */
  readonly browserEnabled: boolean;
  /** Issue #822 — extra env vars for this launch, applied FIRST (before
   * the shell-integration setup and every MULLION_ var / SSH_AUTH_SOCK
   * write below), so nothing here can ever override a Mullion-owned var.
   * Reserved keys (the MULLION_ prefix, SSH_AUTH_SOCK) are rejected at the
   * dock-config write path (services/dock-config.ts), not enforced here —
   * this function trusts its caller the same way it already does for
   * every other field. */
  readonly env: Record<string, string>;
  /** The git identity for this session's commits (project override, else
   * `settings.sessions.gitIdentity`), resolved on the primary and forwarded
   * to a remote host verbatim. Undefined injects no user.* config. */
  readonly gitIdentity?: GitIdentity;
  /** #2246 — which GitHub credential chain this session gets (the token is
   * held separately, session-github-token.ts, and never enters this plan or
   * the session env). Undefined: none configured (an older primary). */
  readonly githubAuthMode?: SessionGithubMode;
  /** `settings.taskMaster.signCommits`, resolved on the primary. Only a task
   * session reads it: unless true, its commits are not signed (#4378). */
  readonly signCommits?: boolean;
  readonly injectAgentGuide: boolean;
  readonly injectProjectBriefing: boolean;
  /** See HookAdapterContext.injectMullionBundle's own doc comment
   * (hook-adapters/types.ts) — threaded through unchanged to that ctx
   * field below. */
  readonly injectMullionBundle: boolean;
  /** See HookAdapterContext.mcpConfirm — passed through unchanged. Optional
   * (absent = off) so existing plan fixtures need not set it. */
  readonly mcpConfirm?: boolean;
  /** See HookAdapterContext.claudeNoChrome — passed through unchanged. */
  readonly claudeNoChrome?: boolean;
  /** See HookAdapterContext.leanLaunch — passed through unchanged. */
  readonly leanLaunch?: boolean;
  /** See HookAdapterContext.mcpServers — passed through unchanged. */
  readonly mcpServers?: Record<string, McpServerEntry>;
  readonly skipPermissions: boolean;
  /** See HookAdapterContext.promptsOn. Optional like mcpConfirm above. */
  readonly promptsOn?: boolean;
  readonly initialPrompt: string | undefined;
  /** Issue #678 — see HookAdapterContext.seedPrompt's own doc comment for
   * why this needs a spawn-time channel distinct from initialPrompt above
   * (a submitted turn) and distinct from stashSeed's live SessionStart hook
   * round trip (opencode has none). */
  readonly seedPrompt: string | undefined;
  /** Issue #271 follow-up — see CreateSessionOptions.resumeAgentSessionId's
   * own doc comment (pty-manager.ts). */
  readonly resumeAgentSessionId: string | undefined;
  /** See CreateSessionOptions.briefingOverride's own doc comment
   * (pty-manager.ts) and writeSessionBriefing's `note` param
   * (project-briefing.ts) for the full multi-host reasoning. Passed
   * straight through to writeSessionBriefing below — `undefined` means "no
   * pinned note for this project", nothing else to decide. */
  readonly briefingOverride: string | undefined;
  /** Issue #937 — see CreateSessionOptions.workflowConventionsText's own
   * doc comment (pty-manager.ts). Passed straight through to
   * writeSessionWorkflowConventions below — `undefined` means "nothing to
   * inject for this session", nothing else to decide. */
  readonly workflowConventionsText: string | undefined;
  /** See HookAdapterContext.projectSkill's own doc comment
   * (hook-adapters/types.ts) — passed straight through to applyHookAdapters
   * below, nothing here decides anything about it. */
  readonly projectSkill: string | undefined;
  /** See HookAdapterContext.projectReviewerAgent's own doc comment
   * (hook-adapters/types.ts) — same pass-through as projectSkill above. */
  readonly projectReviewerAgent: string | undefined;
  /** Issue #957 — see HookAdapterContext.model's own doc comment
   * (hook-adapters/types.ts) — same pass-through as projectReviewerAgent. */
  readonly model: string | undefined;
  /** Issue #958 — same pass-through posture as `model` above, for
   * opencode's `small_model` config key. */
  readonly smallModel: string | undefined;
  /** See HookAdapterContext.taskId's own doc comment
   * (hook-adapters/types.ts) — set ONLY for Task Master spawns, where the
   * opencode and codex adapters deny brainstorming/writing-plans/
   * finishing-a-development-branch. Spawn-time snapshot, not re-read on
   * later reattach (consistent with `initialPrompt`/`seedPrompt` above —
   * the denial config is set once, at first launch, and a reattach never
   * re-applies it). */
  readonly taskId: number | undefined;
  /** See CreateSessionOptions.background (session-types.ts). */
  readonly background?: boolean;
  /** The resource manager's number of test workers for this launch; read only
   * for a background session. Undefined: the load-based one is used. */
  readonly workers?: number;
}

export interface LaunchPlan {
  /** session-shell.ts's sessionShell() — `$SHELL` (or the "/bin/bash"
   * fallback), Git Bash on Windows — resolved at plan-build time; also the
   * shell bootstrapMaster's dtach master runs `finalCommand` under. */
  shell: string;
  /** The fully scrubbed + augmented env the dtach master (and therefore the
   * launched agent process) should receive. */
  env: NodeJS.ProcessEnv;
  /**
   * The argv after the supervisor: `dtach -n <socketPath>`, then the
   * first-attach wrapper and the login shell's argv (just the shell on Windows).
   *
   * Issue #1715 — this used to be the whole `systemd-run --user --scope ... --`
   * argv, because the supervisor was baked into the plan. It isn't any more:
   * the plan describes WHAT to run, and the scope backend (see
   * src/services/scope/) decides HOW to keep it alive — a systemd transient
   * scope on Linux today, something else on another platform. The program
   * itself is identical either way, which is what makes the seam portable
   * rather than a re-implementation of the launch.
   */
  argv: string[];
  /**
   * Optional resource constraints for the scope the program runs in.
   *
   * Issue #1715 — these used to be pre-rendered systemd cgroup properties
   * (`-p CPUWeight=100` and friends) inside the argv above. They are
   * platform-neutral NUMBERS now, and the backend renders them into whatever
   * its platform offers — a backend with no cgroup equivalent simply drops
   * the ones it cannot honor, instead of emitting a property its supervisor
   * would reject.
   */
  constraints?: ScopeConstraints;
  /** Set for a background session; see ScopeLaunchSpec.pool. */
  pool?: ScopeLaunchSpec["pool"];
  /** See ScopeLaunchSpec.unpooledCpuQuotaPercent. */
  unpooledCpuQuotaPercent?: ScopeLaunchSpec["unpooledCpuQuotaPercent"];
  /** Whether a hook adapter actually matched AND applied successfully — see
   * hook-adapters/index.ts's AppliedHooks.matched for the exact semantics.
   * Mirrors what bootstrapMaster used to assign directly to
   * `this.hooksActive`. */
  hooksActive: boolean;
  /** The matched adapter's static `emits` capability list (empty if none
   * matched). Mirrors what bootstrapMaster used to assign directly to
   * `this.hookEmits`. */
  hookEmits: readonly HookMessageKind[];
}

/** Puts `dir` first on the session's PATH, and tells the shell startup files
 * (PATH_PREPEND_SNIPPET) to put it first again after the user's own. Not on
 * Windows, where PATH's form in Git Bash differs from this one. */
function prependPath(env: NodeJS.ProcessEnv, dir: string): void {
  const keys = process.platform === "win32" ? ["PATH"] : ["PATH", "MULLION_PATH_PREPEND"];
  for (const key of keys) {
    env[key] = [dir, env[key] ?? ""].filter((entry) => entry !== "").join(path.delimiter);
  }
}

/**
 * Composes the argv/env for a session's dtach master launch — originally
 * everything `Session.bootstrapMaster()` (pty-manager.ts) used to compute
 * inline before PR 32's extraction (env scrub, shell-integration setup, the
 * five MULLION_* injections, agent-guide injection, hook-adapter wiring,
 * skip-permissions handling, and initial-prompt composition, in that exact
 * order — that part is still behavior-preserving, reproducing
 * bootstrapMaster's prior inline logic unchanged, just relocated), plus two
 * later additions with no such prior inline equivalent: the SSH_AUTH_SOCK
 * injection (right after the five MULLION_* injections, before agent-guide
 * injection) and the caller-supplied `env` (applied FIRST, immediately
 * after the scrub, so it's always the one everything else can override —
 * see this function's own `Object.assign(sessionEnv, session.env)` line).
 * See this module's own top-of-file doc comment for why this isn't a
 * *pure* function despite doing pure composition work.
 */
export function buildLaunchPlan(session: LaunchPlanSession): LaunchPlan {
  // Throws on a Windows host with no Git Bash — a launch that cannot work,
  // reported as such rather than as a spawn error naming "/bin/bash".
  const shell = sessionShell();
  // Issue #1715 — the scope NAME (and the systemd unit it maps to) is the
  // scope backend's business now, not this module's: the plan describes the
  // program and the constraints, and the backend decides how to supervise it
  // and what to call the scope. See src/services/scope/types.ts.
  // Strip this server's own Mullion config (PORT, DATABASE_URL,
  // SESSIONS_DIR, secrets, ...) before it reaches the session's shell — a
  // session must not inherit the identity of the process that spawned it,
  // e.g. a `make dev` run from inside this session must not see this
  // process's PORT/DATABASE_URL (issue #70). See session-env.ts.
  const sessionEnv = buildSessionEnv();
  // Issue #822 — applied immediately after the scrub and before every
  // Mullion-owned write below (shell integration, the MULLION_* vars,
  // SSH_AUTH_SOCK, hook-adapter envAdditions), so none of those can ever be
  // overridden by it. A dock control or direct caller's env is real, but
  // Mullion's own session plumbing always wins.
  Object.assign(sessionEnv, session.env);
  // A caller's env may spell the variable `Path` (Windows); re-fold so the
  // shell never inherits two PATH variables (session-env.ts).
  if (process.platform === "win32") foldWindowsPathEnv(sessionEnv);
  // #2102 — a Task Master session's own `git push origin` must fail: its
  // branch is pushed by Mullion (gated, bot identity), not with the operator's
  // ambient credentials. After session.env, so the caller cannot override it
  // (the keys are reserved there too).
  // Merged with the gc.auto entry and the configured git identity into one
  // numbered list (buildGitConfigEnv) — they share GIT_CONFIG_COUNT, so they
  // cannot be assigned separately.
  Object.assign(
    sessionEnv,
    buildGitConfigEnv({
      // #4628 — a child of a worker or reviewer has no taskId, but its parent's
      // GitHub role, and so its push block.
      taskPushBlock: session.taskId !== undefined || session.githubAuthMode === "task",
      identity: session.gitIdentity,
      disableSigning: session.taskId !== undefined && session.signCommits !== true,
      credentialHelper: session.githubAuthMode && {
        mode: session.githubAuthMode,
        command: githubCredentialHelperCommand(),
      },
    }),
  );
  // #2246 — the `gh` wrapper dir leads PATH so `gh` resolves to it; it asks
  // this host's Mullion for the token per invocation (hook socket) and runs
  // the real gh with GH_TOKEN set for that one process only.
  if (session.githubAuthMode) {
    const wrapperDir = githubWrapperBinDir();
    // #4680 — only Git Bash can run the wrapper script; everything else on
    // Windows needs the gh.exe built beside it, which runs it through `shell`.
    if (process.platform === "win32") {
      ensureWindowsGhLauncher(wrapperDir);
      sessionEnv.MULLION_GH_BASH = shell;
    }
    prependPath(sessionEnv, wrapperDir);
  }
  // Issue #1117 — the `arecord`/`pw-record` stand-in that records from the
  // browser (terminal.voice.hostMicrophone, resolved by the primary).
  if (session.env[HOST_MICROPHONE_ENV_KEY] && process.platform === "linux") {
    prependPath(sessionEnv, path.join(resolveHooksDir(), "mic-bin"));
  }
  // Issue: sidebar worktree display — injects the OSC 7 shell-integration
  // hook (ZDOTDIR shim for zsh, PROMPT_COMMAND for bash) so this session's
  // shell announces its cwd on every prompt draw, feeding Session.liveCwd.
  // A no-op for any other $SHELL — see shell-integration.ts.
  // A child session (`background`) runs like a Task Master worker.
  const isTaskSession = session.taskId !== undefined;
  const isBackground = isTaskSession || session.background === true;
  applyShellIntegrationEnv(
    shell,
    sessionEnv,
    session.sessionsDir,
    isBackground
      ? { file: sessionWorkersPath(session.sessionsDir, session.id), number: session.workers }
      : undefined,
  );
  // Written now too: a relaunch must not read an earlier launch's number.
  if (isBackground) {
    try {
      writeSessionWorkersFile(
        session.sessionsDir,
        session.id,
        Number(sessionEnv.MULLION_WORKERS_SET),
      );
    } catch (err) {
      console.warn(`[launch-plan] failed to write workers file for session ${session.id}:`, err);
    }
  }
  // Phase 2 (issue #172): injected AFTER the scrub above (not before), so
  // this session's own hook socket/token survive it — SERVER_ENV_KEYS lists
  // both purely so a *nested* Mullion re-scrubs them from ITS OWN sessions,
  // not so buildSessionEnv() strips them from this one. An agent that
  // ignores these two vars is completely unaffected: the socket exists but
  // nothing ever connects.
  sessionEnv.MULLION_HOOK_SOCKET = session.hookSocketPath;
  sessionEnv.MULLION_HOOK_TOKEN = session.hookToken;
  // Phase 4 (#134): lets the `mullion` CLI (src/cli/), run from inside this
  // session, find the control socket and default its own session targeting
  // to this session with no flags — same "injected after the scrub,
  // SERVER_ENV_KEYS lists it only so a nested Mullion re-scrubs it"
  // reasoning as the hook socket/token above. MULLION_SESSION_ID has no
  // other existing purpose to collide with (session-env.ts).
  sessionEnv.MULLION_SOCKET_PATH = session.controlSocketPath;
  // Agent-role host (#1627): nothing listens on that path. The var stays (the
  // adapters and skills key off it) and this marker tells the CLI/MCP client
  // to fail with an explanation instead of a connect error. The reader is
  // MullionSocketClient (src/cli/client.mjs) — keep the literal in sync.
  if (session.controlUnavailable) sessionEnv.MULLION_CONTROL_UNAVAILABLE = "remote-host";
  sessionEnv.MULLION_SESSION_ID = session.id;
  // MULLION_FORWARDER_PATH/MULLION_FORWARDER_NODE — issue: host-global agy/
  // Codex hook configs (~/.gemini/config/hooks.json, ~/.codex/hooks.json)
  // are shared by every Mullion instance on the host, so they can never
  // embed a checkout-specific absolute path (a dev worktree's forwarder
  // path, once that worktree is removed, would dangle and break every
  // agy/Codex session on the host — see forwarder-shim.ts's header
  // comment). Those configs instead invoke a fixed, host-stable shim
  // script that resolves the REAL forwarder for THIS session from these two
  // env vars at run time — same "injected after the scrub, SERVER_ENV_KEYS
  // lists them only so a nested Mullion re-scrubs them from ITS OWN
  // sessions" reasoning as the hook socket/token above. Computed once here
  // and reused below at the applyHookAdapters() call so the two can never
  // diverge within a single launch.
  const forwarderPath = resolveForwarderPath();
  sessionEnv.MULLION_FORWARDER_PATH = forwarderPath;
  sessionEnv.MULLION_FORWARDER_NODE = toolNodePath();
  // MULLION_SSH_AUTH_SOCK — lets a session reach an SSH agent that lives
  // outside this host (e.g. one forwarded in via `ssh -R`, see
  // docs/ssh-agent.md) without a private key ever touching this host. Set
  // unconditionally when configured, never gated on the socket being live
  // right now: a session spawned while the far end is offline should start
  // working the moment it reconnects, with no respawn — that's the whole
  // reason the path is expected to be stable rather than per-connection.
  // Left untouched when unset, so an inherited SSH_AUTH_SOCK (e.g. a local
  // gpg-agent/ssh-agent) keeps working exactly as before this feature
  // existed.
  if (session.sshAuthSock) {
    sessionEnv.SSH_AUTH_SOCK = session.sshAuthSock;
  }

  // Issue #1681 — isolate temporary files per session (`<sessionsDir>/<id>.tmp`).
  // Prevents test runners (Vitest SSR transforms, Jest, cargo, go) and build
  // tools from leaking thousands of orphaned files/folders into host `/tmp`.
  // Cleaned up when the session terminates via cleanupSessionFiles.
  //
  // Contract for caller-supplied temp overrides: if the caller explicitly
  // specifies any of TMPDIR, TEMP, or TMP in session.env, that custom location
  // is honoured and mirrored across all three variables without allocating a
  // per-session tmp directory. Otherwise, allocate `<sessionsDir>/<id>.tmp` and
  // inject it into TMPDIR, TEMP, and TMP.
  const callerTmp = session.env.TMPDIR || session.env.TEMP || session.env.TMP;
  // The EFFECTIVE temp dir — what the session env's TMPDIR/TEMP/TMP end up
  // being. Tracked separately because mcode's hook adapter has to write its
  // per-session hook handoff file to exactly this path: mcode runs a plugin
  // hook with a whitelisted environment, and TMPDIR is on that whitelist
  // while arbitrary MULLION_* vars are not — so a file the shim looks up
  // under $TMPDIR must sit at the real TMPDIR, not at the per-session
  // default when the caller overrode it.
  let effectiveTmpDir: string;
  if (callerTmp) {
    sessionEnv.TMPDIR = session.env.TMPDIR ?? callerTmp;
    sessionEnv.TEMP = session.env.TEMP ?? callerTmp;
    sessionEnv.TMP = session.env.TMP ?? callerTmp;
    effectiveTmpDir = sessionEnv.TMPDIR;
  } else {
    const tmpDir = sessionTmpDirPath(session.sessionsDir, session.id);
    try {
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      sessionEnv.TMPDIR = tmpDir;
      sessionEnv.TEMP = tmpDir;
      sessionEnv.TMP = tmpDir;
      effectiveTmpDir = tmpDir;
    } catch (err) {
      console.warn(
        `[launch-plan] failed to create session tmp dir for session ${session.id}:`,
        err,
      );
      // The session env's TMPDIR/TEMP/TMP are left as inherited in this
      // failure case, so the EFFECTIVE temp dir is the inherited one — not
      // the per-session dir we failed to create.
      effectiveTmpDir = sessionEnv.TMPDIR ?? os.tmpdir();
    }
  }

  // Issue #405 — writes this session's own copy of the shipped agent guide
  // doc (docs/agent-guide.md) to `<sessionsDir>/<id>.agent-guide.md`,
  // unconditionally (never gated on hook-adapter match below): every agent
  // benefits from having this on disk, even one with no hook adapter at
  // all. Not gated on `sessions.injectAgentGuide` either — that setting
  // only controls the pointer/injection to this file (both hooks.ts's
  // SessionStart reply and, per issue #437c below, opencode's
  // `instructions` config entry), not the file's own (cheap, harmless)
  // existence. See agent-guide.ts's own doc comment.
  //
  // Issue #437c — runs BEFORE applyHookAdapters: the opencode adapter's
  // prepareLaunch needs this file to already exist so it can point
  // `instructions` only at a copy it has confirmed is actually there, not
  // merely at the shipped SOURCE doc's existence (agentGuideSourceExists())
  // — those can diverge if this write itself fails (logged-and-swallowed,
  // e.g. a full disk or EACCES on sessionsDir), which for opencode would
  // otherwise leave a dangling `instructions` entry pointing at a file that
  // was never created, unlike every other agent where a stale pointer is
  // just harmless prose. No other adapter reads this file, so this
  // ordering changes nothing for Claude Code/Codex/agy.
  writeSessionAgentGuide(session.sessionsDir, session.id);

  // agent-briefing follow-up to #405, redesigned by #942 — same
  // unconditional-write / must-precede-applyHookAdapters posture as
  // writeSessionAgentGuide immediately above, and for the identical reason:
  // the opencode adapter's prepareLaunch does its own existsSync check on
  // this exact per-session path. Not gated on `sessions.injectProjectBriefing`
  // here either — that setting only gates the injection (hooks.ts,
  // opencode's `instructions` entry), never the file's own write. Unlike
  // the guide, this write also UNLINKS a stale copy from a previous spawn
  // when the project has no pinned note set (project-briefing.ts's own doc
  // comment) — a note can be deleted between spawns in a way the shipped
  // guide never can.
  // Hermes review, PR #893 — this MUST be a nullish check, not a truthy
  // one: an empty-string note (select-all-delete in the UI, then Save) is a
  // real, reachable, and DELIBERATELY DIFFERENT state from no row at all —
  // see project-tooling.ts's deleteProjectBriefing doc comment for why ""
  // still writes a (blank) note while DELETE stops injecting one at all. A
  // truthy check here would silently treat both the same, undoing that
  // entire distinction. Caught by session-lifecycle-briefing.test.ts's own
  // empty-string case.
  writeSessionBriefing(session.sessionsDir, session.id, console, session.briefingOverride);

  // Issue #937 — same unconditional-write / must-precede-applyHookAdapters
  // posture as writeSessionAgentGuide/writeSessionBriefing immediately
  // above, and for the identical reason: the opencode adapter's
  // prepareLaunch does its own existsSync check on this exact per-session
  // path. Unlike writeSessionBriefing, `session.workflowConventionsText` is
  // ALREADY fully gated (session-lifecycle.ts resolved both the project's
  // injectWorkflowConventions column and the global text's non-emptiness
  // before this ever ran) — there is no separate boolean for hooks.ts/
  // opencode.ts to re-check, so an existsSync/read on this file alone
  // faithfully reflects both gates at once. See
  // writeSessionWorkflowConventions's own doc comment (workflow-conventions.ts)
  // for why an empty string is treated the same as `undefined` here, unlike
  // writeSessionBriefing's own deliberately-different posture.
  writeSessionWorkflowConventions(
    session.sessionsDir,
    session.id,
    console,
    session.workflowConventionsText,
  );

  // Phase 2 (issue #174): if `session.command` matches a known agent with a
  // hook adapter (currently just Claude Code), rewrite the command/env for
  // this launch only — see hook-adapters/index.ts's applyHookAdapters for
  // the defensive-fallback behavior (any adapter failure launches the
  // original, unmodified command instead of failing the session outright).
  // `sessionsDir` is the session's own field, never derived from
  // hookSocketPath: on Windows that is a named pipe (cli/ipc-path.mjs), which
  // has no parent directory.
  const worktreesInDotWt = conventionsUseWtDirectory(session.workflowConventionsText);
  // Issue #1979 — tells the hook forwarder to nudge an agent whose
  // `git worktree add` lands outside `.wt/` (forwarder-core.mjs's
  // worktreeNudge). An env var, not a server lookup, so the forwarder stays
  // fire-and-forget.
  if (worktreesInDotWt) sessionEnv.MULLION_WORKTREES_IN_DOT_WT = "1";
  const {
    command: launchCommand,
    envAdditions,
    matched,
    emits,
  } = applyHookAdapters(session.command, {
    sessionId: session.id,
    sessionsDir: session.sessionsDir,
    hookSocketPath: session.hookSocketPath,
    hookToken: session.hookToken,
    controlSocketPath: session.controlSocketPath,
    forwarderPath,
    injectAgentGuide: session.injectAgentGuide,
    worktreesInDotWt,
    injectProjectBriefing: session.injectProjectBriefing,
    injectMullionBundle: session.injectMullionBundle,
    mcpConfirm: session.mcpConfirm === true,
    claudeNoChrome: session.claudeNoChrome === true,
    leanLaunch: session.leanLaunch === true,
    mcpServers: session.mcpServers,
    authEnabled: session.authEnabled,
    browserEnabled: session.browserEnabled,
    tmpDir: effectiveTmpDir,
    cwd: session.cwd,
    skipPermissions: session.skipPermissions,
    promptsOn: session.promptsOn,
    openCodeCliConfig: sessionEnv.OPENCODE_CLI_CONFIG_CONTENT,
    seedPrompt: session.seedPrompt,
    projectSkill: session.projectSkill,
    projectReviewerAgent: session.projectReviewerAgent,
    model: session.model,
    smallModel: session.smallModel,
    taskId: session.taskId,
  });
  Object.assign(sessionEnv, envAdditions);
  if (process.platform === "win32") foldWindowsPathEnv(sessionEnv);

  // Issue: skip-permissions flag — if the caller requested it, append the
  // agent-specific flag (e.g. `--dangerously-skip-permissions`, `--auto`)
  // to the launch command. Done after the hook adapters so it never
  // interferes with hook config injection; the shell metacharacter guard
  // in getSkipPermissionFlag() ensures the flag lands only on a simple,
  // unchained invocation regardless.
  const withSkipPermissions = session.skipPermissions
    ? `${launchCommand} ${getSkipPermissionFlag(launchCommand) ?? ""}`.trimEnd()
    : launchCommand;

  // Issue #271 follow-up — resumes an existing agent-native session by id
  // (opencode's `--session <id>`, Codex's `resume <id>`, and so on). Same "matched against the
  // ORIGINAL session.command, appended after commandTransform/skip-
  // permissions" reasoning as initialPromptArgs below. A no-op for an agent
  // whose adapter has nothing to append for this command, or when no id was
  // passed: the restore route sends the stored one, and the promote handler
  // only once opencode-session-transfer.ts has actually imported the history.
  //
  // NOT used as a "resume, then submit this as its next turn" pipeline,
  // despite the two being appended in sequence below. opencode 1.18 silently
  // ignored `--prompt` on ANY resumed session; v2 does submit it
  // (hook-adapters/opencode.ts's `resumeSessionArgs` comment), but
  // routes/sessions.ts's promote handler still deliberately keeps
  // `session.initialPrompt` unset whenever `resumeAgentSessionId` is set (the
  // imported transcript is already visible and the user is told the session
  // is waiting for their next message) — so in practice only one of the two
  // blocks fires. Both stay composable in this function.
  const resumeSessionArgs = session.resumeAgentSessionId
    ? getAdapterResumeSessionArgs(session.command, session.resumeAgentSessionId)
    : null;
  const withResume = resumeSessionArgs
    ? `${withSkipPermissions} ${resumeSessionArgs}`.trimEnd()
    : withSkipPermissions;

  // Task Master's initial-turn prompt (see CreateSessionOptions.
  // initialPrompt's own doc comment) — appended LAST, after both
  // applyHookAdapters' own commandTransform and the skip-permissions flag
  // above, so prompt text (arbitrary issue-body content, which routinely
  // contains `;`/`&`/`|`/etc) is never fed back through either of those
  // guards. Matched against `session.command` (the ORIGINAL, unmodified
  // command), same as applyHookAdapters/getAdapterEmits above — not
  // `launchCommand`, which may already have a commandTransform's flags
  // appended and would defeat the adapter's own conservative matches()
  // anchor. A no-op (returns null) for an agent with no initial-prompt
  // argv form, or when no prompt was requested.
  const initialPromptArgs = session.initialPrompt
    ? getAdapterInitialPromptArgs(session.command, session.initialPrompt)
    : null;
  // On Windows the prompt is read from a file (#4258): see windows-prompt-file.ts.
  const finalCommand =
    process.platform === "win32"
      ? windowsPromptCommand({
          sessionsDir: session.sessionsDir,
          id: session.id,
          command: withResume,
          initialPromptArgs,
          prompt: session.initialPrompt,
        })
      : initialPromptArgs
        ? `${withResume} ${initialPromptArgs}`.trimEnd()
        : withResume;

  const totalCores = getAvailableHostCores();
  const taskQuotaPercent = computeTaskMasterCpuQuota(totalCores);
  // The host's resolved MULLION_SESSION_CPU_QUOTA — not process.env: env.ts
  // loads .env itself (dotenv: false) and never writes it into process.env,
  // so a quota set in .env — which is where .env.example tells operators to
  // put it — used to be silently ignored. See host-resources.ts.
  const manualQuota = getHostCpuQuota();
  const validManualQuota = manualQuota && /^[1-9]\d*%$/.test(manualQuota) ? manualQuota : undefined;
  const manualQuotaPercent = validManualQuota ? Number.parseInt(validManualQuota, 10) : undefined;
  // An operator's lower manual quota still applies to a child session.
  const childQuotaPercent =
    !isTaskSession && manualQuotaPercent !== undefined && manualQuotaPercent < taskQuotaPercent
      ? manualQuotaPercent
      : undefined;
  // The shared slice limits a background session; its own worker quota is only
  // for when there is no slice.
  const quotaPercent = isBackground ? childQuotaPercent : manualQuotaPercent;

  const rawMemoryHigh = getHostMemoryHigh();
  const memoryHigh = rawMemoryHigh && isValidMemoryHigh(rawMemoryHigh) ? rawMemoryHigh : undefined;

  // Issue #1715 — platform-neutral constraint NUMBERS; the backend renders
  // them into whatever its platform offers (the systemd backend turns these
  // into `-p CPUWeight=25 -p IOWeight=25 -p CPUQuota=300% -p MemoryHigh=4G`).
  // A backend with no cgroup equivalent drops the ones it cannot honor.
  const constraints: ScopeConstraints = {
    cpuWeight: isBackground ? 25 : 100,
    ioWeight: isBackground ? 25 : 100,
    ...(quotaPercent !== undefined ? { cpuQuotaPercent: quotaPercent } : {}),
    ...(memoryHigh !== undefined ? { memoryHigh } : {}),
  };

  const commandArgv = [shell, "-lc", finalCommand];
  const wrapperScript = buildDtachWrapperScript(computeSessionOomScoreAdj(readServerOomScoreAdj()));
  // Named pipes are served by pty-host, which does not use dtach's socket mode.
  const masterArgv = isPipePath(session.socketPath)
    ? commandArgv
    : ["/bin/sh", "-c", wrapperScript, session.socketPath, ...commandArgv];
  return {
    shell,
    env: sessionEnv,
    argv: ["dtach", "-n", session.socketPath, ...masterArgv],
    constraints,
    ...(isBackground
      ? {
          pool: "background" as const,
          unpooledCpuQuotaPercent: childQuotaPercent ?? taskQuotaPercent,
        }
      : {}),
    hooksActive: matched,
    hookEmits: emits,
  };
}

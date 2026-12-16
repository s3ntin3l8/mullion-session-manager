import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { createWorktree, removeWorktree } from "./git-worktree.js";
import { deleteBranch } from "./git-branch-delete.js";
import { resolveHostBaseRef, viaRemote } from "./host-git.js";
// The turn's shape and its time bound live in their own module: the remote
// host client needs them too, and importing them from here closed an import
// cycle with it (issue #2414). Re-exported, so every existing importer keeps
// its path.
import { DEFAULT_GENERATION_TIMEOUT_MS, type GenerationTurnResult } from "./scaffold-turn.js";
export { DEFAULT_GENERATION_TIMEOUT_MS };
export type { GenerationTurnResult };
import { LOCAL_HOST_ID } from "./host-registry.js";
import { gitEnv } from "./git-env.js";
import { CANARY_MISSING_MESSAGE, placeCanary } from "./scaffold-canary.js";
import { commandsTableConflict } from "./scaffold-commands.js";
import {
  snapshotCitedPathExistence,
  validateGenerationOutput,
  type MissingCitedPaths,
} from "./scaffold-cited-paths.js";
export { snapshotCitedPathExistence, validateGenerationOutput };
export type { MissingCitedPaths };
import { homeMaskArgs, turnEnv } from "./scaffold-sandbox-home.js";
import {
  FAILURE_LOG_TAIL_CHARS,
  agentLogLabel,
  describeExit,
  describeSpawnFailure,
  tail,
} from "./scaffold-failure.js";

export { agentLogLabel, describeSpawnFailure, redactSecrets } from "./scaffold-failure.js";
// Issue #956 — replaces mullion-scaffold.ts's static placeholder skill/
// reviewer/AGENTS.md-region text with genuinely codebase-specific content, by
// spawning a real, read-only agent turn against the project's own repo and
// parsing its structured text output. This module is the ONLY place that
// invocation happens; routes/project-setup.ts's `/setup/generate` calls
// `generateScaffoldContent` and feeds the result into computeScaffold's
// `generated` option as plain data — computeScaffold itself never becomes
// agent-aware (see that module's own doc comment on why its purity matters).
//
// ## Why a SEPARATE, disposable worktree — not the scaffold's own preview
// worktree, and not the project's real checkout
//
// The pre-implementation review's gap #2 requires the generation agent to
// have read access to the codebase but NOT write authority over it. The
// tempting shortcut — run it inside the same `setup-<slug>` worktree
// preview/apply already create, and just trust it to only touch the three
// target files — does not actually hold up: `apply`'s own
// `commitWipChanges` (git-worktree.ts) stages with `git add -u` PLUS every
// untracked file, i.e. it commits whatever is ACTUALLY DIRTY in that
// worktree, not just computeScaffold's own entries. An agent turn that
// wandered off and "fixed" something else in that same worktree would have
// its edits silently swept into the PR by that very machinery — the exact
// "much bigger and scarier diff than intended" failure mode the issue warns
// about, and no per-CLI tool-permission flag would save us from it once the
// two worktrees are the same directory.
//
// So generation runs in ITS OWN throwaway worktree (a fresh `git worktree
// add`, same baseRef machinery preview uses), and the ONLY thing that ever
// crosses back out of it is the plain text captured from the agent
// process's stdout. That worktree is force-removed (git-worktree.ts's
// `removeWorktree`, `--force`, tolerant of a dirty tree) in a `finally`
// block regardless of success or failure.
//
// Placement matters too, and is worth being precise about what it does and
// does not buy: `createWorktree`'s `baseDir` is deliberately set below to a
// path UNDER THE OS TEMP DIR, not `<project.cwd>/.mullion-worktrees` (where
// `setup-<slug>` itself lives). An unrestricted agent process with Bash
// access could otherwise `cd ../..` straight out of a worktree nested
// inside the project root and either touch the live checkout directly or
// land inside `setup-<slug>` — where `commitWipChanges`'s `git add -u` +
// untracked-file sweep would pull whatever it left there into the PR,
// which is precisely the failure this design exists to prevent. Placing
// the scratch worktree in a wholly unrelated part of the filesystem means
// a relative-path escape no longer lands anywhere that matters.
//
// Be honest about what this is and isn't: real process-level sandboxing IS
// now wired in here, WHEN `bwrap` (bubblewrap) is present and actually
// usable on this host — see `wrapWithSandbox` and `isSandboxCapable` below.
// The confirmed-working invocation (unchanged from the original spike,
// issue #1081, 2026-09-05, this repo's own dev sandbox):
//
//   bwrap --ro-bind / / --dev /dev --proc /proc --bind <scratch worktree>
//     <scratch worktree> --unshare-pid --die-with-parent -- <agent bin> <agent args...>
//
// — deliberately NOT `--unshare-net`, since the agent CLI itself needs
// network access to reach its own model API. This blocks a write outside
// the bound path (EROFS — re-confirmed live on this box as part of this
// issue's own test suite), permits the punched-out scratch worktree (the
// more specific `--bind` for that path is listed AFTER the broader
// `--ro-bind /`, which is what lets it override the read-only mount for
// that one path — reordering those two flags would silently make the
// worktree read-only too, though today's read-only `git log`/`diff`/
// `show` commands would still work fine even then, since they never write
// anything; the writable bind exists for the agent CLI's own use of its
// cwd, not for git's benefit), and — the load-bearing property — still
// lets `execFile`'s own `timeout` kill the sandboxed process via SIGTERM
// with no orphaned children, because `--die-with-parent` ties bwrap's own
// lifetime to its immediate parent and `--unshare-pid` makes the sandbox's
// init die with bwrap, so the kernel kills every process in the PID
// namespace (#3089; `--die-with-parent` alone left the inner process alive
// on Ubuntu 26.04).
//
// A second live re-check (2026-09-06, same box) found the worktree bind
// ALONE is not enough for every agent this module supports: `codex` and
// `opencode` both write to their own state/log directories under `$HOME`
// on every invocation (a session-rollout file under `~/.codex`, a log file
// under `~/.local/share/opencode`) and hard-fail with EROFS if they can't,
// even for a read-only generation turn — `claude` needed no such extra
// bind. `wrapWithSandbox`'s `extraWritablePaths` parameter and
// `agentSandboxWritablePaths` (see their own comments) close that gap with
// an additional `--bind-try` per agent, re-verified live afterward: both
// agents proceeded past the filesystem error to a real model-turn attempt.
// `agy`'s own pre-existing argument-parsing bug (unrelated to this sandbox
// — reproduced identically unsandboxed, and separately fixed in
// `buildInvocation` below, issue #1130) originally blocked doing the same
// live check for it. Re-run after that fix (2026-09-07, same box): under
// the exact production bwrap argv, agy completed cleanly (exit 0, correct
// stdout) while emitting 22 tolerated EROFS events under
// `~/.gemini/antigravity-cli/` (log, crashes, conversations, cache, mcp,
// presence) — the same "tries but doesn't need to" class already
// documented above for `claude`. No extra bind is added for it — see
// `agentSandboxWritablePaths`'s own comment for the verified detail.
//
// Presence of the `bwrap` binary on `PATH` is NOT treated as sufficient —
// the real gate is the kernel's `unprivileged_userns_clone` sysctl, which
// varies by host and can't be read reliably (some kernels expose it under
// a different path, or via AppArmor policy instead of sysctl). So instead
// of `command -v bwrap`, `isSandboxCapable` runs an actual smoke probe
// (`bwrap --ro-bind / / --dev /dev --proc /proc --bind <tmpdir> <tmpdir>
// --unshare-pid --die-with-parent -- /bin/true` — the same base flags as the real
// invocation, minus any per-agent extra binds, which are checked
// separately by re-verifying live per agent as described above) once per
// process and caches the boolean result — see that function's own comment
// for the caching/reset seam. When the probe fails, generation falls back
// to exactly today's unsandboxed `execFile` call, with a one-time
// `console.warn` naming what protection is being skipped — a graceful
// degrade, not a hard failure, since plenty of self-hosted production
// hosts (containers/LXC without unprivileged user namespaces, hardened
// kernels) genuinely can't run bwrap. `deploy/install.sh`/
// `deploy/README.md` list it as an OPTIONAL prerequisite, not a hard one,
// for exactly that reason.
//
// What sandboxing does NOT change: only `claude`'s `--allowedTools` below
// is a CONFIRMED write-blocking flag among the four agents' own CLI
// surfaces (independent of the process-level sandbox). Issue #1081's
// earlier re-check of the other three (2026-09-05, this repo's own dev
// sandbox — see that issue's own comments for the exact commands) still
// holds and is worth keeping as documented context (inside the bwrap wrap
// codex runs with `--sandbox danger-full-access` instead, #2472: its own
// nested bwrap cannot start there, so Mullion's ro bind is the only write
// containment and its shell commands keep network access): `codex exec --sandbox
// read-only` is a REAL, accepted flag (`codex exec`'s own startup banner
// echoes back `sandbox: read-only`), but whether it actually blocks a
// write is still UNVERIFIED — this account's codex usage was rate-limited
// (quota resets 2026-09-28) before a real model turn could be driven far
// enough to try one. `agy -p` DOES now carry a `--sandbox` flag (agy
// 1.1.27; it did not when this comment was first written) but it is NOT
// usable here: without `--dangerously-skip-permissions` it auto-denies
// every tool call in headless/print mode (including the read-only ones
// this module needs — confirmed live: a tool-using prompt returns empty
// stdout, identical sandboxed and unsandboxed, i.e. this is agy's own
// permission gate, not bwrap), and WITH that flag it blocks nothing — a
// live `echo pwned > /outside/path` under `agy -p --sandbox
// --dangerously-skip-permissions` wrote the file. `buildInvocation` below
// therefore DOES pass `--dangerously-skip-permissions` (issue #1130) —
// the tool access it buys is a hard requirement for this module's own
// prompt ("your entire job is to READ the codebase"), not optional — and
// relies entirely on bwrap for containment, same as this paragraph
// describes. agy's own denial message points at a `permissions.allow`
// allow-list in `settings.json` (`command(<target>)` rules) as the closer
// analogue to `claude`'s `--allowedTools` — untried here, real follow-up
// work. `opencode run`
// (1.18.29) still has no write-restriction flag at all, confirmed against
// its own `--help` — only `--auto`, which does the opposite (auto-approves
// everything). opencode is now fail-closed on the no-bwrap fallback (#1153),
// same as agy — running unsandboxed would provide full write/exec access as
// the server user with no CLI-level restriction to fall back on. On a host
// where bwrap is usable, bwrap blocks the write at the kernel/mount-namespace
// level regardless of which CLI flag was or wasn't passed.
//
// What IS still structurally guaranteed regardless of whether bwrap is
// available on a given host, and regardless of whether any of those
// per-CLI flags hold: the diff/PR pipeline (computeScaffold →
// writeScaffoldEntries → the `setup-<slug>` worktree) never reads from,
// stages, or diffs anywhere the generation agent could have written — the
// only channel between the two is this function's own parsed stdout,
// feeding three hardcoded target paths. On a host without a usable bwrap,
// a write the agent makes ANYWHERE ELSE on disk is real (this design
// cannot prevent that on such a host), but it is never picked up by the
// machinery that produces the PR a human reviews. This structural
// guarantee is the backstop; bwrap, where available, is now real
// belt-and-suspenders on top of it, not a replacement for it.
//
// ## Why a direct one-shot subprocess call, not PtyManager/createSessionRecord
//
// Every existing agent spawn in this codebase (Task Master's claim/retry/
// review, manual terminal launches) is a full interactive PTY session
// attached via `dtach`, whose completion is observed asynchronously via
// hooks/task-reconciler polling — there is no existing "spawn one turn,
// synchronously capture its final text output" primitive to extend (grepped
// for one before writing this; none exists). Building the job-queue +
// status-polling machinery that would let generation run as a proper
// background PTY session is real, valuable follow-up work (see the PR
// description / issue tracker for the filed follow-up), but is out of
// scope for this issue's own narrowed checklist. For v1, `/setup/generate`
// blocks on a direct child_process call to the resolved agent's own
// documented non-interactive/print mode, bounded by `timeoutMs` — the
// same posture the route's own rate limit already assumes ("a real, costly
// turn", not an instant call), just made explicit here too.

import type { ExistingInstructionsMode } from "../shared/constants.js";
export type { ScaffoldConflict } from "../shared/types.js";
export { DROP_DISPOSITIONS, isDropDisposition, type DropDisposition } from "../shared/constants.js";
// Prompt text, stdout parsing, and the bwrap sandbox live in sibling modules
// (issue #3888) so this file stays under the line ceiling. Re-exported, so
// every existing importer keeps its path.
import { buildGenerationPrompt, type GenerationSeed } from "./scaffold-generate-prompt.js";
import { parseGeneratedOutput, type GeneratedScaffoldContent } from "./scaffold-generate-parse.js";
import {
  buildInvocation,
  createAgentSandboxHome,
  isSandboxCapable,
  persistAgentSandboxAuth,
  UnsupportedGenerationAgentError,
  wrapWithSandbox,
} from "./scaffold-generate-sandbox.js";
export { buildGenerationPrompt };
export type { GenerationSeed };
export {
  assessRewrite,
  GenerationOutputError,
  parseConflicts,
  parseGeneratedOutput,
} from "./scaffold-generate-parse.js";
export type { ConflictKind, GeneratedScaffoldContent } from "./scaffold-generate-parse.js";
export {
  agentSandboxWritablePaths,
  buildBwrapSmokeTestInvocation,
  buildInvocation,
  createAgentSandboxHome,
  ensureSandboxWritablePathsExist,
  isSandboxCapable,
  persistAgentSandboxAuth,
  resetSandboxCapabilityCache,
  UnsupportedGenerationAgentError,
  wrapWithSandbox,
} from "./scaffold-generate-sandbox.js";
export type {
  AgentSandboxWritablePaths,
  SandboxCapabilityProbe,
  SandboxedInvocation,
} from "./scaffold-generate-sandbox.js";

export class GenerationWorktreeError extends Error {
  constructor(detail: string) {
    super(`Could not create a scratch worktree for generation: ${detail}`);
    this.name = "GenerationWorktreeError";
  }
}

export class GenerationSpawnError extends Error {
  constructor(agentCommand: string, detail: string) {
    super(`"${agentCommand}" generation turn failed: ${detail}`);
    this.name = "GenerationSpawnError";
  }
}

/** How the generation turn treats instruction content that already exists in
 * the repo outside Mullion's own marked regions (issue #2316). `keep` is the
 * historical behavior: leave it alone. `report` also returns a list of lines
 * that contradict or duplicate the committed conventions, for a human to act
 * on. `restructure` also returns a rewritten AGENTS.md (and, optionally, text
 * moved out of it into CONTRIBUTING.md) for the human to review in the diff. */
export type { ExistingInstructionsMode };

export interface SpawnGenerationTurnOptions {
  agentCommand: string;
  cwd: string;
  prompt: string;
  timeoutMs: number;
  /** Issue #2584 — aborting terminates the agent child (execFile kills it and
   * the callback rejects), so a cancelled job does not leave its turn running. */
  signal?: AbortSignal;
  /** Issue #1133 — whether bwrap sandboxing may be applied at all, from
   * `MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED` on whichever host actually
   * spawns this turn. Optional and defaults to `true` (sandboxing stays
   * mandatory unless a caller explicitly opts out) so every existing
   * caller/test that predates this field keeps its current behavior
   * unchanged. `false` does NOT mean "bwrap is unusable" — it means the
   * wrap is skipped even when bwrap IS usable; `defaultSpawnGenerationTurn`
   * treats the two as the same "not sandboxed" outcome for the agy
   * fail-closed guard below, but keeps the two apart in its own error
   * message. */
  sandbox?: boolean;
}

export type SpawnGenerationTurn = (opts: SpawnGenerationTurnOptions) => Promise<string>;

/** The server-controlled parent directory every scratch generation
 * worktree is created under — see `runGenerationTurnInScratchWorktree`'s
 * `baseDir` comment for why it's `os.tmpdir()`-rooted and wholly unrelated
 * to the project checkout. Also the containment root
 * `defaultSpawnGenerationTurn` holds its `cwd` to. */
export function scaffoldGenerateBaseDir(): string {
  return path.join(os.tmpdir(), "mullion-scaffold-generate");
}

/** Codex's own tool-failure text when its sandbox cannot start inside ours
 * (#2472). The line has no stable prefix (codex quotes it mid-sentence), so
 * it cannot be anchored; a repo whose files contain these phrases can trip it.
 * Observed on codex's stderr (its tool transcript), which is the only stream
 * checked. */
const NESTED_SANDBOX_ERROR =
  /error building bubblewrap command|filesystem-restricted execution requires bubblewrap/i;

/** The real, production spawn — a bare, argv-array `execFile` (never a
 * shell string: the prompt embeds arbitrary repo-derived and DB-seed text,
 * so this avoids shell-injection risk entirely rather than relying on
 * quoting it correctly). Overridable via `generateScaffoldContent`'s own
 * `spawn` parameter so tests never actually invoke a real CLI/LLM call —
 * same "inject the one seam that does real I/O" shape as this codebase's
 * other externally-mockable service boundaries.
 *
 * `cwd` is `worktreeResult.path` from `createWorktree` (which itself runs
 * `isSafeAbsolutePath` on the project cwd and gates the seed through
 * `sanitizeRefComponent`, which collapses anything outside
 * `[A-Za-z0-9_.-]` to `-` and rejects empty-after-sanitize), always placed
 * under the server-controlled `scaffoldGenerateBaseDir()`. That placement
 * is enforced again here, at the spawn itself (CodeQL js/path-injection,
 * alert #303): `cwd` is `path.resolve`d and refused unless it sits
 * strictly inside `scaffoldGenerateBaseDir()`, so an agent turn — which
 * writes into its cwd — can never be pointed at the real project checkout
 * or anywhere else on disk. */
export const defaultSpawnGenerationTurn: SpawnGenerationTurn = async ({
  agentCommand,
  cwd,
  prompt,
  timeoutMs,
  signal,
  sandbox,
}) => {
  const spawnCwd = path.resolve(cwd);
  if (!spawnCwd.startsWith(scaffoldGenerateBaseDir() + path.sep)) {
    throw new GenerationSpawnError(
      agentCommand,
      `refusing to run outside the scratch generation worktree root (cwd "${cwd}")`,
    );
  }
  // `cwd` here is always the scratch generation worktree (see
  // `generateScaffoldContent` below) — never the real project checkout —
  // so it is exactly the path `wrapWithSandbox` should punch a writable
  // hole for.
  // `isSandboxCapable` only gates on whether bwrap/the kernel mechanics it
  // needs work AT ALL (see that function's own comment) — it does not
  // predict whether THIS call's specific bind set will succeed. If a
  // wrapped invocation fails for a bwrap-specific reason `isSandboxCapable`
  // didn't cover, it surfaces as an ordinary `GenerationSpawnError` rather
  // than transparently retrying unsandboxed: distinguishing "bwrap itself
  // failed to mount something" from "the agent CLI genuinely errored" isn't
  // reliably decidable from an exit code/stderr alone, so no such retry is
  // attempted here — a known, accepted limitation, not an oversight.
  //
  // Issue #1133 — `sandbox ?? true` is the config opt-out
  // (MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED). Short-circuits BEFORE
  // calling `isSandboxCapable()` when explicitly disabled: there is no
  // reason to pay for a real bwrap smoke-test probe (and no reason to log
  // its "bwrap is not usable" warning, which would be misleading here —
  // bwrap may well be usable, sandboxing was just turned off) when the
  // result would be discarded either way.
  const sandboxRequested = sandbox ?? true;
  const sandboxUsable = sandboxRequested ? await isSandboxCapable() : false;
  const { bin, args } = buildInvocation(agentCommand, prompt, { sandboxed: sandboxUsable });
  // Hermes review, PR #1152 — `--dangerously-skip-permissions` (added to
  // agy's own argv above, issue #1130) is the only flag here that GRANTS
  // tool access rather than restricting it; claude's `--allowedTools` and
  // codex's `--sandbox read-only` are real (if imperfectly verified) CLI-
  // level restrictions that still apply on this exact no-bwrap fallback.
  // Before #1130, agy was effectively inert on this fallback (it
  // auto-denied every tool call without that flag) — safe by accident, not
  // by design. Now that it has real tool access, an unsandboxed agy turn
  // has full write+exec as the server user, with only the prompt's own
  // advisory "do not create/edit/delete" instruction as a stop — on
  // arbitrary repo/seed content, a real prompt-injection surface. Fail
  // closed here rather than silently degrade the way the other two agents
  // (claude, codex) do: this specific exposure is new as of #1130's own
  // fix, so it gets a guard scoped to it. opencode's plain `run` has the
  // identical no-restriction-flag gap (this module's own header) and is
  // now also fail-closed (#1153).
  // Hermes review, PR #1152/#1164 — shared per-agent fail-closed guard for
  // agents that lack CLI-level write-restriction flags. agy's
  // --dangerously-skip-permissions (#1130) GRANTS tool access rather than
  // restricting it; opencode's plain `run` has the identical no-restriction-
  // flag gap (this module's header). Both must fail closed when bwrap is
  // unavailable or sandboxing was explicitly opted out, rather than silently
  // degrading the way claude/codex do. The map keeps the two blocks'
  // wording in one place so they can't drift apart — the per-agent params
  // are the agent name, the reason-specific explanation, and an optional
  // remedy that overrides the generic "to use this agent here" advice.
  const SANDBOX_REQUIRED_AGENTS: Record<
    string,
    { prefix: string; fallback: string; remedy?: { unusable: string; disabled: string } }
  > = {
    agy: {
      prefix: "agy requires a usable bwrap sandbox for scaffold generation",
      fallback:
        "--dangerously-skip-permissions (needed for agy to read the repo at all) would " +
        "leave it with full write/exec access as the server user and no CLI-level " +
        "restriction to fall back on. ",
    },
    opencode: {
      prefix: "opencode requires a usable bwrap sandbox for scaffold generation",
      fallback:
        "opencode run has no CLI-level write-restriction flag to fall back on, " +
        "leaving it with full write/exec access as the server user. ",
      remedy: {
        unusable:
          "Install/enable bwrap on this host, or switch to claude/codex for scaffold generation.",
        disabled:
          "Re-enable sandboxing on this host, or switch to claude/codex for scaffold generation.",
      },
    },
  };
  const agentSandboxGuard = SANDBOX_REQUIRED_AGENTS[agentCommand];
  if (!sandboxUsable && agentSandboxGuard) {
    // Issue #1133 — this guard fires identically whether bwrap is merely
    // unusable OR sandboxing was explicitly opted out via
    // MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED=false: the opt-out is not
    // an escape hatch for these agents, since bwrap is their only
    // containment once their respective unrestricted flags are in play (this
    // module's own header). The message is reason-aware purely so an
    // operator who deliberately set the opt-out isn't told to go install
    // bwrap.
    const reason = sandboxRequested
      ? "bwrap is not usable on this host"
      : "sandboxing was explicitly disabled (MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED=false)";
    const remedy = sandboxRequested
      ? (agentSandboxGuard.remedy?.unusable ??
        "Install/enable bwrap on this host to use this agent here.")
      : (agentSandboxGuard.remedy?.disabled ??
        "Re-enable sandboxing on this host (or use a different agent) to use this agent here.");
    throw new GenerationSpawnError(
      agentCommand,
      `${agentSandboxGuard.prefix} — ${reason}, and without it, ${agentSandboxGuard.fallback}` +
        remedy,
    );
  }
  let invocation = { bin, args };
  let sandboxHome:
    { fakeHome: string; writablePaths: { files: string[] }; seeded: string[] } | undefined;
  if (sandboxUsable) {
    // Create a disposable HOME inside the scratch worktree so the CLI's
    // writes (state dirs, sqlite, tmp files) land here instead of the
    // operator's real HOME. The fake HOME is seeded with auth.json from
    // the real HOME (if it exists) so the CLI can reach its model API.
    const { fakeHome, writablePaths, seeded } = createAgentSandboxHome(spawnCwd, agentCommand);
    sandboxHome = { fakeHome, writablePaths, seeded };
    // Spread dirs + files into a flat string[] — wrapWithSandbox and
    // bwrap's --bind-try don't distinguish between them.
    const homeMask = homeMaskArgs({ home: os.homedir(), agentCommand, worktreePath: spawnCwd });
    if (homeMask.length === 0) {
      console.warn("[scaffold-generate] HOME could not be masked; this turn can read it");
    }
    invocation = wrapWithSandbox(
      bin,
      args,
      spawnCwd,
      [...writablePaths.dirs, ...writablePaths.files],
      fakeHome,
      homeMask,
    );
  }
  // Built out here, not inline in the Promise executor below: CodeQL's
  // containment barrier (the `spawnCwd.startsWith` guard above) only
  // applies within the function it dominates, not inside a nested closure.
  const execOptions = {
    cwd: spawnCwd,
    env: sandboxUsable ? turnEnv(gitEnv()) : gitEnv(),
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    // execFile's abort sends one signal; SIGKILL so a CLI that traps SIGTERM
    // cannot outlive its job (and the scratch worktree removed under it).
    ...(signal ? { signal, killSignal: "SIGKILL" as const } : {}),
  };
  return new Promise<string>((resolve, reject) => {
    const child = execFile(invocation.bin, invocation.args, execOptions, (err, stdout, stderr) => {
      // Copy back any rotated auth.json from the disposable HOME to the
      // real HOME — see persistAgentSandboxAuth's own comment for why
      // this matters for single-use refresh tokens. Done on both success
      // and failure paths: a turn that crashed after rotating auth still
      // has fresh credentials worth propagating.
      if (sandboxHome) {
        // Only files this turn seeded are copied back; anything else in the
        // sandbox HOME is not ours.
        persistAgentSandboxAuth(sandboxHome.fakeHome, { files: sandboxHome.seeded });
      }
      if (err) {
        console.warn(
          "[scaffold-generate] %s generation turn failed (%s) stdout tail: %s | stderr tail: %s",
          agentLogLabel(agentCommand),
          String(describeExit(err)).replace(/[\r\n]+/g, " "),
          String(tail(stdout, FAILURE_LOG_TAIL_CHARS)).replace(/[\r\n]+/g, " "),
          String(tail(stderr, FAILURE_LOG_TAIL_CHARS)).replace(/[\r\n]+/g, " "),
        );
        reject(new GenerationSpawnError(agentCommand, describeSpawnFailure(err, stdout, stderr)));
        return;
      }
      // Codex can exit 0 after every tool call failed because its own
      // sandbox could not start inside ours (#2472). That output was written
      // without reading the repo, so refuse it. Only stderr (the tool
      // transcript) is checked, not stdout: the answer may legitimately quote
      // the phrase, e.g. a skill for this very repo.
      if (sandboxUsable && agentCommand === "codex" && NESTED_SANDBOX_ERROR.test(stderr)) {
        console.warn(
          "[scaffold-generate] %s generation turn discarded: the agent's own sandbox could not start",
          agentLogLabel(agentCommand),
        );
        reject(
          new GenerationSpawnError(
            agentCommand,
            "the agent's own sandbox could not start inside Mullion's sandbox, so it could not read the repository; the output was discarded",
          ),
        );
        return;
      }
      resolve(stdout);
    });
    // The child is never given input. An open, silent stdin pipe makes
    // `claude -p` wait 3 s and print a "no stdin data received" warning.
    // An instantly-dead child makes the write end of stdin fail with EPIPE;
    // without a listener that surfaces as an unhandled 'error' event.
    child?.stdin?.on?.("error", () => {});
    child?.stdin?.end();
  });
};

/** The `outcome`-discriminated result `/internal/run-generation-turn`

/** Issue #2535 — wraps a spawn so the turn must prove it could read the
 * repository: a canary file is placed in its cwd (see scaffold-canary.ts) and
 * the output is rejected unless it echoes the content. Applied to the real
 * spawn only; a test double never reads the file. */
export function withReadCanary(inner: SpawnGenerationTurn): SpawnGenerationTurn {
  return async (turn) => {
    let canary: ReturnType<typeof placeCanary>;
    try {
      canary = placeCanary(turn.cwd, scaffoldGenerateBaseDir());
    } catch (err) {
      // Typed, so /internal/run-generation-turn answers 200 + outcome, not a 500;
      // a spawn error because the turn could not start, not a worktree problem.
      throw new GenerationSpawnError(
        turn.agentCommand,
        `could not place the read canary: ${String(err)}`,
      );
    }
    const stdout = await inner({ ...turn, prompt: canary.withInstruction(turn.prompt) });
    const verified = canary.verify(stdout);
    if (verified === null)
      throw new GenerationSpawnError(turn.agentCommand, CANARY_MISSING_MESSAGE);
    return verified;
  };
}

export interface RunGenerationTurnInScratchWorktreeOptions {
  /** The REAL project checkout — the generation worktree is branched off
   * `baseRef`, exactly like preview/apply's own scratch worktree, but is a
   * separate `git worktree add` (own path, own branch), never the same
   * directory as the `setup-<slug>` one preview/apply use. */
  cwd: string;
  slug: string;
  baseRef: string;
  agentCommand: string;
  prompt: string;
  timeoutMs: number;
  /** Issue #2584 — forwarded to the spawn; abort kills the agent child. */
  signal?: AbortSignal;
  /** Issue #1133 — forwarded verbatim to `spawn`'s own `sandbox` option;
   * see `SpawnGenerationTurnOptions.sandbox`'s doc comment. Each caller
   * (the primary for a LOCAL_HOST_ID project, `/internal/run-generation-turn`'s
   * agent-side handler for a remote one) resolves this from ITS OWN
   * `app.config.MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED` before calling
   * in — this function has no `app` to read that from itself. */
  sandbox?: boolean;
  /** Test-only seam — production always omits this and gets
   * `defaultSpawnGenerationTurn`. Never settable over the wire: the new
   * `/internal/run-generation-turn` route (issue #1101) always omits it
   * too, for the same reason — letting a caller choose what actually
   * executes here would defeat the sandboxing this function's own spawn
   * step applies. */
  spawn?: SpawnGenerationTurn;
  /**
   * Runs after the turn returns and BEFORE the scratch worktree is torn
   * down (issue #2932). The cited-path check has to see the directory the
   * agent read; the `finally` below removes it before this function returns.
   */
  onBeforeTeardown?: (worktreePath: string, stdout: string) => void | Promise<void>;
}

/**
 * The worktree-lifecycle + sandboxed-spawn core this module's header
 * describes: stands up a disposable scratch worktree OUTSIDE `cwd`'s own
 * directory tree, runs one generation turn inside it, and always tears the
 * worktree (and its branch) down again before returning or throwing — see
 * this module's header for why that's the actual write-scope enforcement,
 * not just tidiness.
 *
 * Issue #1101 factors this out of `generateScaffoldContent` (which still
 * calls it directly, unchanged, for a `LOCAL_HOST_ID` project) so
 * `/internal/run-generation-turn`'s own agent-side handler — which runs
 * this SAME logic on a remote-hosted project's own filesystem — calls the
 * IDENTICAL create -> sandboxed-spawn -> teardown implementation rather
 * than a hand-duplicated copy. That reuse is what carries `wrapWithSandbox`/
 * `isSandboxCapable`/`agentSandboxWritablePaths`/
 * `ensureSandboxWritablePathsExist` to the remote path too — every one of
 * them already runs unconditionally inside `defaultSpawnGenerationTurn`,
 * which this function calls via the same `spawn` seam
 * `generateScaffoldContent` always used.
 */
export async function runGenerationTurnInScratchWorktree(
  opts: RunGenerationTurnInScratchWorktreeOptions,
): Promise<string> {
  const spawn = opts.spawn ?? withReadCanary(defaultSpawnGenerationTurn);

  // Unique per call, not `gen-<slug>` — unlike preview/apply's own
  // `setup-<slug>` worktree (deliberately STABLE so a re-preview reuses
  // it), this scratch worktree is torn down in the `finally` below before
  // this function ever returns, so there is no "reuse the live one"
  // concept here at all. A stable seed would instead risk a leftover
  // directory from a crashed/killed prior run colliding with the next
  // `createWorktree` call ("a branch/path already exists") — a random
  // suffix sidesteps that entirely rather than adding stale-worktree
  // detection for a path nothing is ever meant to reuse.
  const seed = `gen-${opts.slug}-${randomUUID().slice(0, 8)}`;
  // `baseDir` deliberately outside `opts.cwd` entirely — see this module's
  // header for why placement (not just teardown) is part of gap #2's
  // enforcement. `os.tmpdir()` rather than a fixed repo-relative path: no
  // relationship to `opts.cwd` at all, so there is nothing for a relative
  // `cd ../..` inside the generation worktree to walk back into. This
  // holds identically for a remote-hosted project too (issue #1101):
  // `os.tmpdir()` here resolves against whichever process actually runs
  // this function — this module's own process for `LOCAL_HOST_ID`, or the
  // remote agent's own process when called from
  // `/internal/run-generation-turn`'s handler — so the "wholly unrelated
  // part of the filesystem" property is never diluted by threading a
  // caller-supplied `baseDir` across the wire (which would also have
  // reopened the exact PROJECTS_ROOTS-containment question every other
  // `/internal/*` path argument in this codebase is deliberately held to).
  const baseDir = scaffoldGenerateBaseDir();
  const worktreeResult = await createWorktree({
    cwd: opts.cwd,
    baseRef: opts.baseRef,
    seed,
    baseDir,
  });
  if (!worktreeResult.created || !worktreeResult.path || !worktreeResult.branch) {
    throw new GenerationWorktreeError(
      worktreeResult.detail ?? `could not create a scratch worktree (${worktreeResult.reason})`,
    );
  }
  const { path: worktreePath, branch } = worktreeResult;

  try {
    const stdout = await spawn({
      agentCommand: opts.agentCommand,
      cwd: worktreePath,
      prompt: opts.prompt,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      sandbox: opts.sandbox,
    });
    if (opts.onBeforeTeardown) await opts.onBeforeTeardown(worktreePath, stdout);
    return stdout;
  } finally {
    await removeWorktree(worktreePath, opts.cwd);
    await deleteBranch(opts.cwd, branch, { force: true }).catch(() => {
      // Best-effort — a leftover disposable branch from a scratch
      // generation worktree is untidy, never unsafe: the random suffix
      // above means it never collides with a later `/setup/generate` call.
    });
  }
}

export interface GenerateScaffoldContentOptions {
  app: FastifyInstance;
  hostId: string;
  /** The REAL project checkout — the generation worktree is branched off
   * its resolved base ref, exactly like preview/apply's own scratch
   * worktree, but is a separate `git worktree add` (own path, own branch),
   * never the same directory as the `setup-<slug>` one preview/apply use. */
  cwd: string;
  slug: string;
  agentCommand: string;
  seed: GenerationSeed;
  hasSkill: boolean;
  hasReviewer: boolean;
  hasScaffoldRegion: boolean;
  /** Issue #2316 — absent means "keep" (the historical behavior). */
  existingInstructions?: ExistingInstructionsMode;
  /** The conventions text Mullion will commit; shown to the agent in
   * `report`/`restructure`. */
  conventionsText?: string;
  /** The repo's current AGENTS.md, for `assessRewrite`. */
  originalAgentsMd?: string;
  /** Issue #2933 — CLAUDE.md, so a commands table that lives only there is seen. */
  originalClaudeMd?: string;
  /** Issue #2320 — skill and reviewer already exist and are not being
   * refreshed: ask only for the region paragraph and the instructions output.
   * Ignored (treated as false) for `keep`. */
  instructionsOnly?: boolean;
  /** Issue #2473 — the scaffold excludes the skill and reviewer, so the turn
   * is asked for the instructions item alone (no skill, reviewer or pointer
   * paragraph). Requires a non-"keep" `existingInstructions`. */
  excludeSkillAndReviewer?: boolean;
  timeoutMs?: number;
  /** Issue #2584 — aborts the turn (LOCAL_HOST_ID only: a remote agent's
   * `/internal/run-generation-turn` request is not cancellable yet, so a
   * cancelled remote job is abandoned rather than killed). */
  signal?: AbortSignal;
  /** Issue #1133 — LOCAL_HOST_ID only. The route resolves this from ITS
   * OWN `app.config.MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED` and passes
   * it in (`opts.app` here is only ever used for `resolveHostBaseRef`/
   * `viaRemote`, never read directly by this function — see the
   * `fakeApp`/"never touched on the LOCAL_HOST_ID path" comment on this
   * function's own test suite). For a remote host, this is deliberately
   * NOT forwarded — `/internal/run-generation-turn`'s agent-side handler
   * reads the REMOTE agent's own config instead, the same "each host reads
   * its own app.config" split `RunGenerationTurnInScratchWorktreeOptions.sandbox`'s
   * doc comment describes. */
  sandbox?: boolean;
  /** Test-only seam, and LOCAL_HOST_ID only (see
   * `RunGenerationTurnInScratchWorktreeOptions.spawn`'s own doc comment for
   * why it can't and doesn't extend to a remote host) — production always
   * omits this and gets `defaultSpawnGenerationTurn`. */
  spawn?: SpawnGenerationTurn;
}

/**
 * Runs one read-only generation turn and returns the parsed
 * skill/reviewer/scaffold-region content — on whichever host owns
 * `opts.cwd` (issue #1101). For `LOCAL_HOST_ID`, calls
 * `runGenerationTurnInScratchWorktree` directly, in this process. For a
 * remote host, dispatches to the new `/internal/run-generation-turn` route
 * (via `RemoteHostClient.sessions.runGenerationTurn`), which runs the
 * IDENTICAL `runGenerationTurnInScratchWorktree` on the agent's own
 * filesystem instead — see that function's own doc comment for why this is
 * genuine reuse, not a parallel implementation. Always tears the scratch
 * worktree (and its branch) down on whichever host actually created it
 * before returning or throwing — see this module's header for why that's
 * the actual write-scope enforcement, not just tidiness.
 */
export async function generateScaffoldContent(
  opts: GenerateScaffoldContentOptions,
): Promise<GeneratedScaffoldContent> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS;

  // Validate before paying for a worktree (or, for a remote host, a network
  // round trip) at all — an unsupported agent should fail fast, not after
  // standing up (and then tearing down) a scratch checkout for nothing.
  buildInvocation(opts.agentCommand, "");

  const baseRefResult = await resolveHostBaseRef(opts.app, opts.hostId, opts.cwd);
  const baseRef =
    baseRefResult.ok && baseRefResult.value.baseRef ? baseRefResult.value.baseRef : "HEAD";

  const nonKeep = (opts.existingInstructions ?? "keep") !== "keep";
  const noPointer = opts.excludeSkillAndReviewer === true && nonKeep;
  const instructionsOnly =
    noPointer || (opts.instructionsOnly === true && opts.hasSkill && opts.hasReviewer && nonKeep);
  const prompt = buildGenerationPrompt({
    slug: opts.slug,
    seed: opts.seed,
    hasSkill: opts.hasSkill,
    hasReviewer: opts.hasReviewer,
    hasScaffoldRegion: opts.hasScaffoldRegion,
    existingInstructions: opts.existingInstructions,
    conventionsText: opts.conventionsText,
    instructionsOnly,
    noPointer,
  });

  let raw: string;
  let sandboxed: boolean;
  let canary = true;
  // Set on the local path, where the worktree is still alive inside
  // onBeforeTeardown. The remote path carries the same answer as
  // `remoteCited`, snapshotted on the agent before ITS teardown.
  let checked: { possiblyGeneric: boolean; missingCitedPaths?: MissingCitedPaths } | undefined;
  let remoteCited: Array<{ path: string; exists: boolean }> | undefined;
  if (!opts.hostId || opts.hostId === LOCAL_HOST_ID) {
    raw = await runGenerationTurnInScratchWorktree({
      cwd: opts.cwd,
      slug: opts.slug,
      baseRef,
      agentCommand: opts.agentCommand,
      prompt,
      timeoutMs,
      signal: opts.signal,
      sandbox: opts.sandbox,
      spawn: opts.spawn,
      onBeforeTeardown: (worktreePath, stdout) => {
        const parsedNow = parseGeneratedOutput(stdout, opts.slug, {
          mode: opts.existingInstructions,
          originalAgentsMd: opts.originalAgentsMd,
          instructionsOnly,
          noPointer,
        });
        const result = validateGenerationOutput(parsedNow, worktreePath);
        checked = {
          possiblyGeneric: result.possiblyGeneric,
          ...(result.missingCitedPaths ? { missingCitedPaths: result.missingCitedPaths } : {}),
        };
      },
    });
    // Issue #1144, #1159 — determine sandboxed status for the local path.
    // The config opt-out short-circuits before isSandboxCapable() in
    // defaultSpawnGenerationTurn, so the same logic applies here.
    const sandboxRequested = opts.sandbox !== false;
    sandboxed = sandboxRequested && (await isSandboxCapable());
  } else {
    // `viaRemote` (host-git.ts) — same HostRequestError/HostUnreachableError
    // mapping every other host-aware primitive in this codebase reuses. Its
    // `"unsupported"` reason here means a 404 from the agent — an old build
    // predating this route entirely (version skew), not "this agentCommand
    // isn't supported" (that's `GenerationTurnResult`'s own
    // `"unsupported-agent"` outcome below, carried inside a successful
    // `ok: true` response instead — see that type's own doc comment for
    // why).
    const result = await viaRemote(
      opts.app,
      opts.hostId,
      (client) =>
        client.sessions.runGenerationTurn(
          opts.cwd,
          opts.slug,
          baseRef,
          opts.agentCommand,
          prompt,
          timeoutMs,
        ),
      "scaffold",
    );
    if (!result.ok) {
      throw new GenerationSpawnError(
        opts.agentCommand,
        result.reason === "unsupported"
          ? "This host's agent build doesn't support generating scaffold content remotely yet — update the agent build (see issue #1101)."
          : result.detail,
      );
    }
    const turn = result.value;
    if (turn.outcome === "unsupported-agent") {
      throw new UnsupportedGenerationAgentError(opts.agentCommand);
    }
    if (turn.outcome === "worktree-error") throw new GenerationWorktreeError(turn.detail);
    if (turn.outcome === "spawn-error")
      throw new GenerationSpawnError(opts.agentCommand, turn.detail);
    raw = turn.stdout;
    sandboxed = turn.sandboxed ?? false;
    canary = turn.canary === true;
    // Absent on an agent that predates #2932: fall back to the checkout,
    // which is the old (wrong-when-behind) behavior.
    remoteCited = turn.citedPaths;
  }

  const parsed = parseGeneratedOutput(raw, opts.slug, {
    mode: opts.existingInstructions,
    originalAgentsMd: opts.originalAgentsMd,
    instructionsOnly,
    noPointer,
  });
  const commandConflict =
    opts.existingInstructions === "restructure"
      ? commandsTableConflict([opts.originalAgentsMd, opts.originalClaudeMd], parsed.agentsMdBody)
      : undefined;
  // On an instructions-only pass only the region paragraph is agent-produced
  // (the skill and reviewer fields are absent), and it is still worth checking
  // for fabricated paths. Local already checked the live worktree; remote
  // uses the snapshot the agent took before tearing its worktree down.
  const { possiblyGeneric, missingCitedPaths } =
    checked ??
    validateGenerationOutput(
      parsed,
      opts.cwd,
      remoteCited?.length
        ? new Map(remoteCited.map((entry) => [entry.path, entry.exists]))
        : undefined,
    );
  return {
    ...parsed,
    ...(commandConflict ? { conflicts: [...(parsed.conflicts ?? []), commandConflict] } : {}),
    sandboxed,
    canary,
    possiblyGeneric,
    ...(missingCitedPaths ? { missingCitedPaths } : {}),
  };
}

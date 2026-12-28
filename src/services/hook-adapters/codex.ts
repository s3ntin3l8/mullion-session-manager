import { toolNodePath } from "../agent-exe.js";
import type { ResolvedMcpServer } from "../../shared/mcp-servers.js";
import { readFileSync, mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HookAdapterContext, HookAgentAdapter, HookLaunchPlan } from "./types.js";
import { codexModelTier } from "./delegation.js";
import {
  shellQuote,
  tomlString as posixTomlString,
  resolveMcpServerPath,
  buildModelFlag,
  SHELL_METACHARACTERS_RE,
  standardPromptFraming,
  mcpConfirmOn,
  resolveExtraMcpServers,
  parseLastDottedVersion,
} from "./shared.js";
import {
  ensureForwarderShim,
  forwarderHookCommand,
  isForwarderHookCommand,
} from "./forwarder-shim.js";
import { installBundleSkills, uninstallBundleSkills } from "./mullion-bundle.js";
import { writeUserConfig } from "./write-user-config.js";

// Every string in a `-c` value goes through this. On Windows the launch is
// `bash.exe -lc "<command>"`, and Git Bash's reading of that command line turns
// `\\` into `\`, so an ordinary escaped path reached Codex with single
// backslashes and it exited at startup on the invalid TOML. Backslash, both
// quotes and control characters are written as `\uXXXX` there instead: the
// text then holds only single backslashes, each before a `u`, and Codex still
// decodes the exact path. It has to: Windows trust lookup compares the key to
// the backslash path (ignoring ASCII case only), so a forward-slash key parses
// but trusts nothing. The apostrophe is encoded although TOML allows it:
// `shellQuote` would turn a literal one into `'\''`, putting a backslash and
// quotes back on the command line.
function tomlString(value: string): string {
  if (process.platform !== "win32") return posixTomlString(value);
  const escaped = value.replace(
    // eslint-disable-next-line no-control-regex
    /[\\"'\u0000-\u001f\u007f]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `"${escaped}"`;
}

// Codex adapter (issue #252). Unlike Claude Code/OpenCode, its HOOKS
// wiring is NOT an ephemeral, per-session injection — verified this PR
// against the real installed Codex CLI and its own hook documentation,
// both facts the original plan got wrong:
//
// 1. `CODEX_HOME` is not a surgical "relocate just the hooks" knob like
//    OpenCode's `OPENCODE_CONFIG_DIR` — it relocates EVERYTHING (auth,
//    model config, MCP servers, trusted-project state, history). Pointing
//    it at a fresh per-session scratch directory breaks Codex outright
//    (`codex doctor` reports "no Codex credentials were found" against an
//    empty CODEX_HOME) — not a graceful degradation, a broken agent.
// 2. Even with a real, populated config, Codex requires an explicit,
//    interactive one-time trust decision (`/hooks`) before ANY non-managed
//    command hook — including one Mullion generates — is allowed to run.
//    "Managed" hooks that skip this review require an enterprise
//    `requirements.toml` deployed via MDM/system tooling, not writable by
//    an ordinary user process. The only non-interactive bypass is
//    `--dangerously-bypass-hook-trust` — a flag that disables the trust
//    review GLOBALLY for that invocation, including for any hooks a cloned
//    repo's own `.codex/hooks.json` ships (a real unreviewed-code-exec
//    vector for a tool whose job is running agents against arbitrary
//    repos). Not used here, on purpose — see issue #252 for the fuller
//    writeup.
//
// Given both, hooks follow the SAME "managed, reversible install" pattern
// the plan already approved for agy/OpenCode-fallback (not the plan's
// original "pure env, no argv edit, no managed install" bullet for Codex,
// which was written before either fact above was verified — see issue #880
// below for the ONE thing that bullet still turned out right about: the
// MCP server, added later, genuinely is ephemeral argv): an idempotent,
// Mullion-owned merge into the user's REAL `~/.codex/hooks.json` (never a
// throwaway scratch file), keyed off a fixed forwarder-shim path
// (forwarder-shim.ts) so re-running this on every launch only ever replaces
// Mullion's OWN group — any other hooks the user has configured themselves
// are left completely untouched. Real
// CODEX_HOME (auth/config/MCP) stays intact, and because trust is recorded
// against the REAL, stable home rather than a fresh-per-session one, a
// one-time `/hooks` trust grant persists across every future
// Mullion-launched Codex session — it just isn't automatic. Until a user
// grants that trust, these hooks are silently skipped and Codex behaves
// exactly as it does today. UPDATE (follow-up to #275, gap #1 — issue #259):
// the PTY-parsed attention channel is NOT unconditionally "unaffected either
// way" as originally written here — pty-manager.ts's Session.tick() disables
// its own fast byte-driven silence guess for any `hooksActive` session on
// the assumption the matched adapter's hook actually fires, which is exactly
// false for an untrusted Codex session. That gap is closed by the
// `hooksProven` latch (see pty-manager.ts): a session that's merely
// `hooksActive` but has never actually delivered a hook message (this
// untrusted-Codex case) retains the fast byte-driven detection instead of
// silently downgrading to the much slower 60s fallback watchdog — so the net
// effect described here (Codex behaves as it does without Mullion hooks)
// now genuinely holds for attention detection too, not just for the hooks
// themselves.
//
// Issue #880 — the MCP server (`mcp__mullion__*` tools) is the ONE part of
// this adapter that IS ephemeral, and deliberately so: see
// buildCodexMcpFlags' own doc comment for the two reasons (the
// managedInstall/config-read-at-startup race, and not wanting a per-session
// token in the user's persistent config.toml) it doesn't follow hooks.json's
// managed-write pattern. No `/hooks`-equivalent trust gate exists for it —
// confirmed live against a real interactive session — so there is nothing
// to grant and nothing to remove; `### Removing managed hooks`
// (docs/agent-hooks.md) has no Codex-MCP entry for exactly that reason.
//
// `Stop`, `SessionStart`, `SessionEnd`, `PermissionRequest`, `UserPromptSubmit`,
// `PostToolUse` (apply_patch + Bash matchers), `PreCompact`, `PostCompact`,
// `SubagentStart`, and `SubagentStop` are registered.
//
// PermissionRequest is ALSO the blocking permission-approval channel (issue
// #264, same rescope as Claude Code's — see hook-adapters/claude-code.ts's
// file header). Confirmed live against installed codex-cli 0.149.0 (a real
// interactive session, --dangerously-bypass-hook-trust for verification
// only): the hook fires with a real `tool_name`/`tool_input` payload,
// tolerates a timeout well past SessionEnd's separate 1s/3s cap (nothing
// else in Codex's own hook timeout defaults to below 600s), and its
// `hookSpecificOutput.decision.{behavior,message}` reply shape is
// byte-identical to Claude Code's — allow/deny/no-reply-at-all (falls
// through to Codex's own native prompt) all verified. See
// forwarder-core.mjs's mapCodexPermissionRequest/formatGateDecision.
//
// PreCompact/PostCompact/SubagentStart/SubagentStop (issue: extend surfaced
// session statuses) were added once codex-cli 0.149.0's own embedded hook
// I/O schemas confirmed real equivalents to Claude Code's — a previous
// revision of this file left them unregistered, unverified whether Codex's
// hook surface even had them. SubagentStart/SubagentStop payloads carry
// `agent_id`/`agent_type` (required for Start, required for Stop too), and
// PostToolUse's own schema carries the same pair optionally — confirming
// Codex's hook payloads support the same agent-attribution envelope Claude
// Code's do (Phase 5, Track A — see forwarder-core.mjs's applyAgentEnvelope,
// now applied to mapCodexEvent's output too).

const CODEX_COMMAND_RE = /^(?:\S*\/)?codex(?:\s|$)/;
// SHELL_METACHARACTERS_RE (shared.js) — unlike claude-code.ts's matcher,
// this one is NOT applied in `matches()` below. It gates only
// `commandTransform`'s MCP `-c` flags (issue #880) — see that function's
// own comment for why a chained/piped/redirected command should still
// match this adapter (and still get hooks.json/bundle-skills) even when
// it's not safe to also append an argv flag.

export interface CodexHookGroup {
  matcher?: string;
  hooks?: Array<{ command?: unknown; [key: string]: unknown }>;
  [key: string]: unknown;
}

export interface CodexHooksFile {
  hooks?: Record<string, CodexHookGroup[]>;
  [key: string]: unknown;
}

// Hermes review, PR #908 — `timeoutSeconds`/`statusMessage` take an options
// object, not two more trailing positionals: a 4-positional signature would
// force the PermissionRequest call site below to pass an explicit
// `undefined` for `matcher` just to reach them, which is an easy
// `timeoutSeconds`/`statusMessage` transposition waiting to happen.
function hookGroup(
  kind: string,
  matcher?: string,
  options?: { timeoutSeconds?: number; statusMessage?: string },
) {
  return {
    ...(matcher ? { matcher } : {}),
    hooks: [
      {
        type: "command" as const,
        command: forwarderHookCommand("codex", kind),
        // Shown to the user when they review this hook via Codex's own
        // `/hooks` trust UI — makes clear what it is and that it's safe to
        // remove, without requiring them to go read this file's source.
        // `PermissionRequest` overrides this with an actionable message
        // (see its own registration below) since Codex renders it live,
        // in the terminal, for the full duration the hook blocks — the
        // ONLY in-terminal signal a gate parked behind an already-pending
        // one has (issue tracked alongside the "concurrent gates" fix).
        statusMessage:
          options?.statusMessage ??
          "Mullion agent-hook forwarder — safe to remove, see docs/agent-hooks.md",
        timeout: options?.timeoutSeconds ?? 10,
      },
    ],
  };
}

// Issue #264 — a blocking permission decision needs long enough for an
// actual human to notice the amber review indicator and click
// Approve/Deny, not just enough to stop a wedged process (see hookGroup's
// own 10s default for the fire-and-forget hooks). Confirmed live (installed
// codex-cli 0.149.0) that PermissionRequest tolerates a timeout well past
// this — 300s stays comfortably under Mullion's own server-side timeout
// (hooks.ts's GATE_TIMEOUT_MS, 290s) controlling the fall-through, same
// reasoning as Claude Code's PERMISSION_REQUEST_TIMEOUT_SECONDS.
const PERMISSION_REQUEST_TIMEOUT_SECONDS = 300;

// Issue #3174 — a `Stop` is the one hook the forwarder retries (a refused
// Stop is dropped otherwise, and the finished headless worker it belongs to
// then looks unfinished until its budget expires). The forwarder's own
// retry sequence takes at most ~97s in the worst case (67s of waiting between
// its six attempts, plus up to 5s for each attempt itself — see
// STOP_RETRY_DELAYS_MS in src/hooks/forwarder-delivery.mjs), so the hook
// timeout has to sit above that bound — an agent that killed the hook at its
// own 10s timeout would cut the retry sequence short and lose the Stop
// exactly as before.
const STOP_HOOK_TIMEOUT_SECONDS = 120;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True if `group`'s command matches the CURRENT shape `hookGroup()` produces
 * on `platform` (forwarder-shim.ts's isForwarderHookCommand, anchored start to
 * end — Hermes review, PR #464: a user's own multi-part command that merely
 * MENTIONS the shim filename must not false-positive as Mullion's own).
 *
 * The shim path is a host-wide constant (`resolveForwarderShimPath()`), so "the
 * group Codex granted trust against" and "the group this release would write"
 * are the same thing for every post-fix group, keyed only by `kind`. Exported
 * for codex-trust.ts, which needs the same "is this Mullion's CURRENT group"
 * test to locate the group whose Codex `/hooks` trust status it's checking. */
export function isCurrentMullionGroup(
  group: CodexHookGroup,
  kind: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (group.hooks ?? []).some(
    (entry) =>
      typeof entry.command === "string" &&
      isForwarderHookCommand(entry.command, "codex", kind, platform),
  );
}

/** True if `group`'s command matches the shape a PRE-shim Mullion release
 * wrote — a quoted execPath, a quoted path ending in `forwarder.mjs` with
 * nothing else around it, then a literal ` codex <kind>` tail, anchored
 * start to end. Kept verbatim (including its own `[^"]*`-doesn't-understand-
 * `\"`-escaping caveat, see the #460/#464 history this predicate
 * originally addressed) purely so THIS release still recognizes and prunes
 * a group an older release wrote, during the one-time migration to the
 * shim shape. Used only by `isMullionOwnedByAnyRelease`'s pruning — never
 * by codex-trust.ts, which only ever needs to find the CURRENT group. */
function isLegacyMullionGroup(group: CodexHookGroup, kind: string): boolean {
  const pattern = new RegExp(`^"[^"]*"\\s+"[^"]*forwarder\\.mjs"\\s+codex ${escapeRegExp(kind)}$`);
  return (group.hooks ?? []).some(
    (entry) => typeof entry.command === "string" && pattern.test(entry.command),
  );
}

/** True if `group` is a Mullion-written group in EITHER the shim-based shape
 * (POSIX, or Windows' PowerShell one) or a pre-shim release's
 * `forwarder.mjs`-based shape.
 * `mergeCodexHooks`'s prune step uses this (not `isCurrentMullionGroup`
 * alone) so re-running the merge cleans up every past release's group —
 * including ones from before this shim migration — rather than leaving a
 * stale legacy group in place alongside the new one (the original #460
 * bug, which this same broadening once fixed for the pre-shim path
 * migration and must keep fixing across this one too). */
function isMullionOwnedByAnyRelease(group: CodexHookGroup, kind: string): boolean {
  // "linux" also covers the POSIX string earlier releases wrote on Windows,
  // which Codex there cannot run.
  return (
    isCurrentMullionGroup(group, kind, "linux") ||
    isCurrentMullionGroup(group, kind, "win32") ||
    isLegacyMullionGroup(group, kind)
  );
}

/** Where Codex keeps its real, non-ephemeral home — see the file header for
 * why this can never be a per-session scratch dir. Exported so codex-trust.ts
 * resolves the exact same `hooks.json`/`config.toml` this adapter writes to. */
export function resolveCodexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

function mergeCodexHooks(): void {
  const codexHome = resolveCodexHome();
  const hooksPath = path.join(codexHome, "hooks.json");

  // Issue: host-global hook config collision — installs the fixed,
  // host-stable forwarder shim BEFORE writing any command that references
  // it, same independently-guarded, log-and-continue posture as agy.ts's
  // mergeAgyHooks (a failure here must not skip the hooks.json write below
  // — the emitted commands' fail-open guard makes a missing shim degrade
  // to a safe no-op, never a reason to leave the OLD, checkout-specific
  // command in place). See forwarder-shim.ts's header.
  try {
    ensureForwarderShim();
  } catch (err) {
    console.error({ err }, "mergeCodexHooks: failed to install forwarder shim, continuing anyway");
  }

  let existing: CodexHooksFile = {};
  try {
    existing = JSON.parse(readFileSync(hooksPath, "utf8")) as CodexHooksFile;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      // A file present but unparseable is a file we must not blindly
      // overwrite — bail without writing anything rather than risk
      // corrupting the user's real Codex config. Logged by
      // applyHookAdapters' managedInstall error handling.
      throw new Error(`cannot parse existing ${hooksPath}, leaving it untouched`, { cause: err });
    }
  }

  const hooks: Record<string, CodexHookGroup[]> = { ...(existing.hooks ?? {}) };

  // Filtering on isMullionOwnedByAnyRelease (not isCurrentMullionGroup) here
  // is the #460 fix: it prunes every past release's Mullion-owned group —
  // both the current shim shape and any pre-shim `forwarder.mjs` shape — not
  // just the current one, so hooks.json never accumulates a duplicate group
  // (and therefore a duplicate hook firing) per release that has ever
  // installed hooks on this host. See that function's doc comment for why
  // codex-trust.ts must keep using isCurrentMullionGroup instead.
  hooks.Stop = [
    ...(hooks.Stop ?? []).filter((g) => !isMullionOwnedByAnyRelease(g, "Stop")),
    hookGroup("Stop", undefined, { timeoutSeconds: STOP_HOOK_TIMEOUT_SECONDS }),
  ];
  hooks.SessionStart = [
    ...(hooks.SessionStart ?? []).filter((g) => !isMullionOwnedByAnyRelease(g, "SessionStart")),
    // No matcher — fires on all SessionStart sources (startup/resume/clear/
    // compact). The forwarder extracts the `source` field from the payload
    // when present.
    hookGroup("SessionStart"),
  ];
  hooks.SessionEnd = [
    ...(hooks.SessionEnd ?? []).filter((g) => !isMullionOwnedByAnyRelease(g, "SessionEnd")),
    // Codex's SessionEnd hook timeout defaults to 1s and supports up to 3s.
    // 3s is generous enough for a local socket round trip.
    {
      hooks: [
        {
          type: "command" as const,
          command: forwarderHookCommand("codex", "SessionEnd"),
          timeout: 3,
        },
      ],
    },
  ];
  hooks.PermissionRequest = [
    ...(hooks.PermissionRequest ?? []).filter(
      (g) => !isMullionOwnedByAnyRelease(g, "PermissionRequest"),
    ),
    // No matcher — fires for ALL tools that trigger a permission dialog,
    // giving us a deterministic "agent needs user input" signal regardless
    // of tool type. Also the blocking permission-approval channel (issue
    // #264) — needs the long timeout, not the fire-and-forget default.
    //
    // Own statusMessage, not hookGroup's shared default: Codex renders this
    // string live, in the terminal, for as long as this hook blocks (up to
    // PERMISSION_REQUEST_TIMEOUT_SECONDS). It is the ONLY affordance a gate
    // has in the terminal when Mullion's own single-gate-per-session model
    // has already parked it behind a concurrent one that fell through to
    // Codex's native prompt instead — investigated live against a stuck
    // branchDAM session where the user approved the *other* concurrent
    // request in the TUI and had no indication a second one was still
    // waiting on a decision only reachable from the Mullion UI.
    hookGroup("PermissionRequest", undefined, {
      timeoutSeconds: PERMISSION_REQUEST_TIMEOUT_SECONDS,
      statusMessage:
        "Mullion is holding this approval — open Mullion and Approve/Deny it there (see docs/agent-hooks.md)",
    }),
  ];
  hooks.UserPromptSubmit = [
    ...(hooks.UserPromptSubmit ?? []).filter(
      (g) => !isMullionOwnedByAnyRelease(g, "UserPromptSubmit"),
    ),
    // No matcher support for UserPromptSubmit (per Codex docs).
    hookGroup("UserPromptSubmit"),
  ];
  hooks.PostToolUse = [
    ...(hooks.PostToolUse ?? []).filter((g) => !isMullionOwnedByAnyRelease(g, "PostToolUse")),
    hookGroup("PostToolUse", "apply_patch"),
    // Issue: sidebar worktree detection — register a Bash matcher so the
    // forwarder receives Bash PostToolUse events and can detect git worktree
    // add commands and forward cwd changes. Currently a no-op for file_change
    // output (mapCodexPostToolUse only handles apply_patch); the Bash matcher
    // is also registered for future payload-shape verification against a live
    // Codex hook firing (tracked as part of issue #264).
    hookGroup("PostToolUse", "Bash"),
  ];
  // Issue: extend surfaced session statuses (Codex parity) — confirmed live
  // against installed codex-cli 0.149.0's own embedded hook I/O schemas
  // (`pre-compact.command.input`/`post-compact.command.input`/
  // `subagent-start.command.input`/`subagent-stop.command.input`) that Codex
  // has real equivalents of Claude Code's PreCompact/PostCompact/
  // SubagentStart/SubagentStop, contradicting CODEX_EMITS's previous "hasn't
  // been verified to have them" caveat. All four are fire-and-forget,
  // observational only.
  hooks.PreCompact = [
    ...(hooks.PreCompact ?? []).filter((g) => !isMullionOwnedByAnyRelease(g, "PreCompact")),
    hookGroup("PreCompact"),
  ];
  hooks.PostCompact = [
    ...(hooks.PostCompact ?? []).filter((g) => !isMullionOwnedByAnyRelease(g, "PostCompact")),
    hookGroup("PostCompact"),
  ];
  hooks.SubagentStart = [
    ...(hooks.SubagentStart ?? []).filter((g) => !isMullionOwnedByAnyRelease(g, "SubagentStart")),
    hookGroup("SubagentStart"),
  ];
  hooks.SubagentStop = [
    ...(hooks.SubagentStop ?? []).filter((g) => !isMullionOwnedByAnyRelease(g, "SubagentStop")),
    hookGroup("SubagentStop"),
  ];

  mkdirSync(codexHome, { recursive: true });
  writeUserConfig(hooksPath, `${JSON.stringify({ ...existing, hooks }, null, 2)}\n`);
}

// Codex's own global skill-scope directory, per skills.ts's globalSkillDirs
// table (`agentsSkills = expandHome("~/.agents/skills")`, entry for
// agent: "codex") — verified this session (S6 spike, plan doc) that the
// installed codex CLI genuinely reads a skill placed there. Distinct from
// agy's own global root below (agy does NOT read this path at all — see
// mullion-bundle.ts's installBundleSkills doc comment).
export function resolveCodexAgentsSkillsDir(): string {
  return path.join(os.homedir(), ".agents", "skills");
}

// Issue #880 — exposes Mullion's own MCP server (src/mcp/server.mjs) to
// Codex, via `-c mcp_servers.mullion.*` overrides on the command line —
// NOT a managed write into the user's real `~/.codex/hooks.json`/
// `config.toml`, unlike this file's own `mergeCodexHooks`. That asymmetry
// is deliberate, not an oversight:
//
// - `applyHookAdapters` runs `managedInstall` fire-and-forget
//   (hook-adapters/index.ts, `Promise.resolve().then(...)`), and Codex
//   reads `config.toml` at process STARTUP. `hooks.json` tolerates the
//   fire-and-forget race because Codex re-reads it when a hook fires,
//   well after startup; an `mcp_servers` table written after Codex has
//   already booted would silently no-op for that launch. `-c` has no such
//   race — it's parsed before Codex starts at all.
// - It also avoids writing a per-SESSION hook token into the user's
//   PERSISTENT, hand-edited `config.toml` on every launch (the pattern
//   `mergeAgyMcpConfig`, agy.ts, already accepts for agy — not one to
//   extend here when a cleaner channel exists for Codex).
//
// Verified empirically this PR, at the bar this repo requires for a new
// per-CLI mechanism — not just "the flag is accepted," but a REAL
// interactive `codex` (the actual TUI Mullion launches, not `codex mcp
// list`/`codex debug prompt-input`, which are separate code paths per
// `feedback_verify_actual_cli_subcommand_not_sibling`'s own lesson):
//
// 1. Launched a real `codex` (bare, no subcommand) in a PTY, in a scratch
//    CODEX_HOME seeded with a COPY of a real `auth.json`/`config.toml`
//    (never the user's real `~/.codex` — redirecting CODEX_HOME itself is
//    the file-header-documented "breaks Codex outright" mistake; a copy
//    sidesteps that while still exercising real auth), with
//    `-c mcp_servers.probe.command/args/env_vars` pointing at a stdio
//    probe server. The probe's own spawn log confirmed the FULL MCP
//    handshake — `initialize` -> `notifications/initialized` ->
//    `tools/list` — fired during ordinary TUI startup, before any prompt
//    was submitted.
// 2. The captured terminal output reached Codex's normal ready-for-input
//    screen with NO additional trust/consent dialog for the MCP server —
//    unlike hooks.json's `/hooks` gate, there is no equivalent one-time
//    review step for `-c`-configured MCP servers.
// 3. Hermes review, PR #930 — the first revision of this function put the
//    hook token's VALUE inline in an `env={...}` table, which stayed
//    readable in this session's own long-lived `/proc/<dtach|shell>/cmdline`
//    for the session's entire lifetime. In launch-plan.ts, dtach receives
//    the first-attach wrapper followed by the login shell argv, including
//    `finalCommand`. Claude Code's and agy's MCP config keeps secrets out
//    of argv.
//    Fixed by using `env_vars` (an ARRAY OF ENV VAR **NAMES**, confirmed
//    empirically to forward the CURRENT VALUE of each named var from
//    Codex's own process environment into the spawned server — Codex's own
//    `codex mcp list --json` reports this as a `transport.env_vars` field,
//    distinct from `env`) instead of an inline `env={...}` table. This
//    works because `sessionEnv.MULLION_HOOK_SOCKET`/`MULLION_HOOK_TOKEN`/
//    `MULLION_SOCKET_PATH` (launch-plan.ts) are ALREADY unconditionally set
//    on every session's environment, before any hook adapter ever runs —
//    Codex's own process therefore already carries them by the time it
//    starts, and `env_vars` just tells it to re-forward three CONSTANT,
//    non-secret NAME strings, never a value, into the MCP server's env.
//    The plain env inheritance this replaces a guess about (a parent-env
//    var was NOT automatically visible to a spawned server with no `env`/
//    `env_vars` entry at all — confirmed empirically) is exactly why an
//    explicit forwarding mechanism is required here, not a coincidence
//    `env_vars` happens to paper over.
//
// Never calls `smol-toml`'s stringifier — these are new, synthesized `-c`
// arguments, not an edit to a user's existing file, so there is nothing to
// round-trip or preserve; each override is built as a small, independently
// valid TOML literal and escaped via `tomlString` (the platform-aware wrapper above, over
// shared.js's, hoisted there after Hermes review, PR #1300) before being shell-quoted as one
// argument. `tomlString` is applied to the three env var names too even
// though they're compile-time-constant ASCII identifiers that never need
// it — one code path, no special case.
const CODEX_MCP_ENV_VAR_NAMES = [
  "MULLION_HOOK_SOCKET",
  "MULLION_HOOK_TOKEN",
  "MULLION_SOCKET_PATH",
] as const;

// `-c mcp_servers.<name>.*` overrides for the user's extra servers
// (AppSettings.mcpServers). A local process becomes `command`/`args`/`env`, a
// url becomes `url`/`http_headers` (Codex's streamable HTTP transport) — both
// checked with `codex mcp list --json` against codex-cli 0.177. The name is
// already restricted to `[a-z0-9_-]` (shared/mcp-servers.ts), so it is a valid
// TOML bare key and cannot add a dotted segment; every other value goes through
// `tomlString`, which escapes quotes, backslashes and control characters, and
// the caller shell-quotes the whole override as ONE argument. Unlike the
// `mullion` entry above, resolved `env`/`headers` VALUES do land on this
// command line (Codex has no way to forward a renamed variable), so they are
// visible in the process list: docs/configuration.md says so.
function tomlInlineTable(pairs: Record<string, string>): string {
  return `{${Object.entries(pairs)
    .map(([key, value]) => `${tomlString(key)}=${tomlString(value)}`)
    .join(",")}}`;
}

export function buildCodexExtraMcpOverrides(servers: readonly ResolvedMcpServer[]): string[] {
  return servers.flatMap((server) => {
    const prefix = `mcp_servers.${server.name}`;
    if ("command" in server) {
      return [
        `${prefix}.command=${tomlString(server.command)}`,
        ...(server.args.length > 0
          ? [`${prefix}.args=[${server.args.map(tomlString).join(",")}]`]
          : []),
        ...(Object.keys(server.env).length > 0
          ? [`${prefix}.env=${tomlInlineTable(server.env)}`]
          : []),
      ];
    }
    return [
      `${prefix}.url=${tomlString(server.url)}`,
      ...(Object.keys(server.headers).length > 0
        ? [`${prefix}.http_headers=${tomlInlineTable(server.headers)}`]
        : []),
    ];
  });
}

export function buildCodexMcpFlags(
  mcpServerPath: string,
  execPath: string = toolNodePath(),
  browserEnabled = false,
  mcpConfirm = false,
  extraServers: readonly ResolvedMcpServer[] = [],
): string {
  const envVarNames = CODEX_MCP_ENV_VAR_NAMES.map(tomlString).join(", ");
  const overrides = [
    `mcp_servers.mullion.command=${tomlString(execPath)}`,
    `mcp_servers.mullion.args=[${tomlString(mcpServerPath)}]`,
    `mcp_servers.mullion.env_vars=[${envVarNames}]`,
    // A constant, not forwarded from the session env like the three names
    // above: gates the MCP server's `instructions` — see
    // HookAdapterContext.browserEnabled. The `env.<VAR>` key path is codex's
    // own documented stdio-server `env` table (`codex mcp add --env`), and
    // verified against the installed CLI: `codex -c 'mcp_servers.x.command=…'
    // -c 'mcp_servers.x.env_vars=[…]' -c 'mcp_servers.x.env.VAR="1"' mcp list
    // --json` (isolated CODEX_HOME) parses cleanly and reports both `env`
    // and `env_vars` on the server.
    ...(browserEnabled
      ? [`mcp_servers.mullion.env.MULLION_BROWSER_ENABLED=${tomlString("1")}`]
      : []),
    // Names the launching CLI for the MCP server's per-call context — see
    // buildClaudeMcpConfig's identical field. Same `env.<VAR>` table as above.
    `mcp_servers.mullion.env.MULLION_MCP_HOST=${tomlString("codex")}`,
    // Ask the human before a destructive tool runs — see
    // buildClaudeMcpConfig's identical field. Same `env.<VAR>` table.
    ...(mcpConfirm ? [`mcp_servers.mullion.env.MULLION_MCP_CONFIRM=${tomlString("1")}`] : []),
    ...buildCodexExtraMcpOverrides(extraServers),
  ];
  return overrides.map((override) => `-c ${shellQuote(override)}`).join(" ");
}

// Folder-trust pre-approval — SEPARATE from `--dangerously-bypass-approvals-
// and-sandbox` (SKIP_PERMISSION_FLAGS.codex, launch-plan.ts): verified live
// against the installed codex CLI that flag activates YOLO mode for
// tool-approval prompts but does NOT suppress codex's own interactive
// "Do you trust the contents of this directory?" TUI dialog on a
// never-before-seen cwd — a genuinely separate gate. A skip-permissions
// codex session launched into a fresh directory (every Task Master
// claim/retry creates one under `.mullion-worktrees/`) hangs indefinitely at
// this prompt with zero visibility in Mullion's session-state machine: it
// fires before codex's hook system is even trusted/active, so none of
// attention/gateState/permissionState/questionState — all hook-channel-
// driven — ever see it.
//
// Mirrors agy.ts's mergeAgyTrustedWorkspace in spirit (same "skipPermissions
// opts into unattended, pre-trust the cwd" reasoning — ctx.skipPermissions
// && ctx.cwd), but deliberately NOT its persistent-settings-file-merge
// mechanism. Unlike agy's settings.json, codex reads config.toml at process
// STARTUP, and managedInstall runs fire-and-forget (see buildCodexMcpFlags'
// own comment above for the identical race with the MCP `-c` flags) — a
// managedInstall write here could lose the race against THIS launch's own
// startup read. `-c` has no such race, so trust rides the same ephemeral
// commandTransform channel as the MCP flags: verified live to bypass the
// prompt, and confirmed (via `diff` against config.toml before/after) to
// never persist there — a manual, un-skip-permissioned codex launch into
// the same directory still sees the prompt, unchanged.
//
// The override's SHAPE matters and was wrong on the first pass: codex's own
// `--help` describes `-c`'s dotted-path key form ("foo.bar.baz") as a naive
// split on literal `.` characters, not a TOML-aware key tokenizer — verified
// live three ways. `-c 'projects."<cwd>".trust_level="trusted"'` (a quoted
// TOML table-header key, matching config.toml's own on-disk format) leaves
// the trust prompt showing: the literal `"` characters become part of the
// split key instead of TOML quoting syntax. `-c projects.<cwd>.trust_level=
// trusted` (bare, unquoted) DOES work for a cwd with no dots in it — but
// every Task Master worktree lives under `.mullion-worktrees/`, a
// dot-LEADING path component, and re-tested live against exactly that shape
// the prompt came right back: the leading dot gets split as its own path
// segment. Only a TOML **inline table** as the `-c` value — a key with no
// dots at all (`projects`), whose VALUE is parsed as real TOML and so
// respects quoting/escaping properly — survived both cases live, including
// a `.mullion-worktrees/mullion-task-<id>` cwd.
//
// One consequence of the inline-table shape worth being explicit about,
// unlike buildCodexMcpFlags' targeted leaf-key overrides above (`-c
// mcp_servers.mullion.command=...` etc, which compose with whatever else is
// already in that table): `-c projects={...}` assigns the WHOLE top-level
// `projects` key for this one launch, so this session's in-memory config
// sees ONLY the cwd being trusted here — every other `[projects.*]` entry
// already on disk in config.toml is invisible to it. The on-disk file
// itself is never touched (verified via `diff` before/after), and a single
// codex session only ever needs its own cwd trusted (--add-dir .git, the
// other addition this adapter makes, is a sandbox grant, not a trust-table
// entry, and doesn't touch `projects` at all) — so this is harmless in
// practice, but it's a real behavioral difference from a targeted merge,
// not a mere implementation detail.
//
// Hermes review, PR #1195 — `path.resolve()` alone is the wrong
// normalization here: it collapses `.`/`..` but never resolves symlinks,
// while codex's own trust key is the directory `chdir()`+`getcwd()` resolve
// to at its OWN process startup — the canonical, symlink-free path, and the
// same one a manual "Yes, continue" persists to config.toml under. A cwd
// with a symlinked component (a symlinked project root hosting Task
// Master's `.mullion-worktrees/`, or `/tmp` on macOS, itself a symlink to
// `/private/tmp`) would key this override under a DIFFERENT path than the
// one codex actually asks about, silently reintroducing the exact hang this
// function exists to close for that path shape. `realpathSync` matches
// codex's own resolution exactly (`path.resolve` would still be wrong even
// with a hand-rolled symlink-following loop, since realpathSync IS that
// loop, done correctly against the real filesystem). Not wrapped in a
// try/catch — this session's own cwd must already exist by the time this
// runs (it's what dtach/systemd-run itself is about to chdir into), so a
// throw here is a genuine invariant violation, not a recoverable case, and
// is handled the same as any other adapter failure by applyHookAdapters'
// own outer catch (index.ts) — degrade to launching without hooks, not a
// silently-wrong trust key.
export function buildCodexTrustFlag(cwd: string): string {
  const override = `projects={${tomlString(realpathSync(cwd))}={trust_level=${tomlString("trusted")}}}`;
  return `-c ${shellQuote(override)}`;
}

// Task Master (worker / review / retry / re-seed) — deny the superpowers
// skills that gate on a human in the loop, the codex leg of the same
// denial opencode.ts's prepareLaunch already applies (verified failing in
// #66/#67, branchdam-mobile — see that file's own longer WHY-THESE-THREE
// comment; identical reasoning, not repeated here). Codex selects skills
// by frontmatter `name`, not directory basename (opposite of Claude Code)
// — these three names are exactly what opencode denies today.
//
// Issue #965/#1282 — the channel is `-c skills.config=[...]`, an inline
// TOML array-of-tables, NOT a managedInstall write to config.toml: codex
// reads config.toml at process startup and managedInstall runs
// fire-and-forget (see buildCodexTrustFlag's own comment for the
// identical race), so only the ephemeral commandTransform channel can be
// trusted to apply before this launch's own startup read.
//
// Unlike `-c projects={...}` (buildCodexTrustFlag above), whose own
// comment documents that shape as a WHOLE-top-level-table clobber, this
// does NOT clobber a user's existing on-disk `[[skills.config]]` entries
// (e.g. one written by services/skills.ts's Skills Manager,
// codex-skills.ts's own `writeCodexSkillEnabled`) — confirmed empirically
// against a REAL interactive codex session (not `codex exec`/`codex debug
// ...`, this repo's own stated bar, codex.ts:405-409), not just codex-cli
// 0.154.0's rendered prompt input: a scratch CODEX_HOME with an on-disk
// `[[skills.config]]` denial for `imagegen` plus this launch-time `-c`
// override denying `openai-docs` produced a live session whose own
// "list your available skills" answer omitted BOTH — the array merges by
// `name`, last-wins, across the disk+override boundary, the same
// semantics `codex-skills.ts` already documents within a single file.
// See #1282 for the full probe methodology and raw evidence.
const CODEX_TASK_MASTER_DENIED_SKILLS = [
  "brainstorming",
  "writing-plans",
  "finishing-a-development-branch",
] as const;

export function buildCodexSkillDenyFlag(): string {
  const entries = CODEX_TASK_MASTER_DENIED_SKILLS.map(
    (name) => `{name=${tomlString(name)},enabled=false}`,
  ).join(",");
  return `-c ${shellQuote(`skills.config=[${entries}]`)}`;
}

function prepareLaunch(ctx: HookAdapterContext): HookLaunchPlan {
  return {
    // Issue #906 — Codex's workspace-write sandbox marks .git read-only,
    // causing every git worktree add/remove and git stash push to require an
    // escalated permission (PermissionRequest gate). --add-dir .git grants
    // .git write access inside the sandbox, reducing escalations at the
    // source. Verified against installed codex-cli 0.151.0's own --help
    // output. Guard against double-append if the user already supplies
    // --add-dir .git. Note: in a git worktree, .git is a plain file
    // (gitdir: pointer), not a directory — this still helps normal checkouts
    // but may not fully resolve escalations for worktree sessions (see
    // docs/agent-hooks.md).
    //
    // Issue #880 — combined with the Mullion MCP server below in the same
    // commandTransform (only one may exist per adapter): always registered
    // (mirroring claude-code.ts's unconditional --mcp-config and agy.ts's
    // unconditional mergeAgyMcpConfig, and now opencode.ts's unconditional
    // mcp.mullion entry — none of the four is gated on any setting, since
    // the tools it exposes are core Mullion functionality, not an optional
    // nudge). See buildCodexMcpFlags' own doc comment for why this rides
    // `commandTransform`, an ephemeral argv edit, rather than a fourth
    // managedInstall step alongside mergeCodexHooks below.
    //
    // The metacharacter check applies ONLY to the MCP flags, not to
    // --add-dir .git above — a chained/piped/redirected codex command
    // (`codex && npm test`) still matches this adapter and still gets
    // hooks.json/bundle-skills via managedInstall below, which doesn't care
    // about the command string at all. It just doesn't ALSO get the MCP
    // flags appended, the same "degrade this one flag, not the whole
    // adapter" posture getSkipPermissionFlag() already has (launch-plan.ts)
    // — appending `-c ...` to one piece of a chain could attach it to the
    // wrong command entirely, but that's a reason to skip the flag, not to
    // drop hooks too.
    //
    // The same early-return also skips buildCodexTrustFlag below, and that
    // one degradation is NOT equally cosmetic: dropping the MCP flags loses
    // a nice-to-have tool integration for one launch, but dropping the
    // trust flag on a skip-permissions session re-opens the exact
    // indefinite, invisible hang this function exists to close. In
    // practice this is unreachable for the motivating case — Task Master's
    // own launch command is always a bare `codex` with no metacharacters
    // (task-agent-resolve.ts's resolveAgentCommand), and initialPromptArgs
    // is appended AFTER commandTransform runs (launch-plan.ts), so a
    // worker's own prompt text never reaches this check either. It only
    // matters for a hand-typed, chained/piped skip-permissions codex
    // launch — worth knowing before this shared guard is ever reused
    // somewhere that assumption doesn't hold.
    commandTransform: (command) => {
      const withGitDir = command.includes("--add-dir .git") ? command : `${command} --add-dir .git`;
      if (SHELL_METACHARACTERS_RE.test(command.trim())) return withGitDir;
      const parts = [
        withGitDir,
        buildCodexMcpFlags(
          resolveMcpServerPath(),
          toolNodePath(),
          ctx.browserEnabled,
          mcpConfirmOn(ctx),
          resolveExtraMcpServers(ctx),
        ),
      ];
      // ctx.skipPermissions && ctx.cwd — same gate as agy's
      // mergeAgyTrustedWorkspace, see buildCodexTrustFlag's own comment.
      if (ctx.skipPermissions && ctx.cwd) parts.push(buildCodexTrustFlag(ctx.cwd));
      // Issue #965/#1282 — same taskId gate as opencode.ts's own deny
      // list, see buildCodexSkillDenyFlag's own comment.
      if (ctx.taskId !== undefined) parts.push(buildCodexSkillDenyFlag());
      return `${parts.join(" ")}${buildModelFlag(command, ctx.model, "-m")}`;
    },
    // async, not a plain arrow wrapping a sync call: a synchronous throw
    // from any step below must become a REJECTED PROMISE here, not an
    // exception thrown out of this function call itself —
    // applyHookAdapters' caller does
    // `Promise.resolve(plan.managedInstall()).catch(...)`, which only
    // catches a rejection, not a synchronous throw from evaluating the call
    // expression itself.
    //
    // Two independently-guarded steps, same per-step try/catch shape as
    // agy.ts's managedInstall (and for the same reason: a bundle-skill
    // install failure — e.g. EACCES on ~/.agents — must never skip
    // mergeCodexHooks, which is the step that actually matters for a
    // session's hook wiring).
    managedInstall: async () => {
      const steps: Array<[string, () => void]> = [
        ["mergeCodexHooks", () => mergeCodexHooks()],
        [
          "installBundleSkills",
          () => {
            const skillsDir = resolveCodexAgentsSkillsDir();
            if (ctx.injectMullionBundle) installBundleSkills(skillsDir);
            else uninstallBundleSkills(skillsDir);
          },
        ],
      ];
      let firstError: unknown;
      for (const [name, step] of steps) {
        try {
          step();
        } catch (err) {
          console.error(`[codex] managedInstall step "${name}" failed:`, err);
          firstError ??= err;
        }
      }
      if (firstError !== undefined) throw firstError;
    },
  };
}

// Codex's options that take the next word as their value (`codex --help`).
// Any other `-` word is read as a plain switch, so a value after an option
// missing here counts as a prompt: no resume, never a wrong one.
const CODEX_VALUE_OPTIONS = new Set(
  (
    "-c --config -m --model -p --profile -s --sandbox -a --ask-for-approval -C --cd --add-dir " +
    "-i --image --enable --disable --local-provider --remote --remote-auth-token-env --env"
  ).split(" "),
);

// One shell word: bare characters and quoted spans. Anything the shell would
// expand, comment out or run (`$`, a backtick, `#`, parentheses, a newline)
// matches nothing here.
const CODEX_WORD_RE = /[ \t]*((?:[^ \t\r\n'"\\`$()#]|'[^']*'|"[^"`$]*")+)/y;

/** `resume <id>`, appended after every option Mullion adds (Codex accepts them
 * ahead of the subcommand). `null` unless `command` is `codex` with options
 * only: a subcommand or a prompt would turn `resume` into something else. */
function codexRestoreSessionArgs(agentSessionId: string, command: string): string | null {
  const trimmed = command.trim();
  if (SHELL_METACHARACTERS_RE.test(trimmed)) return null;
  const words: string[] = [];
  CODEX_WORD_RE.lastIndex = 0;
  while (CODEX_WORD_RE.lastIndex < trimmed.length) {
    const match = CODEX_WORD_RE.exec(trimmed);
    if (!match) return null;
    words.push(match[1]!);
  }
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (!word.startsWith("-") || word === "--") return null;
    // An option left without its value: nothing may follow it.
    if (CODEX_VALUE_OPTIONS.has(word) && ++i >= words.length) return null;
  }
  return `resume ${shellQuote(agentSessionId)}`;
}

// Issue: extend surfaced session statuses — the hook-protocol `kind`s the
// ten events mergeCodexHooks registers above can ever produce (see
// forwarder-core.mjs's mapCodexEvent for the mapping). PreCompact/
// PostCompact/SubagentStart/SubagentStop were added once codex-cli 0.149.0's
// own embedded hook I/O schemas confirmed real equivalents exist — see the
// registration comment above. No elicitation equivalent is registered —
// Codex's hook surface still hasn't been verified to have one.
//
// `review_gate`, not `permission_request` (issue #264 rescope): Codex's
// PermissionRequest now always maps to review_gate — unlike Claude Code,
// Codex has no ExitPlanMode-equivalent tool/dedup concern to exempt, so
// every PermissionRequest for this agent becomes a gate, with no
// observational fallback shape surviving at all.
const CODEX_EMITS = [
  "progress",
  "session_start",
  "session_end",
  "review_gate",
  "turn_start",
  "file_change",
  "git_branch",
  "cwd_changed",
  "compact",
  "subagent",
  "agent_session",
] as const;

export const codexAdapter: HookAgentAdapter = {
  name: "codex",
  // Deliberately NOT gated on SHELL_METACHARACTERS_RE the way Claude
  // Code's matches() is (issue #880 follow-up correction): this adapter's
  // primary mechanism is `managedInstall` (mergeCodexHooks), which writes
  // a REAL, host-level config file and doesn't care what the launch
  // command looks like — unlike Claude Code, whose entire integration IS
  // the argv/settings-file edit. Gating the whole adapter on that check
  // would silently drop hooks, the review gate, and bundle-skill install
  // for any chained/piped/redirected codex launch, not just the new MCP
  // `-c` flags below — a materially bigger regression than the metacharacter
  // guard is meant to prevent. The guard belongs on the flag it protects,
  // not the adapter; see commandTransform's own check.
  matches: (command) => CODEX_COMMAND_RE.test(command.trim()),
  // `codex --version` prints `codex-cli 0.174.0`.
  versionProbe: { args: "--version", parse: parseLastDottedVersion },
  prepareLaunch,
  emits: CODEX_EMITS,
  delegationHint: (delegateModel) =>
    "A subagent adds its own cost to this task, so delegate only parts that are independent and sizeable " +
    "(mechanical edits across many files, a broad search) and do small or sequential work yourself. " +
    "`spawn_agent` creates a child agent; if the tool offers a `model` and a reasoning effort for it, " +
    `give the child \`model: "${delegateModel}"\` (with a low or medium reasoning effort) for the parts ` +
    "you delegate. " +
    "Brief a subagent with the goal, the files and what is ruled out — it sees nothing else. Keep the " +
    "parts that need your own judgement for yourself. A delegated part may run in its own workspace or " +
    "fork, so whatever you delegate has to land on this branch — you remain responsible for the final " +
    "commit here.",
  modelTier: codexModelTier,
  // `codex [OPTIONS] [PROMPT]` — "Optional user prompt to start the
  // session," a plain trailing positional in interactive mode (the default;
  // `exec`/`review` subcommands are the non-interactive path and aren't
  // used here). Verified against `codex --help` on a live host.
  //
  // Hermes review, PR #538 — a task title/prompt starting with `-` (e.g.
  // "- fix X") would otherwise be parsed as an unknown clap OPTION, not a
  // positional (`error: unexpected argument '-x' found`, verified live —
  // clap's own error even suggests `-- -x`). The `--` end-of-options marker
  // closes that, verified live to make an otherwise-rejected leading-hyphen
  // prompt reach codex's positional PROMPT argument instead.
  initialPromptArgs: (prompt) => `-- ${shellQuote(prompt)}`,
  // sessions.prompt: paste-then-Enter into the running TUI (see standardPromptFraming).
  submitPrompt: standardPromptFraming,
  // sessions.interrupt: Esc cancels the running turn in this TUI.
  interruptSequence: "\u001b",
  transcriptFormat: "codex",
  restoreSessionArgs: codexRestoreSessionArgs,
};

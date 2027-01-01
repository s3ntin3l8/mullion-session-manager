import { schema as envSchema } from "../plugins/env.js";
import { GIT_CONFIG_COUNT_KEY, GIT_ENV_KEYS_TO_STRIP, type GitIdentity } from "./git-env.js";
import {
  getUserShellEnv,
  getUserShellPath,
  getUserShellRecoverKeys,
  mergePaths,
} from "./user-shell-env.js";
import { isShimBashEnv } from "./shell-integration.js";

// Mullion-owned config keys (see src/plugins/env.ts's schema) that must
// never bleed from the server process into a spawned terminal session.
//
// Why this exists (issue #70): a terminal session run inside Mullion
// inherits the *entire* server environment through the dtach/systemd-run
// process chain. If a developer starts a second Mullion (e.g. `make dev`)
// from within such a session, it would otherwise silently inherit the
// running server's PORT, and worse, its DATABASE_URL/SESSIONS_DIR — pointing
// a "dev" instance at a production install's live DB and dtach sockets
// instead of its own. Stripping these before spawn means every session
// starts from a clean slate and only ever reads its own .env + schema
// defaults for these keys.
//
// NODE_ENV is included even though it's a generic Node/npm convention, not a
// Mullion-specific key: a session inheriting the server's NODE_ENV=production
// makes `npm install`/`npm ci` run inside that session skip devDependencies
// (vitest, eslint, tsx, ...) — breaking the exact "run a dev checkout from a
// terminal inside prod Mullion" workflow issue #70 is about. Verified
// present on this host (prod's systemd EnvironmentFile sets it).
//
// Deliberately NOT stripped: generic vars a child program may legitimately
// rely on regardless of which Mullion process started it — PATH, HOME,
// SHELL, LOG_LEVEL, and friends. TERM is the one exception: it isn't
// stripped either, but buildSessionEnv() below unconditionally *overwrites*
// it (same treatment as COLORTERM) rather than passing through whatever the
// server process happened to inherit — see the TERM comment below for why.
// MULLION_HOOK_SOCKET/MULLION_HOOK_TOKEN (Phase 2, issue #172),
// MULLION_SOCKET_PATH/MULLION_SESSION_ID (Phase 4, #134), and
// MULLION_FORWARDER_PATH/MULLION_FORWARDER_NODE (issue: host-global agy/
// Codex hook configs pinning a checkout-specific forwarder path — see
// hook-adapters/forwarder-shim.ts) are injected into a session's env
// deliberately, per-session, *after* buildSessionEnv() returns — see
// pty-manager.ts's bootstrapMaster(). They're listed here too so a
// *nested* Mullion (a `make dev` run from inside a session that itself
// has hooks/the control socket enabled) doesn't inherit the outer
// session's socket path(s)/token/id/forwarder location and mistake them
// for its own: the same env-leak class buildSessionEnv() exists to
// prevent for every other Mullion-owned config key. Without this, a
// nested Mullion's own agy/Codex sessions would resolve the OUTER
// session's forwarder — silently wrong, and exactly the same class of
// dangling-path risk this whole fix exists to eliminate.
// MULLION_SSH_AUTH_SOCK (the config key that names the path launch-plan.ts
// injects as SSH_AUTH_SOCK) is stripped for the same nested-Mullion reason as
// every other key in this list. SSH_AUTH_SOCK itself is deliberately NOT
// stripped here — grouped with the PATH/HOME/SHELL passthrough two
// paragraphs up, NOT with TERM/COLORTERM below (those are the opposite
// treatment: unconditionally overwritten regardless of what's inherited).
// launch-plan.ts overwrites SSH_AUTH_SOCK when MULLION_SSH_AUTH_SOCK is
// configured; when it's not, whatever this host's systemd --user manager (or
// PAM, or a desktop keyring) already exports as SSH_AUTH_SOCK passes straight
// through unexamined — this feature being "off" does not mean a session gets
// no SSH_AUTH_SOCK, only that this feature isn't the one supplying it.
// ZDOTDIR/MULLION_USER_ZDOTDIR (issue: sidebar worktree display,
// shell-integration.ts's applyShellIntegrationEnv) are deliberately absent
// from this list even though they're Mullion-owned: unlike every key below,
// a nested Mullion's own sessions don't need them stripped, because
// applyShellIntegrationEnv unconditionally OVERWRITES both for every
// session it instruments, regardless of whatever value it inherited — so a
// leaked value here is immediately clobbered, never actually used.
//
// GIT_* keys (finding A7): git-env.ts's gitEnv() exists precisely because a
// leaked GIT_DIR/GIT_INDEX_FILE from a git hook made every `git -C <cwd>`
// silently target the wrong repo — a real incident this repo hit. Every
// backend git subprocess routes through gitEnv() and is protected. But a
// terminal session's shell is spawned via buildSessionEnv(), not gitEnv() —
// if the Mullion *server* process itself was ever started with one of these
// leaked (exactly how the original incident happened), every git command an
// AGENT runs inside every session (git commit, git worktree add, git reset
// --hard) would silently target the wrong repo, even though the backend's
// own git calls stayed correct. Reusing GIT_ENV_KEYS_TO_STRIP rather than
// re-listing the same nine keys here keeps the two lists from drifting.
/**
 * Schema keys deliberately NOT stripped: generic names a user's own tools
 * legitimately read regardless of which Mullion process started them (zsh
 * uses HOST; LOG_LEVEL is read by countless CLIs; ANDROID_HOME and
 * ANDROID_SDK_ROOT are the Android SDK's own, read by Gradle and the SDK tools). Every other key in the
 * env schema is Mullion-owned and is stripped. Adding a key to
 * src/plugins/env.ts's schema strips it automatically; test/services/
 * session-env.test.ts fails if a generic one needs listing here.
 */
export const SESSION_ENV_PASSTHROUGH_KEYS: readonly string[] = [
  "HOST",
  "LOG_LEVEL",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
];

// Keys that are NOT in the env schema but must still be scrubbed: per-session
// injections (hook socket/token, session id, forwarder location) plus
// OPENCODE_CONFIG_CONTENT, described below.
const RUNTIME_ONLY_SERVER_ENV_KEYS = [
  ...GIT_ENV_KEYS_TO_STRIP,
  "MULLION_HOOK_SOCKET",
  "MULLION_HOOK_TOKEN",
  "MULLION_SESSION_ID",
  "MULLION_CONTROL_UNAVAILABLE",
  "MULLION_BROWSER_ENABLED",
  "MULLION_MCP_CONFIRM",
  "MULLION_FORWARDER_PATH",
  "MULLION_FORWARDER_NODE",
  "MULLION_GH_BASH",
  "MULLION_PATH_PREPEND",
  "MULLION_HOST_MICROPHONE",
  "MULLION_WORKTREES_IN_DOT_WT",
  // A background session's test-worker file (shell-integration.ts). Its
  // BASH_ENV is handled in buildSessionEnv, which gives the user's own back.
  "MULLION_WORKERS_FILE",
  "MULLION_WORKERS_SET",
  "MULLION_WORKERS_KEEP",
  "MULLION_USER_BASH_ENV",
  // The service's own rotated log path (scripts/run-with-env.sh): a child
  // server inheriting it would open a second writer on the same file.
  "MULLION_LOG_FILE",
  "OPENCODE_CONFIG_CONTENT",
  // #2211 — set only for a prompting opencode child (hook-adapters/opencode.ts).
  "MULLION_OPENCODE_PROMPTS_ON",
  // opencode v2: absolute paths of the per-session instruction files the
  // plugin injects (hook-adapters/opencode.ts) — a stale value inherited from
  // a parent Mullion-hosted session would inject ITS guide/briefing files.
  "MULLION_OPENCODE_INSTRUCTIONS",
] as const;

// Derived from the env schema (issue: hand-maintained denylist drifted and
// leaked MULLION_WEBHOOK_SECRET, MULLION_TASK_*, BROWSER_*, DEVICE_*, ... into
// every agent session) so a new schema key is stripped by default.
export const SERVER_ENV_KEYS: readonly string[] = [
  ...new Set([
    ...Object.keys(envSchema.properties).filter((k) => !SESSION_ENV_PASSTHROUGH_KEYS.includes(k)),
    ...RUNTIME_ONLY_SERVER_ENV_KEYS,
  ]),
];

/**
 * Host display vars scrubbed from every session. The service env carries
 * DISPLAY/WAYLAND_DISPLAY for the device panel's `-gpu host` emulator (a
 * headless weston + Xwayland, see docs/device-panel.md), but a session's
 * terminal is always xterm.js in a remote browser, so that display is never
 * the user's. Codex (and other TUIs) see a display and copy into its
 * invisible clipboard via arboard instead of emitting OSC 52, so the browser
 * clipboard never changes. Deliberately NOT in SERVER_ENV_KEYS: that would
 * make them reserved in session-env-keys.ts and block a per-session
 * `session.env` opt-back-in (applied after this scrub in launch-plan.ts).
 */
export const HOST_DISPLAY_ENV_KEYS: readonly string[] = [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
];

/**
 * The env form of `-c gc.auto=0` — issue #1851.
 *
 * GIT_NO_AUTO_GC (git-env.ts) stops MULLION's own git commands from
 * triggering a background gc. An agent CLI's own `git commit` in the user's
 * clone triggers the same one, and Mullion is what launches the agent — so
 * Mullion controls the environment it inherits, and the override goes here.
 *
 * Env-scoped, so the user's clone config is untouched and it ends with the
 * session. The cost: the clone does not auto-gc for the session's duration,
 * so loose objects accumulate until the user's own git packs them later.
 * That is the intended trade — the alternative is the corruption (#1836).
 *
 * COUNT is set to 1, not inherited: git reads only indices 0..COUNT-1, so a
 * leaked GIT_CONFIG_KEY_1/VALUE_1 from a hook cannot reach git.
 *
 * The env form needs git >= 2.31 (October 2020). The argv form in
 * git-env.ts works on every git and covers Mullion's own commands either
 * way, so this is belt-and-braces — a silent no-op on an ancient git is
 * acceptable.
 */
const GIT_CONFIG_ENTRY_GC = ["gc.auto", "0"] as const;
const GIT_CONFIG_ENTRY_PUSH_BLOCK = [
  "remote.origin.pushurl",
  "use-mullion-task-push://blocked",
] as const;

export const GIT_CONFIG_NO_AUTO_GC_ENV = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "gc.auto",
  GIT_CONFIG_VALUE_0: "0",
} as const;

/**
 * #2102 — what a Task Master worker/reviewer session adds on top of
 * GIT_CONFIG_NO_AUTO_GC_ENV so its own `git push origin ...` fails loudly
 * ("Unable to find remote helper for 'use-mullion-task-push'") instead of
 * pushing with the operator's ambient credentials past the workflow-change
 * approval gate and as the human. A task's branch is pushed by Mullion
 * (`mullion task push` / the `push_task_branch` tool).
 *
 * Environment-only, never written to `.git/config`: Mullion's own pushes run
 * in the backend (or host agent) process with `gitEnv()`, which strips every
 * GIT_CONFIG*, so they never see this. It stops an agent that follows its
 * prompt; an agent running as the operator can still defeat it (`git push
 * <url>`, `env -u GIT_CONFIG_COUNT`), so the credentials, not this, are the
 * real boundary.
 */
export const GIT_CONFIG_TASK_PUSH_BLOCK_ENV = {
  // The whole list (index 0 is the gc.auto override), not just the new entry:
  // git reads indices 0..COUNT-1, so COUNT, KEY_0 and KEY_1 must always be
  // written together or an entry silently drops.
  ...GIT_CONFIG_NO_AUTO_GC_ENV,
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_1: "remote.origin.pushurl",
  GIT_CONFIG_VALUE_1: "use-mullion-task-push://blocked",
} as const;

/**
 * The most numbered GIT_CONFIG_* entries a session can carry: gc.auto,
 * the task push block, user.name, user.email, commit.gpgsign and up to two
 * `credential.helper` entries (the reset plus Mullion's). session-env-keys.ts reserves this many
 * KEY_n/VALUE_n pairs against a caller's own `env`.
 */
export const GIT_CONFIG_MAX_ENTRIES = 7;

/**
 * #2246 — how Mullion's git credential helper joins the host's helper chain.
 * - `manual`: appended, so every credential the host already has (ssh, a
 *   `gh auth setup-git` helper, a keychain) is tried first and Mullion's
 *   user-account token last.
 * - `task`: the chain is reset first (`credential.helper=` with an empty
 *   value clears every helper configured so far), so Mullion's token is the
 *   only one a Task Master session's git ever offers.
 * `command` is a complete helper value (`!node '/path/helper.mjs'`).
 */
export interface GitCredentialHelperConfig {
  mode: "manual" | "task";
  command: string;
}

/**
 * Merges every git config entry a session gets into ONE numbered
 * `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` list.
 * git reads only indices 0..COUNT-1, so COUNT and the pairs must always be
 * written together — two callers each assigning their own list would
 * overwrite each other's indices.
 *
 * Order is fixed: gc.auto (always), the task push block (`taskPushBlock`),
 * user.name/user.email (`identity`, when set), commit.gpgsign=false
 * (`disableSigning`), then the credential helper
 * entries (`credentialHelper`, last so its reset only affects helpers that
 * come from config files, never anything in this list). With no option the
 * result equals GIT_CONFIG_NO_AUTO_GC_ENV; with only `taskPushBlock` it equals
 * GIT_CONFIG_TASK_PUSH_BLOCK_ENV. An unset identity injects no user.* keys.
 */
export function buildGitConfigEnv(opts: {
  taskPushBlock?: boolean;
  identity?: GitIdentity;
  disableSigning?: boolean;
  credentialHelper?: GitCredentialHelperConfig;
}): Record<string, string> {
  const entries: Array<[string, string]> = [[...GIT_CONFIG_ENTRY_GC]];
  if (opts.taskPushBlock) entries.push([...GIT_CONFIG_ENTRY_PUSH_BLOCK]);
  if (opts.identity) {
    entries.push(["user.name", opts.identity.name], ["user.email", opts.identity.email]);
  }
  // #4378 — an unattended session has nobody to unlock a signing key.
  if (opts.disableSigning) entries.push(["commit.gpgsign", "false"]);
  if (opts.credentialHelper) {
    if (opts.credentialHelper.mode === "task") entries.push(["credential.helper", ""]);
    entries.push(["credential.helper", opts.credentialHelper.command]);
  }
  const env: Record<string, string> = { [GIT_CONFIG_COUNT_KEY]: String(entries.length) };
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/**
 * Windows spells the variable `Path`; everything downstream (the user-rc merge,
 * launch-plan's hooks-bin prepend) reads and writes `PATH`. Fold every spelling
 * onto `PATH` so there is exactly one variable — otherwise the login profile
 * inherits nothing (or only Mullion's own bin, from a second `PATH` key) and
 * bash.exe sees two PATH variables with undefined precedence. Called again by
 * launch-plan after the writers that run later (a session's own `env`, hook
 * adapters' envAdditions); a later spelling wins over an earlier one only when
 * it is the canonical `PATH` key. Mutates `env`.
 */
export function foldWindowsPathEnv(env: NodeJS.ProcessEnv): void {
  let winPath: string | undefined;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() !== "PATH") continue;
    if (winPath === undefined || key === "PATH") winPath = env[key];
    delete env[key];
  }
  if (winPath !== undefined) env.PATH = winPath;
}

/**
 * Returns a copy of `base` (defaults to `process.env`) with every
 * Mullion-owned config key in {@link SERVER_ENV_KEYS} and every
 * {@link HOST_DISPLAY_ENV_KEYS} entry removed, `COLORTERM`
 * forced to `truecolor`, and `TERM` forced to `xterm-256color`. Use this
 * instead of passing `process.env` directly whenever spawning a terminal
 * session's shell — see pty-manager.ts.
 */
export function buildSessionEnv(
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env = { ...base };
  // Started from inside a background session: BASH_ENV is that server's shim.
  if (env.BASH_ENV && isShimBashEnv(env.BASH_ENV)) {
    if (env.MULLION_USER_BASH_ENV) env.BASH_ENV = env.MULLION_USER_BASH_ENV;
    else delete env.BASH_ENV;
  }
  for (const key of SERVER_ENV_KEYS) {
    delete env[key];
  }
  for (const key of HOST_DISPLAY_ENV_KEYS) {
    delete env[key];
  }
  // The env form of `-c key=value` (GIT_CONFIG_COUNT plus numbered
  // GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n pairs). git reads only indices
  // 0..COUNT-1, so removing COUNT disables the whole mechanism — an ambient
  // pair must not reach a session's git. It is removed here rather than
  // through SERVER_ENV_KEYS because the session env deliberately SETS its own
  // pair below.
  delete env[GIT_CONFIG_COUNT_KEY];
  // Issue #91: pty-manager.ts spawns every session with TERM=xterm-256color
  // (node-pty's `name` option) but nothing ever set COLORTERM, so a session
  // only ever advertised 256-color support even though xterm.js can render
  // full 24-bit truecolor. A real terminal emulator sets this for any shell
  // it spawns; do the same here rather than passing through whatever (if
  // anything) happened to be in the inherited env.
  env.COLORTERM = "truecolor";
  // Issue #305: node-pty's `name: "xterm-256color"` (pty-manager.ts's
  // attachClient()) only sets TERM for the `dtach -a` attach-proxy process —
  // it has no effect on the actual session shell, which is spawned earlier
  // and separately by bootstrapMaster() using this env. That shell therefore
  // inherited whatever TERM (if any) the Mullion server process itself had,
  // which is unset when running as a systemd --user service. The combination
  // of no TERM + COLORTERM=truecolor is non-standard and defeats TERM-based
  // color-capability detection in some CLIs (confirmed: agy/Antigravity CLI's
  // embedded charmbracelet/colorprofile falls back to no color when it sees
  // TERM=""). Every session's terminal is always xterm.js on the other end
  // of the WebSocket regardless of what the server process inherited, so
  // force this the same way COLORTERM is forced above rather than passing
  // through the server's own (possibly absent) TERM.
  env.TERM = "xterm-256color";
  // Issue #1851 — the gc.auto override for the session. Set AFTER the
  // scrub above, which removed any ambient GIT_CONFIG_COUNT, so this is
  // the only pair git can see. See GIT_CONFIG_NO_AUTO_GC_ENV's comment.
  Object.assign(env, GIT_CONFIG_NO_AUTO_GC_ENV);
  // Windows: the session shell is Git for Windows' `bash.exe -lc`, whose
  // /etc/profile rebuilds PATH from Git-bash's own directories and drops the
  // inherited Windows PATH — so `claude`, `node`, `powershell.exe` were "not
  // found". MSYS2_PATH_TYPE=inherit makes the login profile keep it, appended
  // AFTER the MSYS directories (Git-bash's `find`/`sort` still win). Set on the
  // env, not spliced into the command, so `session.command` stays an opaque
  // string and agent-detection probes (login-shell.ts) see the same PATH. The
  // PATH value itself is never logged or rewritten here.
  if (platform === "win32") {
    foldWindowsPathEnv(env);
    env.MSYS2_PATH_TYPE = "inherit";
  }
  // PATH entries the user's interactive rc adds (~/.zshrc, ~/.bashrc) — the
  // `-lc` shells Mullion spawns never read them. See user-shell-env.ts.
  const userPath = getUserShellPath();
  if (userPath) env.PATH = mergePaths(env.PATH, userPath);
  // Allowlisted SDK variables (ANDROID_HOME, JAVA_HOME, …) the same rc files
  // export. Never overrides a key the service env already carries; a session's
  // own `env` is applied after this (launch-plan.ts) and wins over both.
  const recovered = getUserShellEnv(getUserShellRecoverKeys());
  for (const [key, value] of Object.entries(recovered)) {
    if (env[key] === undefined || env[key] === "") env[key] = value;
  }
  return env;
}

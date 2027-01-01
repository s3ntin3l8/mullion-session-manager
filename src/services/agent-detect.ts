import { readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createForcedRead } from "./forced-read.js";
import { runLoginShell, runLoginShellDetailed } from "./login-shell.js";
import {
  getUserShellEnvStatus,
  invalidateUserShellEnv,
  resolveUserShellEnv,
} from "./user-shell-env.js";
import { buildSessionEnv } from "./session-env.js";
import { getCodexHookTrust } from "./hook-adapters/codex-trust.js";
import type { DetectedAgent } from "../shared/types.js";
import { MANAGED_CLIS, managedCli } from "../shared/agent-clis.js";
import { opencodeVersionWarning } from "./hook-adapters/opencode.js";
import { getAdapterEmits, getAdapterVersionProbe } from "./hook-adapters/index.js";
import { parseLastDottedVersion } from "./hook-adapters/shared.js";
import type { AgentVersionProbe } from "./hook-adapters/types.js";

// Detects which shells and AI-CLI agents are actually usable on this host —
// vision item #6 ("autodetect AI CLIs, similar to claude cloudcli"). Probes
// with the EXACT shell/env shape PtyManager.bootstrapMaster() spawns a real
// session with ($SHELL -lc "...", env: buildSessionEnv()) — see
// pty-manager.ts and session-env.ts — so a "detected" result is a genuine
// guarantee the command will resolve at spawn time, not just an assumption
// about what's typically installed.

export type { DetectedAgent };

// A binary with no adapter (pi) still reports a version through the same
// login-shell probe; only the invocation/parser is adapter-specific.
// `pi --version` is a pure query (never a server start or a session) that
// prints its bare version (observed: `1.6.0`).
const DEFAULT_VERSION_PROBE: AgentVersionProbe = {
  args: "--version",
  parse: parseLastDottedVersion,
};

const KNOWN_SHELLS = ["bash", "zsh"];
// Deliberately not exhaustive — a curated set of common AI-CLI launch
// targets; project-level .crs/actions.json covers anything else. Exported
// (Phase 6, 6.2/#215) so task-agent-resolve.ts's issue-body `Agent:` line
// validates against the same list rather than a second, driftable copy.
// `pi` is the one entry with no hook adapter.
export const KNOWN_AGENTS: string[] = MANAGED_CLIS.map((cli) => cli.bin);

const KNOWN_BINS = [...KNOWN_SHELLS, ...KNOWN_AGENTS];
// Each builtin writes its result in the current shell. Start on a fresh line
// in case a login profile prints a message without a trailing newline.
const PATH_PROBE_SCRIPT = [
  "printf '\\n'",
  ...KNOWN_BINS.map((bin) => `printf '%s=' ${bin}; command -v ${bin} || printf '\\n'`),
].join("; ");

/** Read known bin=path records, skipping login-profile output. A later empty
 * record clears an earlier match so the probe's own answer takes precedence. */
export function parseAgentPaths(stdout: string): Map<string, string> {
  const paths = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator === -1) continue;
    const bin = line.slice(0, separator);
    if (!KNOWN_BINS.includes(bin)) continue;
    const resolved = line.slice(separator + 1);
    if (resolved) paths.set(bin, resolved);
    else paths.delete(bin);
  }
  return paths;
}

/** Ask one resolved CLI for its version, in the same login shell and under the
 * same 5 s deadline the path probe uses. `--version` is a pure query for every
 * KNOWN_AGENTS binary — never a server start or a session. An empty or
 * unparseable output is `null` (unknown), not an error. */
async function probeVersion(bin: string): Promise<string | null> {
  const spec = getAdapterVersionProbe(bin) ?? DEFAULT_VERSION_PROBE;
  const output = await runLoginShell(`${bin} ${spec.args}`);
  return output === null ? null : spec.parse(output);
}

/** Only the state is kept: the output can name the account. */
async function probeSignIn(bin: string): Promise<DetectedAgent["signIn"]> {
  const spec = managedCli(bin)?.signInState;
  const output = spec && (await runLoginShell(`${bin} ${spec.args} 2>&1`));
  if (!output) return undefined;
  if (spec.signedOut.test(output)) return "signed-out";
  return spec.signedIn.test(output) ? "signed-in" : undefined;
}

/** True when the interactive-PATH resolve failed for a transient reason (not a
 * deliberate opt-out or an unsupported shell), so a probe's "not found" may
 * only mean the user's rc-file PATH entries are missing. */
function interactivePathUnverified(): boolean {
  const { interactiveResolve, reason } = getUserShellEnvStatus();
  return (
    interactiveResolve === "fallback" &&
    (reason === "timeout" ||
      reason === "spawn-failed" ||
      reason === "unparseable" ||
      reason === "pending")
  );
}

/** A CLI whose installer ships only `<bin>.cmd`, `.bat` or `.ps1` (MiniMax
 * Code) is on a Windows session's PATH, but `command -v <bin>` in Git Bash
 * misses it (#4886). The first such file in PATH order for each of `bins`;
 * every directory is listed once. */
async function findWindowsScripts(bins: readonly string[]): Promise<Map<string, string>> {
  const scripts = new Map<string, string>();
  for (const entry of (buildSessionEnv().PATH ?? "").split(";")) {
    const dir = entry.replaceAll('"', "");
    if (!isAbsolute(dir)) continue;
    // Missing or unreadable: look further.
    const listed = await readdir(dir, { withFileTypes: true }).catch(() => []);
    // Windows file names ignore case.
    const files = new Map(
      listed.filter((f) => !f.isDirectory()).map((f) => [f.name.toLowerCase(), f.name]),
    );
    for (const bin of bins) {
      const name = [".cmd", ".bat", ".ps1"].map((ext) => files.get(bin + ext)).find(Boolean);
      if (name && !scripts.has(bin)) scripts.set(bin, join(dir, name));
    }
  }
  return scripts;
}

/** Resolve every known shell and agent CLI in one login shell, using the
 * session's PATH. If that lookup fails, keep earlier positive or failed
 * answers from `previous`. Two CLIs at a time are asked for their version and
 * sign-in state. */
export async function detectAgents(
  previous: readonly DetectedAgent[] = [],
  platform: NodeJS.Platform = process.platform,
): Promise<DetectedAgent[]> {
  const candidates: Array<{ bin: string; kind: DetectedAgent["kind"] }> = [
    ...KNOWN_SHELLS.map((bin) => ({ bin, kind: "shell" as const })),
    ...KNOWN_AGENTS.map((bin) => ({ bin, kind: "agent" as const })),
  ];

  const probed = await runLoginShellDetailed(PATH_PROBE_SCRIPT);
  const paths = parseAgentPaths(probed.stdout ?? "");
  const versions = new Map<string, string | null>();
  const signIns = new Map<string, DetectedAgent["signIn"]>();
  const resolvedAgents = KNOWN_AGENTS.filter((bin) => paths.has(bin));
  let nextAgent = 0;
  const probeVersions = async () => {
    while (nextAgent < resolvedAgents.length) {
      const bin = resolvedAgents[nextAgent++];
      const [version, signIn] = await Promise.all([probeVersion(bin), probeSignIn(bin)]);
      versions.set(bin, version);
      signIns.set(bin, signIn);
    }
  };
  await Promise.all([probeVersions(), probeVersions()]);

  // Only on an answer that can be trusted: otherwise it stays "couldn't check".
  const trusted = !probed.failure && !interactivePathUnverified();
  const scripts =
    platform === "win32" && trusted
      ? await findWindowsScripts(KNOWN_AGENTS.filter((bin) => !paths.has(bin)))
      : new Map<string, string>();

  return candidates.map(({ bin, kind }) => {
    const resolvedPath = paths.get(bin) ?? null;
    // "Nothing found" cannot be trusted when the interactive-PATH resolve
    // itself failed transiently: the probe then ran on the bare service PATH,
    // which lacks nvm/bun/... entries. Refresh re-runs the resolve.
    const failure =
      probed.failure ?? (resolvedPath === null && interactivePathUnverified() ? "error" : null);
    if (failure) {
      const prior = previous.find((p) => p.id === `${kind}:${bin}`);
      // Keep a prior positive (or prior probe-failed) answer — a transient
      // failure says nothing about whether the CLI is installed.
      if (prior && (prior.available || prior.probeError)) return prior;
    }
    const version = versions.get(bin) ?? null;
    const versionWarning = bin === "opencode" ? opencodeVersionWarning(version) : null;
    const script = scripts.get(bin);
    const signIn = signIns.get(bin);
    return {
      id: `${kind}:${bin}`,
      title: bin,
      command: bin,
      kind,
      available: resolvedPath !== null,
      path: resolvedPath,
      ...(failure ? { probeError: failure } : {}),
      ...(script ? { blocked: { path: script, reason: "windows-script" as const } } : {}),
      // Trust is a hooks.json/config.toml read, not a PATH probe — safe to
      // compute even when Codex itself isn't installed (getCodexHookTrust
      // just reports "not-installed" in that case too).
      ...(bin === "codex" ? { hookTrust: getCodexHookTrust() } : {}),
      ...(version ? { version } : {}),
      ...(versionWarning ? { versionWarning } : {}),
      ...(signIn ? { signIn } : {}),
      emits: getAdapterEmits(bin),
    };
  });
}

// Path and version probes spawn real shells, so results are
// cached briefly rather than re-probed on every request that needs them —
// both GET /api/agents and WS-3's launcher-merging routes (GET
// /api/actions, GET /api/projects/:id/actions) share this one cache rather
// than each probing independently.
const CACHE_TTL_MS = 60_000;
// A result holding a failed AGENT probe (timeout/error) is not an answer, so it
// is re-probed sooner than that. The delay does not grow (#4882): a re-probe
// only happens when something reads the list, though one that fails on an
// unverified PATH still runs the version shells too.
const FAILED_PROBE_TTL_MS = 10_000;

let cache: { data: DetectedAgent[]; expiresAt: number; readAt: number } | null = null;
// One shared in-flight probe batch: concurrent misses and background
// refreshes all await the same promise instead of each spawning their own
// set of login shells.
let refreshPromise: Promise<DetectedAgent[]> | null = null;

function refreshAgents(): Promise<DetectedAgent[]> {
  if (refreshPromise) return refreshPromise;
  // The probe's env (buildSessionEnv) only includes the user's interactive-rc
  // PATH once it has been resolved — wait for it so detection and launch agree.
  refreshPromise = resolveUserShellEnv()
    .then(() => detectAgents(cache?.data))
    .then((data) => {
      const failed = data.some((a) => a.kind === "agent" && a.probeError);
      const ttl = failed ? FAILED_PROBE_TTL_MS : CACHE_TTL_MS;
      cache = { data, expiresAt: Date.now() + ttl, readAt: Date.now() };
      return data;
    })
    .finally(() => {
      refreshPromise = null;
    });
  return refreshPromise;
}

let forcedRead = createForcedRead(rescanAgents);

function rescanAgents(): Promise<DetectedAgent[]> {
  // An explicit rescan: the user may just have edited their rc file.
  invalidateUserShellEnv();
  return refreshAgents();
}

/** When the list `getCachedAgents` currently answers with was read. */
export function getAgentsReadAt(): number | undefined {
  return cache?.readAt;
}

/** Stale-while-revalidate: once anything is cached, callers get it back
 * immediately and an expired entry only triggers a single background
 * re-probe. Only the very first call (nothing cached yet) or an explicit
 * `forceRefresh` waits on the login-shell probes — otherwise every palette
 * open after the 60s TTL would block on them. */
export async function getCachedAgents(forceRefresh = false): Promise<DetectedAgent[]> {
  if (forceRefresh) return forcedRead("", refreshPromise);
  if (cache) {
    if (cache.expiresAt <= Date.now()) {
      // Best-effort — detectAgents' probes never reject, but don't let an
      // unexpected throw become an unhandled rejection in the background.
      refreshAgents().catch(() => {});
    }
    return cache.data;
  }
  return refreshAgents();
}

/** Exported for tests only — production never needs to clear this. */
export function clearAgentsCacheForTests(): void {
  cache = null;
  refreshPromise = null;
  forcedRead = createForcedRead(rescanAgents);
}

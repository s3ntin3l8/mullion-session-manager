import { runLoginShell, runLoginShellDetailed } from "./login-shell.js";
import type { LoginShellFailure } from "./login-shell.js";
import {
  getUserShellEnvStatus,
  invalidateUserShellEnv,
  resolveUserShellEnv,
} from "./user-shell-env.js";
import { getCodexHookTrust, type CodexHookTrust } from "./hook-adapters/codex-trust.js";
import type { HookMessageKind } from "./hook-protocol.js";
import { claudeCodeAdapter } from "./hook-adapters/claude-code.js";
import { codexAdapter } from "./hook-adapters/codex.js";
import { openCodeAdapter, opencodeVersionWarning } from "./hook-adapters/opencode.js";
import { agyAdapter } from "./hook-adapters/agy.js";
import { mcodeAdapter } from "./hook-adapters/mcode.js";
import { getAdapterVersionProbe } from "./hook-adapters/index.js";
import { parseLastDottedVersion } from "./hook-adapters/shared.js";
import type { AgentVersionProbe } from "./hook-adapters/types.js";

// Detects which shells and AI-CLI agents are actually usable on this host —
// vision item #6 ("autodetect AI CLIs, similar to claude cloudcli"). Probes
// with the EXACT shell/env shape PtyManager.bootstrapMaster() spawns a real
// session with ($SHELL -lc "...", env: buildSessionEnv()) — see
// pty-manager.ts and session-env.ts — so a "detected" result is a genuine
// guarantee the command will resolve at spawn time, not just an assumption
// about what's typically installed.

export type AgentKind = "shell" | "agent";

export interface DetectedAgent {
  id: string;
  title: string;
  command: string;
  kind: AgentKind;
  available: boolean;
  /** Resolved absolute path, or null if not found on PATH. */
  path: string | null;
  /** Set when "not found" cannot be trusted, and no earlier good result could
   * stand in: `available: false` then means "could not be checked", NOT "not
   * installed". Three causes: the probe timed out (`"timeout"`), it failed to
   * run (`"error"`), or it ran cleanly but on an unverified PATH because the
   * interactive-PATH resolve failed transiently (also `"error"`). Omitted for
   * a probe that ran cleanly on a verified PATH. */
  probeError?: LoginShellFailure;
  /** Codex's `/hooks` trust status for Mullion's merged forwarder hooks
   * (issue #259) — "trusted" | "pending" | "not-installed". Only set for the
   * "codex" agent; every other agent omits this field entirely. Computed
   * per-machine (not per-session), so it belongs in this host-level probe
   * rather than a new route — see getCodexHookTrust(). */
  hookTrust?: CodexHookTrust;
  /** The CLI's reported `x.y.z`, probed with its adapter's `versionProbe`
   * (issue #3812; opencode's was the first, issue #1593). Omitted when the
   * agent is unavailable, or when the output has no parseable version —
   * unknown, never "older". */
  version?: string;
  /** Set (opencode only) when `version` is older than the adapter's minimum,
   * so the UI can say why a hosted session would fail to launch. */
  versionWarning?: string;
  /** Issue: extend surfaced session statuses — the hook-protocol `kind`s
   * this agent's launch can ever produce (see the matching HookAgentAdapter's
   * own `emits` doc comment), so the frontend can hide status legend
   * entries/filters this agent can never reach. Empty for shells and for any
   * KNOWN_AGENTS binary with no hook adapter at all (gemini, pi, grok) —
   * those reach only the byte-heuristic working/idle/needs_input/exited
   * states derived from PTY output, never a hook-confirmed one. */
  emits: readonly HookMessageKind[];
}

// A binary with no adapter (gemini, pi) still reports a version through the
// same login-shell probe; only the invocation/parser is adapter-specific.
// `--version` is a pure query for both (never a server start or a session):
// `pi --version` prints its bare version (observed: `1.6.0`), and so does
// gemini-cli's (observed: `0.38.2`).
const DEFAULT_VERSION_PROBE: AgentVersionProbe = {
  args: "--version",
  parse: parseLastDottedVersion,
};

// grok has no adapter yet, and its `--version` names two versions — observed:
// `grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]`. The default parser
// would report the trailing public one, so read the number after the name.
const GROK_VERSION_PROBE: AgentVersionProbe = {
  args: "--version",
  parse: (output) => [...output.matchAll(/^grok (\d+\.\d+\.\d+)/gm)].at(-1)?.[1] ?? null,
};

const KNOWN_SHELLS = ["bash", "zsh"];
// Deliberately not exhaustive — a curated set of common AI-CLI launch
// targets; project-level .crs/actions.json covers anything else. Exported
// (Phase 6, 6.2/#215) so task-agent-resolve.ts's issue-body `Agent:` line
// validates against the same list rather than a second, driftable copy.
export const KNOWN_AGENTS = [
  "claude",
  "codex",
  "opencode",
  "gemini",
  "agy",
  "pi",
  // Issue: mcode support — MiniMax Code's CLI binary is `mcode`. It HAS a
  // hook adapter (see hook-adapters/mcode.ts), so it reaches hook-confirmed
  // status states rather than only the byte heuristics.
  "mcode",
  // Grok Build (xAI). Detection only so far: no hook adapter.
  "grok",
];

// Issue: extend surfaced session statuses — maps a KNOWN_AGENTS binary name
// to the hook adapter that actually instruments it (see
// hook-adapters/index.ts's ADAPTERS list and each adapter's own `matches()`,
// which pattern-match the full launch COMMAND rather than this bare binary
// name — this is a separate, narrower lookup for capability reporting only,
// not a second source of truth for which adapter handles a given launch).
// Binaries with no entry (gemini, pi, grok) have no hook adapter at all.
const HOOK_ADAPTER_EMITS_BY_BIN: Partial<Record<string, readonly HookMessageKind[]>> = {
  claude: claudeCodeAdapter.emits,
  codex: codexAdapter.emits,
  opencode: openCodeAdapter.emits,
  agy: agyAdapter.emits,
  mcode: mcodeAdapter.emits,
};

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
  const spec =
    bin === "grok" ? GROK_VERSION_PROBE : (getAdapterVersionProbe(bin) ?? DEFAULT_VERSION_PROBE);
  const output = await runLoginShell(`${bin} ${spec.args}`);
  return output === null ? null : spec.parse(output);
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

/** Resolve every known shell and agent CLI in one login shell, using the
 * session's PATH. If that lookup fails, keep earlier positive or failed
 * answers from `previous`. Version queries run two at a time. */
export async function detectAgents(
  previous: readonly DetectedAgent[] = [],
): Promise<DetectedAgent[]> {
  const candidates: Array<{ bin: string; kind: AgentKind }> = [
    ...KNOWN_SHELLS.map((bin) => ({ bin, kind: "shell" as const })),
    ...KNOWN_AGENTS.map((bin) => ({ bin, kind: "agent" as const })),
  ];

  const probed = await runLoginShellDetailed(PATH_PROBE_SCRIPT);
  const paths = parseAgentPaths(probed.stdout ?? "");
  const versions = new Map<string, string | null>();
  const resolvedAgents = KNOWN_AGENTS.filter((bin) => paths.has(bin));
  let nextAgent = 0;
  const probeVersions = async () => {
    while (nextAgent < resolvedAgents.length) {
      const bin = resolvedAgents[nextAgent++];
      versions.set(bin, await probeVersion(bin));
    }
  };
  await Promise.all([probeVersions(), probeVersions()]);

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
    return {
      id: `${kind}:${bin}`,
      title: bin,
      command: bin,
      kind,
      available: resolvedPath !== null,
      path: resolvedPath,
      ...(failure ? { probeError: failure } : {}),
      // Trust is a hooks.json/config.toml read, not a PATH probe — safe to
      // compute even when Codex itself isn't installed (getCodexHookTrust
      // just reports "not-installed" in that case too).
      ...(bin === "codex" ? { hookTrust: getCodexHookTrust() } : {}),
      ...(version ? { version } : {}),
      ...(versionWarning ? { versionWarning } : {}),
      emits: HOOK_ADAPTER_EMITS_BY_BIN[bin] ?? [],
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
// must not be served for the full TTL: a startup burst of probes on a busy host
// would otherwise pin "not found" for a minute (and the primary's re-read
// cadence stretches that further). Re-probe sooner, but back off per
// consecutive failed batch (10 s, 20 s, 40 s, then CACHE_TTL_MS): a host whose
// probes keep failing is overloaded, and a fixed short TTL would multiply the
// login-shell churn that caused the timeouts.
const FAILED_PROBE_TTL_MS = 10_000;
let consecutiveFailedBatches = 0;

let cache: { data: DetectedAgent[]; expiresAt: number } | null = null;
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
      consecutiveFailedBatches = failed ? consecutiveFailedBatches + 1 : 0;
      const ttl = failed
        ? Math.min(FAILED_PROBE_TTL_MS * 2 ** (consecutiveFailedBatches - 1), CACHE_TTL_MS)
        : CACHE_TTL_MS;
      cache = { data, expiresAt: Date.now() + ttl };
      return data;
    })
    .finally(() => {
      refreshPromise = null;
    });
  return refreshPromise;
}

/** Stale-while-revalidate: once anything is cached, callers get it back
 * immediately and an expired entry only triggers a single background
 * re-probe. Only the very first call (nothing cached yet) or an explicit
 * `forceRefresh` waits on the login-shell probes — otherwise every palette
 * open after the 60s TTL would block on them. */
export async function getCachedAgents(forceRefresh = false): Promise<DetectedAgent[]> {
  if (forceRefresh) {
    // An explicit rescan: the user may just have edited their rc file.
    invalidateUserShellEnv();
    return refreshAgents();
  }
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
  consecutiveFailedBatches = 0;
  refreshPromise = null;
}

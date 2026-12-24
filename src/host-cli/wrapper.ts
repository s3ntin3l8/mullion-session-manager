import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ExitCode, type ExitCodeValue } from "./exit-codes.js";
import type { InstallLayout } from "./layout.js";
import { reloadLaunchdJob, restartService } from "./service.js";

// Issue #3855 — the macOS "Mullion Server.app" wrapper (#3784) through
// `mullion-host`: the tray reads the wrapper's state from `status --json` and
// refreshes it with `wrapper refresh`, never by running
// scripts/macos-app-wrapper.sh itself. The script stays the one owner of the
// bundle; this module only runs it, from the install's own release.

export const WRAPPER_BUNDLE_NAME = "Mullion Server.app";

/** `macos-app-wrapper.sh check --json`'s object, plus the bundle's `path`. */
export interface MacosAppWrapperStatus {
  path: string;
  exists: boolean;
  signatureValid: boolean;
  plistPointsAtWrapper: boolean;
  state: "active" | "opt-out" | "fallback";
  nodeSource: string | null;
  currentNode: string | null;
  stale: boolean;
  /** An intact bundle from before the launcher (a copy of node); `exists` is
   * false for it. Additive: no schema bump. */
  oldLayout: boolean;
  /** Present only when the installer recorded why the state is "fallback"
   * (e.g. the node cannot be copied into the bundle). Additive: no schema bump. */
  reason?: string;
}

/** stdout and stderr apart: `build --json` prints its JSON on stdout and a
 * "grant Full Disk Access again" notice on stderr. */
export type ScriptRunner = (
  file: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ code: number; stdout: string; stderr: string }>;

export const runScript: ScriptRunner = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      const code = !err ? 0 : typeof err.code === "number" ? err.code : 1;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });

/** `check` runs on every `status` poll: it must answer fast or not at all. */
export const WRAPPER_CHECK_TIMEOUT_MS = 5_000;
/** `build` copies and signs a node binary. */
export const WRAPPER_BUILD_TIMEOUT_MS = 120_000;

export function wrapperScriptPath(layout: InstallLayout): string {
  return path.join(layout.home, "current", "scripts", "macos-app-wrapper.sh");
}

export function wrapperBundlePath(layout: InstallLayout): string {
  const recorded = layout.installJson?.macosAppWrapper?.path;
  return typeof recorded === "string" && recorded
    ? recorded
    : path.join(layout.home, WRAPPER_BUNDLE_NAME);
}

/** --home always, and --node the install's own node when install.json names
 * it: the caller's PATH (a tray's, a login shell's) may resolve another one,
 * and the launcher is smoke-tested against the node the install runs. */
function scriptArgs(layout: InstallLayout, command: "build" | "check" | "migrate"): string[] {
  const args = [command, "--json", "--home", layout.home];
  const node = layout.installJson?.node;
  if (typeof node === "string" && node) args.push("--node", node);
  return args;
}

function lastJsonLine(stdout: string): Record<string, unknown> | null {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const STATES = new Set(["active", "opt-out", "fallback"]);

/**
 * The wrapper's state for `status --json`. Null off macOS, for an install the
 * installer recorded as opted out, and whenever the check cannot answer (no
 * script in this release, a non-zero exit, a timeout, unparseable output):
 * status is polled, so this never throws.
 */
export async function checkWrapper(
  layout: InstallLayout,
  platform: NodeJS.Platform,
  run: ScriptRunner = runScript,
): Promise<MacosAppWrapperStatus | null> {
  if (platform !== "darwin") return null;
  if (layout.installJson?.macosAppWrapper?.state === "opt-out") return null;
  const script = wrapperScriptPath(layout);
  if (!fs.existsSync(script)) return null;
  let result: Awaited<ReturnType<ScriptRunner>>;
  try {
    result = await run(script, scriptArgs(layout, "check"), WRAPPER_CHECK_TIMEOUT_MS);
  } catch {
    return null;
  }
  if (result.code !== 0) return null;
  const o = lastJsonLine(result.stdout);
  if (!o || typeof o.state !== "string" || !STATES.has(o.state)) return null;
  if (o.state === "opt-out") return null;
  const recordedReason = layout.installJson?.macosAppWrapper?.reason;
  const reasonFromInstall =
    typeof recordedReason === "string" && recordedReason ? recordedReason : null;
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  return {
    path: wrapperBundlePath(layout),
    exists: o.exists === true,
    signatureValid: o.signatureValid === true,
    plistPointsAtWrapper: o.plistPointsAtWrapper === true,
    state: o.state as MacosAppWrapperStatus["state"],
    nodeSource: str(o.nodeSource),
    currentNode: str(o.currentNode),
    stale: o.stale === true,
    oldLayout: o.oldLayout === true,
    ...(o.state === "fallback" && reasonFromInstall ? { reason: reasonFromInstall } : {}),
  };
}

export interface RefreshDeps {
  run?: ScriptRunner;
  restart?: (service: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  reload?: (
    service: string,
    plist: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
}

export interface RefreshOutcome {
  exitCode: ExitCodeValue;
  error?: string;
  path?: string;
  /** The launcher bundle was replaced: a new cdhash, so Full Disk Access (and
   * any other privacy permission) must be granted to "Mullion Server" again. */
  rebuilt?: boolean;
  nodeSource?: string | null;
  restarted?: boolean;
}

/**
 * `wrapper refresh`: `build` (a no-op for an intact bundle with the shipped
 * launcher's cdhash), then restart the job so it runs what is now on disk — a
 * bundle rebuilt out of band is picked up the same way. Refused unless the
 * wrapper is the job's node (state "active"): an opted-out or fallback
 * install's plist does not run the bundle, and only the installer changes that.
 *
 * An old-layout install goes through `migrate` instead, which also rewrites
 * the plist, so the job is reloaded: a restart would keep the old definition.
 */
export async function refreshWrapper(
  layout: InstallLayout,
  platform: NodeJS.Platform,
  deps: RefreshDeps = {},
): Promise<RefreshOutcome> {
  if (platform !== "darwin") {
    return { exitCode: ExitCode.BadArguments, error: "wrapper refresh is macOS-only" };
  }
  const run = deps.run ?? runScript;
  const status = await checkWrapper(layout, platform, run);
  const recorded = layout.installJson?.macosAppWrapper?.state;
  const state = status?.state ?? (typeof recorded === "string" ? recorded : null);
  if (state !== "active") {
    return {
      exitCode: ExitCode.WrapperNotActive,
      error: `the job does not run the Mullion Server wrapper (state: ${state ?? "unknown"}); re-run the installer to set it up`,
    };
  }
  // Also a plist that does not run the launcher although the wrapper is
  // active: an old-layout install whose bundle was already replaced.
  if (status && (status.oldLayout || !status.plistPointsAtWrapper)) {
    const migration = await runJson(run, layout, "migrate");
    if (!migration.json) return buildFailed(migration.detail);
    const plist = migration.json.plist;
    if (migration.json.migrated === true && typeof plist === "string") {
      return afterRestart(
        {
          exitCode: ExitCode.Ok,
          path: wrapperBundlePath(layout),
          rebuilt: true,
          nodeSource: typeof layout.installJson?.node === "string" ? layout.installJson.node : null,
          restarted: false,
        },
        layout.service,
        await (deps.reload ?? ((s: string, p: string) => reloadLaunchdJob(s, p)))(
          layout.service,
          plist,
        ),
      );
    }
  }
  const { json: built, detail } = await runJson(run, layout, "build");
  if (!built) return buildFailed(detail);
  const outcome: RefreshOutcome = {
    exitCode: ExitCode.Ok,
    path: typeof built.path === "string" ? built.path : wrapperBundlePath(layout),
    rebuilt: built.rebuilt === true,
    nodeSource: typeof built.nodeSource === "string" ? built.nodeSource : null,
    restarted: false,
  };
  const restarted = await (
    deps.restart ?? ((s: string) => restartService(s, { platform: "darwin" }))
  )(layout.service);
  return afterRestart(outcome, layout.service, restarted);
}

/** Runs one of the script's --json commands; `json` is null when it failed. */
async function runJson(
  run: ScriptRunner,
  layout: InstallLayout,
  command: "build" | "migrate",
): Promise<{ json: Record<string, unknown> | null; detail: string }> {
  let result: Awaited<ReturnType<ScriptRunner>>;
  try {
    result = await run(
      wrapperScriptPath(layout),
      scriptArgs(layout, command),
      WRAPPER_BUILD_TIMEOUT_MS,
    );
  } catch (err) {
    result = { code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
  const json = result.code === 0 ? lastJsonLine(result.stdout) : null;
  return { json, detail: result.stderr.trim().split("\n").at(-1) || `exit ${result.code}` };
}

function buildFailed(detail: string): RefreshOutcome {
  return { exitCode: ExitCode.WrapperBuildFailed, error: `the wrapper build failed: ${detail}` };
}

function afterRestart(
  outcome: RefreshOutcome,
  service: string,
  restarted: { ok: true } | { ok: false; message: string },
): RefreshOutcome {
  if (!restarted.ok) {
    return {
      ...outcome,
      exitCode: ExitCode.RestartFailed,
      error: `restarting ${service} failed: ${restarted.message}`,
    };
  }
  return { ...outcome, restarted: true };
}

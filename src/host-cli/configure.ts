import os from "node:os";
import path from "node:path";
import { identityStatePath, loadAgentIdentity } from "../services/agent-identity.js";
import { readProjectsRootsOverride } from "../services/agent-projects-roots.js";
import { ExitCode, type ExitCodeValue } from "./exit-codes.js";
import { normalizePrimaryBase, setEnvValues, type InstallLayout } from "./layout.js";
import { restartService } from "./service.js";

// Issue #3855 — `mullion-host agent configure`: the one writer of an agent's
// connection settings in its .env, so the desktop tray's advanced settings
// never edit the file themselves. Everything is validated before anything is
// written; the write is one atomic rename; the service is restarted only when
// a value actually changed. No field here is a secret: one that ever is must
// arrive on stdin, like `pair`'s code, never as an argument.

export interface ConfigureOptions {
  /** undefined: leave as is. */
  primaryUrl?: string;
  /** undefined: leave as is; "": clear (the primary shows the hostname). */
  name?: string;
  /** undefined: leave as is; "": clear. The .env's own comma-separated form. */
  projectsRoots?: string;
  force: boolean;
  restart: boolean;
}

export interface ConfigureDeps {
  restart?: (service: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  /** The saved primary-side override of the roots (null: none). */
  readRootsOverride?: () => string[] | null;
  platform?: NodeJS.Platform;
}

/** The values the agent runs with once restarted. */
export interface EffectiveConfig {
  primaryUrl: string | null;
  name: string | null;
  projectsRoots: string[];
  /** "override" when a root list saved from the primary's Settings → Hosts
   * wins over PROJECTS_ROOTS (it does unless PROJECTS_ROOTS_LOCKED is set). */
  projectsRootsSource: "env" | "override";
}

export interface ConfigureOutcome {
  exitCode: ExitCodeValue;
  error?: string;
  changed: string[];
  restarted: boolean;
  effective: EffectiveConfig | null;
}

const NAME_MAX = 100;

/**
 * A value the .env's readers all read back as written: node's `parseEnv` (the
 * CLI and the Windows task), `run-with-env.sh` (launchd) and systemd's
 * EnvironmentFile. Quoting would mean three quoting rules, so a value one of
 * them would read differently is refused instead: a line break or other
 * control character, `#` (an inline comment to parseEnv), a quote at either
 * end, leading or trailing whitespace, and a backslash outside Windows
 * (systemd's escape character). Inner spaces and apostrophes are fine.
 */
export function envValueProblem(value: string, platform: NodeJS.Platform): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return "contains a line break or control character";
  if (value.includes("#")) return "contains '#'";
  if (value !== value.trim()) return "starts or ends with whitespace";
  if (/^["'`]|["'`]$/.test(value)) return "starts or ends with a quote";
  if (platform !== "win32" && value.includes("\\")) return "contains a backslash";
  return null;
}

function splitRoots(raw: string): string[] {
  return raw
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
}

function isAbsoluteRoot(root: string, platform: NodeJS.Platform): boolean {
  if (root === "~" || root.startsWith("~/")) return true;
  if (platform === "win32") return /^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\");
  return root.startsWith("/");
}

/** The validated .env value for each option given, or the first problem. */
export function validateConfigure(
  opts: Pick<ConfigureOptions, "primaryUrl" | "name" | "projectsRoots">,
  platform: NodeJS.Platform,
): { values: Record<string, string> } | { error: string } {
  const values: Record<string, string> = {};
  if (opts.primaryUrl !== undefined) {
    const base = normalizePrimaryBase(opts.primaryUrl);
    if (base === null) {
      return {
        error:
          "--primary-url must be an http(s) URL (scheme://host[:port][/path]) with no credentials, query or fragment",
      };
    }
    values.MULLION_PRIMARY_URL = base;
  }
  if (opts.name !== undefined) {
    const name = opts.name.trim();
    const problem = envValueProblem(name, platform);
    if (problem) return { error: `--name ${problem}` };
    if (name.length > NAME_MAX) return { error: `--name is longer than ${NAME_MAX} characters` };
    values.MULLION_AGENT_NAME = name;
  }
  if (opts.projectsRoots !== undefined) {
    const roots = splitRoots(opts.projectsRoots);
    for (const root of roots) {
      const problem = envValueProblem(root, platform);
      if (problem) return { error: `--projects-roots: a root ${problem}` };
      if (!isAbsoluteRoot(root, platform)) {
        return {
          error: "--projects-roots: every root must be an absolute path (or start with ~/)",
        };
      }
    }
    values.PROJECTS_ROOTS = roots.join(",");
  }
  return { values };
}

/**
 * The directories the agent itself refuses as project roots — what
 * `protectedAgentDirs` derives from app.config, from the .env here — so an
 * override the agent would reject is not reported as effective.
 */
export function protectedDirs(layout: InstallLayout): string[] {
  const dirs = [path.join(os.homedir(), ".mullion"), layout.home, layout.sessionsDir];
  const db = (layout.env.DATABASE_URL ?? "").trim();
  if (db.startsWith("file:")) {
    dirs.push(path.resolve(layout.home, "current", db.slice("file:".length)));
  }
  return dirs;
}

function envFlag(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((value ?? "").trim());
}

export function effectiveConfig(
  env: Record<string, string>,
  readRootsOverride: () => string[] | null,
): EffectiveConfig {
  const override = envFlag(env.PROJECTS_ROOTS_LOCKED) ? null : readRootsOverride();
  return {
    primaryUrl: normalizePrimaryBase(env.MULLION_PRIMARY_URL ?? "") ?? null,
    name: (env.MULLION_AGENT_NAME ?? "").trim() || null,
    projectsRoots: override ?? splitRoots(env.PROJECTS_ROOTS ?? ""),
    projectsRootsSource: override ? "override" : "env",
  };
}

export async function runConfigure(
  layout: InstallLayout,
  opts: ConfigureOptions,
  deps: ConfigureDeps = {},
): Promise<ConfigureOutcome> {
  const platform = deps.platform ?? process.platform;
  const readRootsOverride =
    deps.readRootsOverride ?? (() => readProjectsRootsOverride(protectedDirs(layout)));
  const fail = (exitCode: ExitCodeValue, error: string): ConfigureOutcome => ({
    exitCode,
    error,
    changed: [],
    restarted: false,
    effective: null,
  });
  if (layout.role !== "agent") {
    return fail(ExitCode.NotAnAgent, "this install is a primary; only an agent can be configured");
  }
  const checked = validateConfigure(opts, platform);
  if ("error" in checked) return fail(ExitCode.BadArguments, checked.error);
  if (!layout.envExists) {
    return fail(ExitCode.Unexpected, `${layout.envFile} does not exist; re-run the installer`);
  }

  // Only what differs from the .env is written: a no-op stays a no-op (no
  // rewrite, no restart).
  const changes: Record<string, string> = {};
  for (const [key, value] of Object.entries(checked.values)) {
    const current =
      key === "MULLION_PRIMARY_URL"
        ? (normalizePrimaryBase(layout.env[key] ?? "") ?? (layout.env[key] ?? "").trim())
        : (layout.env[key] ?? "").trim();
    if (current !== value) changes[key] = value;
  }

  if (
    changes.MULLION_PRIMARY_URL !== undefined &&
    !opts.force &&
    loadAgentIdentity(identityStatePath(layout.sessionsDir)) !== null
  ) {
    return fail(
      ExitCode.PrimaryChangeRefused,
      "this agent is paired with its current primary, and that identity is not valid on another one; pair it with the new primary instead (mullion-host pair <url>), or pass --force to change the URL anyway and re-pair afterwards",
    );
  }

  const changed = Object.keys(changes);
  let env = layout.env;
  if (changed.length > 0) {
    try {
      await setEnvValues(layout.envFile, changes);
    } catch (err) {
      return fail(ExitCode.Unexpected, err instanceof Error ? err.message : String(err));
    }
    env = { ...layout.env, ...changes };
  }
  const effective = effectiveConfig(env, readRootsOverride);
  if (changed.length === 0 || !opts.restart) {
    return { exitCode: ExitCode.Ok, changed, restarted: false, effective };
  }
  const restarted = await (deps.restart ?? ((s: string) => restartService(s)))(layout.service);
  if (!restarted.ok) {
    return {
      exitCode: ExitCode.RestartFailed,
      error: `the .env was updated, but restarting ${layout.service} failed: ${restarted.message}`,
      changed,
      restarted: false,
      effective,
    };
  }
  return { exitCode: ExitCode.Ok, changed, restarted: true, effective };
}

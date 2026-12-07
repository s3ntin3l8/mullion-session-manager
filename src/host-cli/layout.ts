import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { savePrivateFileAtomic } from "../services/agent-identity.js";
import { normalizePairingOrigin } from "../shared/pairing-link.js";
import { launchdLabelForRole, windowsTaskNameForRole } from "../services/service-unit.js";

// Issue #2194 — how `mullion-host` finds the install it belongs to, without a
// session and without reimplementing what deploy/install.sh decided. The
// layout is install.sh's: $MULLION_HOME/{current -> releases/<v>, .env,
// install.json, data/, logs/}.

/** What deploy/install.sh writes to $MULLION_HOME/install.json. Every field is
 * optional here: a hint, not the truth (an install updated by an older
 * self-update.sh may not have one yet). */
export interface InstallJson {
  role?: string;
  version?: string;
  home?: string;
  envFile?: string;
  logFile?: string;
  service?: string;
  taskName?: string;
  node?: string;
  hostCli?: string[];
  /** macOS only (issue #3784): the "Mullion Server.app" wrapper. */
  macosAppWrapper?: {
    path?: string;
    state?: string;
    nodeSource?: string | null;
    nodeSha256?: string | null;
    /** Why the wrapper is in the "fallback" state, when the installer knew. */
    reason?: string;
  };
}

export interface InstallLayout {
  home: string;
  installJson: InstallJson | null;
  env: Record<string, string>;
  envFile: string;
  envExists: boolean;
  role: "primary" | "agent";
  version: string | null;
  service: string;
  sessionsDir: string;
}

/**
 * The install root a CLI module at `moduleFile` belongs to, or null (a dev
 * checkout). Node resolves the main module through symlinks, so the path seen
 * here is `<home>/releases/<v>/dist/host-cli/…`, never `<home>/current/…`.
 */
export function homeFromModulePath(moduleFile: string): string | null {
  const releaseDir = path.resolve(path.dirname(moduleFile), "..", "..");
  const parent = path.dirname(releaseDir);
  if (path.basename(parent) === "releases") {
    const home = path.dirname(parent);
    if (fs.existsSync(path.join(home, "current"))) return home;
  }
  if (path.basename(releaseDir) === "current") return path.dirname(releaseDir);
  return null;
}

export function defaultHome(): string | null {
  return homeFromModulePath(fileURLToPath(import.meta.url));
}

export function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export function readEnvFile(envFile: string): { exists: boolean; env: Record<string, string> } {
  let raw: string;
  try {
    raw = fs.readFileSync(envFile, "utf8");
  } catch {
    return { exists: false, env: {} };
  }
  return { exists: true, env: { ...parseEnv(raw) } as Record<string, string> };
}

/** The service a role's install registers on `platform` — install.sh's names. */
export function defaultServiceName(role: string, platform: NodeJS.Platform): string {
  if (platform === "darwin") return launchdLabelForRole(role);
  if (platform === "win32") return windowsTaskNameForRole(role);
  return role === "agent" ? "mullion-agent.service" : "mullion.service";
}

/**
 * SESSIONS_DIR exactly as install.sh's pairing step resolves it: from the .env
 * (blank → `./data/sessions`), a relative value against `<home>/current` (the
 * service's working directory); with no .env at all, `<home>/data/sessions`.
 */
export function resolveSessionsDir(home: string, env: Record<string, string>, envExists: boolean) {
  if (!envExists) return path.join(home, "data", "sessions");
  const raw = (env.SESSIONS_DIR ?? "").trim() || "./data/sessions";
  return path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)
    ? raw
    : path.resolve(home, "current", raw);
}

export function loadLayout(
  home: string,
  platform: NodeJS.Platform = process.platform,
): InstallLayout {
  const installJson = readJsonFile<InstallJson>(path.join(home, "install.json"));
  const envFile = path.join(home, ".env");
  const { exists: envExists, env } = readEnvFile(envFile);
  const rawRole = installJson?.role ?? env.MULLION_ROLE ?? "primary";
  const role = rawRole === "agent" ? "agent" : "primary";
  // The running release's own package.json is the truth; install.json's copy
  // can lag one update behind.
  const pkg = readJsonFile<{ version?: string }>(path.join(home, "current", "package.json"));
  const version = pkg?.version ?? installJson?.version ?? null;
  // MULLION_SERVICE_UNIT first: it is the daemon's own override
  // (service-unit.ts), so a renamed unit restarts the same from the CLI as it
  // does from the dashboard.
  const service =
    env.MULLION_SERVICE_UNIT?.trim() ||
    installJson?.service ||
    installJson?.taskName ||
    defaultServiceName(role, platform);
  return {
    home,
    installJson,
    env,
    envFile,
    envExists,
    role,
    version,
    service,
    sessionsDir: resolveSessionsDir(home, env, envExists),
  };
}

/**
 * The primary's base URL as `pair` takes it: the rules of
 * `normalizePairingOrigin` (http(s), no userinfo) plus no query or fragment.
 * A path prefix is KEPT, not dropped: install.sh's MULLION_AGENT_PRIMARY_URL is
 * a base URL, and both the redeem and the daemon's channel URL honour a path
 * prefix. Trailing slashes are trimmed. Null when it does not qualify.
 */
export function normalizePrimaryBase(raw: string): string | null {
  const origin = normalizePairingOrigin(raw.trim());
  if (origin === null) return null;
  const url = new URL(raw.trim());
  if (url.search || url.hash) return null;
  return `${origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function isInstalled(home: string | null): home is string {
  return home !== null && fs.existsSync(path.join(home, "current"));
}

/**
 * Set KEY in the .env, keeping every other line as it is. The first KEY line is
 * replaced in place, later duplicates dropped; absent, it is appended. Written
 * through a private temp file (0600, or a per-user ACL on Windows) and a
 * rename, so the tray never sees a partial file.
 */
export async function setEnvValue(envFile: string, key: string, value: string): Promise<void> {
  await setEnvValues(envFile, { [key]: value });
}

/** `setEnvValue` for several keys at once: one read, one atomic write. */
export async function setEnvValues(envFile: string, values: Record<string, string>): Promise<void> {
  const raw = fs.readFileSync(envFile, "utf8");
  const lines = raw.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const out: string[] = [];
  const replaced = new Set<string>();
  const keys = Object.keys(values);
  const matchers = keys.map((key) => ({
    key,
    re: new RegExp(`^\\s*(export\\s+)?${key}\\s*=`),
  }));
  for (const line of lines) {
    const hit = matchers.find((m) => m.re.test(line));
    if (!hit) {
      out.push(line);
      continue;
    }
    if (!replaced.has(hit.key)) out.push(`${hit.key}=${values[hit.key]}`);
    replaced.add(hit.key);
  }
  for (const key of keys) if (!replaced.has(key)) out.push(`${key}=${values[key]}`);
  await savePrivateFileAtomic(envFile, `${out.join("\n")}\n`);
}

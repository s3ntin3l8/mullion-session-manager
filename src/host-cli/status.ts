import path from "node:path";
import { identityStatePath, loadAgentIdentity } from "../services/agent-identity.js";
import {
  agentStatusPath,
  isVersionString,
  primaryOriginOf,
  readAgentStatusFile,
  writeFileAtomicSync,
} from "../services/agent-status-file.js";
import {
  IN_FLIGHT_PHASES,
  isStale,
  readStatusFile,
  STALE_STATUS_SECONDS,
} from "../services/update-apply.js";
import type { KeepAwakeState } from "../services/keep-awake.js";
import type { FullDiskAccess } from "../services/macos-full-disk-access.js";
import type { UpdateCheckResult, UpdateStatus } from "../shared/types.js";
import {
  isInstalled,
  loadLayout,
  normalizePrimaryBase,
  readJsonFile,
  type InstallLayout,
} from "./layout.js";
import { normalizePairingOrigin } from "../shared/pairing-link.js";
import { checkWrapper, type MacosAppWrapperStatus, type ScriptRunner } from "./wrapper.js";

// Issue #2194 — `mullion-host status`: what the desktop tray shows. State is
// data here, not an error: a stopped or unpaired install is a normal answer.
// Never prints the machine credential or anything read from the identity file
// beyond "it is there and well-formed".

export const HOST_CLI_SCHEMA_VERSION = 1;

export interface HostStatus {
  schemaVersion: number;
  installed: boolean;
  role: "primary" | "agent" | null;
  version: string | null;
  home: string | null;
  service: string | null;
  running: boolean;
  sessions: { alive: number; tracked: number } | null;
  paired: boolean;
  channel: {
    state: string;
    primaryOrigin: string | null;
    connectedAt: number | null;
    lastError: string | null;
    updatedAt: number;
  } | null;
  dashboardUrl: string | null;
  update: { available: boolean; targetVersion: string | null } | null;
  updatePhase: string | null;
  /** macOS: the Mullion Server.app wrapper (issue #3855); null elsewhere. */
  macosAppWrapper: MacosAppWrapperStatus | null;
  /** Issue #3865: the status file with its age; null when there is none. */
  updateStatus: { phase: string; updatedAt: number | null; stale: boolean } | null;
  /**
   * macOS: whether the running server has Full Disk Access, as its /ready
   * reports it (issue #3959); null when it did not, or elsewhere.
   */
  macosFullDiskAccess: FullDiskAccess | null;
  /**
   * macOS: whether the running server holds the machine awake, as its /ready
   * reports it (issue #1866); null when it did not, or elsewhere.
   */
  macosKeepAwake: KeepAwakeState | null;
}

export type ReadyProbe = (url: string) => Promise<{ status: number; body: unknown } | null>;

/** GET /ready with a short timeout; null when nothing answers. */
export const probeReady: ReadyProbe = async (url) => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: "manual" });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch {
    return null;
  }
};

/** The loopback address to reach a server bound to `host` (a wildcard binds loopback too). */
export function localBaseUrl(env: Record<string, string>): string {
  const port = Number(env.PORT) || 3000;
  let host = (env.HOST ?? "").trim() || "127.0.0.1";
  if (host === "0.0.0.0" || host === "*") host = "127.0.0.1";
  if (host === "::" || host === "[::]") host = "::1";
  const literal = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${literal}:${port}`;
}

/**
 * Where a person opens the dashboard. An agent prefers the public URL its
 * primary reports (`publicUrl`, cached by `agentPublicUrl`) and falls back to
 * the primary's origin; a primary prefers what its own server reports
 * (`ownPublicUrl`, which covers the value saved in Settings), then its
 * MULLION_PUBLIC_URL.
 */
export function dashboardUrlFor(
  layout: InstallLayout,
  reportedPublic: string | null = null,
): string | null {
  if (layout.role === "agent") {
    return reportedPublic ?? primaryOriginOf(layout.env.MULLION_PRIMARY_URL ?? "");
  }
  const publicUrl = reportedPublic ?? primaryOriginOf(layout.env.MULLION_PUBLIC_URL ?? "");
  if (publicUrl) return publicUrl;
  const port = Number(layout.env.PORT) || 3000;
  return `http://localhost:${port}`;
}

// The primary's public URL as an agent learned it, cached next to
// update-check.json with the same TTLs and budget: `status` is polled by the
// tray. A cached answer (including "none") never outlives the TTL.
const PUBLIC_URL_CACHE_FILE = "public-url-check.json";
const PUBLIC_URL_MAX_BYTES = 256 * 1024;

interface PublicUrlCache {
  checkedAt: number;
  /** The validated origin the primary reported; null when it reported none. */
  publicUrl?: string | null;
  error?: string;
  /** The primary this answer is about, so a re-pointed agent never reuses it. */
  primary?: string;
}

/** Fetches the primary's `publicUrl` (unvalidated); throws when it cannot. */
export type PublicUrlFetch = (
  primaryBase: string,
  signal: AbortSignal,
  headers?: Record<string, string>,
) => Promise<unknown>;

/** GET <primary>/api/server-info, no redirects, bounded body. */
export const fetchPrimaryPublicUrl: PublicUrlFetch = async (primaryBase, signal, headers) => {
  const res = await fetch(`${primaryBase}/api/server-info`, {
    signal,
    redirect: "manual",
    headers: { accept: "application/json", ...headers },
  });
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > PUBLIC_URL_MAX_BYTES) throw new Error("too large");
  const reader = res.body?.getReader();
  if (!reader) throw new Error("no body");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > PUBLIC_URL_MAX_BYTES) {
      void reader.cancel().catch(() => {});
      throw new Error("too large");
    }
    chunks.push(value);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { publicUrl?: unknown };
  return parsed?.publicUrl ?? null;
};

/** An http(s) origin with no credentials and no path, or null. */
export function validPublicOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password || u.search || (u.hash && u.hash !== "#")) return null;
  if (u.pathname !== "" && u.pathname !== "/") return null;
  if (value.includes("?")) return null;
  return normalizePairingOrigin(u.origin);
}

/**
 * The primary's public URL for an agent: from the cache file while fresh,
 * otherwise from the primary within `budgetMs`. Null means "use the primary
 * origin". A failure or timeout is remembered for UPDATE_FAILURE_TTL_MS.
 */
export async function agentPublicUrl(
  layout: InstallLayout,
  fetchPublic: PublicUrlFetch = fetchPrimaryPublicUrl,
  opts: { now?: number; budgetMs?: number } = {},
): Promise<string | null> {
  if (layout.role !== "agent") return null;
  const base = normalizePrimaryBase(layout.env.MULLION_PRIMARY_URL ?? "");
  if (!base) return null;
  const now = opts.now ?? Date.now();
  const file = path.join(layout.home, "data", PUBLIC_URL_CACHE_FILE);
  const cached = readJsonFile<PublicUrlCache>(file);
  if (cached && cached.primary === base && typeof cached.checkedAt === "number") {
    const age = now - cached.checkedAt;
    const ttl = cached.error ? UPDATE_FAILURE_TTL_MS : UPDATE_CACHE_TTL_MS;
    if (age >= 0 && age < ttl) return validPublicOrigin(cached.publicUrl);
  }
  const budget = opts.budgetMs ?? UPDATE_CHECK_BUDGET_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), budget);
  timer.unref?.();
  const save = (c: PublicUrlCache) => {
    try {
      writeFileAtomicSync(file, `${JSON.stringify(c, null, 2)}\n`, 0o644);
    } catch {
      // A cache that cannot be written only costs another fetch next time.
    }
  };
  try {
    const timedOut = new Promise<never>((_, reject) => {
      ctrl.signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
    });
    const raw = await Promise.race([fetchPublic(base, ctrl.signal), timedOut]);
    const publicUrl = validPublicOrigin(raw);
    save({ checkedAt: now, publicUrl, primary: base });
    return publicUrl;
  } catch (err) {
    // A failure never keeps a previous answer: fall back to the primary origin.
    save({
      checkedAt: now,
      error: err instanceof Error ? err.message : String(err),
      primary: base,
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const OWN_PUBLIC_URL_BUDGET_MS = 1500;
const OWN_COOKIE_TTL_MS = 60_000;

/**
 * The `publicUrl` a primary's own server reports over loopback, so a value
 * saved in Settings is seen. Not cached. Null when it cannot be asked or has
 * none. With in-app auth on (a session secret in the env file) a request to a
 * loopback address carries a one-minute session cookie, never
 * MULLION_AUTH_TOKEN itself. A HOST that is not loopback gets no cookie, since
 * it would cross the network in cleartext: with auth on that request is
 * refused, and the caller falls back to the env file.
 * Accepted risk: another local user who binds the port while the server is
 * stopped would receive that cookie.
 */
export async function ownPublicUrl(
  layout: InstallLayout,
  fetchPublic: PublicUrlFetch = fetchPrimaryPublicUrl,
): Promise<string | null> {
  try {
    const secret = (layout.env.MULLION_SESSION_SECRET ?? "").trim();
    const headers: Record<string, string> = {};
    const base = localBaseUrl(layout.env);
    const { isLoopbackHostname } = await import("../services/browser-handoff.js");
    if (secret && isLoopbackHostname(new URL(base).hostname)) {
      const { createShortLivedSessionCookie } = await import("../services/auth.js");
      headers.cookie = createShortLivedSessionCookie(secret, OWN_COOKIE_TTL_MS);
    }
    const signal = AbortSignal.timeout(OWN_PUBLIC_URL_BUDGET_MS);
    return validPublicOrigin(await fetchPublic(base, signal, headers));
  } catch {
    return null;
  }
}

// The primary's own update check, cached in a file: `status` is polled by the
// tray, and GitHub's unauthenticated budget is 60 requests an hour per IP.
const UPDATE_CACHE_FILE = "update-check.json";
export const UPDATE_CACHE_TTL_MS = 60 * 60 * 1000;
export const UPDATE_FAILURE_TTL_MS = 5 * 60 * 1000;
export const UPDATE_CHECK_BUDGET_MS = 2000;

interface UpdateCache {
  checkedAt: number;
  result?: UpdateCheckResult;
  error?: string;
}

export type LatestReleaseCheck = (
  repo: string,
  currentVersion: string,
) => Promise<UpdateCheckResult>;

export function updateCachePath(home: string): string {
  return path.join(home, "data", UPDATE_CACHE_FILE);
}

/**
 * The latest-release check result for a primary: from the cache file while it
 * is fresh, otherwise from GitHub within `budgetMs` (a stale cache answers when
 * GitHub does not). `force` skips the cache (what `update` uses).
 */
export async function primaryUpdateCheck(
  layout: InstallLayout,
  check: LatestReleaseCheck,
  opts: { now?: number; budgetMs?: number; force?: boolean } = {},
): Promise<UpdateCheckResult | null> {
  if (!layout.version) return null;
  const now = opts.now ?? Date.now();
  const cacheFile = updateCachePath(layout.home);
  const cached = readJsonFile<UpdateCache>(cacheFile);
  const age = cached ? now - cached.checkedAt : Infinity;
  if (cached && !opts.force) {
    // A recent failure is not retried on every poll; the last good answer stands.
    if (cached.error && age < UPDATE_FAILURE_TTL_MS) return cached.result ?? null;
    if (
      !cached.error &&
      cached.result &&
      age < UPDATE_CACHE_TTL_MS &&
      cached.result.currentVersion === layout.version
    ) {
      return cached.result;
    }
  }

  const repo = layout.env.MULLION_UPDATE_REPO?.trim() || "s3ntin3l8/mullion-session-manager";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), opts.budgetMs ?? UPDATE_CHECK_BUDGET_MS);
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([check(repo, layout.version), timeout]);
    if (outcome === "timeout") {
      // Remembered like a failure, so a slow GitHub costs one check per
      // UPDATE_FAILURE_TTL_MS, not one (and a 2 s wait) per poll.
      saveUpdateCache(cacheFile, {
        checkedAt: now,
        error: "timed out",
        ...(cached?.result ? { result: cached.result } : {}),
      });
      return cached?.result ?? null;
    }
    saveUpdateCache(cacheFile, { checkedAt: now, result: outcome });
    return outcome;
  } catch (err) {
    saveUpdateCache(cacheFile, {
      checkedAt: now,
      error: err instanceof Error ? err.message : String(err),
      ...(cached?.result ? { result: cached.result } : {}),
    });
    return cached?.result ?? null;
  } finally {
    clearTimeout(timer);
  }
}

function saveUpdateCache(file: string, cache: UpdateCache): void {
  try {
    writeFileAtomicSync(file, `${JSON.stringify(cache, null, 2)}\n`, 0o644);
  } catch {
    // A cache that cannot be written only costs another check next time.
  }
}

/**
 * The update a primary's check result offers to the INSTALLED version. One
 * place for it: a cached result (a stale one answers while GitHub fails) may
 * predate the last update, so its own `updateAvailable` is not trusted alone.
 */
export function primaryUpdateFor(
  result: UpdateCheckResult,
  installed: string | null,
): { available: boolean; targetVersion: string | null } {
  return {
    available: result.updateAvailable && result.latestVersion !== installed,
    targetVersion: result.latestVersion,
  };
}

export interface StatusDeps {
  probe?: ReadyProbe;
  checkLatest: LatestReleaseCheck;
  /** Asks a primary (an agent's, or this one) for its public URL (tests stub it). */
  fetchPublicUrl?: PublicUrlFetch;
  platform?: NodeJS.Platform;
  /** Runs scripts/macos-app-wrapper.sh (tests stub it). */
  runWrapperScript?: ScriptRunner;
}

export function notInstalledStatus(home: string | null): HostStatus {
  return {
    schemaVersion: HOST_CLI_SCHEMA_VERSION,
    installed: false,
    role: null,
    version: null,
    home,
    service: null,
    running: false,
    sessions: null,
    paired: false,
    channel: null,
    dashboardUrl: null,
    update: null,
    updatePhase: null,
    macosAppWrapper: null,
    updateStatus: null,
    macosFullDiskAccess: null,
    macosKeepAwake: null,
  };
}

export async function collectStatus(home: string | null, deps: StatusDeps): Promise<HostStatus> {
  if (!isInstalled(home)) return notInstalledStatus(home);
  const layout = loadLayout(home, deps.platform);
  // The /ready probe, a primary's GitHub check and (macOS) the wrapper check
  // run side by side, so the worst case is the longest budget, not their sum:
  // about 2 s (3 s for a primary whose /ready and server-info both hang, since
  // the second waits for the first), or WRAPPER_CHECK_TIMEOUT_MS (5 s) when
  // the wrapper check hangs.
  const probed = (deps.probe ?? probeReady)(`${localBaseUrl(layout.env)}/ready`);
  const [ready, latest, macosAppWrapper, reportedPublic] = await Promise.all([
    probed,
    layout.role === "primary"
      ? primaryUpdateCheck(layout, deps.checkLatest)
      : Promise.resolve(null),
    checkWrapper(layout, deps.platform ?? process.platform, deps.runWrapperScript),
    layout.role === "agent"
      ? agentPublicUrl(layout, deps.fetchPublicUrl)
      : // Only a server that answered /ready is asked (and handed a cookie).
        probed.then((answer) => (answer ? ownPublicUrl(layout, deps.fetchPublicUrl) : null)),
  ]);
  const running = ready !== null;
  const body = ready?.body as {
    sessions?: { alive?: unknown; tracked?: unknown };
    macosFullDiskAccess?: unknown;
    macosKeepAwake?: unknown;
  } | null;
  const sessions =
    ready?.status === 200 &&
    typeof body?.sessions?.alive === "number" &&
    typeof body.sessions.tracked === "number"
      ? { alive: body.sessions.alive, tracked: body.sessions.tracked }
      : null;

  let paired = false;
  let channel: HostStatus["channel"] = null;
  let update: HostStatus["update"] = null;
  if (layout.role === "agent") {
    paired = loadAgentIdentity(identityStatePath(layout.sessionsDir)) !== null;
    const file = readAgentStatusFile(agentStatusPath(layout.sessionsDir));
    // A stopped daemon leaves its last state behind: only a running one's is live.
    if (file && running) {
      channel = {
        state: file.state,
        primaryOrigin: file.primaryOrigin ?? null,
        connectedAt: file.connectedAt ?? null,
        lastError: file.lastError ?? null,
        updatedAt: file.updatedAt,
      };
    }
    // Agents follow the primary's version (routes/hosts.ts), not GitHub's latest.
    const target = isVersionString(file?.primaryVersion) ? file.primaryVersion : null;
    if (target) update = { available: target !== layout.version, targetVersion: target };
  } else {
    if (latest) update = primaryUpdateFor(latest, layout.version);
  }

  const updateFile = readStatusFile(layout.home);
  const darwin = (deps.platform ?? process.platform) === "darwin";
  return {
    schemaVersion: HOST_CLI_SCHEMA_VERSION,
    installed: true,
    role: layout.role,
    version: layout.version,
    home: layout.home,
    service: layout.service,
    running,
    sessions,
    paired,
    channel,
    dashboardUrl: dashboardUrlFor(layout, reportedPublic),
    update,
    // One read for both fields: self-update.sh truncates and rewrites the file,
    // so two reads could straddle a write and disagree.
    updatePhase: updateFile?.phase ?? "idle",
    macosAppWrapper,
    updateStatus: updateStatusOf(updateFile),
    macosFullDiskAccess: darwin ? fullDiskAccessOf(body?.macosFullDiskAccess) : null,
    macosKeepAwake: darwin ? keepAwakeOf(body?.macosKeepAwake) : null,
  };
}

function fullDiskAccessOf(value: unknown): FullDiskAccess | null {
  return value === "granted" || value === "denied" || value === "unknown" ? value : null;
}

function keepAwakeOf(value: unknown): KeepAwakeState | null {
  return typeof value === "string" && Object.hasOwn(KEEP_AWAKE_TEXT, value)
    ? (value as KeepAwakeState)
    : null;
}

const KEEP_AWAKE_TEXT: Record<KeepAwakeState, string> = {
  armed: "armed (idle sleep is held off)",
  idle: "idle (no live sessions)",
  disabled: "disabled (MULLION_KEEP_AWAKE=false)",
  unavailable: "unavailable (caffeinate could not be started)",
};

/**
 * `.update-status.json` as `status --json` reports it. `stale` uses the same
 * isStale() as the update routes, and like them only for an in-flight phase:
 * an in-flight phase not rewritten for STALE_STATUS_SECONDS is an update that
 * died (a reboot or kill mid-phase), and `update` accepts a new apply then.
 */
export function updateStatusOf(file: UpdateStatus | null): HostStatus["updateStatus"] {
  if (!file) return null;
  // A corrupt timestamp counts as none, so it reads as interrupted, not fresh.
  const updatedAt = Number.isFinite(file.updatedAt) ? (file.updatedAt as number) : null;
  return {
    phase: file.phase,
    updatedAt,
    stale:
      IN_FLIGHT_PHASES.has(file.phase) && isStale({ ...file, updatedAt: updatedAt ?? undefined }),
  };
}

export function formatStatus(s: HostStatus): string {
  if (!s.installed) {
    return `Mullion is not installed${s.home ? ` at ${s.home}` : ""}.\n`;
  }
  const lines = [
    `Mullion ${s.version ?? "(unknown version)"} — ${s.role} at ${s.home}`,
    `Service:   ${s.service} (${s.running ? "running" : "not running"})`,
  ];
  if (s.sessions)
    lines.push(`Sessions:  ${s.sessions.alive} alive / ${s.sessions.tracked} tracked`);
  if (s.role === "agent") {
    lines.push(`Paired:    ${s.paired ? "yes" : "no"}`);
    if (s.channel) {
      lines.push(
        `Channel:   ${s.channel.state}${s.channel.lastError ? ` (${s.channel.lastError})` : ""}`,
      );
    }
  }
  if (s.dashboardUrl) lines.push(`Dashboard: ${s.dashboardUrl}`);
  if (s.update?.available) lines.push(`Update:    ${s.update.targetVersion} available`);
  if (s.updateStatus?.stale) {
    lines.push(
      `Updating:  ${s.updateStatus.phase} — looks interrupted (no progress for over ${STALE_STATUS_SECONDS / 60} minutes)`,
      "           run `mullion-host update` to retry",
    );
  } else if (s.updatePhase && s.updatePhase !== "idle") {
    lines.push(`Updating:  ${s.updatePhase}`);
  }
  if (s.macosAppWrapper) lines.push(`Wrapper:   ${formatWrapper(s.macosAppWrapper)}`);
  if (s.macosFullDiskAccess) {
    const access = s.macosFullDiskAccess === "denied" ? "not granted" : s.macosFullDiskAccess;
    lines.push(`Full Disk Access: ${access}`);
  }
  if (s.macosKeepAwake) lines.push(`Keep awake: ${KEEP_AWAKE_TEXT[s.macosKeepAwake]}`);
  return `${lines.join("\n")}\n`;
}

function formatWrapper(w: MacosAppWrapperStatus): string {
  if (w.state !== "active") {
    return `${w.state} (the job runs node directly${w.reason ? `: ${w.reason}` : ""})`;
  }
  if (!w.plistPointsAtWrapper) {
    return "the LaunchAgent no longer runs the wrapper — re-run the installer";
  }
  if (!w.exists || !w.signatureValid) {
    return "missing or damaged — run `mullion-host wrapper refresh`";
  }
  if (w.stale) {
    return "launcher outdated — run `mullion-host wrapper refresh`, then grant Full Disk Access again";
  }
  return "active";
}

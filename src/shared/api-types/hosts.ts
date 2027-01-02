// Shared API types for execution hosts: capacity, health, pairing, bridges and self-update (#2412).
//
// The single declaration of each API shape here, used by both workspaces.
// Most were hand-copied into frontend/src/api/ before #2412; the backend
// module that produces one re-exports it, so its importers are unchanged, and
// the frontend imports it through src/shared/types.ts, the one entry point.
// Type-only: no runtime code, and no import from outside src/shared/ (an
// import back from types.ts would be a cycle).

export type HostHealthStatus = "pending" | "online" | "degraded" | "offline";

/** The settings a host uses itself, so an agent host is sent them (#4988). */
export interface HostValues {
  browserEnabled?: boolean;
  /** The emulator's `-gpu` mode. */
  emulatorGpu?: string;
  projectsRoots?: string[];
}

/** A host's values as `GET /api/hosts` lists them (`hostSettings`) and
 * `PUT /api/hosts/:id/settings` answers. Null = not known yet. */
export interface HostSettingsState {
  browserEnabled: boolean | null;
  emulatorGpu: string | null;
  projectsRoots: string[] | null;
  /** The host's operator pinned its folders. */
  projectsRootsLocked: boolean;
  /** The host's Mullion is too old to be sent these values. */
  needsUpdate: boolean;
  /** The browser switch differs from what the host started with. */
  restartNeeded: boolean;
  /** Stored, and sent when the host connects. */
  pending: boolean;
  /** Why the host did not take a value, per value. */
  refused?: Partial<Record<keyof HostValues, string>>;
}

/** What the UI sets per host (`hosts.settings`). A missing key = nothing stored. */
export interface HostSettings extends HostValues {
  /** Binaries of the agent CLIs this host updates by itself. */
  autoUpdateClis?: string[];
}

export interface HostRecentIdentityReplacement {
  id: number;
  at: string;
  peer: string | null;
}

export interface UpdateCheckResult {
  currentVersion: string;
  // null when the latest release's tag couldn't be parsed as a version —
  // still a successful check (updateAvailable is conservatively false), not
  // an error.
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  // browser_download_url of the release's .tgz asset, or null if the
  // release has no such asset yet (e.g. CI's build-tarball job hasn't
  // finished, or an older release predates this feature).
  assetUrl: string | null;
  // browser_download_url of the release's sha256sum-format checksum file
  // (see release-please.yml's build-tarball job) — self-update.sh verifies
  // the downloaded tarball against this before extracting it (Hermes
  // review, PR #54: "no integrity verification of the downloaded tarball").
  // null under the same conditions as assetUrl.
  checksumUrl: string | null;
  // Whether this install is even capable of applying an update — i.e.
  // MULLION_HOME is configured (a versioned-release layout, not a dev
  // checkout). Threaded in by the caller rather than read from process.env
  // in update-checker.ts's checkForUpdate, so that stays a pure, easily-testable function like
  // github.ts's getRepoStatus.
  applyAvailable: boolean;
  // Epoch ms of when GitHub was actually last queried for this result — set
  // once when the result is fetched and preserved verbatim across cache hits
  // (see checkForUpdate), so the frontend can show real staleness ("Last
  // checked: 59 minutes ago") instead of every result looking equally fresh
  // (issue #123).
  checkedAt: number;
}

/**
 * The CAPACITY signal — how busy a host is, in numbers a placement policy
 * can compare across machines (issue #1721, roadmap 8.7).
 *
 * The fleet has a health signal today (online / degraded / offline) but no
 * capacity signal, so "put the work on the idle machine" is still a manual
 * decision. This module is the one place those numbers are produced, and
 * it is deliberately the ONLY place: the agent measures itself with it, and
 * the primary measures itself with it. One function, two callers — so the
 * local host's numbers and an agent's numbers are comparable by
 * construction, not by two implementations that happen to agree today.
 *
 * Deliberately NOT the same number as system-stats.ts's `logicalCores`:
 * that one counts `os.cpus().length` (what the box advertises) for the
 * System Resources page, while this one counts
 * `os.availableParallelism()` (what the box can actually run in parallel,
 * which accounts for a cgroup CPU limit and for UV thread-pool sizing).
 * Two different questions, two different numbers, both documented.
 */
export interface HostCapacity {
  /** `process.platform` of the host — "linux" | "darwin" | "win32" | … */
  platform: string;
  /** `os.availableParallelism()` — how many things can run at once here. */
  logicalCores: number;
  /**
   * The host's 1-minute load (`hostLoad1m()`, services/host-load.ts), read as
   * `loadSource` says. A load average (Linux outside a container, macOS) also
   * counts waiting work, so it can exceed the core count. Busy cores (Windows,
   * a Linux container) is the average number of busy logical cores over about
   * the last minute. Both divide by the core count into a comparable load per
   * core. A Windows agent built before busy cores were used reports a constant 0.
   */
  loadAverage1m: number;
  /**
   * The average number of busy logical cores over about the last minute, on
   * every platform, never above `logicalCores`. Null until there is a usable
   * reading. Absent from an agent built before this.
   */
  busyCores1m?: number | null;
  /** What `loadAverage1m` was read from. Absent from an agent built before this. */
  loadSource?: "loadavg" | "busy-cores";
  /** Total and free memory, in bytes. */
  memory: { totalBytes: number; freeBytes: number };
  /**
   * The sessions THIS host is tracking: how many it knows about, and how
   * many of them are still alive. Host-level numbers only — per-session
   * capacity accounting is explicitly not attempted (issue #1721).
   */
  sessions: { tracked: number; alive: number };
  /**
   * What the host's resource manager decided (#4344). These are calculated
   * values that no limit applies yet. Absent without background sessions, and
   * from an agent built before this.
   */
  resources?: HostResources;
  /**
   * Set by a Windows host that limits background sessions' CPU together
   * (#4347). Absent on other platforms, from an older agent, and where the
   * limit could not be set up.
   */
  backgroundCpuLimit?: boolean;
}

export interface HostResources {
  /** Cores for all background sessions together. */
  coresForAll: number;
  guaranteedCores: number;
  /** The most that may be borrowed, never below `guaranteedCores`. */
  borrowCores: number;
  /** Busy cores of everything but the background sessions; null when unknown. */
  otherBusyCores: number | null;
  /** Per background session id. */
  sessions: Record<string, HostSessionResources>;
  /**
   * Set while the host can take no further task (#4348): why, and since when
   * (ISO-8601). Absent from an agent built before this.
   */
  overloaded?: HostOverload | null;
}

export interface HostOverload {
  reason: string;
  since: string;
}

export interface HostSessionResources {
  /** Cores it used on average lately; null when unknown. */
  busyCores: number | null;
  share: number;
  /** Test workers it should start. */
  workers: number;
  working: boolean;
}

/** The capacity report as it travels over the wire, with its age stamp. */
export interface HostCapacityReport extends HostCapacity {
  /** When these numbers were measured, ISO-8601. */
  sampledAt: string;
}

/** Which of resolveSshAuthSock's three tiers (or genuine absence) produced
 * its result — see that function's own doc comment for the precedence.
 * Issue #820 PR7a: exists so a caller (routes/internal.ts's
 * buildAgentConfig, for Settings > Hosts) can report *why* a session gets
 * the SSH_AUTH_SOCK it does, not just the resulting path. Exported so
 * remote-host-client.ts's AgentConfig type can reuse it rather than
 * hand-copying the four string literals and risking drift. */
export type SshAuthSockSource = "configured" | "ambient" | "bridge" | "none";

// Phases self-update.sh writes to $MULLION_HOME/.update-status.json as it
// runs (see src/routes/updates.ts) — "unavailable" is server-side-only
// (MULLION_HOME unset), "idle" means MULLION_HOME is set but no update has
// run yet.
export type UpdatePhase =
  | "unavailable"
  | "idle"
  | "downloading"
  | "installing"
  | "verifying"
  | "restarting"
  | "done"
  | "failed";

export interface UpdateStatus {
  phase: UpdatePhase;
  version?: string;
  updatedAt?: number;
  error?: string;
  /** When the run began, Unix seconds by the updating host's clock. */
  startedAt?: number;
  /** How long the running update has taken, worked out on that host. Only set
   * while it runs; an older agent sends neither field. */
  elapsedSeconds?: number;
}

/** An agent host's Mullion update state, as `GET /api/hosts` reports it (#4990). */
export interface HostUpdateStatus {
  /** The last version the agent reported; empty when none was read. */
  hostVersion: string;
  primaryVersion: string;
  upToDate: boolean;
  // False whenever upToDate, OR the primary's own release has no
  // downloadable asset yet (see unavailableReason) — never true just
  // because a version differs.
  updatable: boolean;
  unavailableReason: string | null;
  // Why the update is unavailable, as a code the host row words itself.
  // Optional: an older backend sends neither field.
  unavailableCode?: "agent-too-old" | "no-asset" | "github-rate-limited" | "lookup-failed" | null;
  // When a GitHub rate limit ends (epoch ms); set only for "github-rate-limited".
  unavailableRetryAt?: number | null;
  status: UpdateStatus;
  // Issue #4351 — the safe update under way, or the last one not dismissed.
  run?: HostUpdateRun;
}

/** Issue #4351 — a safe update of one agent host, from the hold to its release. */
export type HostUpdateRunPhase = "waiting" | "updating" | "checking" | "done" | "failed";

export interface HostUpdateRunSession {
  id: number;
  name: string;
}

export interface HostUpdateRun {
  phase: HostUpdateRunPhase;
  version: string;
  /** The changing steps still running: while waiting, and, when `blocked`,
   * the ones that were still running as the time limit passed. */
  waitingFor: string[];
  /** Failed because steps were still running; nothing was updated. */
  blocked: boolean;
  error: string | null;
  /** Sessions alive before the update; null until they were counted. */
  sessionCount: number | null;
  /** Alive before and dead afterwards. */
  lost: HostUpdateRunSession[];
  /** Their liveness stayed unknown: not the same as lost. */
  unchecked: HostUpdateRunSession[];
}

export type HostPairingState = "pending" | "paired" | "expired" | "revoked";

// GET/POST /api/host-pairings (src/routes/host-pairing.ts) — the wire shapes,
// snake_case and ISO strings; the service's own HostPairingRecord carries Dates.
export interface HostPairingCreated {
  id: string;
  /** `mullion://pair?url=…&code=…` — the primary URL and one-time code only. */
  pairing_link: string;
  url: string;
  code: string;
  expires_at: string;
}

export interface HostPairingSummary {
  id: string;
  label: string | null;
  state: HostPairingState;
  expires_at: string;
  created_at: string;
  host_id: string | null;
  minted_by_token_id: string | null;
}

// GET/POST /api/automation-tokens (src/routes/automation-tokens.ts, issue #3440)
export type AutomationTokenState = "active" | "expired" | "revoked";

export interface AutomationTokenSummary {
  id: string;
  label: string;
  scopes: ("enroll" | "repair")[];
  expires_at: string;
  allowed_cidrs: string | null;
  require_approval: boolean;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  state: AutomationTokenState;
}

export interface AutomationTokenCreated extends AutomationTokenSummary {
  /** Shown once on creation; never stored or returned again. */
  token: string;
}

export interface BridgeSummary {
  id: string;
  name: string | null;
  platform: string | null;
  lastSeenAt: string | null;
  createdAt: string;
  /** A live, unexpired session exists on this row (bridge-registry.ts's own
   * `hasLiveSession`) — "this bridge is paired and its credential hasn't
   * expired," independent of whether a socket happens to be open RIGHT
   * NOW. */
  hasLiveSession: boolean;
  /** `app.connectedBridges.has(id)` at request time — "a helper is
   * actually connected right now." Reported alongside `hasLiveSession`
   * rather than instead of it, same "DB row = intent, in-memory map = live
   * state, route merges the two" split hosts.ts's own GET /api/hosts uses
   * for heartbeat health: a bridge can be paired (`hasLiveSession: true`)
   * with its helper process not currently running (`connected: false`),
   * and Settings needs to tell those apart, not collapse them into one
   * status. */
  connected: boolean;
  /** True when the connected bridge's SSH agent failed on the last attempt
   * and has not yet succeeded since. */
  agentFailed?: boolean;
  /** User-set tiebreak order among multiple enrolled bridges (issue
   * #1313) — lower first. `GET /api/bridges` returns entries already
   * sorted by this field (`listBridges`'s own `orderBy`), so the frontend
   * never has to re-sort what it's handed. */
  priority: number;
}

/** What `GET /api/hosts` reports, separate from pairing/credential state. */
export interface HostChannelStatus {
  /** An authenticated channel is open right now. */
  ready: boolean;
  /** Whether the host is bound to the outbound channel transport. */
  bound: boolean;
  /** Human-readable status description. */
  status: "connected" | "bound to the outbound channel, not connected" | "not connected";
  connectedAt: string | null;
  carriedOperations: string[];
}

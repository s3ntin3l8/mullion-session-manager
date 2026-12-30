import type {
  PlacementCapability,
  HostRole,
  PlacementMode,
} from "../../../src/shared/constants.js";
import type { HostProtocolStatus } from "../../../src/shared/agent-protocol.js";
import type {
  DetectedAgent,
  HostHealthStatus,
  HostRecentIdentityReplacement,
  HostCapacityReport,
  HostChannelStatus,
} from "../../../src/shared/types.js";
export type {
  HostHealthStatus,
  HostRecentIdentityReplacement,
  HostCapacityReport,
  HostChannelStatus,
} from "../../../src/shared/types.js";

export interface HostSessionEnv {
  shell: string | null;
  /** `not-applicable`: a Windows host, which never resolves (by design). */
  interactiveResolve: "ok" | "fallback" | "not-applicable";
  reason: string | null;
  /** ms-epoch of the agent's next automatic retry after a transient failure
   * (issue #3524); null or absent (an older agent) when none is scheduled. */
  retryAt?: number | null;
  path: string[];
  recoveredKeys: string[];
}

/** Issue #3812 — a remote CLI older than the primary's copy of the same one. */
export interface HostAgentVersionSkew {
  agent: string;
  version: string;
  primaryVersion: string;
  message: string;
}

export interface Host {
  id: string;
  name: string;
  isLocal: boolean;
  createdAt: string;
  // "enrolled" = created by pairing (or, historically, the removed fleet
  // secret); "manual" = added in Settings (including every pre-#245 row).
  origin?: "manual" | "enrolled";
  // Issue #2568 — the agent has a persistent machine identity / an operator
  // revoked it. Never the credential. Absent from an older primary.
  hasMachineIdentity?: boolean;
  // Issue #3091 — that identity is also unrevoked and unexpired, so the agent
  // connects out. Absent from an older primary.
  hasLiveMachineIdentity?: boolean;
  machineIdentityRevoked?: boolean;
  // Issue #3619 — a remote host with no machine credential at all (an old
  // manual-token or legacy-agent row): it cannot connect until it is
  // re-paired. False for a revoked identity, which has its own display.
  // Absent from an older primary.
  needsRepair?: boolean;
  // Issue #2449 — created by redeeming a one-time pairing code. Absent from an
  // older primary.
  paired?: boolean;
  // Issue #2582 — ids of older, offline, session-free enrolled rows this host
  // probably replaced. Absent from an older primary.
  possibleDuplicateOf?: string[];
  // Issue #3181 — which rule flagged them: the same reported machine
  // fingerprint ("machine") or the same hostname ("hostname"). Absent from an
  // older primary.
  duplicateReason?: "hostname" | "machine" | null;
  // The rule per id, parallel to possibleDuplicateOf. Absent from an older primary.
  duplicateReasons?: ("hostname" | "machine")[];
  // Issue #2641 — browsers left running on this host after the primary gave up
  // closing them. Absent from an older primary.
  leakedBrowsers?: number;
  // Issue #4487 — stopped sessions still running on this host. Absent from an
  // older primary.
  stillRunningSessions?: number;
  // Issue #3435 — newest unacknowledged `replaced` identity event within 30
  // days, else null. Absent from an older primary.
  recentIdentityReplacement?: HostRecentIdentityReplacement | null;
  // Issue #3441 — host enrolled without an operator present, awaiting approval.
  approvalPending?: boolean;
  // Issue #3441 — peer address recorded when a pending host enrolled/paired.
  enrollmentPeer?: string | null;
  health: HostHealthStatus;
  // Why the host is degraded when the primary knows ("channel saturated"). Absent from an older primary.
  healthReason?: string | null;
  // Offline beyond the configured threshold, with no active session.
  // Absent from an older primary.
  stale?: boolean;
  // Last successful contact, preserved across primary restarts.
  lastSeenAt: string | null;
  // Distinct from lastSeenAt (last successful contact): advances on every
  // sweep result, success or failure. Settings.tsx uses this to tell "a
  // sweep has run since my Test click completed" apart from "the host was
  // last reachable at this time" (Hermes review, PR #524).
  lastCheckedAt: string | null;
  // Issue #1721 / roadmap 8.7 — the host's own reported platform
  // ("darwin" | "linux" | "win32" | …), free-form and informational. Null
  // for a host that never reported one (a manually-added host, or an agent
  // build that predates the field). Not rendered anywhere yet — the Fleet
  // UI is #1726; this is the same deliberate forward-plumbing as
  // lastSeenAt above.
  platform?: string | null;
  // Issue #2240 — the agent CLIs (claude, codex, …) the host has, null while
  // unknown (an old agent, or not read yet), and the Mullion version it runs.
  agents?: string[] | null;
  // Issue #3812 — the version each of those CLIs reported, null while unknown
  // (an old agent, or not read yet). A missing bin's version is unknown, not
  // older.
  agentVersions?: Record<string, string> | null;
  // Issue #3812 — CLIs whose version is older than the primary's. Advisory:
  // placement never reads it, and absent from an older primary.
  agentVersionWarnings?: HostAgentVersionSkew[];
  // Issue #4880 — everything detection found on the host (agent CLIs and
  // shells); null while unknown, absent from an older primary.
  clis?: DetectedAgent[] | null;
  // When `clis` was last read (ISO), null while never read.
  agentsCheckedAt?: string | null;
  // The latest published version per CLI binary, the same map on every row. A
  // binary missing from it has no known latest version.
  latestCliVersions?: Record<string, string>;
  // Issue #2306 — "xcode" / "android-emulator"; null while unknown (an old agent).
  capabilities?: PlacementCapability[] | null;
  // Issue #3156 — the environment this host gives its sessions. Null = not
  // reported (an older agent); absent from an older primary.
  sessionEnv?: HostSessionEnv | null;
  mullionVersion?: string | null;
  // Issue #2248 — the negotiated agent protocol; null while not read yet.
  protocol?: HostProtocolStatus | null;
  // Issue #2450/#2622 — outbound agent channel state.
  channel?: HostChannelStatus | null;
  // The host's CAPACITY — how busy it is, in numbers comparable across
  // hosts. Null when the host does not report capacity (an agent build
  // without the route) or has not been polled yet. `sampledAt` is when the
  // numbers were measured, so a stale reading can be shown as stale — the
  // UI work is #1726.
  capacity?: HostCapacityReport | null;
  // Issue #1725 / roadmap 8.11 — whether this host is PARKED: it takes no
  // new work (the placement policy stops choosing it), but nothing about
  // it is torn down and it stays usable for manual placement.
  //
  // NOT optional: the column is notNull with a default, so every host
  // carries it. Required here too — `drained?: boolean` would make
  // `undefined` a THIRD state, and every reader (`!host.drained`)
  // would silently read it as "not parked".
  drained: boolean;
  // Issue #2239 — what the host is for. "main" is the primary (`local`
  // only); "burst" hosts stay out of automatic placement. Required for the
  // same reason as `drained`: the column is notNull with a default.
  role: HostRole;
  // Issue #4016 — cap on Task Master workers on this host; null/absent = no limit.
  maxConcurrentTasks?: number | null;
  // Issue #4205 — share of the host's cores/memory for all background
  // sessions; null/absent = the default.
  backgroundCpuPercent?: number | null;
  backgroundMemoryPercent?: number | null;
  // Issue #4345 — the most of the cores they may borrow; null/absent = the default.
  backgroundCpuBorrowPercent?: number | null;
}

// Issue #1726 / roadmap 8.12 — the placement PREVIEW: "where would a new
// session land right now, and why?".
//
// Mirrors src/services/placement.ts's PlacementDecision 1:1 (plus the mode
// the preview was asked about), which is what the server's
// /api/projects/:id/placement-preview and /api/projects/placement-preview
// routes return.
export interface PlacementPreview {
  /** The mode the preview was asked about ("pinned" | "auto"). */
  placement: PlacementMode;
  /** The host a new session would be placed on. */
  hostId: string;
  /** Why — human-readable, for the UI to show verbatim. */
  reason: string;
  /**
   * The eligible hosts and the numbers the policy compared, so a UI can
   * show the comparison rather than just the winner. Empty for a pinned
   * project (nothing is scored).
   */
  considered: {
    hostId: string;
    loadAverage1m: number;
    logicalCores: number;
    loadPerCore: number;
    chosen: boolean;
  }[];
  /** The hosts that were not eligible, each with the first rule it failed. */
  excluded: { hostId: string; reason: string }[];
  /** True when the fallback was used (no eligible host at all). */
  fellBack: boolean;
  /**
   * Issue #2241 — set when the project's platform flag leaves no host: Auto
   * would refuse the launch (409) rather than use `hostId`.
   */
  refusal?: { detail: string; transient: boolean; unreadable?: boolean };
}

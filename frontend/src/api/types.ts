import type { QueuePlace } from "../../../src/shared/task-queue-order.js";
// Local (frontend-only) API response/request shapes — split out of the
// former flat frontend/src/api.ts (PR 22 of the refactoring roadmap). The
// types that used to be hand-mirrored 1:1 copies of a backend declaration
// moved to src/shared/types.ts in two waves (the second, #2412, took every
// remaining same-named twin); this file holds only what's left: shapes with
// no backend declaration of the same name, response envelopes assembled ad
// hoc in route handlers, and request-only input types. Declaring a type here
// with a backend type's name fails `npm run check:shared-type-twins`. Domain
// modules (./projects.ts, ./sessions.ts, etc.) import
// from here for their function signatures; api/index.ts re-exports every
// name below unchanged so no call site anywhere in the frontend needs to
// change its import.
import type {
  AutoApproveHoldReason,
  TaskWaitKind,
  PendingReviewReturnView,
} from "../../../src/shared/types.js";
export type {
  TaskMoveResult,
  TaskMoveTarget,
  TaskPrerequisite,
  TaskPrerequisiteList,
} from "../../../src/shared/types.js";
import type {
  GitHubCiStatus,
  SessionStatus,
  SessionSeverity,
  GitBranchInfo,
  GitBranchMergeState,
  GitBranchPr,
  GitWorktreeInfo,
  GitStatus,
  GitPullReason,
  GitPullResult,
  GitBranchOpReason,
  GitBranchOpResult,
  CloneHealth,
  RepairOutcome,
  RepairPlan,
  ProjectReleaseStatus,
  ReleaseDetectionResult,
  ReleaseWorkflowInfo,
  ReleasePullRequestStatus,
  ReleaseRunReason,
  ReleaseRunResult,
  ReleaseApproveRunsReason,
  ReleaseApproveRunsResult,
  ReleaseMergeReason,
  ReleaseMergeResult,
  DockControl,
  IssueTriageState,
  RelayReviewState,
  ReviewPhase,
  ReviewSummary,
  ReviewSummaryEntry,
  ResourceSeverity,
  SessionMemoryUsage,
  SpaceEntry,
  HermesModelProvider,
  SubagentInfo,
  BackgroundTask,
  SetupStatus,
  StoredEventRow,
  PreProvision,
  GitHubIssueOrPr,
  GitHubActionsRun,
  GitHubJob,
  PruneSkipReason,
  SshAuthSockSource,
  HostCwdsMeta,
  GitHubPRsStatus,
  PrPhase,
  ReviewMarkerResult,
  PlacementConstraints,
  IssueComment,
  GitHubAppStatus,
  AppSettings,
  TaskWorkerRound,
  TaskWorkerSlot,
  TaskFeatureSlots,
} from "../../../src/shared/types.js";
import type { NeedsHumanReason } from "../needsHuman.js";
import type { ClearDoneBranchResult } from "./clearDoneTypes.js";
import type { UpdateStatus } from "../../../src/shared/types.js";
import type { HostUpdateRun } from "../../../src/shared/api-types/hosts.js";
export type { HostUpdateRun } from "../../../src/shared/api-types/hosts.js";
export type { ModelList } from "../../../src/shared/api-types/agents.js";
import type { DevicePlatform } from "./deviceTypes.js";
import type { PlacementMode, TaskStatus } from "../../../src/shared/constants.js";
export type {
  HostRole,
  PlacementCapability,
  PlacementMode,
  PlacementPlatform,
} from "../../../src/shared/constants.js";
export type { HostProtocolStatus } from "../../../src/shared/agent-protocol.js";

export type { UpdateCheckResult, UpdatePhase, UpdateStatus } from "../../../src/shared/types.js";
export type { Agent, CodexHookTrust } from "./agent-types.js";
export type { GitPullReason, GitPullResult, CloneHealth, RepairOutcome, RepairPlan };
export type { GitBranchOpReason, GitBranchOpResult };
export type { GitBranchInfo, GitBranchMergeState, GitBranchPr, GitWorktreeInfo };
export type {
  ProjectReleaseStatus,
  ReleaseDetectionResult,
  ReleaseWorkflowInfo,
  ReleasePullRequestStatus,
  ReleaseRunReason,
  ReleaseRunResult,
  ReleaseApproveRunsReason,
  ReleaseApproveRunsResult,
  ReleaseMergeReason,
  ReleaseMergeResult,
};
// The review relay's state for a pull request (issue #1630) — shared with the
// backend so the two cannot drift.
export type { IssueTriageState, RelayReviewState, ReviewSummary, ReviewSummaryEntry };

export interface AuthStatus {
  methods: { token: boolean; oidc: boolean };
  authenticated: boolean;
  authSource: "authentik" | "gateway" | "oidc" | "token" | "none";
  user?: { sub?: string; username?: string; email?: string; name?: string };
  logout: { kind: "gateway"; url: string } | { kind: "local" } | { kind: "unavailable" };
}

export interface SystemStats {
  sampledAt: string;
  cpu: { logicalCores: number; loadAverage1m: number };
  memory: {
    totalBytes: number;
    freeBytes: number;
    availableBytes?: number;
    severity?: ResourceSeverity;
    topSessions?: SessionMemoryUsage[];
  };
  filesystems: Array<{
    labels: string[];
    paths: string[];
    available: boolean;
    totalBytes?: number;
    freeBytes?: number;
    freePercent?: number;
    severity?: ResourceSeverity;
    error?: string;
  }>;
  /** Absent from a backend that predates it, which reads as reachable. */
  github?: {
    unreachableSince: number | null;
    rateLimit?: { limitedUntil: number | null; backgroundPausedUntil: number | null };
  };
}

export interface SpaceReportStatus {
  available: boolean;
  /** The home directory the entries are under. */
  root: string;
  entries: SpaceEntry[];
  scannedBytes: number;
  filesystemUsedBytes: number;
  /** Used space the walk didn't account for: outside the home directory, or unreadable. */
  outsideBytes: number;
  unreadableEntries: number;
  /** The walk stopped at its entry cap, so every figure is a lower bound. */
  truncated?: boolean;
  error?: string;
}

export interface Project {
  id: number;
  name: string;
  cwd: string;
  // The host this project's files (and therefore its sessions) live on —
  // "local" for this same process, or a registered remote host's id (issue
  // #26). Every session under a project inherits its host.
  hostId: string;
  // Issue #1723 / roadmap 8.9 — the placement mode: "pinned" (the default —
  // every session under this project runs on its host) or "auto" (an
  // eligible host is chosen per session). Not rendered anywhere yet — the
  // Fleet UI is #1726; this is the same deliberate forward-plumbing as
  // `lastSeenAt` on the host list. NOT optional: the column is notNull with
  // a default, so every row carries it.
  //
  // The type itself is the shared one (src/shared/types.ts), so a mode
  // added on the backend cannot drift here.
  placement: PlacementMode;
  // Issue #1724 / roadmap 8.10 — where this project lives on OTHER hosts, as
  // `{ "<hostId>": "<absolute path>" }`. A host with no entry does not have the
  // project, so it is never a placement candidate. Always an object here (the
  // API speaks the shape it accepts — the column behind it holds JSON).
  //
  // NOT optional: the API always sends it, empty when there is no map.
  hostCwds: Record<string, string>;
  // Issue #2090 — which of those entries were auto-detected and which hosts
  // the operator declined. Optional only so a response from an older server
  // (and the many hand-built test fixtures) still type-checks; the current API
  // always sends it.
  hostCwdsMeta?: HostCwdsMeta;
  // Issue #2241 — the placement steering flags (Edit project → Placement).
  // Optional only so a response from an older server (and hand-built test
  // fixtures) still type-checks; the current API always sends it.
  placementConstraints?: PlacementConstraints;
  // Which hosts get a Mullion-managed clone ahead of the first placement.
  // Optional for older servers and fixtures; absent reads as "none".
  preProvision?: PreProvision;
  // Per-project git identity override (beats settings.sessions.gitIdentity);
  // null = use the global one. Optional for older servers and fixtures.
  gitIdentity?: { name: string; email: string } | null;
  // Issue #2245 — shell command (`sh -c`; Git Bash on Windows, max 4096 chars) run in a freshly cut
  // worktree or cloned checkout to install dependencies; null = none. Optional
  // for older servers and fixtures.
  setupRecipe?: string | null;
  // Where this project's dev server listens (issue #28) — a bare port
  // ("5173") or a full URL. The authoritative, manually-set fallback the
  // preview proxy resolves against; null when unconfigured.
  devServerUrl: string | null;
  // Derived, not persisted (issue #28 phase 7) — a port the backend spotted
  // in a running dock session's own startup banner (Vite/Next/CRA/Astro all
  // print one), offered as a suggestion only. Never overrides devServerUrl;
  // null whenever nothing was detected (no dock session, no banner yet, or
  // a remote-hosted project — see dev-server-detect.ts).
  detectedDevServerPort: string | null;
  // Always-on branch label (issue #96) — the project's current checkout, a
  // short detached-HEAD SHA, or null when it's not a git repo (or, for a
  // remote-hosted project, its host is unreachable). Cheap enough to ride
  // along on every GET /api/projects rather than needing its own fetch —
  // see PaneTab.tsx/Sidebar.tsx for where this renders.
  currentBranch: string | null;
  // Per-project auto-fetch override — null means "inherit from global
  // setting" (src/plugins/git-fetcher.ts). Mirrors the DB column 1:1.
  autoFetch: boolean | null;
  // Issue #431 — which project-scope agent-rules filenames exist for this
  // project (CLAUDE.md, AGENTS.md, AGENTS.override.md — issue #977: agy's
  // project-scope file is AGENTS.md too, not a separate GEMINI.md), deduped
  // across agents. Same "cheap enough to ride along on every GET
  // /api/projects" reasoning as currentBranch above — see
  // listExistingProjectRuleFileNames's own doc comment. Never includes
  // global-scope files (a sidebar row is about one project, not this host's
  // whole config).
  ruleFiles: string[];
  createdAt: string;
  // Phase 6 Task Master (6.2/#215) agent-selection precedence tier 2 — an
  // optional per-project override of settings.taskMaster.providers[0], used
  // to resolve which agent a claimed task spawns. Null means "fall through
  // to the global default." Mirrors src/db/schema.ts's projects.defaultAgent.
  defaultAgent: string | null;
  // Same precedence shape as defaultAgent, for the optional advisory review
  // agent spawned when a task enters "reviewing" (see task-state.ts). Null
  // means "no project-level review agent" — it falls through to the
  // install-wide settings.taskMaster.defaultReviewAgent, which itself
  // defaults to "none" (no review agent).
  defaultReviewAgent: string | null;
  // Per-project only, no install-wide tier — same posture as
  // defaultReviewAgent above. Approving a task also requests a merge for
  // its PR; the reconciler lands it once GitHub's checks are green and the
  // branch is up to date. Mirrors src/db/schema.ts's projects.mergeOnApprove.
  mergeOnApprove: boolean | null;
  // A "reviewing" task approves itself once its review agent's latest
  // verdict is approving and CI on the PR head is green — no human click.
  // Needs a review agent configured (defaultReviewAgent above) to ever
  // produce a verdict at all. Mirrors projects.autoApprove.
  autoApprove: boolean | null;
  pushTaskBranchOnFailure: boolean;
  // #2110 — a "coordinator" project: its sessions may spawn child sessions in
  // other projects. Null/false = off. Mirrors projects.allowCrossProjectSpawn.
  allowCrossProjectSpawn: boolean | null;
  // #2123 — the projects a coordinator may reach; null = every project. Optional
  // so a Project built before these fields existed (tests, fixtures) still types.
  crossProjectTargets?: number[] | null;
  // #2124 — the target side: whether other projects' coordinators may start
  // children here (null = any), and the projects accepted when "listed".
  acceptsChildrenFrom?: "any" | "listed" | "none" | null;
  acceptsChildrenFromList?: number[] | null;
  // #2270 — whether other projects' coordinators may message a running session here
  // (null = none, the default), and the projects accepted when "listed".
  acceptsMessagesFrom?: "any" | "listed" | "none" | null;
  acceptsMessagesFromList?: number[] | null;
  // #756 — per-project override of the auto-return round cap. Null means
  // "use the install-wide taskMaster.maxAutoReturnRounds" (default 10); 0
  // means unlimited. Mirrors projects.maxAutoReturnRounds.
  maxAutoReturnRounds: number | null;
  // Issue #4215 — null means auto-claim on.
  autoClaim: boolean | null;
  // Issue #4215 — the project's task limit; null means none.
  maxConcurrentTasks: number | null;
  // #4490 — whose tasks go first within one `Priority:`; null means normal.
  priority?: "high" | "low" | "normal" | null;
  // #761 — off by default: the PR title is the raw task title. On, the
  // worker is asked to write a Conventional Commits title alongside its
  // usual completion signal. Mirrors projects.conventionalCommitTitles.
  conventionalCommitTitles: boolean | null;
  // #744 — off by default: task PR merges don't automatically trigger
  // release-please. Mirrors src/db/schema.ts's projects.autoTagRelease.
  autoTagRelease: boolean | null;
  // Issue #884 — per-project override of settings.sessions.injectAgentGuide/
  // injectProjectBriefing. Null means "inherit the global setting" — same
  // nullable-override shape as autoFetch above. Mirrors
  // src/db/schema.ts's projects.injectAgentGuide/injectProjectBriefing.
  injectAgentGuide: boolean | null;
  injectProjectBriefing: boolean | null;
  // Issue #937 — per-project override of whether the GLOBAL
  // settings.sessions.workflowConventionsText text gets injected. Null
  // means "inherit `true` (inject)" — same nullable-override shape as
  // injectAgentGuide/injectProjectBriefing above, but with no matching
  // global BOOLEAN setting to inherit from (the global tier here is the
  // text itself). Mirrors src/db/schema.ts's projects.injectWorkflowConventions.
  injectWorkflowConventions: boolean | null;
  // Issue #1208 — a SECOND, independent opt-out from injectWorkflowConventions
  // above. Mirrors src/db/schema.ts's
  // projects.suppressConventionsInjectionAfterScaffold: means "the committed
  // AGENTS.md already carries this install's text, don't deliver it a
  // second way per-session" and affects only session-lifecycle.ts's
  // injection gate — never conventionsDrifted below or any text resolver.
  suppressConventionsInjectionAfterScaffold: boolean | null;
  // Phase 3 (drift detection, issue #1205, follow-up to #1201) — mirrors
  // src/db/schema.ts's projects.conventionsHash 1:1: null means "never
  // scaffolded." Write-only from the frontend's own perspective (only ever
  // set server-side, by /setup/apply) — read here purely so
  // ProjectSetupPanel.tsx can tell "never scaffolded" apart from
  // "scaffolded, and conventionsDrifted below says whether it's stale."
  conventionsHash: string | null;
  // Computed server-side in routes/projects.ts's GET /api/projects (not a
  // DB column) — true iff conventionsHash is non-null AND no longer
  // matches what this install's current settings (respecting this
  // project's own injectWorkflowConventions opt-out) would produce right
  // now. False for a never-scaffolded project — that's "unscaffolded," a
  // distinct state from "stale," not something to badge as drifted.
  conventionsDrifted: boolean;
}

// Mirrors src/services/host-registry.ts's HostSummary, plus the live
// heartbeat fields src/routes/hosts.ts merges in at the route layer (issue
export type {
  HostHealthStatus,
  Host,
  HostChannelStatus,
  HostCapacityReport,
  HostRecentIdentityReplacement,
  PlacementPreview,
} from "./host-types.js";

// Mirrors src/services/remote-host-client.ts's AgentConfig 1:1 — issue #247 /
// roadmap 7.4. No idle timeout: that's a DB-backed Settings value on the
// primary with no env-var equivalent, so a remote agent has no way to know
// it either.
export interface HostConfig {
  role: "primary" | "agent";
  version: string;
  projectsRoots: string[];
  // Issue #1951 follow-up — where `projectsRoots` comes from ("env": the
  // host's own PROJECTS_ROOTS, "override": saved from this dialog), the env
  // value a reset goes back to, and whether the host's operator pinned the
  // roots. Optional: absent means the host predates them, and the dialog then
  // offers no editing rather than guessing.
  projectsRootsSource?: "env" | "override";
  projectsRootsEnv?: string[];
  projectsRootsLocked?: boolean;
  // A saved override exists but the host's lock keeps it from applying.
  projectsRootsOverrideIgnored?: boolean;
  sessionsDir: string;
  crsConfigDir: string;
  browserEnabled: boolean;
  // #819/#822 SSH-agent follow-up. Optional (not just nullable): absent
  // entirely means the responding host predates this field, which
  // HostConfigModal.tsx renders as "unknown" rather than "not configured"
  // (null) or "socket missing" ({ present: false }) — those are three
  // distinct states, not one.
  //
  // PR7a/PR7c: `source` is itself optional within the object, one level
  // down from the field's own optionality — a host on a build between PR5d
  // (this field's introduction) and PR7a (the source tag) reports
  // `{path, present}` with no `source` key, which HostConfigModal.tsx
  // renders as a fourth "unknown which tier" state rather than guessing.
  sshAuthSock?: { path: string; present: boolean; source?: SshAuthSockSource } | null;
}

// The device panel types live in deviceTypes.ts.
export * from "./deviceTypes.js";

// Mirrors POST /api/bridges's response shape 1:1 (src/routes/agent-bridge.ts's
// PairResponse) — snake_case field names, unlike every other type in this
// file, because this is also exactly the wire shape the Mullion desktop app decodes
// on the laptop side. Keeping the frontend's type a literal passthrough
// avoids a translation layer that could silently drift from the app.
export interface BridgePairingResponse {
  bridge_id: string;
  /** The full one-paste payload a user pastes into the Mullion desktop app. */
  pairing_payload: string;
  expires_at: string;
}

// Mirrors GET /api/hosts/:id/update's response (src/routes/hosts.ts) —
// issue #647 / roadmap 7.8. `status` reuses the shared UpdateStatus (the
// same shape self-update.sh's own
// .update-status.json already produces on the primary), proxied from the
// agent's own /internal/updates/status.
export interface HostUpdateStatus {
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
  assetUrl: string | null;
  checksumUrl: string | null;
  status: UpdateStatus;
  // Issue #4351 — the safe update under way, or the last one not dismissed.
  run?: HostUpdateRun;
}

// #514 — PUT /api/integrations/github/app's response: it now verifies the
// credential against GitHub (GET /app) before persisting, so a successful
// PUT reports what that check found rather than an empty 204. See
// src/services/github-integration.ts's verifyAppCredentials for the full
// verified/rejected/mismatch/unreachable outcome set — only the two
// persisted outcomes (verified, unreachable) ever reach here, since a
// rejected/mismatch result 400s instead (thrown as an ApiError by
// `request`).
export interface SetGitHubAppResult {
  verified: boolean;
  appSlug?: string;
  keyFingerprint: string;
  warning?: string;
}

// Mirrors src/services/github-integration.ts's GitHubIntegrationSummary 1:1
// (plus the separately-fetched `githubApp` status GET /api/integrations/github
// merges in) — never carries the token itself (`connected` only).
/** Never carries the key — see src/services/hermes-integration.ts. */
export interface HermesIntegration {
  hasKey: boolean;
  updatedAt: string | null;
}

/** An unavailable Hermes is an answer (200), so the picker can fall back to free text. */
export type HermesModelOptions =
  | { available: true; providers: HermesModelProvider[] }
  | { available: false; reason: "not-configured" | "unauthorized" | "unreachable" };

/** Never carries the key — see src/services/runway-integration.ts. */
export interface RunwayIntegration {
  hasKey: boolean;
  updatedAt: string | null;
}

/** One agent's quota state (GET /api/runway/quota). */
export interface RunwayAgentQuota {
  /** The Mullion agent (a CLI name: claude, codex, opencode, agy). */
  agent: string;
  /** The Runway provider id this came from ("anthropic", "opencode", …). */
  providerId: string;
  /** Percentage of the quota used, when Runway knows it. */
  pctUsed: number | null;
  /** When the provider's window resets. */
  resetAt: string | null;
  /** The provider is out of quota. */
  exhausted: boolean;
  /** The agent is quarantined — Mullion will not claim a task onto it. */
  quarantined: boolean;
  /**
   * The claim gate can match this agent (a resolved CLI name or
   * `opencode/<provider>`). False for a typo or a display name like
   * `claude-code`: the usage figure is real but nothing is ever held.
   */
  enforceable: boolean;
}

/**
 * The quota snapshot (GET /api/runway/quota).
 *
 * `configured` false means the feature is off (no URL or no key) and the
 * badge renders nothing. `fetchedAt` null means the fetch failed — "no
 * quota information", NOT "everything is fine".
 */
export interface RunwayQuota {
  configured: boolean;
  fetchedAt: string | null;
  agents: RunwayAgentQuota[];
  /** Provider ids Runway reports that the provider map has no entry for (issue #1841). */
  unmappedProviders: string[];
}

/** One review run this Mullion dispatched (GET /api/reviews). */
export interface ReviewRun {
  runId: string;
  /** Hermes' status, "not_found" once expired, or "unknown" when it couldn't be read. */
  status: string;
  /** What the run acts on: a pull request review or an issue triage (issue #1629). */
  kind?: "pull_request" | "issue";
  repo: string;
  /** The PR or issue number the run acts on (#1629) — "prNumber" is the same
   * number under its review-era name. */
  number?: number;
  prNumber: number;
  headSha: string;
  dispatchedAt: string;
  output?: string;
  error?: string;
  shuttingDown: boolean;
  marker?: ReviewMarkerResult;
}

export interface GitHubIntegration {
  connected: boolean;
  tokenType: "pat" | "oauth" | null;
  login: string | null;
  scopes: string[] | null;
  connectedAt: string | null;
  deviceFlowAvailable: boolean;
  webhookEnabled: boolean;
  webhookBaseUrl: string;
  webhookRegisteredCount: number;
  githubApp: GitHubAppStatus;
  // #737 — a second, independently-configured App identity used only to
  // submit PR reviews (so their `event` can gate merge). Same
  // `GitHubAppStatus` shape, own `configured` — absent/present regardless
  // of `githubApp` above.
  reviewerApp: GitHubAppStatus;
}

// Mirrors src/services/browser-cookies.ts's CookieProfileSummary 1:1 — never
// carries the cookie values themselves, only a summary (see that file's own
// comment on why).
export interface BrowserCookieProfile {
  id: number;
  projectId: number;
  label: string;
  browser: "chrome" | "firefox";
  cookieCount: number;
  importedAt: string;
}

// Mirrors src/services/session-worktree-reclaim.ts's KeptReason 1:1.
export type WorktreeKeptReason =
  | "in-use"
  | "still-running"
  | "unpushed"
  | "branch-missing"
  | "dirty"
  | "conflicts"
  | "status-failed"
  | "remove-failed";

export interface Session {
  id: number;
  projectId: number;
  // Phase 5 (Track B, issue #193 5.3b) — set only for a session spawned via
  // the sessions.spawn_child control-socket op, never by a launcher/dock/
  // promote. Mirrors src/db/schema.ts's sessions.parentSessionId 1:1 (a raw
  // DB column, so it reaches REST automatically via withLiveInfo's `...row`
  // spread — no SessionInfo/LiveInfoKey change needed on the backend).
  parentSessionId: number | null;
  // Issue #1624 — advisory placement hint from spawn_child's `open`: open this
  // child's panel beside its parent even when the auto-open setting is off.
  openHint?: "right" | "below" | null;
  // #1339 — dark/light mode of the palette this session was started with; null
  // or absent when unknown.
  startTheme?: "dark" | "light" | null;
  name: string | null;
  // True once the user has explicitly renamed this session (PATCH
  // /api/sessions/:id) — false for a launch-time name pattern (see
  // CommandPalette's expandSessionNamePattern). The tab-title-tracking effect
  // (issue #69) pins the title against live OSC updates only when this is
  // true, so an auto-launch name stays overridable while a real rename doesn't.
  nameLocked: boolean;
  command: string;
  // Issue #957 — the opencode model this session was launched with (e.g.
  // "anthropic/claude-sonnet-4-20250514"), resolved from the task issue body's
  // `Model:` directive, the global default, or null when unset/irrelevant.
  model?: string | null;
  // Issue #958 — same shape as `model` above, for opencode's `small_model`
  // config key. Resolved from the Low tier, or null.
  smallModel?: string | null;
  cwd: string | null;
  // Issue #822 — extra env vars this session was launched with (a dock
  // control's own `env`, or a direct API caller's), parsed back into an
  // object by withLiveInfo (session-live-info.ts) — NOT the raw JSON-as-text
  // DB column verbatim. Null when none were set.
  env: Record<string, string> | null;
  // "dock" sessions are spawned from a project's dock controls (persistent
  // monitors) rather than a one-shot launcher/manual "+ Session" — kept out
  // of the normal per-project session list, rendered in the Dock region.
  kind: "terminal" | "dock";
  // "exited" = the program ended on its own (caught by the backend's
  // reconciler), distinct from "killed" (explicit user action).
  status: "active" | "killed" | "exited";
  // Issue #1722 / roadmap 8.8 — the host THIS session lives on, as a raw DB
  // column: null means "inherits its project's host". Reaches REST through
  // withLiveInfo's `...row` spread.
  hostId: string | null;
  // Issue #1727 / roadmap 8.13 — the session's EFFECTIVE host: its own when
  // it has one, its project's when it inherits. Resolved SERVER-side (the
  // rule lives in one place — session-live-info.ts's resolveSessionHostId),
  // so the frontend never re-derives it. This is what the per-session host
  // badge shows.
  resolvedHostId: string;
  // Issue #1852 — WHY this session is on the host it is on, in the
  // placement decision's own words ("least loaded: mac-mini at 1.2 load on
  // 12 cores (0.10 per core)"). Written with the row (issue #1724) and
  // read back by the host badge's tooltip, so the answer does not require
  // the server log.
  //
  // Null ONLY for a row written before placement existed: every session
  // since records its decision's reason, a PINNED one included ("pinned to
  // the project's host mac-mini") — the pinned path short-circuits the
  // policy but does not skip the record.
  placementReason: string | null;
  // Set (with status "exited") when the HOST'S REBOOT killed this session
  // rather than the program exiting on its own — raw DB columns, through
  // withLiveInfo's `...row` spread. A row carrying it offers "Restore"
  // (POST /api/sessions/:id/restore). `restoreAgentSessionId` is the agent
  // CLI's own conversation id the restore resumes; null when it never
  // reported one (the session is then relaunched fresh). Optional because
  // they are absent on a payload from a server older than the feature.
  interruptedAt?: string | null;
  restoreAgentSessionId?: string | null;
  createdAt: string;
  lastAttachedAt: string | null;
  // Issue #1964 — the git worktree this session OWNS (raw DB columns, through
  // withLiveInfo's `...row` spread): the branch it was cut on and the
  // repository it was cut from, on the session's host. Null for a session
  // that owns none. Once the session ends, the reclaim sweep removes the
  // worktree when it is safe to, stamping `worktreeReclaimedAt`; otherwise it
  // leaves it in place with the reason in `worktreeKeptReason`. Timestamps
  // are ISO strings, like `createdAt`. Optional so the many Session fixtures
  // need not declare them — Settings → Storage's "Kept session worktrees"
  // (issue #2026) is the only reader.
  worktreeBranch?: string | null;
  worktreeRepoCwd?: string | null;
  // Issue #2245 — the project's setup recipe ran for this session's fresh
  // worktree. Null/absent = none ran. The log is read through
  // `api.getSessionSetupLog`.
  setupStatus?: SetupStatus | null;
  // #3588 — "no-recipe": a dock session started in a fresh worktree or on
  // another host with a lockfile, for a project with no setup recipe.
  setupHint?: "no-recipe" | null;
  // The dock control a dock session was launched from (#2494); null for a
  // branch preview or any other session.
  dockControlId?: string | null;
  // #3588 — a dock session that exited on its own: its last output and exit
  // code, kept on the row after its scope (and scrollback) went away.
  lastOutput?: string | null;
  lastExitCode?: number | null;
  worktreeKeptReason?: WorktreeKeptReason | null;
  worktreeLastAttemptAt?: string | null;
  worktreeReclaimedAt?: string | null;
  alive: boolean;
  subscriberCount: number;
  // Live-only fields (in-memory PtyManager state, same philosophy as
  // alive/subscriberCount above — reset to idle/no-signal defaults for a
  // session this process hasn't tracked since its own last restart).
  activity: "working" | "idle";
  lastActivityAt: number | null;
  // The shell's current working directory as last announced via OSC 7
  // (backend's attention-detect.ts detectCwdChange), or null if none has
  // arrived yet. Distinct from `cwd` above (the static launch cwd): a
  // session whose shell `cd`s into a git worktree after launch keeps `cwd`
  // pointing at the original directory, while this tracks where the shell
  // actually is now — see Sidebar.tsx's effectiveCwd.
  liveCwd: string | null;
  // The branch a dock-preview worktree (PR #341) was created for; non-null
  // only for a session whose cwd is a `.mullion-worktrees/dock-preview-*`
  // worktree. Those worktrees are checked out with a DETACHED HEAD, so
  // neither `cwd` nor git itself can tell us which branch is being
  // previewed — this is the only way to map the session back to one, which
  // Dock.tsx needs to resolve its branch selector to the right option after
  // a page reload. In-memory backend state (git-worktree.ts's
  // previewWorktrees), so it resets to null across a server restart for a
  // still-running preview session — the same restart that already loses
  // that session's sync tick and cleanup tracking. Mirrors
  // routes/sessions.ts's withLiveInfo 1:1.
  previewBranch: string | null;
  browserUrl?: string | null;
  attention: boolean;
  attentionAt: number | null;
  lastTitle: string | null;
  // Minimal review gate (Phase 2, issue #178; rescoped in issue #264) —
  // mirrors src/services/pty-manager.ts's SessionInfo.gateState/gatePrompt
  // 1:1, including "lapsed" (issue #840/#844): nobody ever answered — a
  // timeout, a dropped connection, a duplicate concurrent gate, or a
  // restart while one was pending — and the agent fell through to its own
  // native prompt rather than being denied. Distinct from a human "denied".
  gateState: "idle" | "waiting" | "approved" | "denied" | "lapsed";
  gatePrompt: string | null;
  // Issue: correlate concurrent permission gates — the full list of
  // currently-waiting gates, oldest first, each independently resolvable.
  // gateState/gatePrompt above stay as a derived single-gate summary for
  // every OTHER consumer (session status pill, push notifications); this
  // is what NotificationBell.tsx's GateActions actually renders from, and
  // what correlates a specific `review_gate` event row to whether ITS gate
  // (not just "some" gate) is still waiting.
  gates: Array<{ gateId: string; prompt: string; at: number }>;
  // Hook signal states (issue #259) — live in-memory fields mirroring
  // PtyManager's per-session hook state, same fallback-to-defaults posture.
  permissionState: "idle" | "pending";
  planState: "idle" | "pending";
  errorState: "idle" | "api_error" | "tool_failure";
  endedReason: string | null;
  // Rich statuses (issue: extend surfaced session statuses) — mirror
  // src/services/pty-manager.ts's matching SessionInfo fields 1:1, same
  // live-only/fallback-to-defaults posture as everything else on this type.
  exitCode: number | null;
  attentionKind: string | null;
  errorDetail: string | null;
  lastAssistantMessage: string | null;
  compactState: "idle" | "compacting";
  // Sidebar now-line — mirrors pty-manager.ts's SessionInfo.currentTodo 1:1:
  // the model's current in-progress (or, absent one, pending) todo item.
  // Null when idle/never reported, or once the latest report went terminal.
  // Reported by both Claude Code and OpenCode — see currentTodo's own doc
  // comment on the backend side for why OpenCode's per-item update stream
  // can clear this a little more eagerly than Claude Code's own
  // pre-resolved-per-call one does.
  currentTodo: { content: string; status: string } | null;
  subagentCount: number;
  /** Phase 5 (Track A) — mirrors pty-manager.ts's SessionInfo.subagents 1:1.
   * May be shorter than subagentCount when an adapter can't supply identity
   * (see SubagentInfo's own doc comment) — "count known, detail
   * unavailable," not an inconsistency to reconcile. */
  subagents: SubagentInfo[];
  elicitationState: "idle" | "pending";
  elicitationServer: string | null;
  /** An agent's question waiting on an answer (opencode's question.asked,
   *  Claude Code's AskUserQuestion): mirrors SessionInfo.questionState. The
   *  bell keys an open question off it (#3458). Optional: fixtures predate it. */
  questionState?: "idle" | "pending";
  /** When each decision latch was last raised (ms epoch), mirroring
   *  SessionInfo's: the bell lists a latched kind's event only if it was
   *  emitted for the current raise, not for an earlier, answered one (#3458).
   *  Optional: fixtures predate them. */
  permissionAt?: number | null;
  planAt?: number | null;
  elicitationAt?: number | null;
  questionAt?: number | null;
  promoteAt?: number | null;
  lastTurnEndedAt: number | null;
  /**
   * Issue #1735 — the last turn end that meant "the agent's work is done",
   * as opposed to `lastTurnEndedAt` (when a turn ended AT ALL). The
   * reconciler's worker->review transition reads this one, so a session
   * that loops internally does not advance mid-loop.
   *
   * Optional here: the frontend does not consume it, and making it
   * required would churn every SessionInfo fixture for a field nothing in
   * the UI reads.
   */
  workFinishedAt?: number | null;
  /** Issue #428 — mirrors pty-manager.ts's SessionInfo.outstandingBackgroundTasks
   * 1:1: already filtered to non-terminal entries server-side (see
   * background-tasks.ts's own predicate) — the frontend never re-derives,
   * same "presentation only" posture session-status.ts's derivation keeps
   * for everything else on this type. Row 6 in Sidebar.tsx renders this
   * list verbatim. */
  outstandingBackgroundTasks: BackgroundTask[];
  // The single derived rich status (src/services/session-status.ts) — see
  // sessionStatus.ts's STATUS_PRESENTATION table for how each value renders.
  // Deliberately separate keys from the raw `status` column above (which
  // other code may still read for its narrower active/killed/exited
  // meaning) rather than overloading it with this much richer union.
  sessionStatus: SessionStatus;
  sessionStatusSeverity: SessionSeverity;
  sessionStatusDetail: string | null;
  sessionStatusAttentionRequired: boolean;
  // Issue #271, option 2 — mirrors SessionInfo.promoteState/promoteSummary/
  // promoteSuggestedBaseRef 1:1. Same live-only, fallback-to-defaults
  // posture as gateState/gatePrompt above. "pending" means a model-invoked
  // `promote_to_worktree` MCP tool call is blocked on this session waiting
  // for a human decision — the promote dialog auto-opens for it.
  promoteState: "idle" | "pending" | "accepted" | "declined";
  promoteSummary: string | null;
  promoteSuggestedBaseRef: string | null;
  // Issue: sidebar worktree detection — the best-known branch for this
  // session, sourced from hook-reported `git_branch` messages (opencode's
  // vcs.branch.updated, or git worktree detection from any agent's
  // PostToolUse/PreToolUse intercept). null when no hook has reported a
  // branch yet — the frontend falls back to per-session git status or the
  // project's currentBranch.
  liveBranch: string | null;
  // Issue #323: whether this session's rich state was restored from a
  // persisted state file after a server restart. False for a brand-new
  // session, or when the state file was missing or corrupt — the UI should
  // show an "awaiting data" indicator rather than silently reading "idle".
  stateRestored: boolean;
  // Issue #323: whether the session was launched with a different version of
  // Mullion than is currently running. When true, the session's hook set may
  // be stale (frozen at launch time) — the UI should show a clock/restart
  // indicator.
  staleHooks: boolean;
  // Issue #323: the Mullion version the session was launched under, read from
  // the state file (or null when no state file was present). Displayed to
  // help users decide whether to restart the session for new capabilities.
  restoredVersion: string | null;
  /** The matched hook adapter's static `emits` capability list for this
   * session's launch command (empty for shells/unmatched). Computed once at
   * launch from the same adapter.matches() call that decides whether to wire
   * hooks. Mirrors pty-manager.ts's SessionInfo.hookEmits 1:1. */
  hookEmits: string[];
  /** True when the session's agent supports prompt framing/delivery — the same
   * check POST /api/sessions/:id/queued-prompts performs (#3979). */
  canQueuePrompts?: boolean;
  /** True when the session's agent writes a transcript the server can read
   * (GET /api/sessions/:id/transcript). It may not have reported one yet. */
  hasTranscript?: boolean;
  /** Task Master task owning this session, if any (raw DB column). */
  taskId?: number | null;
  /** True while this session is watching its pull request (#3982/#3983). */
  watchPr?: boolean;
  /** Issue #404 — the port most recently detected in this (non-dock)
   * session's scrollback and not yet accepted or dismissed, or null when
   * nothing is currently pending. Mirrors pty-manager.ts's SessionInfo.
   * pendingDevServerPort 1:1 — keying the accept/dismiss action row's
   * visibility off this LIVE field (not the immutable historical
   * `dev_server_detected` event payload) mirrors gateState's own role for
   * review_gate's GateActions in NotificationBell.tsx. */
  pendingDevServerPort: string | null;
}

// Issue #679 — POST /api/sessions/:id/promote's own response shape, NOT a
// field on Session itself: `warnings` only ever exists on this one 201
// response (a non-fatal note that e.g. resolvePendingPromote failed on a
// remote host, even though the promoted session itself is up and running),
// and Session is consumed everywhere — sidebar rows, kanban cards, the
// store's session maps — where that reach would be unwarranted. Assignable
// to Session (a strict superset), so existing `onPromoted?: (newSession:
// Session) => void` call sites compile unchanged; only PromoteDialog.tsx
// itself needs to know about the extra field.
export type PromoteSessionResponse = Session & { warnings?: string[] };

// POST /api/sessions/:id/restore — the REPLACEMENT session, plus whether the
// agent's own conversation was reopened (`resumed`) or the command merely
// relaunched fresh.
export type RestoreSessionResponse = Session & { restoredFrom: number; resumed: boolean };

export interface EventHistoryPage {
  // false when sessions.eventPersistence is off — a deliberate success
  // response, not an error, so a caller can tell "off" from "nothing
  // happened yet" (src/routes/events.ts's own comment). `events` is always
  // `[]` and `nextCursor` always `null` in that case.
  persistenceEnabled: boolean;
  events: StoredEventRow[];
  nextCursor: number | null;
}

/** #3033 — a session opened in a workspace on the fold or the phone, waiting
 * for a desktop client to add its pane (GET /api/workspaces/:id/pending-opens). */
export interface PendingOpen {
  sessionId: number;
  /** The session the new one replaced in its half on the fold; null if none. */
  referenceSessionId: number | null;
  createdAt: string;
}

export interface Workspace {
  id: number;
  name: string;
  // Opaque dockview api.toJSON() blob — this client never inspects its
  // shape either, just round-trips it through App.tsx's fromJSON()/toJSON().
  layout: Record<string, unknown> | null;
  // #4427 — names the stored layout; sent back with a change made from it.
  layoutRevision?: string;
  groupId: number | null;
  position: number;
  createdAt: string;
  // #3537 — projects pinned to this workspace, in order: the sidebar tree and
  // the right sidebar's project picker keep listing them while it is active.
  // Server-side and per workspace, unlike the Dock's global localStorage pins.
  pinnedProjectIds: number[];
}

export interface Group {
  id: number;
  name: string;
  icon: string | null;
  color: string | null;
  collapsed: boolean;
  position: number;
  createdAt: string;
}

// Lazy checkout materialization: what a clone job reports (GET
// /api/projects/:id/host-checkouts/:hostId/materialize), and the 202 body of
// POST /api/sessions when placement picked a host the project is not cloned on.
export interface MaterializeStatus {
  state: "idle" | "cloning" | "done" | "failed";
  cwd?: string;
  reason?: string;
  detail?: string;
}
export interface PreparingCheckoutResponse {
  preparingCheckout: { projectId: number; hostId: string };
}

export interface DetectCheckoutsResult {
  // False while settings.autoDetectHostCheckouts is off: nothing was changed.
  enabled: boolean;
  added: Array<{ projectId: number; hostId: string; cwd: string }>;
  // Set when the host could not be asked (offline, or parked), so "nothing
  // found" and "could not look" are told apart.
  skipped?: "offline" | "drained";
}

// The backend's declaration, shared rather than hand-mirrored (the two were
// the same union spelled twice) — src/shared/types.ts.
export type {
  GitHubCiStatus,
  ResourceSeverity,
  ProbeMeta,
  Measured,
  SpaceEntry,
  DockerStorageStatus,
  DockerPruneMode,
  CleanupStepState,
  CleanupJob,
  CleanupStatus,
  TempStorageStatus,
  OpencodeStorageStatus,
  RemoveOrphanResult,
  OrphanRemovalStatus,
  SystemImage,
  AvailableSystemImage,
  MintOutcome,
  HermesModelProvider,
  SubagentInfo,
  BackgroundTask,
  SetupStatus,
  StoredEventRow,
  PreProvision,
  HostCheckoutSuggestion,
  MergeCounts,
  GitHubIssueOrPr,
  GitHubActionsRun,
  GitHubJob,
  GitHubStep,
  GitBranchCommit,
  PruneSkipReason,
  AgentRuleAgent,
  BundleSyncCli,
  AgentRuleScope,
  AgentRuleStatus,
  AgentRuleTarget,
  WorkflowConventionOption,
  WorkflowConventionQuestion,
  ProjectDirEntry,
  ProjectFileStat,
  ProjectDirListing,
  ProjectFileContent,
  ProjectFileWriteResult,
  ProjectSearchResult,
  ProjectSearchListing,
  CacheDirStatus,
  CacheStorageStatus,
  DevWorktreeCandidate,
  DevWorktreeStatus,
  WorktreeArtifactStatus,
  WorktreeArtifactId,
  WorktreeArtifactEntry,
  SshAuthSockSource,
  HostCwdsMeta,
  DuplicateGroup,
  GitHubPRsStatus,
  DeleteBranchReason,
  DeleteBranchResult,
  DeleteBranchResponse,
  DuplicateMember,
  DuplicateEntry,
  MergeRefusal,
  MergeRefusalCode,
  DeviceFlowSummary,
  BundleSyncStatusReport,
  BundleSyncCliStatus,
  GitBranchDrilldown,
  PROrWithChecks,
  PrPhase,
  DeviceFlowStatus,
  ReviewMarkerResult,
  BundleSyncStatus,
  CheckoutCandidate,
  BundleSyncCliFieldStatus,
  BundleSyncCliAgentsStatus,
  PlacementConstraints,
  TaskPlacementPreview,
  IssueComment,
  GitHubAppStatus,
  BridgeSummary,
  AppSettings,
  OrphanRecovery,
  OrphanRemovalSnapshot,
  DiscoveredProject,
  WebhookRegistrationResult,
} from "../../../src/shared/types.js";

/** A head-commit check that is not a GitHub Actions run. */
export interface GitHubOtherCheck {
  name: string;
  state: "success" | "failure" | "pending" | "neutral";
  url: string | null;
  source: "check_run" | "status";
}

export interface GitHubPrDetailComment {
  author: string | null;
  /** GitHub-rendered HTML — sanitize before inserting. */
  bodyHtml: string;
  createdAt: string;
}

/** What a review submitted from the sidebar says about the PR. */
export type GitHubPrReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";

export interface GitHubPrDetailThread {
  /** GraphQL node id — what reply/resolve address the thread by. */
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  comments: GitHubPrDetailComment[];
}

export interface GitHubPrDetail {
  number: number;
  title: string;
  htmlUrl: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  author: string | null;
  bodyHtml: string;
  baseBranch: string;
  headBranch: string;
  previewBranch?: string;
  headSha: string;
  createdAt: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  commitCount: number;
  commits: { oid: string; headline: string; author: string | null; committedDate: string }[];
  files: { filename: string; status: string; additions: number; deletions: number }[];
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | null;
  mergeStateStatus: string | null;
  /** Commits the base has that the head lacks; null when unknown. */
  behindBy?: number | null;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  requestedReviewers: string[];
  reviewers: { login: string; state: string; recovered?: boolean }[];
  /** Server-computed review status (counts COMMENTED, folds in the relay). */
  reviewSummary?: ReviewSummary;
  reviews: (GitHubPrDetailComment & { state: string })[];
  threads: GitHubPrDetailThread[];
  comments: GitHubPrDetailComment[];
  ciStatus: GitHubCiStatus;
  /** False when there is no real CI answer yet — distinct from "no checks". */
  ciKnown: boolean;
  actionsRuns: GitHubActionsRun[];
  prPhase: PrPhase;
  /**
   * Who a sidebar write posts as: the connected account (`user`) or, with none
   * connected, the GitHub App (`app`). Null when no token can write.
   */
  writeIdentity?: GitHubWriteIdentity | null;
  /** Checks that are not Actions runs ("Other checks"); counted in `ciStatus`. */
  otherChecks?: GitHubOtherCheck[];
  /** More checks exist on the head than were read; `otherChecks` is partial. */
  checksTruncated?: boolean;
  /** GraphQL was unavailable: reviews/threads/conversation are missing, not empty. */
  partial?: boolean;
}

export interface GitHubIssueLabel {
  name: string;
  /** Hex colour without the leading `#`. */
  color: string;
}

export interface GitHubIssueListItem {
  number: number;
  title: string;
  htmlUrl: string;
  author: string | null;
  labels: GitHubIssueLabel[];
  assignees: string[];
  commentCount: number;
  milestone: string | null;
  createdAt: string;
  updatedAt: string;
  subIssuesSummary?: { total: number; completed: number } | null;
  /** Task Master task status for this issue, when one exists. */
  taskStatus: string | null;
  /** The triage run Mullion dispatched for this issue, or null when none is known. */
  triage?: IssueTriageState | null;
}

export interface GitHubIssuesResponse {
  issues: GitHubIssueListItem[];
  page: number;
  hasMore: boolean;
  /** A title search hit the backend's scan cap; older matches may be missing. */
  truncated?: boolean;
  /** How many open issues match an origin filter, across every page (a
   *  lower bound when `truncated`). Absent without one. */
  total?: number;
  /** Every label on the returned page, for the filter chips. */
  labels: GitHubIssueLabel[];
  taskMasterEnabled: boolean;
  taskLabel: string;
}

/** Who a sidebar write posts as: the connected account, or the App's bot. */
export interface GitHubWriteIdentity {
  kind: "user" | "app";
  login: string | null;
  /** The connected token's scope covers this repo; false = posts will be refused, null = unknown. */
  canWrite?: boolean | null;
  /** The connected account has push access (resolving a thread needs it); null = unknown. */
  canPush?: boolean | null;
}

export interface GitHubIssueDetail extends GitHubIssueListItem {
  state: "open" | "closed";
  /** Who a comment from this box posts as; null when no token can write. */
  writeIdentity?: GitHubWriteIdentity | null;
  /** GitHub-rendered HTML — sanitize before inserting. */
  bodyHtml: string;
  comments: IssueComment[];
  /** Direct children (first 100); empty when none. */
  subIssues: GitHubIssueRef[];
  parent: GitHubIssueRef | null;
}

/** A sub-issue or parent listed on an issue's detail. */
export interface GitHubIssueRef {
  number: number;
  title: string;
  state: "open" | "closed";
  /** `owner/repo`, set only for an issue in another repository (listed, not openable here). */
  repo?: string;
}

export type GitHubIssueSort = "updated" | "created" | "comments";

export interface GitHubStatus {
  repo: { owner: string; repo: string; htmlUrl: string };
  openIssues: number;
  openPRs: number;
  pulls: GitHubIssueOrPr[];
  issues: GitHubIssueOrPr[];
  /** Open issues exist but the token's list came back without them. */
  issuesHidden: boolean;
  actionsRuns: GitHubActionsRun[];
  ciStatus: GitHubCiStatus;
}

export interface GitHubLogResponse {
  log: string | null;
  job: GitHubJob | null;
  truncated: boolean;
  lineCount: number;
}

// GET /api/projects/:id/git-branches' response (issue #442's base-ref
// picker). Branch/worktree lists are fetched on demand when Source Control
// opens, not on the sidebar's 4s live-refresh tick (they change far less
// often than working-tree status).
export interface GitLogCommit {
  sha: string;
  parents: string[];
  author: string;
  /** Author date, seconds since the epoch. */
  time: number;
  subject: string;
  /** Decorations: "HEAD -> main", "origin/x", "tag: v1". */
  refs: string[];
}

/** `head` = current branch, `all` = every ref, `branch:<name>` = one local branch. */
export type HistoryScope = "head" | "all" | `branch:${string}`;

export interface GitLogResponse {
  commits: GitLogCommit[];
  hasMore: boolean;
}

export interface GitCommitDetail {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  time: number;
  message: string;
  files: { path: string; additions: number | null; deletions: number | null }[];
}

/** POST /api/projects/:id/git-branch-prune (A3). */
export interface GitBranchPruneResult {
  dryRun: boolean;
  candidates: { name: string; reason: GitBranchMergeState }[];
  skipped: { name: string; why: PruneSkipReason }[];
  deleted: string[];
  failed: { name: string; why: string }[];
}

export interface GitBranchesResult {
  branches: GitBranchInfo[];
  worktrees: GitWorktreeInfo[];
  // Remote-tracking branch names (issue #271), e.g. "origin/main" — for the
  // base-ref picker's "not one hardcoded rule" requirement (a human present
  // may want to branch off a remote branch, not just a local one). Kept
  // separate from `branches` rather than merged in — see
  // src/services/git-refs.ts's readRefs doc comment.
  remoteBranches: string[];
  // Issue #271 follow-up — the repo's resolved default branch (e.g.
  // "origin/main"), for the promote/launcher base-ref pickers to prefer
  // over the current branch. `undefined` when this response came from a
  // pre-upgrade remote agent that doesn't send it yet; `null` when the
  // fetching host resolved it and found no usable default (no remote
  // configured, or the fallback chain bottomed out). Both cases mean
  // "fall back to the current branch" — see git-refs.ts's
  // readProjectRefs.
  defaultBranch?: string | null;
}

// Mirrors src/services/git-worktree.ts's RemoveListedWorktreeResult, plus
// the "sessions-active" reason routes/projects.ts's guard adds on top
// (same DB-less-service reasoning as the shared DeleteBranchResponse) — issue #442.
export type RemoveWorktreeReason =
  | "not-listed"
  | "is-main"
  | "dirty"
  | "conflicts"
  | "not-a-repo"
  | "status-failed"
  | "remove-failed"
  | "sessions-active"
  | "directory-gone"
  // Issue #2026 — a session-owned removal whose ended session's process is
  // not confirmed gone (`detail` is the liveness: "alive" or "unknown").
  | "still-running";

export interface RemoveWorktreeResult {
  removed: boolean;
  reason?: RemoveWorktreeReason;
  detail?: string;
}

export interface BundleSyncResyncResult {
  changed: boolean;
}

export interface BundleSyncRemoveResult {
  removed: number;
  legacySwept: number;
  settingDisabled: true;
}

// Mirrors GET /api/projects/git-file-diff's response (issue #262) — the raw
// unified diff patch for a single file in a session's working tree, or null
// when there's no change to show (clean file, not a repo, not found).
export interface GitFileDiffResponse {
  patch: string | null;
}

// GET /api/projects/git-statuses' response shape (issue #202): project
// statuses and per-session (worktree-aware) statuses are kept in separate
// maps rather than merged into one flat object — project ids and session
// ids are both plain positive integers from different id spaces, so a
// single merged map would be ambiguous about which space a given key
// belongs to.
export interface GitStatusesBatchResult {
  projects: Record<string, GitStatus | null>;
  sessions: Record<string, GitStatus | null>;
  // Projects that ARE a repo but whose `git status` failed (issue #1602), with
  // why — so the UI can say more than "not a git repository". Absent on older
  // backends.
  problems?: Record<string, GitStatusProblem>;
}

export interface GitStatusProblem {
  reason: "bare-repo" | "timeout" | "failed";
  message: string;
}

// GET /api/projects/git-refs' response shape (issue #1007) — batches
// GitBranchesResult + GitHubPRsStatus for many projects into one request,
// replacing the former one-request-pair-per-project fan-out
// (store/slices/git.ts's old refreshGitRefs). `null` per id mirrors the
// per-project routes' 204 case (not a repo / no open PRs); an id simply
// absent from either map means "transiently unavailable, keep last-known-
// good" — same convention as GitStatusesBatchResult above. Kept in two
// separate maps for the same reason as that type: `branches` and `prs` are
// independent per-project facts with independent failure modes (a repo can
// resolve branches with no GitHub remote at all), not one merged record.
export interface GitRefsBatchResult {
  branches: Record<string, GitBranchesResult | null>;
  prs: Record<string, GitHubPRsStatus | null>;
  // Default-branch CI per project (the right-sidebar GitHub rail badge). An id
  // absent from the map means the poller hasn't computed it yet.
  defaultBranchCi: Record<string, GitHubCiStatus>;
}

// U4 — mirrors src/services/dock-config.ts's DockConfigReadResult 1:1. The
// raw, per-project `.crs/dock.json` (never the merged global+Docker view
// GET /api/projects/:id/dock returns — see that module's own doc comment
// on why an editor needs a separate, unmerged read/write pair).
export interface DockConfigResult {
  controls: DockControl[];
  /** Null when there is no file; absent from an older agent. */
  mtimeMs?: number | null;
  /** True when `.crs/dock.json` exists but doesn't parse/validate — see
   * dock-config.ts's own doc comment for why this is surfaced rather than
   * silently shown as an empty (and therefore overwrite-on-save-able)
   * config. */
  invalid: boolean;
  reason: string | null;
  /** True when `.crs/dock.json` is itself a symlink — mirrors
   * AgentRuleTarget's own `isSymlink` field 1:1 (agent-rules.ts's read
   * follows it to show real content, but its write refuses to save
   * through one). `controls` above is still populated from following the
   * symlink where possible; the editor should treat this target as
   * read-only (Save disabled) rather than offer an edit whose Save is
   * guaranteed to 400. */
  isSymlink: boolean;
}

// The subset of DockControl fields this editor can actually set — `source`/
// `docker` are docker-service-detect.ts-only fields a project's own
// dock.json can never carry (see project-config.ts's normalizeRawControl
// and dock-config.ts's ALLOWED_CONTROL_KEYS); typing the editor's own state
// around this narrower shape means it's simply not possible to construct a
// payload containing them.
export type DockControlInput = Omit<DockControl, "source" | "docker">;

export type DockerUpdateCheckResult =
  | {
      updateAvailable: boolean;
      currentImageId: string;
      latestImageId: string;
      imageRef: string;
      checkedAt: string;
    }
  | { updateAvailable: false; reason: "build-only" | "pull-failed" };

export interface DockerUpdateResult {
  sessionId: number;
  /** Ephemeral — never returned by GET .../dock. Dock.tsx prepends this to
   * its own control list so the new session renders through the ordinary
   * monitor body; it drops out again once the session is no longer active. */
  control: DockControl;
  /** Only present on an action that can recreate the container(s) (this
   * route's own pull-restart, plus stack/apply and stack/rebuild) — whether
   * the on-disk compose config no longer matches what's actually running.
   * `null` means "couldn't tell" (missing compose file, docker
   * unreachable, …); advisory only, never blocks the action. */
  willRecreate?: boolean | null;
  /** Issue #73 follow-up plan (5a) — true when an action was refused
   * because a DIFFERENT stack-wide action (any of the five: update/
   * restart/apply/rebuild/stop) was already running on this same compose
   * project; `sessionId` is that EXISTING session's id, not a new one, and
   * `control`'s title/command describe the just-requested action, not
   * necessarily what that existing session is actually running (Dock.tsx's
   * own handler skips adding a second ephemeral control for this reason —
   * see its own comment). */
  reused?: boolean;
}

/** Shared response shape for every stack-wide lifecycle action
 * (restart/apply/rebuild/stop) — same ephemeral-control-plus-session
 * envelope as the update route's own DockerUpdateResult. */
export type DockerStackActionResult = DockerUpdateResult;

/** Response for a per-service, inline lifecycle action (restart/stop/start)
 * — these run synchronously (no session spawned), so there's nothing to
 * echo back beyond whether it succeeded. */
export interface DockerServiceActionResult {
  success: boolean;
}

// Mirrors src/services/preview-registry.ts's PreviewSummary 1:1 (issue #28).
// `slug` is the "preview-<slug>" subdomain label the browser pane's iframe
// resolves against (see server-info's previewBaseHost below) — opaque and
// random, never a decodable target.
export interface Preview {
  slug: string;
  kind: "project" | "external" | "target";
  targetId?: string | null;
  projectId: number | null;
  externalUrl: string | null;
  /** Session serving this preview (issue #2007); null when unbound. */
  sessionId?: number | null;
  /** A branch preview's dev-server port (issues #2016/#2018); null otherwise. */
  upstreamPort?: number | null;
  createdAt: string;
  /** Branch the preview serves: the serving session's, else the project checkout's; null for external or unreadable. */
  branch?: string | null;
}

// Saved URLs per project — quick-access bookmarks in the built-in browser
// (issue #109). `favorite` flags a URL to also surface in the command
// palette's Integrations section.
export interface ProjectUrl {
  id: number;
  projectId: number;
  label: string;
  url: string;
  favorite: boolean;
  order: number;
  createdAt: string;
}

export interface ServerInfo {
  version: string;
  role: "primary" | "agent";
  nodeEnv: string;
  port: number;
  encryptionEnabled: boolean;
  sessionsDir: string;
  dbPath: string;
  uptimeSeconds: number;
  rateLimit: { max: number; window: string };
  projectsRoots: string;
  crsConfigDir: string;
  // Issue #28 — whether the subdomain preview proxy is configured at all
  // (PREVIEW_BASE_HOST set server-side), and if so the base host a browser
  // pane builds its iframe src from: `preview-<slug>.${previewBaseHost}`.
  previewsEnabled: boolean;
  previewBaseHost: string;
  // Issue #383 — whether preview-proxy.ts's bootstrap-token/cookie gate is
  // active; BrowserPanel.tsx mints a bootstrap token (POST
  // /api/previews/:slug/token) and appends it to a preview iframe's URL only
  // when this is true.
  previewAuthRequired: boolean;
  // Phase 2.5 Task Master (Thin Slice) — the single source of truth for
  // whether autonomous behavior (claim/approve/reject) is available; the
  // Tasks panel and local board always render regardless (see
  // src/routes/tasks.ts's own doc comment). Settings UI follow-up: this is
  // now the *resolved* value (env default, overridable via
  // settings.taskMaster.enabled — see taskConfig.ts), not the raw env var,
  // so it changes without a page reload once settings hydrate.
  taskMasterEnabled: boolean;
  // Read-only Task Master deploy-time env values, mirroring
  // src/routes/server-info.ts's taskMasterEnv 1:1 — used by Settings' Task
  // Master section for its "Environment default: N" hints and by
  // taskConfig.ts's resolver. issueLabel/pollIntervalSeconds are shown
  // read-only in the section (see settings.ts's taskMaster doc comment for
  // why they're not settings-overridable).
  taskMasterEnv: {
    enabled: boolean;
    maxConcurrent: number;
    budgetMinutes: number;
    progressCommentMinutes: number;
    rateLimitGraceMinutes: number;
    rateLimitMaxParkHours: number;
    skipPermissions: boolean;
    issueLabel: string;
    pollIntervalSeconds: number;
  };
  // Env defaults for the settings below that override them at runtime
  // (src/services/runtime-config.ts), shown as "Server default: N".
  runtimeEnv: {
    githubPollActiveSeconds: number;
    githubPollQuietSeconds: number;
    githubPollQuietWebhookSeconds: number;
    githubPollStaleThresholdSeconds: number;
    hostHeartbeatSeconds: number;
    browserFramerate: number;
    browserMaxInstances: number;
    browserEnabled: boolean;
    deviceDiscoveryEnabled: boolean;
    deviceEmulatorHeadless: boolean;
    deviceEmulatorGpu: string;
    logLevel: LogLevel;
  };
  // What this process booted with for the restart-required settings; a saved
  // value that differs takes effect after a restart.
  running: {
    browserEnabled: boolean;
    browserMaxInstances: number;
    deviceDiscoveryEnabled: boolean;
  };
  // Host-level feature gates, set by the server administrator.
  features: {
    browser: boolean;
    devices: boolean;
    deviceDiscovery: boolean;
    // Device kinds this host can run (#1854). Optional: an older server omits it.
    deviceKinds?: ("physical" | "emulator")[];
    // Device platforms this host can run. Optional: an older server omits it.
    devicePlatforms?: DevicePlatform[];
  };
}

// #667 — mirrors task-dependencies.ts's StoredBlocker. htmlUrl is null only
// for the synthetic "N blocker(s) not visible to this token" entry
// refreshTaskBlockers adds when GitHub's summary count and the actually
// visible blocker list disagree.
export interface TaskBlocker {
  owner: string;
  repo: string;
  number: number;
  title: string;
  htmlUrl: string | null;
}

// #746 — POST /api/tasks/clear-done's response shape. No route in this
// codebase returned a per-row ok/failed shape before this one; modeled on
// git-worktree.ts's own cleanupOrphanWorktrees (`{ removed, skipped }`).
export interface ClearDoneResult {
  deleted: number[];
  failed: { id: number; error: string }[];
  branches: ClearDoneBranchResult[];
  // Non-zero only when the batch cap (20 per call) truncated the sweep —
  // the caller can call again to pick up the rest.
  remaining: number;
}

// Mirrors src/routes/tasks.ts's TASK_ROW_COLUMNS (GET /api/tasks and GET
// /api/tasks/:id) 1:1 — issue #214/#219, extended through Phase 6 (#233,
// #215, #217, #220, #283).
export interface Task extends TaskWorkerSlot, TaskWorkerRound, TaskFeatureSlots {
  /** #4159 — why auto-claim is passing this ready task over right now. */
  claimPacingReason?: string | null;
  id: number;
  projectId: number;
  projectName: string;
  // Null for a locally-created task (6.9/#233) — GitHub is an optional
  // synced projection, not a requirement for a task to exist.
  issueNumber: number | null;
  title: string;
  body: string | null;
  htmlUrl: string | null;
  status: TaskStatus;
  // "proposed" = filed by this install's own GitHub App bot, waiting for a human
  // Approve; "approved" once approved; null for an ordinary task.
  proposalState: "proposed" | "approved" | null;
  // How a proposal was approved, the task whose worker filed the issue, and
  // (JSON string[]) the lint errors that kept it from being auto-approved.
  approvedVia?: string | null;
  originTaskId?: number | null;
  proposalLintFindings?: string | null;
  // Render/ordering tier within a status column — local-only, never pushed
  // to GitHub. See tasksBoard.ts.
  boardOrder: number;
  // #4228 — dropped here by a person (Ready and queued tasks).
  placedByHand: boolean;
  // #4228 — when it was marked "Do next".
  doNextAt: string | null;
  /** #4619 — this task builds its whole epic. Optional so older hosts and fixtures read as false. */
  featureMode?: boolean;
  /** #4620 — what a feature build stopped for a person for, and its note. */
  featureStopKind?: "plan" | "preview" | "question" | null;
  featureStopNote?: string | null;
  // #4490 — its project's priority (null = normal), and when its epic was
  // marked "Do next" (epoch ms).
  projectPriority?: "high" | "low" | "normal" | null;
  epicDoNextAt?: number | null;
  // Client-side only: its place in the queue (tasksBoard.ts withQueuePlaces),
  // null for a closed task, which has none.
  queue?: QueuePlace | null;
  sessionId: number | null;
  // Whether the worker's most recent spawn (claim/auto-claim/retry)
  // actually delivered an initial prompt as argv (see task-claim.ts's own
  // doc comment). Null before the task is ever claimed; true/false is set
  // alongside sessionId on every claim/retry, so a promptless worker
  // session is visible on the row, not only in the claim/retry HTTP
  // response at the moment of the call. See TaskDetail.tsx.
  seedDelivered: boolean | null;
  // The optional advisory review agent's session, when one was configured
  // and this task has reached "reviewing" at least once. Never the same
  // session as sessionId (the worker's own) — see TaskDetail.tsx's separate
  // "Review (advisory)" card.
  reviewSessionId: number | null;
  // #487 — null when no review agent was spawned; true/false once one was,
  // recording whether its adapter could actually receive the review prompt
  // (some agents, e.g. OpenCode, can't — the session still spawns, just
  // with no instructions). See TaskDetail.tsx's review card.
  reviewSeedDelivered: boolean | null;
  // Task-claim queueing (rate-limit-storm fix) — the reviewSessionId whose
  // findings have already been read and acted on. `reviewSessionId !==
  // reviewFindingsIngestedSessionId` means a review agent is still running;
  // equal (or reviewSessionId null) means either awaiting your manual
  // approve/reject, or there was never a review agent at all. See
  // TaskCard.tsx's "review in flight" label.
  reviewFindingsIngestedSessionId: number | null;
  // #2369 — the external-reviewer (Hermes) counterpart of the two session
  // fields above: a review that is an HTTP run, not a session. Same pairing:
  // `reviewRunIngestedId === reviewRunId` means its verdict is in.
  reviewRunId: string | null;
  reviewRunIngestedId: string | null;
  reviewRunDispatchedAt: string | null;
  // True when `reviewRunId` is a synthetic "never sent" marker (Hermes was
  // unreachable and the dispatch gave up): there is no run. Derived by the
  // backend; the UI never inspects the id itself.
  reviewRunUnsent: boolean;
  // #4624 — a review is running or starting, so the reviewer cannot be changed.
  // Derived server-side (routes/tasks.ts).
  reviewInFlight?: boolean;
  // The review agent's own findings, captured once its session finishes —
  // appended across rounds under a "## Round N" header, never replaced.
  // Null until the first round is ingested (no review agent configured,
  // still running, or genuinely found nothing).
  reviewFindings: string | null;
  // How many times this task has already driven an automatic
  // "reviewing -> in_progress" round back to the worker — not just from a
  // changes-requested review verdict anymore (a red CI check and
  // an unresolved PR review comment are later triggers on the same model).
  // Bounded by a resolved cap (the project's, else the install-wide setting;
  // default 10, 0 = unlimited) and never reset —
  // see TaskDetail.tsx's review card. Renamed from `reviewRounds`.
  autoReturnRounds: number;
  // Which trigger most recently spent a round — "review" | "ci" |
  // "pr-comment" | "suggestions" | "conflict". Null until the first auto-return.
  lastAutoReturnReason: "review" | "ci" | "pr-comment" | "suggestions" | "conflict" | null;
  // Task 258971's investigation: whether `autoReturnRounds` has reached the
  // resolved per-project cap — derived server-side (routes/tasks.ts's
  // withAutoReturnCapped) from the same resolveMaxAutoReturnRounds the
  // reconciler itself uses, so this is never recomputed (and never drifts)
  // client-side. A task can be `autoReturnRounds > 0` and NOT capped (still
  // mid-round) or capped (parked in "reviewing" for a human) — TaskCard/
  // TaskDetail's round badge must distinguish the two.
  autoReturnCapped: boolean;
  // ISO timestamp when an inconclusive review will be re-armed automatically,
  // derived server-side from the sweep's own predicate (task-late-findings.ts);
  // null when no automatic retry is scheduled.
  inconclusiveRetryAt: string | null;
  // The round's review post has not landed on GitHub yet (a transient failure,
  // retried by the reconciler); auto-approve and merge wait for it.
  reviewPostPending?: boolean;
  // #4096 — the review provider is rate-limited: the review run ended with no
  // verdict and no round spent. Derived server-side (routes/tasks.ts); null
  // otherwise. `resetAt` is null when the provider's message named no time.
  // #4610 — `reviewer` names the agent when the review runs as a session.
  reviewProviderLimit?: { resetAt: string | null; reviewer?: string } | null;
  // The approving review's post failed for good: held for a human whatever
  // other needs-human reason the task carries.
  reviewPostFailed?: boolean;
  // #2234 — derived server-side (routes/tasks.ts withApprovalState): the last
  // review approved and its findings are ingested for the current review
  // session. `awaiting-human` = the project does not auto-approve, so the task
  // waits on a manual Approve; `auto-pending` = the approve sweep will take it.
  // `null` for every other task.
  approvalState: "awaiting-human" | "auto-pending" | null;
  /** Why the sweep is holding an `auto-pending` approval; null before its first attempt. */
  autoApproveHold?: AutoApproveHoldReason | null;
  // Derived server-side (services/task-approval-state.ts deriveReviewPhase):
  // a `reviewing` task with no live review session. `rebasing` = an
  // auto-rebase worker is (or was just) resolving a merge conflict and the
  // fresh reviewer is held back until `reReviewAt` (epoch ms); `awaiting-review`
  // = no reviewer yet and nothing holding it back; `no-reviewer` = no review agent
  // resolves for this task, so nothing will start one; `rebase-rate-limited` =
  // the rebase worker hit its provider's usage limit and the retry waits until
  // `reReviewAt`. `null` otherwise.
  reviewPhase: ReviewPhase | null;
  reReviewAt: number | null;
  // How many auto-rebase workers this task has had.
  rebaseAttempts: number;
  // Issue #1038 — a capped task is NOT yet "parked for a human" the instant
  // autoReturnCapped flips true: autoReturnRounds reaches the cap at the
  // START of the last permitted round, while a worker session is still
  // running and one more review is still guaranteed to spawn afterward
  // (nothing gates spawning a review, only auto-*returning* one). This is
  // null until one of the three "needs a human" notices has actually been
  // posted to the PR — the genuine "the machine has stopped" signal.
  // TaskCard/TaskDetail combine autoReturnCapped + this field to render
  // three states, not two: not capped / capped-but-not-announced (still
  // working) / capped-and-announced (needs a human).
  autoReturnCapAnnouncedAt: string | null;
  /** The final message of a worker whose round added no commit; plain text. */
  workerLastMessage: string | null;
  // Why the automatic loop stopped. The review-loop reasons ("cap",
  // "no-progress", "finding-persisted") are only meaningful while the announce
  // stamp above is set; the merge-tied ones ("rebase-exhausted",
  // "blocked-threads", "pr-closed", "review-comments-incomplete", "workflow-merge", "merge-check-cancelled") are set with mergeError and stand on their own; "review-post-failed" is set without the announce stamp.
  // "ci-unfixable" and "ci-still-red" are review-loop reasons about a red CI
  // check, "ci-cancelled" about a cancelled one re-running did not clear (#3604),
  // "code-scanning-alerts" about alerts only a human can triage:
  // set with the announce stamp, and shown even when an approval is held.
  // "review-inconclusive" is also set with the announce stamp: the review ended
  // without a verdict even after its automatic re-arm.
  // See needsHuman.ts.
  needsHumanReason: NeedsHumanReason | null;
  // The failing check names (and, for "ci-unfixable", the worker's sanitised
  // reason) behind the four CI-hold reasons above, or for "off-branch" where
  // the worktree is and what to do. Null otherwise.
  ciHoldNote: string | null;
  // Why the PR cannot be merged, where neither auto-approve nor merge-on-approve
  // reads it, and which kind of block it is. Both null or absent otherwise.
  prBlockedNote?: string | null;
  prBlockedKind?: "checks" | "code-scanning" | "conflict" | "threads" | null;
  /** Why a reviewing task's branch is not pushed yet; null or absent when it is not held. */
  aheadHoldNote?: string | null;
  // Re-runs of the failed jobs accepted for the returned head; `ci-still-red` names it.
  ciRerunCount: number;
  // The open issue a "ci-unfixable" park waits on; the task resumes when it closes.
  ciBlockerIssue: number | null;
  // The red check's log said timeout or infrastructure (`ciFailureCause` is the
  // card sentence); null for a real failure. `ciRerun` is the Re-run failed jobs
  // action: offered, or already requested for this head. Null otherwise.
  ciFailureKind: "timeout" | "infrastructure" | null;
  ciFailureCause: string | null;
  ciRerun: "offered" | "requested" | null;
  // JSON `HeadDivergenceInfo` when parked on `head-diverged`. Optional so
  // partial task fixtures that predate the column still type-check.
  headDivergence?: string | null;
  // "Merge anyway" is offered: a done task whose merge is held only by named
  // non-required checks (derived server-side from mergeError).
  mergeOverridable: boolean;
  worktreePath: string | null;
  branchName: string | null;
  // #491 — the commit SHA the worktree was actually branched from, pinned
  // at claim time (local-hosted projects only; null on remote hosts and on
  // tasks claimed before this column existed). Drives the diff-stat shown
  // on the reviewing issue comment; not otherwise rendered in the UI.
  baseSha: string | null;
  agent: string | null;
  reviewAgent: string | null;
  // The resolved launch command actually used for the worker session (task.agent ->
  // issue `Agent:` line -> projects.defaultAgent -> settings.taskMaster.providers[0]),
  // recorded once at claim time.
  agentCommand: string | null;
  // #1954 — where the task requires its worker to run, as JSON
  // (`{"platform":"darwin"}`, `{"hostId":"…"}` or both): the issue body's
  // `Platform:` / `Host:` lines, resolved at dispatch. `null` = no requirement.
  // Rendered as the card/drawer host chip when the task has no worker session yet.
  placementRequirement: string | null;
  // The host chosen for this task in its Details panel (a host id), editable
  // until a worker claims it; it replaces the issue body's `Host:` line at
  // claim. null = no choice. Optional so the partial task fixtures (which
  // predate the column) still type-check.
  hostOverride?: string | null;
  // Server-computed from the issue body's `Platform:` / `Host:` /
  // `Capability:` lines, same JSON as `placementRequirement` — which the claim
  // only records once it runs, so this is what a not-yet-started task needs.
  // Optional for the same fixture reason.
  issuePlacementRequirement?: string | null;
  // #3194 — the host a QUEUED RETRY is waiting for: its worker's host, whose
  // preserved branch the retry resumes. Set while the retry waits (the
  // original host is offline and the branch is not on origin); null when the
  // task is not waiting for a host. Its presence is what offers the "Start
  // fresh" action. Optional so the partial task fixtures (which predate the
  // column) still type-check.
  //
  // It says WHERE the retry waits, and that is all: whether the branch is
  // provably stranded there (which is what exempts the wait from the 6-hour
  // give-up) is a backend-only fact (`tasks.retryStrandedOnHost`), because
  // only the dispatcher acts on it.
  retryHostId?: string | null;
  // #3229 — the branches a "Start fresh" abandoned, and the hosts they were
  // abandoned on, as JSON
  // (`[{"hostId":"macbook","branch":"mullion/task-7-foo"}]`, oldest first).
  // The operator needs the branch NAME and the HOST to find the commits a
  // "Start fresh" left behind. Optional so the partial task fixtures (which
  // predate the column) still type-check.
  abandonedBranches?: string | null;
  prUrl: string | null;
  // Set alongside prUrl — a draft PR opened at "-> reviewing", or the PR
  // approve creates directly as a fallback for a task that reached
  // "reviewing" before that shipped. Not otherwise rendered in the UI yet.
  prNumber: number | null;
  // #761's Conventional Commits title, worker-supplied. `null` doesn't by
  // itself mean anything went wrong — see `prTitleFallback` below, which is
  // the actual "should a human look at this" signal; raw `prTitle` is kept
  // mainly for the task's own history/debugging.
  prTitle: string | null;
  // Server-computed (routes/tasks.ts's withPrTitleFallback): true only when
  // this project wants Conventional Commits titles, this task has an open
  // PR, and the title actually in use on that PR isn't Conventional-Commits-
  // shaped — i.e. the worker never wrote a usable title AND the raw issue
  // title itself doesn't parse either. Previously this surfaced nowhere but
  // one server-side `app.log.warn` (task-reconciler.ts).
  prTitleFallback: boolean;
  // Server-computed from the issue body's `Agent:` / `ReviewAgent:` lines
  // (routes/tasks.ts's withIssueDirectives): the usable directive value, or
  // null when absent/unknown. `issueReviewAgent` may be "none" (also for
  // hermes while unusable, which resolves to no reviewer).
  issueAgent: string | null;
  issueReviewAgent: string | null;
  // Merge-on-approve — set at approve time when the project's
  // mergeOnApprove is on, or by a manual "Merge now"/"Retry merge" click.
  // The reconciler's merge sweep clears this once the PR merges (or is
  // found already merged/closed). Non-null means a merge is outstanding.
  mergeRequestedAt: string | null;
  // The merge sweep's last failure reason (conflicts with main, checks
  // blocked, ...), independent of mergeRequestedAt itself — a task can have
  // an outstanding merge request AND a recorded error at the same time
  // (the sweep keeps retrying). Null means no known problem.
  mergeError: string | null;
  // `mergeError` is a hold that only waits (running checks, a rebase in progress).
  mergeWaiting: boolean;
  // JSON of the foreign review threads blocking the merge (`blocked-threads`
  // only; parse with parseMergeBlockedThreads). Null when unknown.
  mergeBlockedThreads?: string | null;
  // When the current auto-rebase attempt started (attemptAutoRebase); null when none is running.
  rebaseStartedAt: string | null;
  // #744 — set once this task's own PR merges, on a project with
  // autoTagRelease on. The autorelease sweep clears this once the release PR
  // merges (or the toggle turns out to be pointing at a repo with no
  // release-please workflow). Non-null means a release is outstanding.
  releaseRequestedAt: string | null;
  // The autorelease sweep's last failure reason for this task (no release PR
  // yet, checks blocked, no release workflow configured, ...), same
  // independent-of-the-intent-column shape as mergeError above. Null means no
  // known problem.
  releaseError: string | null;
  // The review agent's most recently ingested verdict — "clean" |
  // "changes-requested" | "inconclusive" — or null if no round has been
  // ingested yet. Durable input to auto-approve's gate; not itself the
  // rendered findings text (see reviewFindings above).
  lastReviewVerdict: string | null;
  // Why a task went "failed" — session death, budget exceeded, or spawn
  // failure. Also carries the human's reject feedback while the task is
  // in_progress (only rendered in the UI when status === "failed" — see
  // TaskDetail.tsx). NOT a GitHub sync/scope error — see githubSyncError.
  failureReason: string | null;
  // Snapshot captured when the no-commits gate failed the task (scrollback
  // tail, agent/model, runtime, git status); null for other failure reasons.
  failureDiagnostics?: string | null;
  // #1997 — when the current run of failed/held dispatch attempts began.
  // While a task is queued, `failureReason` is the LAST dispatch error
  // (the task is still queued and being retried), not a terminal failure.
  dispatchFailingSince: string | null;
  // #2940 — set while a rate-limited worker is parked: the task sits `ready`
  // until this provider reset, then is claimed again automatically.
  // JSON; read with parseProviderSwitch (src/shared/provider-switch.ts).
  providerSwitch?: string | null;
  rateLimitUntil?: string | null;
  // #3234 — the provider's own text for the latest rate limit (agy: "... Resets in
  // 102h16m12s."), shown with a park or a quota give-up.
  rateLimitMessage?: string | null;
  // The task's latest worker session (an array of at most one) — what the task
  // timeline shows once a park/return has cleared `sessionId`.
  workerSessionIds?: number[];
  // #485 — the most recent GitHub sync or promotion failure (e.g. an
  // under-scoped token's 403), independent of task status and cleared the
  // next time any sync for this task succeeds. Null means no known problem,
  // not "never synced."
  githubSyncError: string | null;
  // Workflow-change approval gate — JSON `{ sha, files }` while the task's
  // push is held because the branch edits `.github/workflows/`; null when
  // nothing is waiting. Parse with `parseWorkflowChange`.
  workflowChange: string | null;
  // #667 — dependency-aware claiming. dependencyCount is GitHub's own
  // total_blocked_by snapshot (null = never observed). blockedState is the
  // server-computed dependencyGate() result (task-dependencies.ts) — NOT
  // re-derived here, since frontend/ has no access to backend source; see
  // routes/tasks.ts's withBlockedState. blockers is the parsed list of
  // currently-open blockers (empty for "clear", irrelevant for
  // "unresolved" — the UI shows "checking…" instead of the list then).
  dependencyCount: number | null;
  // #4224 — why a queued task has not started (services/task-wait-kind.ts);
  // null when it is not waiting. Optional: an older backend does not send it.
  waitKind?: TaskWaitKind | null;
  /** The server's `isInStartQueue`: a Ready task that starts without anyone doing anything. */
  startQueue?: boolean;
  /**
   * On a claim's response only: no slot is free for the task now. A host limit
   * counts only for a pinned project; an auto-placed task's host is not known.
   */
  waitingForSlot?: boolean;
  // #4327, #4488 — set while the worker is still to be restarted for an
  // auto-return (review findings, CI, PR comments) after a failed restart.
  pendingReviewReturn?: PendingReviewReturnView | null;
  // #4488 — the worker's host, once those restart attempts have stopped.
  returnFailedHostId?: string | null;
  // #4488 — and what the worker was being restarted for, unless a review.
  returnFailedReason?: string | null;
  blockedState: "clear" | "blocked" | "unresolved";
  blockers: TaskBlocker[];
  // #701 — GitHub sub-issue hierarchy, display-only (never gates claiming,
  // unlike dependencyCount above). parentIssueNumber/parentIssueRepo ride
  // the same ingest response dependencyCount does; parentIssueTitle is
  // filled lazily (task-watcher.ts's fillParentIssueTitles) and may briefly
  // lag the number/repo — a card falls back to `#N` until it arrives.
  // subIssueTotal/subIssueCompleted are only meaningful when this task is
  // itself someone's parent.
  parentIssueNumber: number | null;
  parentIssueRepo: string | null;
  parentIssueTitle: string | null;
  subIssueTotal: number | null;
  subIssueCompleted: number | null;
  // #2919 — the PARENT epic's own state ("open" | "closed") and sub-issue
  // progress (task-watcher's refreshParentIssueMeta). Null until fetched;
  // optional because an older backend (mid-deploy) does not send them.
  parentIssueState?: string | null;
  parentSubIssueTotal?: number | null;
  parentSubIssueCompleted?: number | null;
  createdAt: string;
  updatedAt: string;
  // Task-claim queueing (rate-limit-storm fix) — when the task joined the
  // queue, distinct from claimedAt below. See
  // TaskCard.tsx's age-chip logic.
  queuedAt: string | null;
  // When the CURRENT worker spell started (dispatch, not enqueue) — null
  // while a task sits queued with no session yet.
  claimedAt: string | null;
  nudgeCount: number; // #3179 — this spell only
  nudgeLimit: number;
  lastNudgedAt: string | null;
  connectionRetryCount: number; // this spell only
  connectionRetryLimit: number;
  startedAt: string | null;
  reviewingAt: string | null;
  completedAt: string | null;
  // #1015 (archive) — mergedAt is a FACT (this task's own PR actually
  // merged, recorded wherever Mullion already observes PR merge state);
  // archivedAt is user-visible state (hidden from the board by default).
  // Deliberately separate — see routes/tasks.ts's TASK_ROW_COLUMNS/
  // db/schema.ts's own doc comments.
  mergedAt: string | null;
  archivedAt: string | null;
  // #4337 — set when the task ended `done` as superseded: PR closed, nothing to merge.
  endedSupersededAt: string | null;
  // #4516 — the merged PR that closed this task's issue instead of its own.
  supersededByPrNumber: number | null;
  // #4516 — above 0: its own PR is left open, merging it would change that many files.
  supersededLeftoverFiles: number | null;
}

// LOG_LEVELS is a runtime value, so it is shared through
// src/shared/constants.ts rather than the type-only src/shared/types.ts.
import type { LogLevel } from "../../../src/shared/constants.js";
export { LOG_LEVELS, type LogLevel } from "../../../src/shared/constants.js";

// A recursive partial — every level of AppSettings is independently
// patchable (e.g. `{ terminal: { fontSize: 18 } }` without also sending
// `terminal.cursorStyle`), matching the backend's deep-merge PATCH. Arrays
// (projectRoots) are a leaf, not recursed into — the backend replaces them
// outright rather than merging element-wise.
type DeepPartial<T> =
  T extends Array<unknown> ? T : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

export type SettingsPatch = DeepPartial<AppSettings>;

// #95 — matches the standard PushSubscription.toJSON() shape and
// src/routes/push.ts's subscribeSchema exactly (additionalProperties:
// false, expirationTime accepted-but-unused). pushClient.ts constructs this
// via JSON.parse(JSON.stringify(subscription)) rather than by hand.
export interface PushSubscriptionPayload {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}

export interface CreateProjectDirOptions {
  // Confirm-first directory creation — see CreateProjectModal.tsx. Leaf-only
  // on the backend (project-dir.ts): the parent must already exist.
  createDir?: boolean;
  // Only takes effect when this request actually creates the directory.
  gitInit?: boolean;
  // Issue #2231 — skip the same-repo duplicate check (409 DUPLICATE_PROJECT).
  allowDuplicate?: boolean;
}

// The placement mode as an OPT-IN on creation — issue #1723 / roadmap 8.9.
// "auto" lets each of the project's sessions land on an eligible host of
// its own; absent means the column's "pinned" default.
//
// The mode is the SHARED one: PlacementMode, derived from PLACEMENT_MODES in
// src/shared/constants.ts — the very declaration the column's enum and the
// routes' JSON schemas use. One vocabulary, one source, and the frontend
// cannot drift from the backend because there is nothing to drift from.
export interface CreateProjectPlacementOptions {
  placement?: PlacementMode;
}

// Extra fields the backend only includes when `createDir` was requested —
// see projects.ts's POST/PATCH handlers. Kept off `Project` itself so every
// other GET /api/projects consumer doesn't inherit two fields that are
// never present there.
export type CreateProjectResult = Project & { dirCreated?: boolean; gitInitialized?: boolean };

export interface NamedPreviewTarget {
  id: string;
  name: string;
  destination: string;
  connectionOrigin: "project" | "primary";
}
export interface ProjectPreviewConfig {
  devServerUrl: string | null;
  targets: NamedPreviewTarget[];
}

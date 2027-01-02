// Barrel for the split frontend/src/api/ directory (PR 22 of the
// refactoring roadmap — a MECHANICAL split of the former flat
// frontend/src/api.ts, not a rewrite; see .claude/plans/can-we-do-a-warm-
// cocke.md's own "Deliberately NOT doing" table). Every name this module
// exports — the flat `api.xxx()` object, `ApiError`, `normalizeAgentId`,
// `DEFAULT_SETTINGS`, `TASK_STATUSES`/`TaskStatus`/`LOCAL_HOST_ID`, and
// every type below — is exactly what frontend/src/api.ts used to export
// under the same names. The former `frontend/src/api.ts` resolution shim
// (`export * from "./api/index.js"`) is gone as of Wave 5's folder-taxonomy
// PR — every import site now points at `./api/index.js` / `../api/index.js`
// directly.
//
// A handful of type shapes re-exported below used to be hand-mirrored 1:1
// copies of a backend declaration (each annotated "Mirrors src/services/
// X.ts's Y 1:1"), kept in sync by hand with zero compiler enforcement.
// Those physically live in src/shared/types.ts (repo root, NOT this
// frontend workspace — see that file's own header) and are just
// re-exported here.
import type {
  SessionStatus,
  SessionSeverity,
  NotificationEvent,
  SkillAgent,
  SkillScope,
  SkillKind,
  SkillInfo,
  GitBranchInfo,
  GitWorktreeInfo,
  GitFileStatusCode,
  GitFileStatus,
  GitStatus,
  GitPullReason,
  GitPullResult,
  CloneHealth,
  RepairOutcome,
  RepairPlan,
  GitDiffStats,
  LauncherKind,
  Launcher,
  DockerServiceInfo,
  DockControl,
  DockSetupRun,
  Theme,
  CursorStyle,
  SidebarDensity,
  SoundName,
  LayoutMode,
} from "../../../src/shared/types.js";

export type {
  SessionStatus,
  SessionSeverity,
  NotificationEvent,
  SkillAgent,
  SkillScope,
  SkillKind,
  SkillInfo,
  GitBranchInfo,
  GitWorktreeInfo,
  GitFileStatusCode,
  GitFileStatus,
  GitStatus,
  GitPullReason,
  GitPullResult,
  CloneHealth,
  RepairOutcome,
  RepairPlan,
  GitDiffStats,
  LauncherKind,
  Launcher,
  DockerServiceInfo,
  DockControl,
  DockSetupRun,
  Theme,
  CursorStyle,
  SidebarDensity,
  SoundName,
  LayoutMode,
};

// TASK_STATUSES/LOCAL_HOST_ID are runtime VALUES (not type-only shapes —
// see above), so these are plain imports, not `import type`, and
// physically live in src/shared/constants.ts (repo root, NOT this frontend
// workspace). Re-exported below so every existing import of them from
// "./api/index.js" elsewhere in the frontend keeps working unchanged.
import {
  TASK_STATUSES,
  type TaskStatus,
  LOCAL_HOST_ID,
  MAX_HOST_CWDS,
} from "../../../src/shared/constants.js";
import type { PlacementMode } from "../../../src/shared/constants.js";

export { TASK_STATUSES, type TaskStatus, LOCAL_HOST_ID, MAX_HOST_CWDS, type PlacementMode };

// The rest of the former api.ts's local (frontend-only) types — see
// ./types.ts's own header for why these didn't move to src/shared/.
export type {
  AuthStatus,
  SystemStats,
  ResourceSeverity,
  DockerStorageStatus,
  DockerPruneMode,
  TempStorageStatus,
  CacheStorageStatus,
  OpencodeStorageStatus,
  SpaceEntry,
  SpaceReportStatus,
  DevWorktreeStatus,
  WorktreeArtifactStatus,
  WorktreeArtifactId,
  WorktreeArtifactEntry,
  DevWorktreeCandidate,
  OrphanRemovalStatus,
  OrphanRemovalSnapshot,
  OrphanRecovery,
  RemoveOrphanResult,
  CleanupJob,
  CleanupStatus,
  CleanupStepState,
  Project,
  CreateProjectDirOptions,
  ProjectUpdate,
  CreateProjectPlacementOptions,
  CreateProjectResult,
  DiscoveredProject,
  HostCwdsMeta,
  CheckoutCandidate,
  HostCheckoutSuggestion,
  DetectCheckoutsResult,
  DuplicateGroup,
  DuplicateMember,
  DuplicateEntry,
  MergeCounts,
  HostHealthStatus,
  Host,
  HostCapacityReport,
  PlacementPreview,
  TaskPlacementPreview,
  PlacementConstraints,
  PreProvision,
  MaterializeStatus,
  PreparingCheckoutResponse,
  HostConfig,
  HostUpdateStatus,
  HostUpdateRun,
  ModelList,
  SshAuthSockSource,
  BridgeSummary,
  BridgePairingResponse,
  GitHubAppStatus,
  SetGitHubAppResult,
  GitHubIntegration,
  HermesIntegration,
  HermesModelOptions,
  HermesModelProvider,
  RunwayIntegration,
  RunwayAgentQuota,
  RunwayQuota,
  ReviewRun,
  DeviceFlowStatus,
  DeviceFlowSummary,
  BrowserCookieProfile,
  SubagentInfo,
  BackgroundTask,
  Session,
  SetupStatus,
  PromoteSessionResponse,
  RestoreSessionResponse,
  StoredEventRow,
  EventHistoryPage,
  Workspace,
  PendingOpen,
  Group,
  CodexHookTrust,
  Agent,
  GitHubIssueOrPr,
  GitHubActionsRun,
  GitHubCiStatus,
  PROrWithChecks,
  GitHubPRsStatus,
  RelayReviewState,
  GitHubPrDetail,
  GitHubPrDetailComment,
  GitHubPrDetailThread,
  GitHubIssuesResponse,
  GitHubIssueDetail,
  GitHubIssueListItem,
  GitHubIssueLabel,
  GitHubIssueSort,
  IssueComment,
  GitHubStatus,
  GitHubJob,
  GitHubStep,
  GitHubLogResponse,
  WebhookRegistrationResult,
  GitBranchesResult,
  GitLogCommit,
  GitLogResponse,
  GitCommitDetail,
  DeleteBranchReason,
  DeleteBranchResult,
  DeleteBranchResponse,
  RemoveWorktreeReason,
  RemoveWorktreeResult,
  WorktreeKeptReason,
  AgentRuleAgent,
  BundleSyncCli,
  AgentRuleScope,
  AgentRuleStatus,
  AgentRuleTarget,
  ProjectDirEntry,
  ProjectDirListing,
  ProjectFileContent,
  ProjectFileWriteResult,
  ProjectSearchResult,
  ProjectSearchListing,
  GitFileDiffResponse,
  GitStatusesBatchResult,
  GitStatusProblem,
  GitRefsBatchResult,
  DockConfigResult,
  DockControlInput,
  DockerUpdateCheckResult,
  DockerUpdateResult,
  DockerStackActionResult,
  DockerServiceActionResult,
  Preview,
  ProjectUrl,
  NamedPreviewTarget,
  ProjectPreviewConfig,
  ServerInfo,
  Task,
  TaskBlocker,
  ClearDoneResult,
  UpdateCheckResult,
  UpdatePhase,
  UpdateStatus,
  AppSettings,
  SettingsPatch,
  WorkflowConventionQuestion,
  WorkflowConventionOption,
  PushSubscriptionPayload,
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
  BundleSyncStatus,
  BundleSyncCliFieldStatus,
  BundleSyncCliAgentsStatus,
  BundleSyncCliStatus,
  BundleSyncStatusReport,
  BundleSyncResyncResult,
  BundleSyncRemoveResult,
  Device,
  DeviceHostEntry,
  DeviceInfo,
  DeviceLiveStatus,
  DevicePlatform,
  DiscoveredDevice,
  IosSimulator,
  IosSimulatorState,
  SimulatorCatalog,
  SimulatorDeviceType,
  SimulatorRuntime,
  CreateSimulatorBody,
  PairAndConnectBody,
  QrPairingState,
  QrPairingStartResponse,
  QrPairingStatus,
  SystemImage,
  AvailableSystemImage,
  Measured,
  ProbeMeta,
} from "./types.js";
export type { ClearDoneBranchResult } from "./clearDoneTypes.js";
export type { BrowserDestination, BrowserDestinations } from "../../../src/shared/types.js";
export type { TaskPrerequisite, TaskPrerequisiteList } from "./types.js";

export { ApiError, AuthExpiredError, RateLimitedError } from "./client.js";

export type {
  SubagentTranscriptEntry,
  SubagentTranscriptPage,
  QueuedPromptStatus,
  QueuedPromptSource,
  QueuedPrompt,
} from "./sessions.js";

export { normalizeAgentId } from "./system.js";
export { DEFAULT_SETTINGS, DEFAULT_VOICE_CHORD } from "./settings.js";
export { LOG_LEVELS, type LogLevel } from "./types.js";

import { projectsApi } from "./projects.js";
import { sessionsApi } from "./sessions.js";
import { tasksApi } from "./tasks.js";
import { githubApi } from "./github.js";
import { gitApi } from "./git.js";
import { fsApi } from "./fs.js";
import { hostsApi } from "./hosts.js";
import { bridgesApi } from "./bridges.js";
import { hostPairingsApi } from "./hostPairings.js";
export type { HostPairingCreated, HostPairingState, HostPairingSummary } from "./hostPairings.js";
import { automationTokensApi } from "./automationTokens.js";
export type {
  AutomationTokenCreated,
  AutomationTokenState,
  AutomationTokenSummary,
  CreateAutomationTokenOpts,
} from "./automationTokens.js";
import { workspacesApi } from "./workspaces.js";
import { settingsApi } from "./settings.js";
import { dockerApi } from "./docker.js";
import { filesApi } from "./files.js";
import { skillsApi } from "./skills.js";
import { browserApi } from "./browser.js";
import { systemApi } from "./system.js";
import { bundleSyncApi } from "./bundleSync.js";
import { devicesApi } from "./device.js";
import { avdsApi } from "./avds.js";
export type { AndroidImagesStatus, CleanupSource } from "./storage-types.js";

// The single flat namespace object every call site in the frontend calls
// through (`api.listProjects()`, `api.createSession(...)`, etc.) — assembled
// from the per-domain objects above. Each domain module's own keys are
// unique across the whole set (verified 1:1 against the former flat
// api.ts's 108 method names when this split was made), so this spread is a
// lossless reassembly, not a merge that could silently drop or shadow one.
export const api = {
  ...projectsApi,
  ...sessionsApi,
  ...tasksApi,
  ...githubApi,
  ...gitApi,
  ...hostsApi,
  ...fsApi,
  ...bridgesApi,
  ...hostPairingsApi,
  ...automationTokensApi,
  ...workspacesApi,
  ...settingsApi,
  ...dockerApi,
  ...filesApi,
  ...skillsApi,
  ...browserApi,
  ...systemApi,
  ...bundleSyncApi,
  ...devicesApi,
  ...avdsApi,
};

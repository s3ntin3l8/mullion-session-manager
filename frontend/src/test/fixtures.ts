// Builder functions for the domain shapes hand-rolled repeatedly across
// this suite (Session literals alone: ~49 in SessionRow.test.tsx, ~26 in
// UnifiedBoard.test.tsx, ~23 in Sidebar.test.tsx — plus near-identical
// local `makeSession`/`makeProject`/`makeTask`/`makeHost`/`makeWorkspace`
// helpers already independently reinvented in SessionRow.test.tsx,
// UnifiedBoard.test.tsx, Sidebar.test.tsx, kanban.test.ts,
// boardLanes.test.ts, hostStatus.test.ts, and WorkspaceSwitcher.test.tsx).
//
// Deliberately builder FUNCTIONS, not static exported constants: every real
// usage overrides a handful of fields per test case (`makeSession({ status:
// "exited" })`), so a shared constant would just move the duplication from
// "redefine the whole object" to "spread the whole object" at every call
// site. Every field below is typed against the real `Session`/`Project`/
// `Task`/`Workspace`/`Host` interfaces in api.ts (not a hand-typed subset),
// so an api.ts shape change that adds/renames a required field is a
// same-file compile error here, not a silent gap a consuming test's
// `Partial<T>` override would otherwise mask.
import type { HostSettingsState } from "../../../src/shared/types.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import type {
  AppSettings,
  Host,
  Project,
  ServerInfo,
  Session,
  Task,
  Workspace,
} from "../api/index.js";
import type {
  DevWorktreeCandidate,
  HostCwdsMeta,
  PROrWithChecks,
} from "../../../src/shared/types.js";

/**
 * A PR row as GET /api/projects/:id/github/prs sends it. The shared
 * PROrWithChecks (#2412) marks every field the backend always sends as
 * required; the defaults here are the "nothing known yet" values the
 * frontend already reads an absent field as, so a fixture names only what
 * its test is about.
 */
export function makePr(overrides: Partial<PROrWithChecks> = {}): PROrWithChecks {
  return {
    number: 1,
    title: "PR",
    htmlUrl: "https://github.com/o/r/pull/1",
    author: null,
    headSha: "abc123",
    headBranch: "feature",
    baseBranch: "main",
    ciStatus: null,
    actionsRuns: [],
    isDraft: false,
    updatedAt: null,
    reviewDecision: null,
    mergeable: null,
    mergeStateStatus: null,
    reviewers: [],
    requestedReviewers: [],
    unresolvedThreads: null,
    commentCount: null,
    reviewStateKnown: false,
    ciFetched: false,
    prPhase: "unknown",
    ...overrides,
  };
}

export function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 1,
    projectId: 1,
    parentSessionId: null,
    name: null,
    nameLocked: false,
    command: "claude code",
    model: null,
    smallModel: null,
    cwd: null,
    env: null,
    kind: "terminal",
    // Issue #1727 / roadmap 8.13 — the session's host: the raw column (null
    // = inherits its project's) and the resolved one the host badge shows.
    hostId: null,
    resolvedHostId: "local",
    // Issue #1852 — the placement decision's own words; null when nothing
    // was decided here (a test session's default).
    placementReason: null,
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastAttachedAt: null,
    alive: true,
    subscriberCount: 0,
    activity: "working",
    lastActivityAt: Date.now(),
    liveCwd: null,
    previewBranch: null,
    attention: false,
    attentionAt: null,
    lastTitle: null,
    gateState: "idle",
    gatePrompt: null,
    gates: [],
    permissionState: "idle",
    planState: "idle",
    errorState: "idle",
    endedReason: null,
    exitCode: null,
    attentionKind: null,
    errorDetail: null,
    lastAssistantMessage: null,
    currentTodo: null,
    compactState: "idle",
    subagentCount: 0,
    subagents: [],
    elicitationState: "idle",
    elicitationServer: null,
    lastTurnEndedAt: null,
    outstandingBackgroundTasks: [],
    sessionStatus: "working",
    sessionStatusSeverity: "busy",
    sessionStatusDetail: null,
    sessionStatusAttentionRequired: false,
    promoteState: "idle",
    promoteSummary: null,
    promoteSuggestedBaseRef: null,
    liveBranch: null,
    stateRestored: true,
    staleHooks: false,
    restoredVersion: null,
    hookEmits: [],
    pendingDevServerPort: null,
    ...overrides,
  };
}

/** A Settings > Storage worktree candidate: an orphaned `.wt/` checkout of project 1. */
export function makeDevWorktreeCandidate(
  overrides: Partial<DevWorktreeCandidate> = {},
): DevWorktreeCandidate {
  return {
    projectId: 1,
    projectName: "mullion",
    repoCwd: "/p",
    path: "/p/.wt/feat",
    slug: "feat",
    branch: null,
    kind: "wt",
    reason: "orphaned",
    headSha: "abc123",
    bytes: 0,
    ...overrides,
  };
}

/** A host-path meta with `auto` set and nothing declined or managed. */
export function makeHostCwdsMeta(...auto: string[]): HostCwdsMeta {
  return { auto, declined: [], managed: [] };
}

export function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 1,
    name: "demo",
    cwd: "/home/x/demo",
    hostId: "local",
    placement: "pinned",
    // Issue #1724 — no per-host paths by default: the project lives on its
    // own host and nowhere else.
    hostCwds: {},
    placementConstraints: { platform: [], allowBurst: false, capabilities: [], hosts: [] },
    devServerUrl: null,
    detectedDevServerPort: null,
    currentBranch: null,
    autoFetch: null,
    ruleFiles: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    defaultAgent: null,
    defaultReviewAgent: null,
    mergeOnApprove: null,
    pushTaskBranchOnFailure: false,
    autoApprove: null,
    allowCrossProjectSpawn: null,
    maxAutoReturnRounds: null,
    autoClaim: null,
    maxConcurrentTasks: null,
    conventionalCommitTitles: null,
    autoTagRelease: null,
    injectAgentGuide: null,
    injectProjectBriefing: null,
    injectWorkflowConventions: null,
    suppressConventionsInjectionAfterScaffold: null,
    conventionsHash: null,
    conventionsDrifted: false,
    ...overrides,
  };
}

// Server-derived Task fields that default to "absent"; the ceilinged local
// makeTask helpers spread this rather than growing by a line per field.
export const TASK_DERIVED_DEFAULTS = {
  prTitleFallback: false,
  issueAgent: null,
  issueReviewAgent: null,
  nudgeCount: 0,
  nudgeLimit: 2,
  lastNudgedAt: null,
  connectionRetryCount: 0,
  connectionRetryLimit: 3,
  ciHoldNote: null,
  ciBlockerIssue: null,
  ciFailureKind: null,
  ciFailureCause: null,
  ciRerunCount: 0,
  ciRerun: null,
  mergeOverridable: false,
  proposalState: null,
  approvedVia: null,
  originTaskId: null,
  proposalLintFindings: null,
} as const;

export function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 1,
    projectId: 1,
    projectName: "demo",
    issueNumber: null,
    title: "Fix the thing",
    body: null,
    htmlUrl: null,
    status: "ready",
    boardOrder: 0,
    placedByHand: false,
    doNextAt: null,
    sessionId: null,
    workerHostId: null,
    workerRoundReason: null,
    workerRoundModel: null,
    seedDelivered: null,
    reviewSessionId: null,
    reviewSeedDelivered: null,
    reviewFindingsIngestedSessionId: null,
    reviewRunId: null,
    reviewRunIngestedId: null,
    reviewRunDispatchedAt: null,
    reviewRunUnsent: false,
    reviewFindings: null,
    autoReturnRounds: 0,
    lastAutoReturnReason: null,
    autoReturnCapped: false,
    inconclusiveRetryAt: null,
    approvalState: null,
    reviewPhase: null,
    reReviewAt: null,
    rebaseAttempts: 0,
    autoReturnCapAnnouncedAt: null,
    workerLastMessage: null,
    needsHumanReason: null,
    worktreePath: null,
    branchName: null,
    baseSha: null,
    agent: null,
    reviewAgent: null,
    agentCommand: null,
    placementRequirement: null,
    prUrl: null,
    prNumber: null,
    prTitle: null,
    ...TASK_DERIVED_DEFAULTS,
    mergeRequestedAt: null,
    mergeError: null,
    mergeWaiting: false,
    mergeBlockedThreads: null,
    releaseRequestedAt: null,
    releaseError: null,
    rebaseStartedAt: null,
    lastReviewVerdict: null,
    reviewPostPending: false,
    reviewPostFailed: false,
    failureReason: null,
    failureDiagnostics: null,
    dispatchFailingSince: null,
    githubSyncError: null,
    workflowChange: null,
    dependencyCount: null,
    blockedState: "clear",
    startQueue: true,
    blockers: [],
    parentIssueNumber: null,
    parentIssueRepo: null,
    parentIssueTitle: null,
    subIssueTotal: null,
    subIssueCompleted: null,
    parentIssueState: null,
    parentSubIssueTotal: null,
    parentSubIssueCompleted: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    queuedAt: null,
    claimedAt: null,
    startedAt: null,
    reviewingAt: null,
    completedAt: null,
    mergedAt: null,
    archivedAt: null,
    endedSupersededAt: null,
    supersededByPrNumber: null,
    supersededLeftoverFiles: null,
    ...overrides,
  };
}

export function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 1,
    name: "Default",
    groupId: null,
    position: 0,
    layout: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    pinnedProjectIds: [],
    ...overrides,
  };
}

export function makeHost(overrides: Partial<Host> = {}): Host {
  return {
    id: "h1",
    name: "test-host",
    isLocal: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    health: "pending",
    lastSeenAt: null,
    lastCheckedAt: null,
    // Issue #1725 — the drain flag: every host carries it.
    drained: false,
    role: "worker",
    ...overrides,
  };
}

/** This machine's host row, with its own settings. */
export function makeLocalHost(settings: Partial<HostSettingsState> = {}): Host {
  return makeHost({
    id: "local",
    name: "Local",
    isLocal: true,
    hostSettings: {
      browserEnabled: false,
      emulatorGpu: "swiftshader_indirect",
      projectsRoots: [],
      projectsRootsLocked: false,
      needsUpdate: false,
      restartNeeded: false,
      pending: false,
      ...settings,
    },
  });
}

export function makeTaskMaster(
  overrides: Partial<AppSettings["taskMaster"]> = {},
): AppSettings["taskMaster"] {
  return {
    ...DEFAULT_SETTINGS.taskMaster,
    trustedLogins: [...DEFAULT_SETTINGS.taskMaster.trustedLogins],
    ...overrides,
  };
}

export function makeServerInfo(overrides: Partial<ServerInfo> = {}): ServerInfo {
  return {
    version: "0.1.0",
    role: "primary",
    nodeEnv: "test",
    port: 3000,
    encryptionEnabled: false,
    sessionsDir: "/tmp/sessions",
    dbPath: "/tmp/app.db",
    uptimeSeconds: 1,
    rateLimit: { max: 100, window: "1 minute" },
    crsConfigDir: "~/.config/crs",
    previewsEnabled: false,
    previewBaseHost: "",
    previewAuthRequired: false,
    taskMasterEnabled: false,
    taskMasterEnv: { issueLabel: "mullion-task" },
    features: { browser: true, devices: true, deviceDiscovery: true },
    ...overrides,
  };
}

export function makeAppSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...overrides,
  };
}

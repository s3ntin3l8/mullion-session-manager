// The panel/dockview doubles and the session/task fixtures every
// panelUtils.*.test.ts suite shares. Extracted from the former
// frontend/src/panelUtils.test.ts when it was split by concern (issue #3699).
import { vi } from "vitest";
import type { DockviewApi, DockviewGroupPanel } from "dockview-react";
import type { LayoutContext } from "../lib/layoutTier.js";
import type { Session, Task } from "../api/index.js";
import { TASK_DERIVED_DEFAULTS } from "./fixtures.js";

// `location.type` mirrors the live dockview panel API this module reads to
// decide float-vs-dock (issue #121): "grid" for anything actually tiled
// (including edge/split groups), "floating" for a peek panel.
export function mockPanel(id: string, locationType: "grid" | "floating" = "grid", overrides = {}) {
  return {
    id,
    api: {
      setActive: vi.fn(),
      close: vi.fn(),
      updateParameters: vi.fn(),
      location: { type: locationType },
    },
    ...overrides,
  } as unknown as ReturnType<DockviewApi["getPanel"]>;
}

// A grid-target group for dropSessionPanel tests — real DockviewGroupPanels
// expose `api.location.type` directly (isTiledGroup, panelUtils.ts, reads
// this rather than `group.panels` — see that function's own comment on why:
// the group-level value is populated at creation time, before any panel
// attaches, which matters for onDidAddGroup). `header.hidden` is mutable (a
// plain object, not a getter/setter) so applyLayoutPresentation's tests
// below can assert against it directly the same way the real
// DockviewGroupPanel.header does. Deliberately carries no `panels` array —
// leaving it absent (rather than populated) is what pins isTiledGroup to
// the group's own `api.location`, not a panel-derived fallback that would
// silently mask a regression back to the old, panels-based implementation.
export function mockGroup(
  id: string,
  locationType: "grid" | "floating" = "grid",
  size?: { width: number; height: number },
) {
  // width/height are mutable (not a frozen literal) and setSize writes back
  // into them — snapshotTiledGroupWidths/restoreTiledGroupWidths's own tests
  // below assert against `.api.width` after a `setSize` call the same way a
  // real dockview-core GridviewPanel would reflect it (verified against the
  // installed package: `GridviewPanelApi.setSize` fires `onDidSizeChange`,
  // which `GridviewPanel`'s own subscriber folds into its live `width`).
  let width = size?.width ?? 0;
  let height = size?.height ?? 0;
  return {
    id,
    api: {
      location: { type: locationType },
      get width() {
        return width;
      },
      get height() {
        return height;
      },
      setSize: vi.fn((event: { width?: number; height?: number }) => {
        if (event.width !== undefined) width = event.width;
        if (event.height !== undefined) height = event.height;
      }),
    },
    header: { hidden: false },
  } as unknown as DockviewGroupPanel;
}

export function mockDockviewApi(): DockviewApi {
  const panels = new Map<string, ReturnType<DockviewApi["getPanel"]>>();
  return {
    getPanel: vi.fn((id: string) => panels.get(id) ?? null),
    addPanel: vi.fn((opts) => {
      const p = mockPanel(opts.id, opts.floating ? "floating" : "grid", opts);
      panels.set(opts.id, p);
      return p;
    }),
    maximizeGroup: vi.fn(),
    get panels() {
      return Array.from(panels.values());
    },
  } as unknown as DockviewApi;
}

export const PROJECTS = [
  { id: 1, name: "project-alpha" },
  { id: 2, name: null },
];

// Tablet tier plan, PR 4 — every open-or-focus-by-stable-id helper takes an
// explicit LayoutContext now instead of a boolean/live matchMedia() read.
export const DESKTOP_LAYOUT: LayoutContext = { tier: "desktop" };
export const PHONE_LAYOUT: LayoutContext = { tier: "phone" };
export const TABLET_LAYOUT: LayoutContext = { tier: "tablet" };

export const EXISTING_SESSION: Session = {
  id: 1,
  projectId: 1,
  parentSessionId: null,
  command: "claude",
  name: null,
  nameLocked: false,
  cwd: null,
  env: null,
  liveCwd: null,
  previewBranch: null,
  kind: "terminal",
  status: "active",
  // Issue #1727 — the session's host: the raw column (null = inherits
  // its project's) and the resolved one the host badge shows.
  hostId: null,
  resolvedHostId: "local",
  // Issue #1852 — the placement decision's own words; null when
  // nothing was decided here (a test session's default).
  placementReason: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastAttachedAt: "2026-01-01T00:00:00.000Z",
  alive: true,
  subscriberCount: 1,
  activity: "working",
  lastActivityAt: Date.now(),
  attention: false,
  attentionAt: null,
  lastTitle: null,
  gateState: "idle",
  gates: [],
  gatePrompt: null,
  promoteState: "idle",
  promoteSummary: null,
  promoteSuggestedBaseRef: null,
  permissionState: "idle",
  planState: "idle",
  errorState: "idle",
  endedReason: null,
  liveBranch: null,
  // Rich statuses (issue: extend surfaced session statuses).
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
  stateRestored: true,
  staleHooks: false,
  restoredVersion: null,
  sessionStatus: "idle",
  sessionStatusSeverity: "dormant",
  sessionStatusDetail: null,
  hookEmits: [],
  pendingDevServerPort: null,
  outstandingBackgroundTasks: [],
  sessionStatusAttentionRequired: false,
};

export const NEW_SESSION: Session = {
  ...EXISTING_SESSION,
  id: 2,
  projectId: 1,
  command: "codex",
};

export const SESSION_NO_PROJECT: Session = {
  ...EXISTING_SESSION,
  id: 3,
  projectId: 999,
  command: "opencode",
};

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
    releaseRequestedAt: null,
    releaseError: null,
    rebaseStartedAt: null,
    lastReviewVerdict: null,
    assignee: null,
    failureReason: null,
    dispatchFailingSince: null,
    githubSyncError: null,
    workflowChange: null,
    baseSha: null,
    dependencyCount: null,
    blockedState: "clear",
    blockers: [],
    parentIssueNumber: null,
    parentIssueRepo: null,
    parentIssueTitle: null,
    subIssueTotal: null,
    subIssueCompleted: null,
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

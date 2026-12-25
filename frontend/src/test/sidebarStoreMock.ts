import { vi } from "vitest";
import { useSyncExternalStore } from "react";
import type * as ApiModule from "../api/index.js";
import type { Device, GitStatus, Host, Project, Session, Task } from "../api/index.js";

// The dashboard-store mock the Sidebar*.test.tsx suites share (#3799), so
// every suite tests against one definition instead of a copy each. Mirrors
// UnifiedBoard.test.tsx's own store-mock shape (a `storeState()` factory
// serving the call shapes the real zustand hook supports: no selector ->
// whole state, a selector -> selector(state), .getState() -> whole state,
// plus setState so a test can publish a host-health change) since Sidebar
// reads the store the same ways across its own body and the child components
// it mounts (ProjectHeader, SessionRow).
//
// This module is loaded from inside the suites' `vi.mock` factories, so it
// must not import the store or Sidebar (directly or through a fixture): the
// factory would re-enter itself. Keep its imports to vitest, react and types.
// The render helpers that do import Sidebar live in sidebarHarness.tsx.
//
// A suite changes the store by writing to `store` (`store.projects = [...]`);
// the selectors read it at call time.
export interface SidebarStoreState {
  projects: Project[];
  sessions: Session[];
  hosts: Host[];
  devices: Device[];
  hideEndedSessions: boolean;
  showTaskSessions: boolean;
  tasks: Task[];
  viewMode: string;
  gitStatuses: Record<number, GitStatus | null>;
  // The project list's three states — still loading, loaded-and-empty, and
  // failed (audit finding 14).
  projectsLoaded: boolean;
  projectsError: string | null;
  activeWorkspaceId: number | null;
  // #3537 — the workspaces' own project pins.
  workspaces: { id: number; pinnedProjectIds: number[] }[];
}

export const store = {} as SidebarStoreState;

let workspaceCounter = 0;

// Issue #1892 — selectors read `store` (so a test can still reassign
// `store.hosts` and rerender). setState patches `hosts` and bumps an epoch so
// a health update re-renders subscribers without a parent rerender. The
// snapshot is the epoch, a number: getSnapshot must stay referentially stable
// between updates, and several selectors here allocate.
let storeEpoch = 0;
const storeListeners = new Set<() => void>();

export const setWorkspacePinnedProjects = vi.fn(async (id: number, ids: number[]) => {
  store.workspaces = store.workspaces.map((w) =>
    w.id === id ? { ...w, pinnedProjectIds: ids } : w,
  );
  storeEpoch += 1;
  for (const listener of [...storeListeners]) listener();
});
export const setShowTaskSessions = vi.fn();
export const refreshProjects = vi.fn().mockResolvedValue(undefined);
export const refreshSessions = vi.fn().mockResolvedValue(undefined);
export const refreshHosts = vi.fn().mockResolvedValue(undefined);
export const refreshDevices = vi.fn().mockResolvedValue(undefined);
export const refreshTasks = vi.fn().mockResolvedValue(undefined);
export const refreshGitStatuses = vi.fn().mockResolvedValue(undefined);
export const refreshGitRefs = vi.fn().mockResolvedValue(undefined);
export const bumpGitRefreshTrigger = vi.fn();
export const pullProjectGit = vi.fn().mockResolvedValue({ pulled: true });
export const createProject = vi.fn().mockResolvedValue(undefined);
export const deleteProject = vi.fn().mockResolvedValue(undefined);
export const updateProject = vi.fn().mockResolvedValue(undefined);
export const deleteSession = vi.fn().mockResolvedValue(undefined);
export const renameSession = vi.fn().mockResolvedValue(undefined);
export const subscribeToGitHubProject = vi.fn();
export const unsubscribeFromGitHubProject = vi.fn();
export const setViewMode = vi.fn();
// The app-wide failure channel (store/slices/toasts.ts) — the sidebar
// reports a failed rename through it.
export const reportError = vi.fn();

export function storeState() {
  return {
    projects: store.projects,
    sessions: store.sessions,
    hosts: store.hosts,
    devices: store.devices,
    refreshDevices,
    tasks: store.tasks,
    hideEndedSessions: store.hideEndedSessions,
    showTaskSessions: store.showTaskSessions,
    setShowTaskSessions,
    settings: { sessions: { confirmBeforeKill: false }, projectRoots: [] },
    settingsLoaded: true,
    viewMode: store.viewMode,
    setViewMode,
    theme: "dark",
    events: {},
    gitStatuses: store.gitStatuses,
    sessionGitStatuses: {},
    gitDiffStats: {},
    gitBranchesByProject: {},
    prsByProject: {},
    renameSession,
    refreshProjects,
    refreshSessions,
    refreshHosts,
    refreshTasks,
    refreshGitStatuses,
    refreshGitRefs,
    pullProjectGit,
    bumpGitRefreshTrigger,
    createProject,
    deleteProject,
    updateProject,
    deleteSession,
    subscribeToGitHubProject,
    unsubscribeFromGitHubProject,
    mutedSessionIds: [],
    toggleSessionMute: vi.fn(),
    projectsLoaded: store.projectsLoaded,
    projectsError: store.projectsError,
    activeWorkspaceId: store.activeWorkspaceId,
    workspaces: store.workspaces,
    setWorkspacePinnedProjects,
    reportError,
  };
}

function subscribeStore(listener: () => void) {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

function getStoreEpoch() {
  return storeEpoch;
}

/** The `./store/index.js` module a suite's `vi.mock` factory returns. */
export function dashboardStoreModule() {
  const useDashboardStore = (selector?: (s: unknown) => unknown) => {
    useSyncExternalStore(subscribeStore, getStoreEpoch);
    const state = storeState();
    return selector ? selector(state) : state;
  };
  useDashboardStore.getState = storeState;
  useDashboardStore.setState = (
    partial:
      | Partial<ReturnType<typeof storeState>>
      | ((state: ReturnType<typeof storeState>) => Partial<ReturnType<typeof storeState>>),
  ) => {
    const patch = typeof partial === "function" ? partial(storeState()) : partial;
    if (patch.hosts !== undefined) store.hosts = patch.hosts;
    storeEpoch += 1;
    for (const listener of [...storeListeners]) listener();
  };
  return { useDashboardStore };
}

/** The `./api/index.js` module a suite's `vi.mock` factory returns.
 * DiscoverProjects (inline in Sidebar.tsx, not separately mockable) calls
 * api.discoverProjects on mount — overridden to resolve empty rather than
 * hitting a real fetch() jsdom can't serve. */
export function sidebarApiModule(actual: typeof ApiModule) {
  return {
    ...actual,
    api: {
      ...actual.api,
      discoverProjects: vi.fn().mockResolvedValue([]),
      attachHostCheckout: vi.fn(),
    },
  };
}

/** The per-test reset the suites' beforeEach runs. */
export function resetSidebarStore(defaultProject: Project) {
  storeListeners.clear();
  store.projects = [defaultProject];
  store.sessions = [];
  store.hosts = [];
  store.devices = [];
  store.tasks = [];
  store.hideEndedSessions = false;
  store.showTaskSessions = false;
  store.viewMode = "list";
  store.gitStatuses = {};
  store.projectsLoaded = true;
  store.projectsError = null;
  // A fresh workspace per test: the Other-projects open state is kept per
  // workspace for the page's lifetime.
  store.activeWorkspaceId = ++workspaceCounter;
  store.workspaces = [];
  setWorkspacePinnedProjects.mockClear();
  reportError.mockClear();
  renameSession.mockReset();
  renameSession.mockResolvedValue(undefined);
  setViewMode.mockClear();
  refreshGitStatuses.mockClear();
  refreshGitRefs.mockClear();
  pullProjectGit.mockClear();
  bumpGitRefreshTrigger.mockClear();
  pullProjectGit.mockResolvedValue({ pulled: true });
  localStorage.clear();
}

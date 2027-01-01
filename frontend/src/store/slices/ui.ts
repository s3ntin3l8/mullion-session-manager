import type { StateCreator } from "zustand";
import { api, DEFAULT_SETTINGS } from "../../api/index.js";
import type { AppSettings, SettingsPatch } from "../../api/index.js";
import {
  mergePartialPatch,
  withWholeMcpServers,
  withWholeProviderMap,
} from "../../settingsMerge.js";
import { deepMerge } from "../../../../src/shared/settings-defaults.js";
import { resolveTaskMaster } from "../../taskConfig.js";
import { withWholeModelTiers } from "../../../../src/shared/model-tiers.js";
import {
  STORAGE_KEYS,
  readBool,
  readJSON,
  readMutedSessionIds,
  readString,
  removeItem,
  writeBool,
  writeJSON,
  writeMutedSessionIds,
  writeNumber,
  writeString,
} from "../../lib/persistedState.js";
import { isDockPreviewPath } from "../../dock/dockHelpers.js";
import {
  DEFAULT_RIGHT_SIDEBAR_VIEW,
  FALLBACK_TASK_MASTER_ENV,
  HIGHLIGHT_DURATION_MS,
  SETTINGS_PATCH_DEBOUNCE_MS,
} from "../constants.js";
import {
  clampRightSidebarWidth,
  readStoredActiveWorkspaceId,
  readStoredDockControlWorktrees,
  readStoredRightSidebarWidth,
  readStoredSidebarWidth,
  readStoredViewMode,
  readThemeHint,
  resolveTheme,
  guardTasksView,
} from "../helpers.js";
import type { DashboardState, SidebarBack, UiSlice } from "../types.js";
import {
  EMPTY_FOLD_HALVES,
  moveToHalf,
  noteOpen,
  noteShownLeft,
  noteUsed,
  parseFoldHalves,
  forgetPanes,
  showRight,
  toggleRight,
} from "../../lib/foldHalves.js";
import type { FoldHalvesState } from "../../lib/foldHalves.js";
import { sessionIdFromOwnPaneId } from "../../lib/panelIds.js";
import { LIST_DEVICES_VIEW, parseDevicesView } from "../../lib/deviceScreen.js";
import {
  currentSidebarLocation,
  pruneSidebarHistory,
  pushSidebarHistory,
  sameSidebarTarget,
} from "../sidebarHistory.js";
import { createSettingsReader, shareUnchanged } from "../settingsSync.js";

// How many recently focused sessions the store remembers (recentSessionIds).
const RECENT_SESSION_LIMIT = 20;

// Right sidebar views that are not reopened on load, though left open (#3053):
// the ones right-sidebar/views-registry.ts restricts to the two halves (their
// `bands`), where an open view covers the right half. A new halves-only view
// belongs here too.
const NOT_RESTORED_OPEN_VIEWS: readonly string[] = ["browser", "dock"];

// State patch that clears the transient drill-ins when the right sidebar is
// about to start showing `view` from closed or from another view: the GitHub
// PR/issue for "github", and the selected task on every such change (#2973),
// so entering Tasks lands on the list and leaving it for another view does
// not keep a board card ringed for a detail nobody is looking at. Already
// showing that view: nothing to reset. Callers that open a specific task or
// PR set it after (or instead of) this patch.
function sidebarEntryReset(
  s: { rightSidebarOpen: boolean; rightSidebarView: string },
  view: string,
): {
  githubOpenPrByProject?: Record<number, number | null>;
  githubOpenIssueByProject?: Record<number, number | null>;
  selectedTaskId?: null;
} {
  if (s.rightSidebarOpen && s.rightSidebarView === view) return {};
  if (view === "github") {
    return { githubOpenPrByProject: {}, githubOpenIssueByProject: {}, selectedTaskId: null };
  }
  return { selectedTaskId: null };
}

function deriveTerminalPrefs(settings: AppSettings): UiSlice["terminalPrefs"] {
  return {
    fontSize: settings.terminal.fontSize,
    cursorStyle: settings.terminal.cursorStyle,
    scrollback: settings.terminal.scrollback,
  };
}

// Module-scoped handles on the CURRENT slice's pending-patch settling, so a
// test can settle the settings debounce without waiting it out — see
// __flushPendingSettingsPatchForTests and
// __discardPendingSettingsPatchForTests below.
//
// The pending patch itself is closure state (below), not store state, so the
// store's own resetStore() cannot reach it: a patch armed by one test can
// still be pending when the NEXT test in the same file installs its own
// fetch mock, and the debounce timer then fires into that mock — a PATCH
// from the previous test showing up in this one's assertions.
let pendingSettingsPatchFlusher: (() => void) | null = null;
let settingsPatchSettler: (() => Promise<void>) | null = null;
let pendingSettingsPatchDiscarder: (() => void) | null = null;

/**
 * Visible for tests: settle the pending settings PATCH now — cancel the
 * debounce timer and send it — instead of waiting out
 * SETTINGS_PATCH_DEBOUNCE_MS.
 *
 * Two things this fixes, both of which only show up under full-suite load:
 *
 * 1. A test that waits for the PATCH with `waitFor` is racing a 400ms
 *    debounce against the runner's own load. When the runner is slow the
 *    PATCH lands after the wait's timeout and the failure reads like a
 *    product bug rather than a slow machine.
 * 2. A patch left PENDING by one test can fire during a LATER test in the
 *    same file, because the debounce timer outlives the test that armed it.
 *
 * The global test setup DISCARDS the pending patch after every test (see
 * __discardPendingSettingsPatchForTests) — sending it there would make a
 * real request through whatever `fetch` is installed at that moment, which
 * after a test's own `vi.unstubAllGlobals()` is the REAL fetch, not the
 * mock. A test that wants to assert on the PATCH calls this itself, and
 * then the fetch has already been made (api.patchSettings reaches fetch()
 * synchronously), so the assertion needs no wait at all.
 */
let historyRequestSeq = 0;
let gitRequestSeq = 0;

/**
 * Send any pending settings PATCH now and resolve once it has been answered
 * (or failed — a failure is reported there). For a read that must see the
 * server's copy of an edit the user just made: updateSettings only ARMS the
 * debounced PATCH, so a GET issued straight after it is answered from the
 * pre-edit state.
 */
export function settleSettingsPatch(): Promise<void> {
  return settingsPatchSettler ? settingsPatchSettler() : Promise.resolve();
}

export function __flushPendingSettingsPatchForTests(): void {
  pendingSettingsPatchFlusher?.();
}

/**
 * Visible for tests: DROP the pending settings PATCH — cancel the debounce
 * timer and discard the patch WITHOUT sending it.
 *
 * This is what the global test teardown uses: a test that left a patch
 * pending should not make a real HTTP request on the way out. Cancelling
 * closes the leak exactly as sending does — the point of the teardown is
 * that nothing is left to fire later, not that the patch is delivered.
 */
export function __discardPendingSettingsPatchForTests(): void {
  pendingSettingsPatchDiscarder?.();
}

// LauncherRequest.seq — module-level so it keeps counting across a close.
let launcherSeq = 0;

export const createUiSlice: StateCreator<DashboardState, [], [], UiSlice> = (set, get) => {
  // The patch that pins the sidebar to a project (RightSidebar reads the request).
  const projectRequest = (s: DashboardState, projectId: number) => ({
    sidebarProjectId: projectId,
    rightSidebarProjectRequest: {
      projectId,
      nonce: (s.rightSidebarProjectRequest?.nonce ?? 0) + 1,
    },
  });

  // Opens a PR or an issue in one store update, so no subscriber sees the GitHub
  // view without its detail (the phone reads that to tell what the view opened at).
  const openGithubDetail = (
    to: Extract<SidebarBack, { kind: "pr" | "issue" }>,
    back: SidebarBack | null | undefined,
  ) => {
    writeString(STORAGE_KEYS.rightSidebarView, "github");
    writeBool(STORAGE_KEYS.rightSidebarOpen, true);
    set((s) => {
      const current = currentSidebarLocation(s);
      const reset = sidebarEntryReset(s, "github");
      // The panel renders an open PR before an open issue, so a leftover drill-in of the
      // other kind would hide this one: only one is ever open.
      return {
        ...reset,
        rightSidebarView: "github",
        rightSidebarOpen: true,
        githubOpenPrByProject: {
          ...(reset.githubOpenPrByProject ?? s.githubOpenPrByProject),
          [to.projectId]: to.kind === "pr" ? to.number : null,
        },
        githubOpenIssueByProject: {
          ...(reset.githubOpenIssueByProject ?? s.githubOpenIssueByProject),
          [to.projectId]: to.kind === "issue" ? to.number : null,
        },
        sidebarHistory: pushSidebarHistory(
          back === null ? s.sidebarHistory : pruneSidebarHistory(s.sidebarHistory, current),
          to,
          back === undefined ? current : back,
        ),
        ...projectRequest(s, to.projectId),
      };
    });
  };

  // Closure-scoped (not React/store state) — accumulates across rapid
  // updateSettings() calls between debounce windows, same pattern
  // startLiveRefresh's own timer/cleanup closures use (slices/sessions.ts).
  let pendingPatch: SettingsPatch | null = null;
  let patchTimer: ReturnType<typeof setTimeout> | null = null;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;

  let patchInFlight: Promise<void> = Promise.resolve();

  function flushPendingPatch() {
    if (!pendingPatch) return;
    const patch = pendingPatch;
    pendingPatch = null;
    patchTimer = null;
    // Not awaited: the local state already shows the edit. A failure is
    // reported, and the server's value read back over it (#4424). That read
    // keeps a newer edit still waiting for its debounce, and waits for one
    // already sent.
    patchInFlight = api
      .patchSettings(patch)
      .then(() => undefined)
      .catch((err) => {
        get().reportError(
          "Could not save settings.",
          err instanceof Error ? err.message : String(err),
        );
        void get().refetchSettings();
      });
  }

  // Settle the pending PATCH now. `send` decides whether it goes out or is
  // dropped: the global teardown DISCARDS it (a test that left a patch
  // pending must not make a real request), and a test that wants to assert
  // on the PATCH SENDS it. Registered module-scope so a test can reach it.
  function settlePendingSettingsPatch(send: boolean) {
    if (patchTimer) clearTimeout(patchTimer);
    patchTimer = null;
    if (!send) {
      pendingPatch = null;
      return;
    }
    flushPendingPatch();
  }
  pendingSettingsPatchFlusher = () => settlePendingSettingsPatch(true);
  pendingSettingsPatchDiscarder = () => settlePendingSettingsPatch(false);
  settingsPatchSettler = () => {
    settlePendingSettingsPatch(true);
    return patchInFlight;
  };

  function applySettings(next: AppSettings) {
    set({
      settings: next,
      theme: resolveTheme(next.theme),
      terminalPrefs: shareUnchanged(get().terminalPrefs, deriveTerminalPrefs(next)),
      hideEndedSessions: next.sessions.hideEndedSessions,
      showTaskSessions: next.sessions.showTaskSessions,
      // Task Master Settings UI follow-up — recomputed on every settings
      // change (hydrate AND every updateSettings patch), not just once on
      // env load, so toggling Settings -> Task Master's Enable switch takes
      // effect immediately rather than only after the next refreshTasks()
      // tick. Order-independent w.r.t. when taskMasterEnv itself loads: this
      // runs against whatever's cached so far (real value or the fallback),
      // and TasksSlice's own refreshTasks env-load path re-triggers this
      // same computation against the settings already in state at that
      // point. Cross-slice write — taskMasterEnabled belongs to TasksSlice,
      // not UiSlice, but `set`/`get` here are typed against the full
      // DashboardState (StateCreator<DashboardState, [], [], UiSlice>), so
      // this is a normal, type-checked write, not a workaround.
      taskMasterEnabled: resolveTaskMaster(
        next.taskMaster,
        get().taskMasterEnv ?? FALLBACK_TASK_MASTER_ENV,
      ).enabled,
    });
    writeString(STORAGE_KEYS.themeHint, resolveTheme(next.theme));
  }

  function withPatch(base: AppSettings, patch: SettingsPatch): AppSettings {
    // DEFAULT_SETTINGS passed explicitly (not the default `defaults = base`
    // param) — `base` has already drifted from the defaults once one patch is
    // on it, so deepMerge can't infer a field's nullability from it alone. See
    // the doc comments in src/shared/settings-defaults.ts for the null <-> value
    // transition bug this fixes.
    return withWholeModelTiers(
      withWholeMcpServers(
        withWholeProviderMap(deepMerge(base, patch, DEFAULT_SETTINGS), patch),
        patch,
      ),
      patch,
    );
  }

  // An edit still waiting for its debounce stays on top of the server's copy.
  const readSettings = createSettingsReader((fetched) => {
    const { settings, settingsLoaded } = get();
    const next = shareUnchanged(
      settings,
      pendingPatch ? withPatch(fetched, pendingPatch) : fetched,
    );
    if (next !== settings || !settingsLoaded) applySettings(next);
    if (!settingsLoaded) set({ settingsLoaded: true });
  });

  // #3010 — applies one change to the active workspace's halves and keeps
  // the device-local copy in step. A no-op change writes nothing.
  const updateFoldHalves = (change: (h: FoldHalvesState) => FoldHalvesState) => {
    const { activeWorkspaceId, foldHalves } = get();
    if (activeWorkspaceId === null) return;
    const before = foldHalves[activeWorkspaceId] ?? EMPTY_FOLD_HALVES;
    const after = change(before);
    if (after === before) return;
    const next = { ...foldHalves, [activeWorkspaceId]: after };
    writeJSON(STORAGE_KEYS.foldHalves, next);
    set({ foldHalves: next });
  };

  const storedRightSidebarView = readString(
    STORAGE_KEYS.rightSidebarView,
    DEFAULT_RIGHT_SIDEBAR_VIEW,
  );

  return {
    settings: DEFAULT_SETTINGS,
    settingsLoaded: false,
    settingsLoadFailed: false,
    settingsLoadNonce: 0,
    theme: readThemeHint(),
    terminalPrefs: deriveTerminalPrefs(DEFAULT_SETTINGS),
    hideEndedSessions: DEFAULT_SETTINGS.sessions.hideEndedSessions,
    showTaskSessions: DEFAULT_SETTINGS.sessions.showTaskSessions,
    // The docked left sidebar's persistent collapse from 1280px: open by
    // default. From 1100 to 1279px App.tsx keeps its own, collapsed-by-default
    // flag instead, and below 1100px there is no left sidebar (#3041).
    sidebarCollapsed: readBool(STORAGE_KEYS.sidebarCollapsed, false),
    sidebarWidth: readStoredSidebarWidth(),
    rightSidebarView: storedRightSidebarView,
    rightSidebarProjectRequest: null,
    railBrowser: { mode: "agent", preview: null, rev: 0 },
    // A device's screen is restored (#3748); anything else, a half-done
    // pairing included, lands on the list (parseDevicesView).
    devicesView: parseDevicesView(readJSON(STORAGE_KEYS.devicesView, null)),
    rightSidebarHistoryRequest: null,
    rightSidebarBranchRequest: null,
    rightSidebarPruneRequest: null,
    githubOpenPrByProject: {},
    // The panel is always docked (#3006), so it comes back the way it was left,
    // except a Browser or Dock view (#3053): those are views only on the two
    // halves, where an open one covers the right half, so a fresh start shows
    // the half and leaves the view a tap away on the rail.
    rightSidebarOpen:
      readBool(STORAGE_KEYS.rightSidebarOpen, false) &&
      !NOT_RESTORED_OPEN_VIEWS.includes(storedRightSidebarView),
    rightSidebarWidth: readStoredRightSidebarWidth(),
    viewMode: readStoredViewMode(),
    crossLinkReturn: null,
    bellReturn: null,
    bellReopenSeq: 0,
    newTaskFormOpen: false,
    taskStatsOpen: false,
    kanbanOrder: {},
    launcherRequest: null,
    openSessionRequest: null,
    openTaskRequest: null,
    boardStatuses: [],
    statusJumpRequest: null,
    foldHalves: parseFoldHalves(readJSON(STORAGE_KEYS.foldHalves, {})),
    focusedHalf: "left",
    foldHalvesActive: false,
    selectedTaskId: null,
    taskSelectionSeq: 0,
    sidebarHistory: [],
    followedProjectId: null,
    sidebarProjectId: null,
    tasksListUi: null,
    highlightedPanelId: null,
    newPanelIds: [],
    activePanelId: null,
    recentSessionIds: [],
    activeWorkspaceId: readStoredActiveWorkspaceId(),
    dockControlWorktrees: readStoredDockControlWorktrees(),
    dockConfigRefreshTrigger: 0,
    currentVersion: null,
    updateCheck: null,
    dismissedUpdateVersion: readString(STORAGE_KEYS.dismissedUpdateVersion, null),
    codexHookTrust: null,
    dismissedCodexHookTrustVersion: readString(STORAGE_KEYS.dismissedCodexHookTrustVersion, null),
    // #719 — per-session mute set, hydrated from localStorage so a reload
    // keeps the same mutes. A plain array (not a Set) to match
    // persistedState.ts's readMutedSessionIds/writeMutedSessionIds encoding.
    mutedSessionIds: readMutedSessionIds(),

    bumpDockConfigRefreshTrigger: () =>
      set((state) => ({ dockConfigRefreshTrigger: state.dockConfigRefreshTrigger + 1 })),

    triggerPanelHighlight: (id) => {
      set({ highlightedPanelId: id });
      if (highlightTimer) clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => {
        if (get().highlightedPanelId === id) {
          set({ highlightedPanelId: null });
        }
        highlightTimer = null;
      }, HIGHLIGHT_DURATION_MS);
    },

    markPanelNew: (id) =>
      set((state) =>
        state.newPanelIds.includes(id) ? state : { newPanelIds: [...state.newPanelIds, id] },
      ),

    clearPanelNew: (id) =>
      set((state) =>
        state.newPanelIds.includes(id)
          ? { newPanelIds: state.newPanelIds.filter((x) => x !== id) }
          : state,
      ),

    setActivePanelId: (id) =>
      set((s) => {
        // Only the panes that are the session itself (not its browser or a file).
        const sessionId = sessionIdFromOwnPaneId(id);
        if (sessionId == null) return { activePanelId: id };
        if (s.recentSessionIds[0] === sessionId) return { activePanelId: id };
        return {
          activePanelId: id,
          recentSessionIds: [sessionId, ...s.recentSessionIds.filter((x) => x !== sessionId)].slice(
            0,
            RECENT_SESSION_LIMIT,
          ),
        };
      }),

    setDockControlWorktree: (projectId, controlId, value) => {
      if (!value || isDockPreviewPath(value)) return;
      const projectKey = String(projectId);
      const current = get().dockControlWorktrees[projectKey]?.[controlId];
      if (current === value) return;
      const next: Record<string, Record<string, string>> = {
        ...get().dockControlWorktrees,
        [projectKey]: {
          ...get().dockControlWorktrees[projectKey],
          [controlId]: value,
        },
      };
      writeJSON(STORAGE_KEYS.dockControlWorktrees, next);
      set({ dockControlWorktrees: next });
    },

    setActiveWorkspaceId: (id) => {
      set({ activeWorkspaceId: id });
      if (id === null) {
        removeItem(STORAGE_KEYS.activeWorkspaceId);
      } else {
        writeNumber(STORAGE_KEYS.activeWorkspaceId, id);
      }
    },

    // Issue: selecting a workspace from Tasks (WorkspaceSwitcher.tsx, the
    // command palette) used to leave `viewMode` at "kanban" — the workspace
    // really did switch (setActiveWorkspaceId did its job), it just did so
    // invisibly behind the Tasks board's z-index 100 overlay (see App.tsx's
    // own `viewMode === "kanban"` render site), with no on-screen sign
    // anything happened. This is the user-initiated "go look at a
    // workspace" action; setActiveWorkspaceId alone stays the low-level
    // primitive.
    //
    // Deliberately NOT folded into setActiveWorkspaceId itself: two of that
    // setter's own call sites (App.tsx's first-run workspace bootstrap and
    // its stale-activeWorkspaceId recovery-on-load) are boot/repair paths,
    // not user navigation — overloading the low-level setter would silently
    // kick a user out of a persisted Tasks view on reload whenever a
    // workspace had been deleted out from under them. Keeping this as a
    // separate action is what leaves those two paths untouched.
    showWorkspace: (id) => {
      get().setActiveWorkspaceId(id);
      get().setViewMode("list");
    },

    hydrateSettings: readSettings,

    refetchSettings: () =>
      readSettings().catch((err) => {
        console.error("Failed to refetch settings", err);
      }),

    retrySettingsLoad: () =>
      set((s) => ({ settingsLoadFailed: false, settingsLoadNonce: s.settingsLoadNonce + 1 })),

    updateSettings: (patch) => {
      applySettings(withPatch(get().settings, patch));
      // Built on the defaults, so never sent: a list or map in it would replace
      // the stored one (#4424). The first load overwrites the local change.
      if (!get().settingsLoaded) return;

      pendingPatch = pendingPatch
        ? withWholeModelTiers(
            withWholeMcpServers(
              withWholeProviderMap(mergePartialPatch(pendingPatch, patch), patch),
              patch,
            ),
            patch,
          )
        : patch;
      if (patchTimer) clearTimeout(patchTimer);
      patchTimer = setTimeout(flushPendingPatch, SETTINGS_PATCH_DEBOUNCE_MS);
    },

    setTerminalPrefs: (patch) => {
      get().updateSettings({ terminal: patch });
    },

    setHideEndedSessions: (value) => {
      get().updateSettings({ sessions: { hideEndedSessions: value } });
    },

    setShowTaskSessions: (value) => {
      get().updateSettings({ sessions: { showTaskSessions: value } });
    },

    setSidebarCollapsed: (value) => {
      writeBool(STORAGE_KEYS.sidebarCollapsed, value);
      set({ sidebarCollapsed: value });
    },

    setSidebarWidth: (value) => {
      writeNumber(STORAGE_KEYS.sidebarWidth, value);
      set({ sidebarWidth: value });
    },

    toggleRightSidebarView: (requested) => {
      const view = guardTasksView(requested, get());
      const { rightSidebarOpen, rightSidebarView } = get();
      if (rightSidebarOpen && rightSidebarView === view) {
        get().closeRightSidebar();
        return;
      }
      writeString(STORAGE_KEYS.rightSidebarView, view);
      writeBool(STORAGE_KEYS.rightSidebarOpen, true);
      set({
        rightSidebarView: view,
        rightSidebarOpen: true,
        sidebarHistory: [],
        ...sidebarEntryReset(get(), view),
      });
    },

    settleRightSidebarView: () => {
      const s = get();
      if (s.selectedTaskId !== null) return;
      const view = guardTasksView(s.rightSidebarView, s);
      if (view === s.rightSidebarView) return;
      // In memory only: the stored Tasks view is the user's choice, and it
      // comes back on the next load once Task Master is on again (the same
      // posture as the GitHub origin pick, kept while the filter is hidden).
      set({ rightSidebarView: view, sidebarHistory: [], ...sidebarEntryReset(s, view) });
    },

    // Opens (never toggles closed) the drawer on `view` — for callers that
    // want a view shown, e.g. the palette's "Edit project files".
    openRightSidebarView: (requested, projectId) => {
      const view = guardTasksView(requested, get());
      writeString(STORAGE_KEYS.rightSidebarView, view);
      writeBool(STORAGE_KEYS.rightSidebarOpen, true);
      set((s) => ({
        rightSidebarView: view,
        rightSidebarOpen: true,
        sidebarHistory: [],
        ...sidebarEntryReset(s, view),
        ...((!s.rightSidebarOpen || s.rightSidebarView !== view) && { tasksListUi: null }),
        ...(projectId !== undefined && projectRequest(s, projectId)),
      }));
    },

    setDevicesView: (devicesView) => {
      // Only a device's screen is restored on reload (parseDevicesView), so
      // only a screen is stored; any other mode stores the list. Storage then
      // never holds a pairing the store has since cleared (closeRightSidebar).
      writeJSON(
        STORAGE_KEYS.devicesView,
        devicesView.mode === "screen" ? devicesView : LIST_DEVICES_VIEW,
      );
      set({ devicesView });
    },

    setRailBrowserMode: (mode) =>
      set((s) => (s.railBrowser.mode === mode ? {} : { railBrowser: { ...s.railBrowser, mode } })),

    setRailBrowserPreview: (preview) =>
      set((s) => ({ railBrowser: { ...s.railBrowser, preview } })),

    openRailBrowserPreview: (preview, projectId) => {
      set((s) => ({ railBrowser: { mode: "preview", preview, rev: s.railBrowser.rev + 1 } }));
      get().openRightSidebarView("browser", projectId);
    },

    openRailBrowserAgent: (projectId) => {
      get().setRailBrowserMode("agent");
      get().openRightSidebarView("browser", projectId);
    },

    // Intentionally shared by every GitHubPanel host of a project (right
    // sidebar and dock panel): the open drill-in is per project, so opening a
    // PR from a session row also moves an open dock panel to that PR.
    setGithubOpenPr: (projectId, number) =>
      set((s) => {
        const githubOpenPrByProject = { ...s.githubOpenPrByProject, [projectId]: number };
        // The panel's own list → detail click / Back (or another host's) moves the drill-in
        // without a history call: an entry for a detail no longer shown is stale.
        return {
          githubOpenPrByProject,
          sidebarHistory: pruneSidebarHistory(
            s.sidebarHistory,
            currentSidebarLocation({ ...s, githubOpenPrByProject }),
          ),
        };
      }),

    openRightSidebarHistory: (projectId, scope) => {
      // Module-level sequence, not "previous + 1": the request is cleared once
      // applied, and a restart at 1 would collide with the nonce a still-mounted
      // History view has already handled.
      historyRequestSeq += 1;
      set({ rightSidebarHistoryRequest: { projectId, scope, nonce: historyRequestSeq } });
      get().openRightSidebarView("history", projectId);
    },

    clearRightSidebarHistoryRequest: () => set({ rightSidebarHistoryRequest: null }),

    openRightSidebarBranch: (projectId, branch) => {
      gitRequestSeq += 1;
      set({ rightSidebarBranchRequest: { projectId, branch, nonce: gitRequestSeq } });
      get().openRightSidebarView("git", projectId);
    },

    clearRightSidebarBranchRequest: () => set({ rightSidebarBranchRequest: null }),

    openRightSidebarPrune: (projectId) => {
      gitRequestSeq += 1;
      set({ rightSidebarPruneRequest: { projectId, nonce: gitRequestSeq } });
      get().openRightSidebarView("git", projectId);
    },

    clearRightSidebarPruneRequest: () => set({ rightSidebarPruneRequest: null }),

    openRightSidebarPr: (projectId, number, back) =>
      openGithubDetail({ kind: "pr", projectId, number }, back),

    openRightSidebarIssue: (projectId, number, back) =>
      openGithubDetail({ kind: "issue", projectId, number }, back),

    toggleRightSidebar: () => {
      if (get().rightSidebarOpen) {
        get().closeRightSidebar();
        return;
      }
      writeBool(STORAGE_KEYS.rightSidebarOpen, true);
      set((s) => ({ rightSidebarOpen: true, ...sidebarEntryReset(s, s.rightSidebarView) }));
    },

    closeRightSidebar: () => {
      if (!get().rightSidebarOpen) return;
      writeBool(STORAGE_KEYS.rightSidebarOpen, false);
      // A GitHub drill-in is transient, so it is cleared on both edges: on
      // leaving (here) and on entering the GitHub view (`sidebarEntryReset`).
      // Leaving alone misses switching to another rail view before closing,
      // and a PR opened from a dock panel while the sidebar is shut; entering
      // alone would leave a stale drill-in sitting in the store. A reopen
      // (possibly after a workspace/project switch) lands on the list.
      const leavingGithub = get().rightSidebarView === "github";
      set({
        rightSidebarOpen: false,
        sidebarHistory: [],
        tasksListUi: null,
        // A task detail is transient too (#2973): without this, every way of
        // closing the drawer left the detail selected, so reopening Tasks
        // landed on it again and only the Back chevron led to the list.
        selectedTaskId: null,
        // The Devices view's add flows (pairing #3744, the emulator form #3749)
        // survive a rail switch or a tier crossing, but not a close: a reopen
        // lands on the list. A device's screen (#3748) is kept: closing the
        // sidebar unmounts it, which closes its stream, and reopening comes
        // back to that device.
        ...((get().devicesView.mode === "pair" || get().devicesView.mode === "emulator") && {
          devicesView: { mode: "list" } as const,
        }),
        ...(leavingGithub ? { githubOpenPrByProject: {}, githubOpenIssueByProject: {} } : {}),
      });
    },

    setRightSidebarWidth: (value) => {
      const clamped = clampRightSidebarWidth(value);
      writeNumber(STORAGE_KEYS.rightSidebarWidth, clamped);
      set({ rightSidebarWidth: clamped });
    },

    setViewMode: (value) => {
      writeString(STORAGE_KEYS.viewMode, value);
      // Only a real switch forgets a cross-link: opening the session it asked
      // for calls this again with "list" (usePanelOpener's leaveTaskView).
      // A real switch also closes the new-task form (#3288): the board
      // unmounts with Tasks mode, and a form left open would come back with
      // its title field focused, raising the phone's keyboard unasked.
      set((s) => ({
        viewMode: value,
        crossLinkReturn: s.viewMode === value ? s.crossLinkReturn : null,
        bellReturn: s.viewMode === value ? s.bellReturn : null,
        newTaskFormOpen: s.viewMode === value ? s.newTaskFormOpen : false,
        // Choosing a mode, the current one included, leads back to the board.
        taskStatsOpen: false,
      }));
    },

    toggleViewMode: () => {
      get().setViewMode(get().viewMode === "kanban" ? "list" : "kanban");
    },

    openSessionInWorkspace: (sessionId) => {
      const { viewMode, selectedTaskId } = get();
      get().setViewMode("list");
      // Only a real switch is a cross-link: from Workspace there is no Tasks
      // mode to return to.
      if (viewMode === "kanban") set({ crossLinkReturn: { taskId: selectedTaskId } });
      // #3010 — the cross-link lands on the left half (design frame 2c),
      // whichever half the session was on.
      get().moveToHalf(`session-${sessionId}`, "left", []);
      get().requestOpenSession(sessionId);
    },

    setBellReturn: (bellReturn) => set({ bellReturn }),

    requestBellReopen: () => set((s) => ({ bellReopenSeq: s.bellReopenSeq + 1 })),

    returnFromCrossLink: () => {
      const link = get().crossLinkReturn;
      if (!link) return;
      get().setViewMode("kanban");
      if (link.taskId !== null) get().openRightSidebarTask(link.taskId, null);
    },

    moveToHalf: (panelId, half, openIds) =>
      updateFoldHalves((h) => moveToHalf(h, panelId, half, openIds)),
    toggleRightPane: (panelId) => updateFoldHalves((h) => toggleRight(h, panelId)),
    showRightPane: (panelId) => updateFoldHalves((h) => showRight(h, panelId)),
    noteLeftPane: (panelId, used = true) =>
      updateFoldHalves((h) => noteShownLeft(h, panelId, used)),
    noteHalfUsed: (used) => updateFoldHalves((h) => noteUsed(h, used)),
    forgetFoldPanes: (closedIds) => updateFoldHalves((h) => forgetPanes(h, closedIds)),
    noteFoldOpen: (openIds) => updateFoldHalves((h) => noteOpen(h, openIds)),
    forgetFoldHalvesWorkspace: (workspaceId) => {
      const { foldHalves } = get();
      if (!(workspaceId in foldHalves)) return;
      const next = { ...foldHalves };
      delete next[workspaceId];
      writeJSON(STORAGE_KEYS.foldHalves, next);
      set({ foldHalves: next });
    },
    setFocusedHalf: (half) => {
      if (get().focusedHalf !== half) set({ focusedHalf: half });
    },
    setFoldHalvesActive: (active) => {
      if (get().foldHalvesActive !== active) set({ foldHalvesActive: active });
    },
    setNewTaskFormOpen: (open) => {
      if (get().newTaskFormOpen !== open) set({ newTaskFormOpen: open });
      // The form is on the board, which the stats page covers.
      if (open) get().setTaskStatsOpen(false);
    },

    setTaskStatsOpen: (open) => {
      if (get().taskStatsOpen !== open) set({ taskStatsOpen: open });
    },

    setKanbanColumnOrder: (columnId, order) => {
      set((state) => ({ kanbanOrder: { ...state.kanbanOrder, [columnId]: order } }));
    },

    requestSplit: (referencePanelId, direction, projectId) => {
      get().openLauncher({
        ...(projectId !== undefined ? { projectId } : {}),
        split: { referencePanelId, direction },
      });
    },

    openLauncher: (target) => {
      launcherSeq += 1;
      set({ launcherRequest: { target: target ?? null, seq: launcherSeq } });
    },

    closeLauncher: (seq) => {
      if (seq !== undefined && get().launcherRequest?.seq !== seq) return;
      set({ launcherRequest: null });
    },

    requestOpenSession: (sessionId) => {
      set((state) => ({
        openSessionRequest: { sessionId, nonce: (state.openSessionRequest?.nonce ?? 0) + 1 },
      }));
    },

    clearOpenSessionRequest: (nonce) => {
      set((state) =>
        state.openSessionRequest?.nonce === nonce ? { openSessionRequest: null } : state,
      );
    },

    selectTask: (taskId) => {
      set((s) => {
        // A row of the Tasks list opens its task here: remember the list (#4381).
        const current = currentSidebarLocation(s);
        return {
          selectedTaskId: taskId,
          taskSelectionSeq: s.taskSelectionSeq + 1,
          sidebarHistory:
            taskId !== null && current?.kind === "tasks"
              ? pushSidebarHistory([], { kind: "task", taskId }, current)
              : [],
        };
      });
    },

    openRightSidebarTasksList: (projectId) => {
      // Task Master was turned off meanwhile: the guard picks another view.
      if (guardTasksView("tasks", get()) !== "tasks") {
        get().openRightSidebarView("tasks", projectId);
        return;
      }
      writeString(STORAGE_KEYS.rightSidebarView, "tasks");
      writeBool(STORAGE_KEYS.rightSidebarOpen, true);
      set((s) => ({
        rightSidebarView: "tasks",
        rightSidebarOpen: true,
        selectedTaskId: null,
        taskSelectionSeq: s.taskSelectionSeq + 1,
        sidebarHistory: [],
        // Pinned only when the sidebar is elsewhere, so a following picker stays following.
        ...(s.sidebarProjectId !== projectId && projectRequest(s, projectId)),
      }));
    },

    setTasksListUi: (tasksListUi) => set({ tasksListUi }),

    setSidebarProjectId: (sidebarProjectId) => set({ sidebarProjectId }),

    takeSidebarBack: (to) => {
      const history = get().sidebarHistory;
      const entry = history[history.length - 1];
      if (!entry || !sameSidebarTarget(entry.to, to)) return null;
      set({ sidebarHistory: history.slice(0, -1) });
      return entry.back;
    },

    openRightSidebarTask: (taskId, back, options) => {
      if (options?.persist !== false) {
        writeString(STORAGE_KEYS.rightSidebarView, "tasks");
        writeBool(STORAGE_KEYS.rightSidebarOpen, true);
      }
      set((s) => ({
        selectedTaskId: taskId,
        taskSelectionSeq: s.taskSelectionSeq + 1,
        sidebarHistory: pushSidebarHistory(
          back === null
            ? s.sidebarHistory
            : pruneSidebarHistory(s.sidebarHistory, currentSidebarLocation(s)),
          { kind: "task", taskId },
          back === undefined ? currentSidebarLocation(s) : back,
        ),
        rightSidebarView: "tasks",
        rightSidebarOpen: true,
      }));
    },

    setFollowedProjectId: (projectId) => {
      set({ followedProjectId: projectId });
    },

    requestOpenTask: (taskId) => {
      set((state) => ({
        openTaskRequest: { taskId, nonce: (state.openTaskRequest?.nonce ?? 0) + 1 },
      }));
    },

    setBoardStatuses: (entries) => set({ boardStatuses: entries }),

    requestStatusJump: (status) => {
      set((state) => ({
        statusJumpRequest: { status, nonce: (state.statusJumpRequest?.nonce ?? 0) + 1 },
      }));
    },

    clearOpenTaskRequest: (nonce) => {
      set((state) => (state.openTaskRequest?.nonce === nonce ? { openTaskRequest: null } : state));
    },

    startThemeWatch: () => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
        return () => {};
      }
      const media = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => {
        if (get().settings.theme !== "system") return;
        const resolved = resolveTheme("system");
        set({ theme: resolved });
        writeString(STORAGE_KEYS.themeHint, resolved);
      };
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },

    checkForUpdates: async () => {
      try {
        const result = await api.checkForUpdate();
        set({
          currentVersion: result.currentVersion,
          updateCheck: result,
        });
      } catch {
        // Fail silently — network/rate-limit errors shouldn't surface.
      }
    },

    dismissUpdate: () => {
      const version = get().updateCheck?.latestVersion;
      if (version) {
        writeString(STORAGE_KEYS.dismissedUpdateVersion, version);
      }
      set({ dismissedUpdateVersion: version ?? null });
    },

    checkCodexHookTrust: async () => {
      try {
        const agents = await api.listAgents();
        const codex = agents.find((a) => a.id === "agent:codex");
        set({ codexHookTrust: codex?.hookTrust ?? null });
      } catch {
        // Fail silently — same posture as checkForUpdates above; a missed
        // check just means the banner stays at its last-known state.
      }
    },

    // Dismiss-until-next-version, same convention as dismissUpdate above —
    // keyed on currentVersion rather than a hookTrust-specific token since
    // (post issue #259's stable-path fix) a pending grant is expected to
    // correlate with a version bump, not recur within one.
    dismissCodexHookTrust: () => {
      const version = get().currentVersion;
      if (version) {
        writeString(STORAGE_KEYS.dismissedCodexHookTrustVersion, version);
      }
      set({ dismissedCodexHookTrustVersion: version ?? null });
    },

    // #719 — toggle a session's mute. Read-modify-write against the current
    // array (not in place — zustand needs a new reference to re-render
    // subscribers), persist the new list, then commit to state. A session id
    // that appears twice can't happen (the toggle removes on re-click rather
    // than appending a duplicate), so `includes` stays a correct membership
    // test for callers.
    toggleSessionMute: (sessionId) => {
      const current = get().mutedSessionIds;
      const next = current.includes(sessionId)
        ? current.filter((id) => id !== sessionId)
        : [...current, sessionId];
      writeMutedSessionIds(next);
      set({ mutedSessionIds: next });
    },
  };
};

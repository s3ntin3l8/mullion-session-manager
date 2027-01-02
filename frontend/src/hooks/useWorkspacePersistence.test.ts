// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useWorkspacePersistence } from "./useWorkspacePersistence.js";
import { useFreshWorkspace } from "./useFreshWorkspace.js";
import type { DockviewApi } from "dockview-react";
import type { Workspace } from "../api/index.js";

// Mirrors Sidebar.test.tsx's own store-mock shape (a `storeState()` factory
// serving both call forms this hook uses: `useDashboardStore.getState()`
// directly, no selector).
const saveWorkspaceLayout = vi.fn().mockResolvedValue(undefined);
const adoptLayoutRevision = vi.fn();
let layoutReload: { id: number } | null = null;
const fetchWorkspaceForRestore = vi.fn();
const fetchNewerLayout = vi.fn();
let reloadLayout = vi.fn();
let layoutConflicts: Record<number, unknown> = {};
const openRightSidebarView = vi.fn();
const openRightSidebarTask = vi.fn();
let sessions: Array<{
  id: number;
  status: string;
  nameLocked?: boolean;
  name?: string | null;
  lastTitle?: string | null;
  command?: string;
  projectId?: number;
  restoredAsSessionId?: number;
}> = [];
// Workspace-autosave rate-limit-storm fix — the restore effect now reseeds
// each terminal panel's title via reseedSessionPanelTitles (panelUtils.ts),
// which reads `projects` off the store the same way TerminalPanelWrapper's
// own onTitleChange already did. Real usage.
let projects: Array<{ id: number; name: string | null }> = [];
// Device panels are pruned against this list after a restore (see the
// `devicesLoaded` gate in useWorkspacePersistence.ts) — an EMPTY list with
// `devicesLoaded: true` means "the server says this device is gone".
let devices: Array<{
  id: number;
  status: string;
  name?: string | null;
  avdName?: string | null;
}> = [];
let devicesLoaded = false;
// Issue #1426 — isPhoneTierNow() reads this straight off the store, live, at
// save/restore time, independent of the `layoutTier` prop every test below
// already passes. Defaults to an explicit "desktop" override (not "auto")
// so these tests don't also depend on jsdom's own window.matchMedia default
// (testSetup.ts stubs `matches: false` for every query) staying that way.
let layoutMode: "auto" | "phone" | "tablet" | "desktop" = "desktop";

const noTasks: never[] = [];

function storeState() {
  return {
    sessions,
    tasks: noTasks,
    projects,
    devices,
    devicesLoaded,
    saveWorkspaceLayout,
    adoptLayoutRevision,
    fetchWorkspaceForRestore,
    fetchNewerLayout,
    reloadLayout,
    layoutReload,
    layoutConflicts,
    openRightSidebarView,
    openRightSidebarTask,
    settings: { layoutMode },
  };
}

vi.mock("../store/index.js", () => {
  const useDashboardStore = (selector?: (s: unknown) => unknown) => {
    const state = storeState();
    return selector ? selector(state) : state;
  };
  useDashboardStore.getState = storeState;
  return { useDashboardStore };
});

const AUTOSAVE_DEBOUNCE_MS = 800;

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 1,
    name: "Default",
    layout: { some: "layout" },
    groupId: null,
    position: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    pinnedProjectIds: [],
    ...overrides,
  };
}

// A minimal fake DockviewApi covering exactly the surface the restore/
// autosave effects touch: clear/fromJSON/toJSON/getPanel/panels for the
// restore path, groups/hasMaximizedGroup/exitMaximizedGroup/maximizeGroup/
// activePanel for applyLayoutPresentation (panelUtils.ts, exercised with
// layoutTier: "desktop" below so it's a same-state no-op), and onDidLayoutChange
// for the autosave path — `fireLayoutChange` lets a test simulate dockview
// firing that event, the same way fromJSON()'s own panel-mount events or a
// real user edit would.
function makeMockApi() {
  const layoutChangeListeners: Array<(event: { reasons: Set<string> }) => void> = [];
  const panels = new Map<
    string,
    {
      id: string;
      params?: Record<string, unknown>;
      api: { close: ReturnType<typeof vi.fn>; setTitle: ReturnType<typeof vi.fn> };
    }
  >();
  const saved: Record<string, object> = {};
  let edits = 0;
  const api = {
    clear: vi.fn(),
    fromJSON: vi.fn(),
    // Only the legacy project-panel migration adds panels during a restore.
    addPanel: vi.fn(),
    toJSON: vi.fn(() => ({ panels: { ...saved } })),
    getPanel: vi.fn((id: string) => panels.get(id) ?? null),
    get panels() {
      return Array.from(panels.values());
    },
    groups: [],
    hasMaximizedGroup: vi.fn(() => false),
    exitMaximizedGroup: vi.fn(),
    maximizeGroup: vi.fn(),
    activePanel: undefined,
    onDidLayoutChange: vi.fn((cb: (event: { reasons: Set<string> }) => void) => {
      layoutChangeListeners.push(cb);
      return { dispose: vi.fn() };
    }),
  };
  return {
    api: api as unknown as DockviewApi,
    fireLayoutChange: (reason = "structure") =>
      layoutChangeListeners.forEach((cb) => cb({ reasons: new Set([reason]) })),
    // A real edit: the arrangement differs, then dockview says so.
    edit: () => {
      saved[`edit-${++edits}`] = {};
      layoutChangeListeners.forEach((cb) => cb({ reasons: new Set(["structure"]) }));
    },
    // Seeds a panel as if fromJSON() had just restored it — the restore
    // effect's stale-panel sweep reads `dockviewApi.panels` synchronously
    // right after its (mocked, no-op) fromJSON() call, so tests populate
    // this map directly to stand in for what a real restore would produce.
    addPanel: (id: string, params?: Record<string, unknown>) => {
      const panel = { id, params, api: { close: vi.fn(), setTitle: vi.fn() } };
      panels.set(id, panel);
      return panel;
    },
  };
}

// A real `useState` setter invokes a functional updater with the previous
// state to compute the next value — this feeds the updater a fixed previous
// value the same way, so the hook's own `(v) => v + 1` updater body actually
// executes under test (a bare `vi.fn()` would just record the updater
// function as an argument without ever calling it).
function makeSetPanelsVersion() {
  return vi.fn((updater: number | ((prev: number) => number)) => {
    if (typeof updater === "function") updater(0);
  });
}

// The hook as most tests mount it: workspace 1 (a default `makeWorkspace()`)
// active, on desktop, with a fresh setPanelsVersion. `workspaces` is a new
// array on every render, exactly as the inline calls it replaced built it.
function renderPersistence(
  dockviewApi: DockviewApi | null,
  over: Partial<Parameters<typeof useWorkspacePersistence>[0]> = {},
) {
  return renderHook(() =>
    useWorkspacePersistence({
      dockviewApi,
      activeWorkspaceId: 1,
      workspaces: [makeWorkspace()],
      layoutTier: "desktop",
      setPanelsVersion: makeSetPanelsVersion(),
      ...over,
      ...(over.workspaces && { workspaces: [...over.workspaces] }),
    }),
  );
}

beforeEach(() => {
  sessions = [];
  projects = [];
  devices = [];
  devicesLoaded = false;
  layoutMode = "desktop";
  saveWorkspaceLayout.mockClear();
  layoutReload = null;
  layoutConflicts = {};
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useWorkspacePersistence", () => {
  it("restores the active workspace's saved layout on mount, then clears restoringRef on the next tick", () => {
    vi.useFakeTimers();
    const { api } = makeMockApi();
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    const { result } = renderPersistence(api, { workspaces: [workspace], setPanelsVersion });

    expect(api.clear).toHaveBeenCalledTimes(1);
    expect(api.fromJSON).toHaveBeenCalledWith(workspace.layout);
    // Still true synchronously after the effect body runs — only the
    // deferred setTimeout(0) flips it, so a same-tick onDidLayoutChange echo
    // from fromJSON() itself isn't mistaken for a real edit (see next test).
    expect(result.current.restoringRef.current).toBe(true);

    vi.advanceTimersByTime(0);
    expect(result.current.restoringRef.current).toBe(false);
    expect(result.current.restoredWorkspaceIdRef.current).toBe(1);
  });

  // The dock-lag bug this guards against: dockview's real onDidLayoutChange
  // is an AsapEvent whose subscriber gates on a fire-count captured AT
  // SUBSCRIBE TIME (dockview-core's own source). A workspace switch disposes
  // and re-subscribes that listener in the SAME commit as this restore
  // effect's own clear()/fromJSON() calls, so every fire those calls produce
  // happens before the new subscriber's fire-count baseline is even read —
  // the deferred microtask delivery is silently dropped for every one of
  // them. This mock's own `onDidLayoutChange`/`fireLayoutChange` is a plain
  // synchronous callback list, which can't reproduce that gating at all —
  // so this test never calls `fireLayoutChange`, on purpose, to prove the
  // restore doesn't depend on it.
  it("loads a saved layout without its empty hidden group (#2120)", () => {
    const { api } = makeMockApi();
    const normal = { type: "leaf", data: { id: "1", views: ["session-1"] } };
    const residue = { type: "leaf", data: { id: "7", views: [] }, size: 306, visible: false };
    const layout = { grid: { root: { type: "branch", data: [normal, residue] } }, panels: {} };

    renderPersistence(api, { workspaces: [makeWorkspace({ layout })] });

    expect(api.fromJSON).toHaveBeenCalledWith({
      grid: { root: { type: "branch", data: [normal] } },
      panels: {},
    });
  });

  it("bumps panelsVersion from the restore itself, without onDidLayoutChange ever firing", () => {
    vi.useFakeTimers();
    const { api } = makeMockApi();
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { workspaces: [workspace], setPanelsVersion });

    expect(api.fromJSON).toHaveBeenCalledWith(workspace.layout);
    expect(setPanelsVersion).toHaveBeenCalledTimes(1);
  });

  it("tells onLayoutRestored once the saved layout is applied (#3748)", () => {
    vi.useFakeTimers();
    const { api } = makeMockApi();
    const onLayoutRestored = vi.fn();
    renderPersistence(api, { onLayoutRestored });
    expect(onLayoutRestored).toHaveBeenCalledTimes(1);
  });

  it("does not re-restore when `workspaces` changes for an unrelated reason (e.g. renaming a different workspace)", () => {
    vi.useFakeTimers();
    const { api } = makeMockApi();
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    const { rerender } = renderHook(
      ({ workspaces }: { workspaces: Workspace[] }) =>
        useWorkspacePersistence({
          dockviewApi: api,
          activeWorkspaceId: 1,
          workspaces,
          layoutTier: "desktop",
          setPanelsVersion,
        }),
      { initialProps: { workspaces: [workspace] } },
    );
    vi.advanceTimersByTime(0);
    expect(api.clear).toHaveBeenCalledTimes(1);

    rerender({ workspaces: [workspace, makeWorkspace({ id: 2, name: "Other" })] });
    // restoredWorkspaceIdRef already matches activeWorkspaceId, so this must
    // be a no-op rather than a second clear()+fromJSON() that would blow
    // away any in-progress edit.
    expect(api.clear).toHaveBeenCalledTimes(1);
    expect(api.fromJSON).toHaveBeenCalledTimes(1);
    // Same no-op guard applies to the restore's own setPanelsVersion call
    // (added alongside it) — an unrelated `workspaces` change must not
    // spuriously bump panelsVersion a second time.
    expect(setPanelsVersion).toHaveBeenCalledTimes(1);
  });

  it("suppresses the restore's own onDidLayoutChange echo, then autosaves a real change once restore has settled", () => {
    vi.useFakeTimers();
    const { api, fireLayoutChange, edit } = makeMockApi();
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { workspaces: [workspace], setPanelsVersion });

    // The restore effect itself already bumped setPanelsVersion once, on
    // mount, synchronously — see the dedicated test below for why that call
    // has to exist independently of onDidLayoutChange ever firing at all.
    expect(setPanelsVersion).toHaveBeenCalledTimes(1);

    // Simulate fromJSON()'s own layout-change echo firing before the
    // restore effect's setTimeout(0) has flipped restoringRef false.
    fireLayoutChange();
    expect(setPanelsVersion).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();

    // Let the restore settle.
    vi.advanceTimersByTime(0);

    // A real, post-restore layout change now schedules a debounced save.
    edit();
    expect(setPanelsVersion).toHaveBeenCalledTimes(3);
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    expect(saveWorkspaceLayout).toHaveBeenCalledTimes(1);
    expect(saveWorkspaceLayout).toHaveBeenCalledWith(1, expect.anything());
  });

  it("flushes the OUTGOING workspace's pending autosave under ITS OWN id on a switch, not the incoming workspace's id", () => {
    vi.useFakeTimers();
    const { api, edit } = makeMockApi();
    const ws1 = makeWorkspace({ id: 1, layout: { ws: 1 } });
    const ws2 = makeWorkspace({ id: 2, layout: { ws: 2 } });
    const setPanelsVersion = makeSetPanelsVersion();

    const { rerender } = renderHook(
      ({ activeWorkspaceId, workspaces }: { activeWorkspaceId: number; workspaces: Workspace[] }) =>
        useWorkspacePersistence({
          dockviewApi: api,
          activeWorkspaceId,
          workspaces,
          layoutTier: "desktop",
          setPanelsVersion,
        }),
      { initialProps: { activeWorkspaceId: 1, workspaces: [ws1] } },
    );
    vi.advanceTimersByTime(0); // let ws1's restore settle

    // A real edit on ws1 arms a debounced save tagged with workspace 1's id
    // (PendingSave.workspaceId is captured at *schedule* time — see that
    // interface's own comment in the hook).
    edit();
    vi.advanceTimersByTime(100); // still well inside the 800ms debounce

    // Switch to ws2 before the debounce fires.
    rerender({ activeWorkspaceId: 2, workspaces: [ws1, ws2] });

    // The switch must flush ws1's pending save SYNCHRONOUSLY, tagged with
    // workspace 1's id — not workspace 2's, even though activeWorkspaceId
    // is already 2 by the time flushPendingSave runs. Getting this wrong
    // (e.g. reading activeWorkspaceId live instead of the captured id)
    // would silently write A's layout into B's row.
    expect(saveWorkspaceLayout).toHaveBeenCalledTimes(1);
    expect(saveWorkspaceLayout).toHaveBeenCalledWith(1, expect.anything());

    saveWorkspaceLayout.mockClear();
    layoutReload = null;
    // The original 800ms debounce timer was cleared by the flush — letting
    // it "fire" on its original schedule must not produce a stale/duplicate
    // save for the workspace we've already navigated away from.
    vi.advanceTimersByTime(800);
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();

    // ws2's own restore proceeded with its own layout.
    expect(api.fromJSON).toHaveBeenLastCalledWith(ws2.layout);
  });

  it("does not restore when activeWorkspaceId isn't found in `workspaces` yet", () => {
    vi.useFakeTimers();
    const { api } = makeMockApi();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, {
      activeWorkspaceId: 99,
      workspaces: [makeWorkspace({ id: 1 })],
      setPanelsVersion,
    });

    // `workspaces` hasn't loaded the active id yet (e.g. dockviewApi became
    // ready before the initial refreshWorkspaces() fetch resolved) — must
    // wait rather than clear()ing the grid against nothing.
    expect(api.clear).not.toHaveBeenCalled();
    expect(api.fromJSON).not.toHaveBeenCalled();
  });

  it("clears an already-pending debounce timer before arming a new one on a rapid second layout change", () => {
    vi.useFakeTimers();
    const { api, edit } = makeMockApi();
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { workspaces: [workspace], setPanelsVersion });
    vi.advanceTimersByTime(0); // let the restore settle

    edit();
    vi.advanceTimersByTime(400); // halfway through the first debounce window
    edit(); // a second real edit before the first save fires

    vi.advanceTimersByTime(400); // 800ms since the FIRST edit, only 400ms since the second
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();

    vi.advanceTimersByTime(400); // now 800ms since the second edit
    expect(saveWorkspaceLayout).toHaveBeenCalledTimes(1);
  });

  it("closes stale panels for killed/exited sessions after restore, then persists the cleaned layout", () => {
    vi.useFakeTimers();
    const { api, addPanel } = makeMockApi();
    sessions = [
      { id: 1, status: "killed" },
      { id: 2, status: "active" },
      { id: 3, status: "exited" },
      // Restored after a reboot, while another workspace was on screen.
      { id: 5, status: "killed", restoredAsSessionId: 2 },
      { id: 6, status: "killed", restoredAsSessionId: 7 },
      { id: 7, status: "active" },
    ];
    const replace = vi.fn();
    (api as unknown as { addPanel: unknown }).addPanel = replace;
    const restoredPanel = addPanel("session-6", { sessionId: 6 });
    const alreadyOpenPanel = addPanel("session-5", { sessionId: 5 });
    // `session-*` panels only close on `killed` — `active` must survive.
    const killedSessionPanel = addPanel("session-1", { sessionId: 1 });
    const activeSessionPanel = addPanel("session-2", { sessionId: 2 });
    // `timeline-*`/`browserPane-*` panels also close on `exited`, or when
    // the referenced session is gone entirely.
    const exitedTimelinePanel = addPanel("timeline-3", { sessionId: 3 });
    // No `params.sessionId` — falls back to parsing the id itself; session 4
    // isn't in `sessions` at all, so this must close as an orphan.
    const orphanBrowserPanePanel = addPanel("browserPane-4");
    // #3371 — a Browser pane with a project is kept: it switches itself to
    // Preview when its session ends.
    const exitedBrowserWithProject = addPanel("browserPane-3", { sessionId: 3, projectId: 7 });
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { workspaces: [workspace], setPanelsVersion });

    expect(killedSessionPanel.api.close).toHaveBeenCalledTimes(1);
    // The replacement takes the pane, once: session 2 already has one.
    expect(restoredPanel.api.close).toHaveBeenCalledTimes(1);
    expect(alreadyOpenPanel.api.close).toHaveBeenCalledTimes(1);
    expect(replace.mock.calls.map(([panel]) => panel.id)).toEqual(["session-7"]);
    expect(exitedTimelinePanel.api.close).toHaveBeenCalledTimes(1);
    expect(orphanBrowserPanePanel.api.close).toHaveBeenCalledTimes(1);
    expect(exitedBrowserWithProject.api.close).not.toHaveBeenCalled();
    expect(activeSessionPanel.api.close).not.toHaveBeenCalled();

    // The closes above happened while restoringRef.current was still true,
    // so they weren't autosaved via the normal onDidLayoutChange path — the
    // restore effect must explicitly persist the cleaned-up layout itself
    // once restoringRef settles, rather than silently letting the stale
    // panels reappear on the next reload.
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0); // restoringRef flips false; schedules the save
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    expect(saveWorkspaceLayout).toHaveBeenCalledTimes(1);
    expect(saveWorkspaceLayout).toHaveBeenCalledWith(1, { panels: {} });
  });

  // #3406 — the Project panel and the five setup panels it replaced are
  // retired: swept silently (no dialog, no sidebar view), then persisted.
  it.each(["project-hub", "skills"])(
    "sweeps a restored retired %s panel without opening anything, then persists the cleaned layout",
    (kind) => {
      vi.useFakeTimers();
      openRightSidebarView.mockClear();
      const { api, addPanel } = makeMockApi();
      projects = [{ id: 3, name: "demo" }];
      const retired = addPanel(`${kind}-3`, { projectId: 3 });
      (retired.api as unknown as { component: string }).component = kind;
      const workspace = makeWorkspace();

      renderPersistence(api, { workspaces: [workspace] });

      expect(retired.api.close).toHaveBeenCalledTimes(1);
      expect(api.addPanel).not.toHaveBeenCalledWith(
        expect.objectContaining({ component: "project-hub" }),
      );
      expect(openRightSidebarView).not.toHaveBeenCalled();
      // Done while restoringRef was true, so — like the stale-panel sweep — the
      // restore effect must persist the cleaned layout itself.
      expect(saveWorkspaceLayout).not.toHaveBeenCalled();
      vi.advanceTimersByTime(0);
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
      expect(saveWorkspaceLayout).toHaveBeenCalledTimes(1);
    },
  );

  it("sweeps a restored retired github grid panel and opens the GitHub sidebar view for it", () => {
    vi.useFakeTimers();
    openRightSidebarView.mockClear();
    const { api, addPanel } = makeMockApi();
    const gh = addPanel("github-5", { projectId: 5 });
    (gh.api as unknown as { component: string }).component = "github";

    renderPersistence(api);

    expect(gh.api.close).toHaveBeenCalledTimes(1);
    expect(openRightSidebarView).toHaveBeenCalledWith("github", 5);
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    expect(saveWorkspaceLayout).toHaveBeenCalledTimes(1);
  });

  it("sweeps a restored retired git panel and opens Source Control for it, once", () => {
    vi.useFakeTimers();
    openRightSidebarView.mockClear();
    const { api, addPanel } = makeMockApi();
    const first = addPanel("git-3", { projectId: 3 });
    const second = addPanel("git-4", { projectId: 4 });
    (first.api as unknown as { component: string }).component = "git";
    (second.api as unknown as { component: string }).component = "git";

    renderPersistence(api);

    expect(first.api.close).toHaveBeenCalledTimes(1);
    expect(second.api.close).toHaveBeenCalledTimes(1);
    expect(openRightSidebarView).toHaveBeenCalledTimes(1);
    expect(openRightSidebarView).toHaveBeenCalledWith("git", 3);
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    expect(saveWorkspaceLayout).toHaveBeenCalledTimes(1);
  });

  it("does not open Source Control for a swept git panel that names no project", () => {
    vi.useFakeTimers();
    openRightSidebarView.mockClear();
    const { api, addPanel } = makeMockApi();
    const stale = addPanel("git-x");
    (stale.api as unknown as { component: string }).component = "git";

    renderPersistence(api);

    expect(stale.api.close).toHaveBeenCalledTimes(1);
    expect(openRightSidebarView).not.toHaveBeenCalled();
  });

  // #2963 — a restored task-detail panel is the old dock screen. Close every
  // one and open a single sidebar task: the active panel, otherwise the first.
  it("sweeps restored task-detail panels and opens the active task in the sidebar", () => {
    vi.useFakeTimers();
    openRightSidebarTask.mockClear();
    openRightSidebarView.mockClear();
    const { api, addPanel } = makeMockApi();
    const first = addPanel("task-detail-3", { taskId: 3 });
    const active = addPanel("task-detail-8", { taskId: 8 });
    (first.api as unknown as { component: string }).component = "task-detail";
    (active.api as unknown as { component: string; isActive: boolean }).component = "task-detail";
    (active.api as unknown as { isActive: boolean }).isActive = true;

    renderPersistence(api);

    expect(first.api.close).toHaveBeenCalledTimes(1);
    expect(active.api.close).toHaveBeenCalledTimes(1);
    expect(openRightSidebarTask).toHaveBeenCalledTimes(1);
    expect(openRightSidebarTask).toHaveBeenCalledWith(8, undefined, { persist: false });
    expect(openRightSidebarView).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    expect(saveWorkspaceLayout).toHaveBeenCalledTimes(1);
  });

  it("opens the first restored task-detail when none of them is active", () => {
    vi.useFakeTimers();
    openRightSidebarTask.mockClear();
    const { api, addPanel } = makeMockApi();
    const first = addPanel("task-detail-3", { taskId: 3 });
    const second = addPanel("task-detail-8");
    (first.api as unknown as { component: string }).component = "task-detail";
    (second.api as unknown as { component: string }).component = "task-detail";

    renderPersistence(api);

    expect(first.api.close).toHaveBeenCalledTimes(1);
    expect(second.api.close).toHaveBeenCalledTimes(1);
    expect(openRightSidebarTask).toHaveBeenCalledTimes(1);
    expect(openRightSidebarTask).toHaveBeenCalledWith(3, undefined, { persist: false });
  });

  it("opens the restored task even when a retired git panel is swept in the same layout", () => {
    vi.useFakeTimers();
    openRightSidebarTask.mockClear();
    openRightSidebarView.mockClear();
    const { api, addPanel } = makeMockApi();
    const git = addPanel("git-3", { projectId: 3 });
    const task = addPanel("task-detail-8", { taskId: 8 });
    (git.api as unknown as { component: string }).component = "git";
    (task.api as unknown as { component: string }).component = "task-detail";

    renderPersistence(api);

    expect(git.api.close).toHaveBeenCalledTimes(1);
    expect(task.api.close).toHaveBeenCalledTimes(1);
    expect(openRightSidebarView).toHaveBeenCalledWith("git", 3);
    expect(openRightSidebarTask).toHaveBeenCalledWith(8, undefined, { persist: false });
  });

  it("does not touch the layout or schedule a save when no legacy project panel is restored", () => {
    vi.useFakeTimers();
    const { api, addPanel } = makeMockApi();
    addPanel("github-3", { projectId: 3 });

    renderPersistence(api);

    expect(api.addPanel).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
  });

  // Device-panel half of the "deleted device stays in the list" rework: a
  // restored blob can point at a device that has since been hard-deleted
  // (row gone) or stopped (row killed). Restoring either would land on a
  // dead overlay — close the panel instead. Deliberately the ONLY place a
  // STOPPED device's panel is auto-closed: auto-starting it on page load
  // would reboot an emulator as a side effect of a reload.
  it("closes a restored device panel whose row was deleted outright", () => {
    devices = [];
    devicesLoaded = true;
    const { api, addPanel } = makeMockApi();
    const staleDevicePanel = addPanel("device-7", { deviceId: 7 });
    const liveSessionPanel = addPanel("session-9", { sessionId: 9 });
    sessions = [{ id: 9, status: "active" }];

    renderPersistence(api);

    expect(staleDevicePanel.api.close).toHaveBeenCalledTimes(1);
    expect(liveSessionPanel.api.close).not.toHaveBeenCalled();
  });

  it("closes a restored device panel for a stopped (killed) device", () => {
    devices = [{ id: 7, status: "killed", name: "My Pixel", avdName: "pixel_7" }];
    devicesLoaded = true;
    const { api, addPanel } = makeMockApi();
    const staleDevicePanel = addPanel("device-7", { deviceId: 7 });

    renderPersistence(api);

    expect(staleDevicePanel.api.close).toHaveBeenCalledTimes(1);
  });

  it("keeps a restored device panel for an active device", () => {
    devices = [{ id: 7, status: "active", name: "My Pixel", avdName: "pixel_7" }];
    devicesLoaded = true;
    const { api, addPanel } = makeMockApi();
    const panel = addPanel("device-7", { deviceId: 7 });

    renderPersistence(api);

    expect(panel.api.close).not.toHaveBeenCalled();
  });

  // The `devicesLoaded` gate is load-bearing: `devices` starts [] before the
  // first refreshDevices() resolves, and treating that as "gone" would prune
  // every device panel on a layout that's perfectly fine.
  it("does not prune device panels before the device list has loaded", () => {
    devices = [];
    devicesLoaded = false;
    const { api, addPanel } = makeMockApi();
    const panel = addPanel("device-7", { deviceId: 7 });

    renderPersistence(api);

    expect(panel.api.close).not.toHaveBeenCalled();
  });

  // The deferred half of that gate: restore may WIN the race against
  // GET /api/devices (the restore effect runs once per workspace, guarded by
  // restoredWorkspaceIdRef), so the panels it couldn't classify are parked
  // and swept by the hook's own devicesLoaded effect — otherwise a restored
  // panel for a stopped device would outlive the reload, which is the one
  // thing the restore prune exists to prevent.
  it("sweeps a parked device panel for a stopped device once the list arrives after restore", () => {
    devices = [{ id: 7, status: "killed", name: "My Pixel", avdName: "pixel_7" }];
    devicesLoaded = false;
    const { api, addPanel } = makeMockApi();
    const panel = addPanel("device-7", { deviceId: 7 });
    const workspace = makeWorkspace();

    const { rerender } = renderPersistence(api, { workspaces: [workspace] });

    // Not classified yet — closing here would prune a layout that might be
    // perfectly fine.
    expect(panel.api.close).not.toHaveBeenCalled();

    devicesLoaded = true;
    rerender();

    expect(panel.api.close).toHaveBeenCalledTimes(1);
  });

  it("keeps a parked device panel whose device turns out to still be active", () => {
    devices = [{ id: 7, status: "active", name: "My Pixel", avdName: "pixel_7" }];
    devicesLoaded = false;
    const { api, addPanel } = makeMockApi();
    const panel = addPanel("device-7", { deviceId: 7 });
    const workspace = makeWorkspace();

    const { rerender } = renderPersistence(api, { workspaces: [workspace] });
    devicesLoaded = true;
    rerender();

    expect(panel.api.close).not.toHaveBeenCalled();
  });

  it("falls back to clearing the grid and logging when fromJSON throws on a corrupt/incompatible layout blob", () => {
    vi.useFakeTimers();
    const { api } = makeMockApi();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("corrupt layout");
    vi.mocked(api.fromJSON).mockImplementationOnce(() => {
      throw error;
    });
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { workspaces: [workspace], setPanelsVersion });

    expect(consoleError).toHaveBeenCalledWith(
      "[workspace] failed to restore layout, resetting to empty grid",
      error,
    );
    // clear() runs once before fromJSON() throws, then again in the catch
    // fallback — a corrupt blob must never leave a half-applied restore on
    // screen.
    expect(api.clear).toHaveBeenCalledTimes(2);

    consoleError.mockRestore();
  });

  it("restores nothing when there is no dockviewApi yet, or no activeWorkspaceId", () => {
    vi.useFakeTimers();
    const { api } = makeMockApi();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(null, { setPanelsVersion });
    expect(api.clear).not.toHaveBeenCalled();

    renderPersistence(api, { activeWorkspaceId: null, setPanelsVersion });
    expect(api.clear).not.toHaveBeenCalled();
    expect(api.fromJSON).not.toHaveBeenCalled();
  });

  // Issue #1618 — on a fresh install there's briefly (or, if the workspace
  // list can't load, indefinitely) no active workspace. Layout changes must
  // still bump panelsVersion so App.tsx's tiledPaneCount tracks the grid and
  // the "Nothing tiled here yet" overlay clears; only the save is skipped.
  it("bumps panelsVersion on layout changes without an active workspace, but never saves", () => {
    vi.useFakeTimers();
    const { api, fireLayoutChange } = makeMockApi();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { activeWorkspaceId: null, workspaces: [], setPanelsVersion });
    expect(api.onDidLayoutChange).toHaveBeenCalledTimes(1);
    setPanelsVersion.mockClear();

    fireLayoutChange();
    expect(setPanelsVersion).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS * 2);
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
  });

  // #4806 — the restored arrangement is the baseline: dockview fires for much
  // that is not an edit of it.
  it("saves nothing after a restore until a pane really changes, then once", () => {
    vi.useFakeTimers();
    const { api, fireLayoutChange, edit } = makeMockApi();
    renderPersistence(api);
    vi.advanceTimersByTime(0);
    for (const reason of ["panelTitle", "activePanel", "geometry", "structure"]) {
      fireLayoutChange(reason);
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    }
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();

    edit(); // a closed pane
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    fireLayoutChange();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    expect(saveWorkspaceLayout).toHaveBeenCalledTimes(1);
  });

  // Companion to panelUtils.ts's stripSessionPanelTitles (which is why a
  // restored session panel's title needs re-deriving in the first place —
  // the persisted blob no longer carries it).
  it("re-seeds each restored terminal panel's title from the live session, not the (title-less) blob", () => {
    vi.useFakeTimers();
    const { api, addPanel } = makeMockApi();
    sessions = [
      { id: 1, status: "active", nameLocked: false, lastTitle: "opencode", projectId: 5 },
    ];
    projects = [{ id: 5, name: "my-project" }];
    const sessionPanel = addPanel("session-1", { sessionId: 1 });
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { workspaces: [workspace], setPanelsVersion });

    expect(sessionPanel.api.setTitle).toHaveBeenCalledTimes(1);
    expect(sessionPanel.api.setTitle).toHaveBeenCalledWith("opencode · my-project");
  });

  it("does not reseed a panel whose session no longer exists", () => {
    vi.useFakeTimers();
    const { api, addPanel } = makeMockApi();
    sessions = [];
    const orphanPanel = addPanel("session-404", { sessionId: 404 });
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { workspaces: [workspace], setPanelsVersion });

    expect(orphanPanel.api.setTitle).not.toHaveBeenCalled();
  });
});

// Issue #1426 — phone shouldn't mutate the workspace layouts desktop shares.
// `layoutTier` (the hook's own prop) is left "desktop" in every test below
// on purpose — the whole point of isPhoneTierNow() is that it does NOT
// trust that prop (see its own comment for why), so these tests drive
// suppression purely through the mocked store's `settings.layoutMode`.
// `api.toJSON` (which serializeForPersist calls internally) is asserted
// un-called wherever a save should be suppressed — proving the skip happens
// before serialization, not just before the PATCH.
describe("useWorkspacePersistence — issue #1426 (phone never saves)", () => {
  it("suppresses the normal autosave path on phone", () => {
    vi.useFakeTimers();
    const { api, fireLayoutChange } = makeMockApi();
    layoutMode = "phone";
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { workspaces: [workspace], setPanelsVersion });
    vi.advanceTimersByTime(0); // let the restore settle

    fireLayoutChange();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);

    expect(api.toJSON).not.toHaveBeenCalled();
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
  });

  it("suppresses the outgoing-workspace flush on a phone workspace switch", () => {
    vi.useFakeTimers();
    const { api, fireLayoutChange } = makeMockApi();
    layoutMode = "phone";
    const ws1 = makeWorkspace({ id: 1, layout: { ws: 1 } });
    const ws2 = makeWorkspace({ id: 2, layout: { ws: 2 } });
    const setPanelsVersion = makeSetPanelsVersion();

    const { rerender } = renderHook(
      ({ activeWorkspaceId, workspaces }: { activeWorkspaceId: number; workspaces: Workspace[] }) =>
        useWorkspacePersistence({
          dockviewApi: api,
          activeWorkspaceId,
          workspaces,
          layoutTier: "desktop",
          setPanelsVersion,
        }),
      { initialProps: { activeWorkspaceId: 1, workspaces: [ws1] } },
    );
    vi.advanceTimersByTime(0);

    fireLayoutChange();
    vi.advanceTimersByTime(100); // still inside the debounce, unflushed

    rerender({ activeWorkspaceId: 2, workspaces: [ws1, ws2] });

    expect(api.toJSON).not.toHaveBeenCalled();
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
  });

  it("suppresses the post-restore prune-save on phone", () => {
    vi.useFakeTimers();
    const { api, addPanel } = makeMockApi();
    layoutMode = "phone";
    sessions = [{ id: 1, status: "killed" }];
    addPanel("session-1", { sessionId: 1 });
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { workspaces: [workspace], setPanelsVersion });
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);

    expect(api.toJSON).not.toHaveBeenCalled();
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
  });

  it("a workspace touched on phone stays save-suspended after a live tier flip to tablet, until its next restore", () => {
    vi.useFakeTimers();
    const { api, fireLayoutChange } = makeMockApi();
    layoutMode = "phone";
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { workspaces: [workspace], setPanelsVersion });
    vi.advanceTimersByTime(0);

    // Taint the workspace with a phone-tier edit first.
    fireLayoutChange();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();

    // Rotate to tablet width WITHOUT switching workspace or reloading — no
    // restore re-runs (restoredWorkspaceIdRef already matches), so nothing
    // else could have lifted the taint.
    layoutMode = "tablet";
    fireLayoutChange();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);

    expect(api.toJSON).not.toHaveBeenCalled();
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
  });

  it("liftPhoneTaint resumes saving after a live phone -> tablet flip, without a restore", () => {
    vi.useFakeTimers();
    const { api, edit } = makeMockApi();
    layoutMode = "phone";
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    const { result } = renderPersistence(api, { workspaces: [workspace], setPanelsVersion });
    vi.advanceTimersByTime(0);

    // Phone-tier edit taints the workspace.
    edit();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    expect(api.toJSON).not.toHaveBeenCalled();

    // Unfold to a width that shows the grid (a forced "tablet" is now the
    // two halves, #3010, which are read-only too), and the presentation hook
    // lifts the taint.
    layoutMode = "desktop";
    act(() => result.current.liftPhoneTaint());
    edit();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);

    expect(api.toJSON).toHaveBeenCalled();
  });

  // #3010 — the two halves (800-1099px; a forced "tablet" resolves to them)
  // are a device-local view like the phone: maximizing the left half's group,
  // hiding headers and adding a pane to show it on a half never reach the
  // saved layout desktop shares.
  it("never saves while the two halves are on screen, restore or edit", () => {
    vi.useFakeTimers();
    const { api, fireLayoutChange } = makeMockApi();
    layoutMode = "tablet";
    const setPanelsVersion = makeSetPanelsVersion();
    renderPersistence(api, { layoutTier: "tablet", setPanelsVersion });
    vi.advanceTimersByTime(0);
    fireLayoutChange();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS * 2);
    expect(api.toJSON).not.toHaveBeenCalled();
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
  });

  // #3033 — a session opened and closed on the fold reaches the desk through
  // the server's pending opens, never through the saved layout.
  it("opening and closing a session on the fold never calls the workspace save", () => {
    vi.useFakeTimers();
    const { api, fireLayoutChange, addPanel } = makeMockApi();
    layoutMode = "tablet";
    const { result } = renderPersistence(api, { layoutTier: "tablet" });
    vi.advanceTimersByTime(0);
    expect(result.current.isSaveSuspended()).toBe(true);
    addPanel("session-5", { sessionId: 5 });
    fireLayoutChange();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS * 2);
    // Closing it is another layout change.
    fireLayoutChange();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS * 2);
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
  });

  it("reports saves as not suspended on the desk", () => {
    const { api } = makeMockApi();
    const { result } = renderPersistence(api);
    expect(result.current.isSaveSuspended()).toBe(false);
  });

  it("resumes saving once the SAME workspace is restored again at a non-phone tier", () => {
    vi.useFakeTimers();
    const { api, edit } = makeMockApi();
    layoutMode = "phone";
    const ws1 = makeWorkspace({ id: 1 });
    const ws2 = makeWorkspace({ id: 2 });
    const setPanelsVersion = makeSetPanelsVersion();

    const { rerender } = renderHook(
      ({ activeWorkspaceId }: { activeWorkspaceId: number }) =>
        useWorkspacePersistence({
          dockviewApi: api,
          activeWorkspaceId,
          workspaces: [ws1, ws2],
          layoutTier: "desktop",
          setPanelsVersion,
        }),
      { initialProps: { activeWorkspaceId: 1 } },
    );
    vi.advanceTimersByTime(0);
    edit();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();

    // Switch away and back at desktop width — restoredWorkspaceIdRef only
    // guards against re-restoring the SAME id twice in a row (ws2 must
    // actually restore, not just bounce off a workspace list that doesn't
    // carry it, or ws1's own guard never lifts either), so switching to
    // workspace 2 and back to 1 forces a fresh restore of 1.
    layoutMode = "desktop";
    rerender({ activeWorkspaceId: 2 });
    vi.advanceTimersByTime(0);
    rerender({ activeWorkspaceId: 1 });
    vi.advanceTimersByTime(0);

    edit();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);

    expect(saveWorkspaceLayout).toHaveBeenCalledTimes(1);
    expect(saveWorkspaceLayout).toHaveBeenCalledWith(1, expect.anything());
  });

  it("never saves on a first render at phone width, even though the layoutTier PROP still reports desktop", () => {
    // Mirrors App.tsx's own `layoutTier` state, which literally starts at
    // the "desktop" default and is only corrected a render later — every
    // renderHook call in this file already passes `layoutTier: "desktop"`
    // regardless of `layoutMode`, which is the point: this test's mocked
    // `layoutMode = "phone"` is the ONLY signal the hook can (and must)
    // still see this as phone through.
    vi.useFakeTimers();
    const { api, fireLayoutChange } = makeMockApi();
    layoutMode = "phone";
    const workspace = makeWorkspace();
    const setPanelsVersion = makeSetPanelsVersion();

    renderPersistence(api, { workspaces: [workspace], setPanelsVersion });
    vi.advanceTimersByTime(0);
    fireLayoutChange();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);

    expect(api.toJSON).not.toHaveBeenCalled();
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
  });
});

describe("useWorkspacePersistence — two open dashboards (#4427)", () => {
  async function comeBack(fresh: unknown, before?: (m: ReturnType<typeof makeMockApi>) => void) {
    vi.useFakeTimers();
    const mock = makeMockApi();
    reloadLayout = vi.fn();
    fetchNewerLayout.mockReset().mockResolvedValue(fresh);
    const hook = renderPersistence(mock.api);
    vi.advanceTimersByTime(0);
    before?.(mock);
    // A return from a hidden tab fires both.
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    hook.unmount();
    return reloadLayout;
  }

  it("takes a newer arrangement on focus, but not the same one again", async () => {
    const moved = makeWorkspace({ layout: { panels: { "session-2": {} } } });
    expect(await comeBack(moved)).toHaveBeenCalledExactlyOnceWith(1);
    expect(fetchNewerLayout).toHaveBeenCalledTimes(1);
    const same = makeWorkspace({ layout: { panels: {}, activeGroup: "2" } });
    expect(await comeBack(same)).not.toHaveBeenCalled();
    expect(adoptLayoutRevision).toHaveBeenLastCalledWith(same);
  });

  it.each([
    ["an unsaved change", (m: ReturnType<typeof makeMockApi>) => m.edit()],
    ["a conflict", () => (layoutConflicts[1] = { mine: true })],
    ["the phone layout", () => (layoutMode = "phone")],
  ])("does not ask on return with %s", async (_, before) => {
    expect(await comeBack(makeWorkspace(), before)).not.toHaveBeenCalled();
    expect(fetchNewerLayout).not.toHaveBeenCalled();
  });

  it("does not serialize the grid for a title or active-panel event", () => {
    vi.useFakeTimers();
    const { api, fireLayoutChange } = makeMockApi();
    renderPersistence(api);
    vi.advanceTimersByTime(0);
    vi.mocked(api.toJSON).mockClear();

    fireLayoutChange("panelTitle");
    fireLayoutChange("activePanel");
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);

    expect(api.toJSON).not.toHaveBeenCalled();
  });

  it("ignores a focus check that answers after a switch of workspace", async () => {
    vi.useFakeTimers();
    let answer: (w: Workspace) => void = () => {};
    reloadLayout = vi.fn();
    fetchNewerLayout.mockReset().mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const workspaces = [makeWorkspace(), makeWorkspace({ id: 2 })];
    const { api } = makeMockApi();
    const setPanelsVersion = makeSetPanelsVersion();
    const { rerender, unmount } = renderHook(
      ({ id }) =>
        useWorkspacePersistence({
          dockviewApi: api,
          activeWorkspaceId: id,
          workspaces,
          layoutTier: "desktop",
          setPanelsVersion,
        }),
      { initialProps: { id: 1 } },
    );
    vi.advanceTimersByTime(0);
    window.dispatchEvent(new Event("focus"));
    rerender({ id: 2 });
    await act(async () => answer(makeWorkspace({ layout: { panels: { x: {} } } })));
    expect(reloadLayout).not.toHaveBeenCalled();
    unmount();
  });

  it("restores the refetched layout on a switch, not the copy it held", async () => {
    let workspaces = [makeWorkspace(), makeWorkspace({ id: 2, layout: { stale: true } })];
    fetchWorkspaceForRestore.mockImplementation(async () => {
      workspaces = [workspaces[0], makeWorkspace({ id: 2, layout: { fresh: true } })];
    });
    const { api } = makeMockApi();
    const setPanelsVersion = makeSetPanelsVersion();
    const { rerender } = renderHook(
      ({ id }) =>
        useWorkspacePersistence({
          dockviewApi: api,
          activeWorkspaceId: useFreshWorkspace(id),
          workspaces,
          layoutTier: "desktop",
          setPanelsVersion,
        }),
      { initialProps: { id: 1 } },
    );

    await act(async () => rerender({ id: 2 }));

    expect(api.fromJSON).toHaveBeenLastCalledWith({ fresh: true });
    expect(api.fromJSON).not.toHaveBeenCalledWith({ stale: true });
  });

  it("restores a refused arrangement, not the server's, while the notice is up", () => {
    layoutConflicts = { 1: { mine: true } };
    const { api } = makeMockApi();
    renderPersistence(api);
    expect(api.fromJSON).toHaveBeenLastCalledWith({ mine: true });
  });

  it("restores again on a reload, discarding the pending save of the replaced layout", () => {
    vi.useFakeTimers();
    const { api, edit } = makeMockApi();
    const { rerender } = renderPersistence(api);
    vi.advanceTimersByTime(0);
    edit();

    layoutReload = { id: 1 };
    rerender();
    vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);

    expect(api.fromJSON).toHaveBeenCalledTimes(2);
    expect(saveWorkspaceLayout).not.toHaveBeenCalled();
  });
});

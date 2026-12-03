// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { usePanelOpener } from "./usePanelOpener.js";
import type { DockviewApi } from "dockview-react";
import type { Device } from "../api/index.js";
import type { LayoutContext } from "../lib/layoutTier.js";
import { makeProject, makeSession, makeTask, makeWorkspace } from "../test/fixtures.js";

// Same store-mock shape as useDockviewDrop.test.ts/useSessionDeepLink.test.ts —
// a `storeState()` factory serving `useDashboardStore.getState()`, the only
// call form this hook uses (triggerPanelHighlight/setActiveWorkspaceId/
// setViewMode).
const triggerPanelHighlight = vi.fn();
const setActiveWorkspaceId = vi.fn();
const setViewMode = vi.fn();
const openRightSidebarView = vi.fn();
const startDevice = vi.fn();
const setDevicesView = vi.fn();
const closeRightSidebar = vi.fn();
let devicesView: { mode: "list" } | { mode: "screen"; deviceId: number } = { mode: "list" };
// Each device's last-seen orientation (#3748). A landscape device opens as a
// grid pane; the pane tests below seed one.
let deviceOrientations: Record<number, "portrait" | "landscape"> = {};
const requestPreviewPicker = vi.fn();
const openRailBrowserPreview = vi.fn();
const openProjectSettings = vi.fn();
const openProjectSkills = vi.fn();
// The band the preview openers read at the moment of opening (#3372). An
// explicit "desktop" needs no matchMedia; atBand() below stubs it for "auto".
let layoutMode: "auto" | "desktop" = "desktop";

// What selectSessionTitleContexts reads (#3285): the Agent Browser pane is
// named the way the sidebar names its session.
let titleTasks: ReturnType<typeof makeTask>[] = [];
const titleSessions: ReturnType<typeof makeSession>[] = [];

function storeState() {
  return {
    sessions: titleSessions,
    tasks: titleTasks,
    triggerPanelHighlight,
    setActiveWorkspaceId,
    setViewMode,
    openRightSidebarView,
    startDevice,
    setDevicesView,
    deviceOrientations,
    devicesView,
    closeRightSidebar,
    requestPreviewPicker,
    openRailBrowserPreview,
    openProjectSettings,
    openProjectSkills,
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

// Mirrors panelUtils.test.ts's own mockDockviewApi/mockPanel — the shared
// openOrFocusProjectPanel/openSessionPanel/openTimelinePanel helpers this
// hook wires up are exercised for real (not mocked) here, since the point
// of these tests is proving the wiring/parameterization, not re-testing
// those helpers' own branching (already covered in panelUtils.test.ts).
function mockPanel(id: string, locationType: "grid" | "floating" = "grid", overrides = {}) {
  return {
    id,
    api: {
      setActive: vi.fn(),
      close: vi.fn(),
      updateParameters: vi.fn(),
      location: { type: locationType },
      component: (overrides as { component?: string }).component,
    },
    ...overrides,
  } as unknown as ReturnType<DockviewApi["getPanel"]>;
}

function mockDockviewApi(): DockviewApi {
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

const PROJECTS = [makeProject({ id: 1, name: "project-alpha" })];
const SESSION = makeSession({ id: 1, projectId: 1 });
// Same shape as panelUtils.test.ts's own TEST_DEVICE — that file already
// covers openDevicePanel's own branching (focus-vs-add, tier positioning,
// name fallback); these tests only need to prove usePanelOpener wires it up
// correctly (dockviewApi guard, leaveTaskView).
const DEVICE: Device = {
  id: 1,
  hostId: "local",
  projectId: null,
  name: "My Pixel",
  platform: "android",
  kind: "emulator",
  avdName: "pixel_7",
  serial: null,
  status: "active",
  createdAt: "2026-01-01T00:00:00Z",
  live: null,
};

beforeEach(() => {
  layoutMode = "desktop";
  openRailBrowserPreview.mockClear();
  triggerPanelHighlight.mockClear();
  setActiveWorkspaceId.mockClear();
  setViewMode.mockClear();
  openRightSidebarView.mockClear();
  openProjectSettings.mockClear();
  openProjectSkills.mockClear();
  startDevice.mockReset();
  startDevice.mockResolvedValue(undefined);
  setDevicesView.mockClear();
  closeRightSidebar.mockClear();
  deviceOrientations = {};
  devicesView = { mode: "list" };
});

interface SetupProps {
  dockviewApi: DockviewApi | null;
  layout: LayoutContext;
  projects: typeof PROJECTS;
  workspaces: ReturnType<typeof makeWorkspace>[];
  activeWorkspaceId: number | null;
}

const DESKTOP_LAYOUT: LayoutContext = { tier: "desktop" };
const PHONE_LAYOUT: LayoutContext = { tier: "phone" };

function setup(overrides: Partial<SetupProps> = {}) {
  const initialProps: SetupProps = {
    dockviewApi: null,
    layout: DESKTOP_LAYOUT,
    projects: PROJECTS,
    workspaces: [],
    activeWorkspaceId: 1,
    ...overrides,
  };
  return renderHook((props: SetupProps) => usePanelOpener(props), {
    initialProps,
  });
}

describe("usePanelOpener — onOpenSession", () => {
  it("focuses an existing panel and highlights it, without a cross-workspace switch", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} });
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenSession(SESSION);

    expect(triggerPanelHighlight).toHaveBeenCalledWith("session-1");
    expect(setActiveWorkspaceId).not.toHaveBeenCalled();
  });

  it("maximizes an already-open panel on phone, but only activates it elsewhere", () => {
    const phoneApi = mockDockviewApi();
    phoneApi.addPanel({ id: "session-1", component: "terminal", params: {} });
    setup({ dockviewApi: phoneApi, layout: PHONE_LAYOUT }).result.current.onOpenSession(SESSION);
    expect(phoneApi.maximizeGroup).toHaveBeenCalledWith(phoneApi.getPanel("session-1"));

    const desktopApi = mockDockviewApi();
    desktopApi.addPanel({ id: "session-1", component: "terminal", params: {} });
    setup({ dockviewApi: desktopApi }).result.current.onOpenSession(SESSION);
    expect(desktopApi.getPanel("session-1")!.api.setActive).toHaveBeenCalled();
    expect(desktopApi.maximizeGroup).not.toHaveBeenCalled();
  });

  it("on phone, replaces a stranded floating panel with a fresh tiled one; elsewhere keeps the float", () => {
    const phoneApi = mockDockviewApi();
    const float = phoneApi.addPanel({
      id: "session-1",
      component: "terminal",
      params: {},
      floating: true,
    });
    // Real dockview drops a closed panel from getPanel; the shared mock doesn't.
    float.api.close = vi.fn(() => {
      vi.mocked(phoneApi.getPanel).mockReturnValue(undefined);
    });
    const phone = setup({ dockviewApi: phoneApi, layout: PHONE_LAYOUT });
    phone.result.current.onOpenSession(SESSION);
    expect(float.api.close).toHaveBeenCalled();
    expect(phoneApi.addPanel).toHaveBeenCalledTimes(2);

    const desktopApi = mockDockviewApi();
    const deskFloat = desktopApi.addPanel({
      id: "session-1",
      component: "terminal",
      params: {},
      floating: true,
    });
    setup({ dockviewApi: desktopApi }).result.current.onOpenSession(SESSION);
    expect(deskFloat.api.close).not.toHaveBeenCalled();
    expect(deskFloat.api.setActive).toHaveBeenCalled();
  });

  // #1440 (e) — closing a stranded float used to fall through to the same
  // findSessionWorkspace lookup the "no existing panel at all" branch uses,
  // which could switch workspace instead of just re-tiling the panel that
  // was already right there. `otherWorkspace`'s layout blob also claims
  // session 1 here, on purpose — proving the fix reopens locally regardless
  // of what a stale/duplicate blob elsewhere says.
  it("on phone, reopens a stranded float in place without consulting findSessionWorkspace", () => {
    const phoneApi = mockDockviewApi();
    const float = phoneApi.addPanel({
      id: "session-1",
      component: "terminal",
      params: {},
      floating: true,
    });
    float.api.close = vi.fn(() => {
      vi.mocked(phoneApi.getPanel).mockReturnValue(undefined);
    });
    const otherWorkspace = makeWorkspace({
      id: 2,
      layout: { sessionId: 1 } as Record<string, unknown>,
    });
    const { result } = setup({
      dockviewApi: phoneApi,
      layout: PHONE_LAYOUT,
      workspaces: [makeWorkspace({ id: 1, layout: null }), otherWorkspace],
      activeWorkspaceId: 1,
    });

    result.current.onOpenSession(SESSION);

    expect(float.api.close).toHaveBeenCalled();
    expect(phoneApi.addPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "session-1" }));
    expect(setActiveWorkspaceId).not.toHaveBeenCalled();
    expect(triggerPanelHighlight).not.toHaveBeenCalled();
  });

  it("switches workspace and highlights (not opens locally) when the session's panel lives elsewhere", () => {
    const api = mockDockviewApi();
    const otherWorkspace = makeWorkspace({
      id: 2,
      layout: { sessionId: 1 } as Record<string, unknown>,
    });
    const { result } = setup({
      dockviewApi: api,
      workspaces: [makeWorkspace({ id: 1, layout: null }), otherWorkspace],
      activeWorkspaceId: 1,
    });

    result.current.onOpenSession(SESSION);

    expect(setActiveWorkspaceId).toHaveBeenCalledWith(2);
    expect(triggerPanelHighlight).toHaveBeenCalledWith("session-1");
    expect(api.addPanel).not.toHaveBeenCalled();
  });

  it("opens a new panel locally when no other workspace claims the session", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api, workspaces: [], activeWorkspaceId: 1 });

    result.current.onOpenSession(SESSION);

    expect(api.addPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "session-1" }));
    expect(setActiveWorkspaceId).not.toHaveBeenCalled();
  });

  // Issue #1883 — the old lookup returned the FIRST workspace claiming the
  // session, so with several claimants the switch went to whichever came
  // first in the array (the server's row order) — an answer the user could
  // not predict. With no unique claimant there is nothing to switch TO, so
  // the session opens in the workspace the user is already in.
  it("opens locally rather than switching when several workspaces claim the session", () => {
    const api = mockDockviewApi();
    const claims = (id: number) =>
      makeWorkspace({ id, layout: { sessionId: 1 } as Record<string, unknown> });
    const { result } = setup({
      dockviewApi: api,
      workspaces: [makeWorkspace({ id: 1, layout: null }), claims(2), claims(3)],
      activeWorkspaceId: 1,
    });

    result.current.onOpenSession(SESSION);

    expect(api.addPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "session-1" }));
    expect(setActiveWorkspaceId).not.toHaveBeenCalled();
    expect(triggerPanelHighlight).not.toHaveBeenCalled();
  });

  // The other half of the same fix: the active workspace's own saved layout
  // claiming the session means the session belongs HERE too, so the old
  // first-match lookup could switch the user out of the workspace they were
  // already in, to a workspace whose stale layout happened to come first.
  it("opens locally rather than switching away when the active workspace also claims the session", () => {
    const api = mockDockviewApi();
    const claims = (id: number) =>
      makeWorkspace({ id, layout: { sessionId: 1 } as Record<string, unknown> });
    const { result } = setup({
      dockviewApi: api,
      workspaces: [claims(1), claims(2)],
      activeWorkspaceId: 1,
    });

    result.current.onOpenSession(SESSION);

    expect(api.addPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "session-1" }));
    expect(setActiveWorkspaceId).not.toHaveBeenCalled();
    expect(triggerPanelHighlight).not.toHaveBeenCalled();
  });

  // The single claimant can BE the active workspace — the session's panel
  // lives in this workspace's saved layout, but no live panel exists for it
  // yet (the layout was restored without it). That is the
  // `onlyClaim !== activeWorkspaceId` false path with a UNIQUE claimant: the
  // answer is unambiguous, but switching to where the user already is would
  // be a no-op that opens nothing. The session opens here.
  it("opens locally when the only claimant is the active workspace itself", () => {
    const api = mockDockviewApi();
    const { result } = setup({
      dockviewApi: api,
      workspaces: [
        makeWorkspace({ id: 1, layout: { sessionId: 1 } as Record<string, unknown> }),
        makeWorkspace({ id: 2, layout: null }),
      ],
      activeWorkspaceId: 1,
    });

    result.current.onOpenSession(SESSION);

    expect(api.addPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "session-1" }));
    expect(setActiveWorkspaceId).not.toHaveBeenCalled();
    expect(triggerPanelHighlight).not.toHaveBeenCalled();
  });

  it("no-ops when dockviewApi is null", () => {
    const { result } = setup({ dockviewApi: null });
    expect(() => result.current.onOpenSession(SESSION)).not.toThrow();
  });

  // Tablet tier plan, PR 4 — proves `layout` (not just a boolean) actually
  // reaches openSessionPanel's own tier switch: under the cap, a new panel
  // on tablet docks as its own column, the same as desktop, not phone's
  // bare add. tabletPositioning's own branching (at/under the cap, grouping
  // by group.id not panel count) is covered directly in panelUtils.test.ts
  // — this only proves the wiring.
  it("docks a new panel as its own column on tablet, under the column limit", () => {
    const api = mockDockviewApi();
    const { result } = setup({
      dockviewApi: api,
      layout: { tier: "tablet" },
    });

    result.current.onOpenSession(SESSION);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ position: { direction: "right" } }),
    );
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  // Not a churn-regression guard by itself — usePanelOpener deliberately has
  // no `sessions` param at all (see UsePanelOpenerParams's own `workspaces`
  // doc comment), which is what actually makes onOpenSession's identity
  // immune to the 4s sessions poll tick useSessionDeepLink's effect
  // dependency array relies on. This just proves useCallback's own
  // memoization is wired up (unchanged references in -> unchanged reference
  // out), i.e. that nothing here accidentally rebuilds the callback (or a
  // config object it closes over) on every render.
  it("memoizes onOpenSession across a render with reference-identical inputs", () => {
    const api = mockDockviewApi();
    const workspaces = [makeWorkspace({ id: 1 })];
    const { result, rerender } = setup({ dockviewApi: api, workspaces, activeWorkspaceId: 1 });
    const first = result.current.onOpenSession;
    rerender({
      dockviewApi: api,
      layout: DESKTOP_LAYOUT,
      projects: PROJECTS,
      workspaces,
      activeWorkspaceId: 1,
    });
    expect(result.current.onOpenSession).toBe(first);
  });

  it("changes identity when a dependency (e.g. projects) changes — proving it isn't over-memoized", () => {
    const api = mockDockviewApi();
    const { result, rerender } = setup({ dockviewApi: api });
    const first = result.current.onOpenSession;
    rerender({
      dockviewApi: api,
      layout: DESKTOP_LAYOUT,
      projects: [makeProject({ id: 2, name: "other" })],
      workspaces: [],
      activeWorkspaceId: 1,
    });
    expect(result.current.onOpenSession).not.toBe(first);
  });
});

describe("usePanelOpener — onOpenSessionAsFloat", () => {
  it("always opens locally, even when the session's panel lives in a different workspace", () => {
    const api = mockDockviewApi();
    const otherWorkspace = makeWorkspace({
      id: 2,
      layout: { sessionId: 1 } as Record<string, unknown>,
    });
    const { result } = setup({
      dockviewApi: api,
      workspaces: [makeWorkspace({ id: 1, layout: null }), otherWorkspace],
      activeWorkspaceId: 1,
    });

    result.current.onOpenSessionAsFloat(SESSION);

    expect(setActiveWorkspaceId).not.toHaveBeenCalled();
    expect(triggerPanelHighlight).not.toHaveBeenCalled();
    expect(api.addPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "session-1" }));
  });

  it("no-ops when dockviewApi is null", () => {
    const { result } = setup({ dockviewApi: null });
    expect(() => result.current.onOpenSessionAsFloat(SESSION)).not.toThrow();
  });
});

describe("usePanelOpener — onOpenTimeline", () => {
  it("opens the session's timeline panel", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenTimeline(SESSION);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "timeline-1", component: "timeline" }),
    );
  });

  it("no-ops when dockviewApi is null", () => {
    const { result } = setup({ dockviewApi: null });
    expect(() => result.current.onOpenTimeline(SESSION)).not.toThrow();
  });

  it("names the timeline after the session's task, as the sidebar does (#3285)", () => {
    titleTasks = [makeTask({ id: 9, sessionId: SESSION.id, title: "Fix the login form" })];
    try {
      const api = mockDockviewApi();
      const { result } = setup({ dockviewApi: api });

      result.current.onOpenTimeline(SESSION);

      expect(api.addPanel).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Timeline: Fix the login form" }),
      );
    } finally {
      titleTasks = [];
    }
  });
});

describe("usePanelOpener — onOpenAgentBrowser (#3215)", () => {
  it("opens the session's Agent Browser pane", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenAgentBrowser(SESSION);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "browserPane-1", component: "browserPane" }),
    );
  });

  it("names the pane after the session's task, as the sidebar does (#3285)", () => {
    titleTasks = [makeTask({ id: 9, sessionId: SESSION.id, title: "Fix the login form" })];
    try {
      const api = mockDockviewApi();
      const { result } = setup({ dockviewApi: api });

      result.current.onOpenAgentBrowser(SESSION);

      expect(api.addPanel).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Browser · Agent's browser: Fix the login form" }),
      );
    } finally {
      titleTasks = [];
    }
  });

  it("no-ops when dockviewApi is null", () => {
    const { result } = setup({ dockviewApi: null });
    expect(() => result.current.onOpenAgentBrowser(SESSION)).not.toThrow();
  });
});

describe("usePanelOpener — onOpenRailBrowser (#3403)", () => {
  beforeEach(() => requestPreviewPicker.mockClear());

  it("opens the followed session's agent browser when no Browser pane is open", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenRailBrowser(1, SESSION);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "browserPane-1", component: "browserPane" }),
    );
    expect(requestPreviewPicker).not.toHaveBeenCalled();
  });

  it.each(["browserPane", "browser"])(
    "focuses an open %s panel instead of adding a second one",
    (component) => {
      const api = mockDockviewApi();
      const existing = api.addPanel({ id: "browser-9", component } as never);
      (api.addPanel as ReturnType<typeof vi.fn>).mockClear();
      const { result } = setup({ dockviewApi: api });

      result.current.onOpenRailBrowser(1, SESSION);

      expect(existing.api.setActive).toHaveBeenCalled();
      expect(api.addPanel).not.toHaveBeenCalled();
      expect(requestPreviewPicker).not.toHaveBeenCalled();
    },
  );

  it("focuses this project's pane before another project's", () => {
    const api = mockDockviewApi();
    const withParams = (id: string, params: Record<string, unknown>) => {
      const panel = api.addPanel({ id, component: "browser" } as never);
      (panel.api as unknown as { getParameters: () => unknown }).getParameters = () => params;
      return panel;
    };
    const other = withParams("browser-2", { projectId: 2 });
    const own = withParams("browser-1", { projectId: 1 });
    (api.addPanel as ReturnType<typeof vi.fn>).mockClear();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenRailBrowser(1, null);

    expect(own.api.setActive).toHaveBeenCalled();
    expect(other.api.setActive).not.toHaveBeenCalled();
    expect(api.addPanel).not.toHaveBeenCalled();
  });

  it("opens the project's preview with no followed session", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenRailBrowser(1, null);

    expect(requestPreviewPicker).toHaveBeenCalledWith(1);
    expect(api.addPanel).not.toHaveBeenCalled();
  });
});

// One test per project-scoped panel kind — proves the config table
// (usePanelOpener.ts's GITHUB_CONFIG/etc.) reaches
// openOrFocusProjectPanel correctly. The open-or-focus/float-if-tiled
// branching itself is panelUtils.test.ts's concern (openOrFocusProjectPanel
// is exercised for real, not mocked, here).
describe("usePanelOpener — project-scoped panel kinds", () => {
  it.each([["onOpenBrowser", "browser", "Browser · Preview: project-alpha"]] as const)(
    "%s opens a %s-<projectId> panel titled %s",
    (fnName, kind, title) => {
      const api = mockDockviewApi();
      const { result } = setup({ dockviewApi: api });

      (result.current[fnName] as (projectId: number) => void)(1);

      expect(api.addPanel).toHaveBeenCalledWith(
        expect.objectContaining({
          id: `${kind}-1`,
          component: kind,
          title,
          params: { projectId: 1 },
        }),
      );
    },
  );

  it("onOpenGitHub opens the GitHub sidebar view, adding no dock panel", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenGitHub(1);

    expect(openRightSidebarView).toHaveBeenCalledWith("github", 1);
    expect(api.addPanel).not.toHaveBeenCalled();
    expect(setViewMode).toHaveBeenCalledWith("list");
  });

  it("onOpenGitHub works without a dockviewApi (the sidebar needs none)", () => {
    const { result } = setup({ dockviewApi: null });
    result.current.onOpenGitHub(1);
    expect(openRightSidebarView).toHaveBeenCalledWith("github", 1);
  });

  it("onOpenGit opens the Source Control sidebar view, not a dock panel", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenGit(1);

    expect(openRightSidebarView).toHaveBeenCalledWith("git", 1);
    expect(api.addPanel).not.toHaveBeenCalled();
    expect(setViewMode).toHaveBeenCalledWith("list");
  });

  it("onOpenGit works without a dockviewApi (the sidebar needs none)", () => {
    const { result } = setup({ dockviewApi: null });
    result.current.onOpenGit(1);
    expect(openRightSidebarView).toHaveBeenCalledWith("git", 1);
  });

  // #3406 — the four editors open the Project settings dialog on their
  // section, Skills the sidebar's Project view. None needs dockview or leaves
  // the current mode, so they work from Tasks mode and on the phone.
  it.each([
    ["onOpenAgentRules", "agent-rules"],
    ["onOpenProjectBriefing", "briefing"],
    ["onOpenProjectSetup", "scaffold"],
    ["onOpenDockConfig", "dock"],
  ] as const)("%s opens Project settings on its %s section", (fnName, section) => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    (result.current[fnName] as (projectId: number) => void)(1);

    expect(openProjectSettings.mock.calls[0].slice(0, 2)).toEqual([1, section]);
    expect(api.addPanel).not.toHaveBeenCalled();
    expect(setViewMode).not.toHaveBeenCalled();
  });

  it("onOpenDockConfig carries the Previews view through", () => {
    const { result } = setup({ dockviewApi: null });
    result.current.onOpenDockConfig(1, "previews");
    expect(openProjectSettings).toHaveBeenCalledWith(1, "dock", "previews");
  });

  it("onOpenSkills opens the sidebar's Project view on Skills, without a dockview", () => {
    const { result } = setup({ dockviewApi: null });
    result.current.onOpenSkills(1);
    expect(openProjectSkills).toHaveBeenCalledWith(1);
    expect(setViewMode).not.toHaveBeenCalled();
  });

  it("offers preview selection without changing the current task or monitor state", () => {
    const { result } = setup({ dockviewApi: mockDockviewApi() });
    result.current.onOpenPreviewTargets(1);
    expect(requestPreviewPicker).toHaveBeenCalledWith(1);
    expect(setViewMode).not.toHaveBeenCalled();
  });

  it("onOpenFile opens an editor-only panel per file and focuses it on a repeat", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenFile(1, "src/a.ts");
    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `file-1-${encodeURIComponent("src/a.ts")}`,
        component: "file-editor",
        params: expect.objectContaining({ projectId: 1, path: "src/a.ts", mode: "editor" }),
      }),
    );
    expect(setViewMode).toHaveBeenCalledWith("list");

    result.current.onOpenFile(1, "b.ts");
    expect(api.addPanel).toHaveBeenCalledTimes(2);

    result.current.onOpenFile(1, "b.ts");
    expect(api.addPanel).toHaveBeenCalledTimes(2);
  });

  it("onOpenFile no-ops when dockviewApi is null", () => {
    const { result } = setup({ dockviewApi: null });
    expect(() => result.current.onOpenFile(1, "a.ts")).not.toThrow();
    expect(setViewMode).not.toHaveBeenCalled();
  });

  it("onOpenBrowser omits desktop positioning even with a tiled panel present (pre-existing asymmetry, deliberately preserved)", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} }); // tiled
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenBrowser(1);

    const browserCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => call[0].id === "browser-1",
    )![0];
    expect(browserCall).not.toHaveProperty("floating");
    expect(browserCall).not.toHaveProperty("position");
  });

  // Issue #1452 — onOpenBrowser's BROWSER_CONFIG sets applyDesktopPositioning:
  // false, which used to gate phone too, so a Browser pane opened on phone
  // while `activeGroup` was a stranded float could bare-add right back into
  // it. `openOrFocusProjectPanel` now routes phone through positioningForTier
  // regardless of that flag, so phonePositioning's float-avoidance (#1450)
  // reaches the Browser pane the same as every other panel kind.
  it("onOpenBrowser on phone still targets a tiled panel when activeGroup is a stranded float", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} }); // tiled
    (api as unknown as { activeGroup: unknown }).activeGroup = {
      id: "float-group",
      api: { location: { type: "floating" } },
    };
    const { result } = setup({ dockviewApi: api, layout: PHONE_LAYOUT });

    result.current.onOpenBrowser(1);

    const browserCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => call[0].id === "browser-1",
    )![0];
    expect(browserCall).toEqual(
      expect.objectContaining({
        position: {
          referencePanel: expect.objectContaining({ id: "session-1" }),
          direction: "within",
        },
      }),
    );
    expect(browserCall).not.toHaveProperty("floating");
    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });

  // The file editor is the project panel kind that applies desktop
  // positioning now that Agent Rules and the rest open the Project settings
  // dialog (#3406) and GitHub a sidebar view (#3405).
  it("the file editor (a project panel kind) DOES apply desktop positioning with a tiled panel present", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} }); // tiled
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenFileEditor(1);

    const editorCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => call[0].id === "file-editor-1",
    )![0];
    // An explicit size, not dockview's own cramped 300x300 default — see
    // panelUtils.ts's desktopPositioning/DEFAULT_FLOATING_PANEL_SIZE.
    expect(editorCall).toHaveProperty("floating", { width: 720, height: 460 });
  });

  it.each(["onOpenBrowser"] as const)("%s no-ops when dockviewApi is null", (fnName) => {
    const { result } = setup({ dockviewApi: null });
    expect(() => (result.current[fnName] as (projectId: number) => void)(1)).not.toThrow();
  });
});

describe("usePanelOpener — onOpenTasks", () => {
  it("switches the view mode to kanban and never touches dockviewApi", () => {
    const { result } = setup({ dockviewApi: null });

    result.current.onOpenTasks();

    expect(setViewMode).toHaveBeenCalledWith("kanban");
  });

  it("phone: switches to Tasks mode, the board over the grid (#3014)", () => {
    const { result } = setup({ dockviewApi: null, layout: PHONE_LAYOUT });
    result.current.onOpenTasks();
    expect(setViewMode).toHaveBeenCalledWith("kanban");
  });

  it("is the one opener that does NOT reset viewMode to list", () => {
    const { result } = setup({ dockviewApi: null });
    result.current.onOpenTasks();
    expect(setViewMode).not.toHaveBeenCalledWith("list");
  });
});

// Issue #1891 — the sidebar's blocked-task row opens that task. This is
// openTaskDetailPanel (focus if the panel is already there, otherwise add
// it) on the `task-popout` kind, so a later restore does not sweep it as a
// legacy `task-detail` panel (#2963).
describe("usePanelOpener — onOpenTask", () => {
  const task = makeTask({ id: 9, title: "Wait on the API" });

  it("opens a task-popout panel and leaves the Tasks overlay", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenTask(task);

    expect(setViewMode).toHaveBeenCalledWith("list");
    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "task-popout-9", component: "task-popout" }),
    );
  });

  it("focuses the existing panel instead of opening a second one", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "task-popout-9", component: "task-popout", params: { taskId: 9 } });
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenTask(task);

    expect(api.getPanel("task-popout-9")!.api.setActive).toHaveBeenCalled();
    expect(api.addPanel).toHaveBeenCalledTimes(1);
  });

  it("does nothing when there is no dockview to open into", () => {
    const { result } = setup({ dockviewApi: null });
    result.current.onOpenTask(task);
    expect(setViewMode).not.toHaveBeenCalled();
  });
});

// Issue: selecting a workspace, a sidebar session row, or any panel-opening
// action while the Tasks board was up used to leave viewMode at "kanban" —
// the panel really did open/focus, just invisibly behind the board's own
// z-index-100 overlay (App.tsx only renders it while viewMode === "kanban").
// UnifiedBoard.tsx's own former `openSession` wrapper enforced a
// setViewMode("list")-then-open ordering for exactly one call path (its
// drawer/strip/lane); every other entry point in the app (Sidebar,
// CommandPalette, useSessionDeepLink) called the RAW onOpenSession or one of
// the other eleven openers below, with no such reset. leaveTaskView, called
// first inside every opener except onOpenTasks (the opposite transition),
// closes all of them the same way at once instead of one at a time.
describe("usePanelOpener — leaveTaskView (issue: no way back from Tasks)", () => {
  it("onOpenSession resets viewMode to list before opening", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });
    result.current.onOpenSession(SESSION);
    expect(setViewMode).toHaveBeenCalledWith("list");
  });

  it("onOpenSession does NOT reset viewMode when dockviewApi is null (a true no-op)", () => {
    const { result } = setup({ dockviewApi: null });
    result.current.onOpenSession(SESSION);
    expect(setViewMode).not.toHaveBeenCalled();
  });

  it("onOpenSessionAsFloat resets viewMode to list before opening", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });
    result.current.onOpenSessionAsFloat(SESSION);
    expect(setViewMode).toHaveBeenCalledWith("list");
  });

  it("onOpenTimeline resets viewMode to list before opening", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });
    result.current.onOpenTimeline(SESSION);
    expect(setViewMode).toHaveBeenCalledWith("list");
  });

  it("onOpenDevice resets viewMode to list before opening", () => {
    deviceOrientations = { 1: "landscape" };
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });
    result.current.onOpenDevice(DEVICE);
    expect(setViewMode).toHaveBeenCalledWith("list");
  });

  it.each(["onOpenBrowser"] as const)("%s resets viewMode to list before opening", (fnName) => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });
    (result.current[fnName] as (projectId: number) => void)(1);
    expect(setViewMode).toHaveBeenCalledWith("list");
  });

  it.each(["onOpenBrowser"] as const)(
    "%s does NOT reset viewMode when dockviewApi is null (a true no-op)",
    (fnName) => {
      const { result } = setup({ dockviewApi: null });
      (result.current[fnName] as (projectId: number) => void)(1);
      expect(setViewMode).not.toHaveBeenCalled();
    },
  );

  it("onOpenBrowserUrl resets viewMode to list before opening", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });
    result.current.onOpenBrowserUrl(1, "https://example.com", "Example");
    expect(setViewMode).toHaveBeenCalledWith("list");
  });

  it("onOpenBlankBrowser resets viewMode to list before opening", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });
    result.current.onOpenBlankBrowser();
    expect(setViewMode).toHaveBeenCalledWith("list");
  });
});

describe("usePanelOpener — onOpenBrowserUrl", () => {
  it("always creates a fresh external browser panel, never open-or-focus", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenBrowserUrl(1, "https://example.com", "Example");
    result.current.onOpenBrowserUrl(1, "https://example.com", "Example");

    expect(api.addPanel).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls;
    expect(firstCall[0].id).not.toBe(secondCall[0].id);
    expect(firstCall[0]).toEqual(
      expect.objectContaining({
        component: "browser",
        title: "Browser · Preview: Example",
        params: { kind: "external", url: "https://example.com", projectId: 1 },
      }),
    );
    expect(String(firstCall[0].id)).toMatch(/^browser-url-1-/);
  });

  it("no-ops when dockviewApi is null", () => {
    const { result } = setup({ dockviewApi: null });
    expect(() =>
      result.current.onOpenBrowserUrl(1, "https://example.com", "Example"),
    ).not.toThrow();
  });

  it("maximizes the group on mobile", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api, layout: PHONE_LAYOUT });

    result.current.onOpenBrowserUrl(1, "https://example.com", "Example");

    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });

  // Bug fix (independent review) — no explicit position/floating option is
  // passed to addPanel here, so in real dockview-core the new panel joins
  // `activeGroup`, which can itself be floating (e.g. a workspace with no
  // tiled panels) — `maximizeGroup` on it would throw. This mock's addPanel
  // only tags a panel floating when `opts.floating` is set (unlike real
  // dockview's activeGroup-joining behavior), so this test overrides it for
  // one call to stand in for that case directly.
  it("does not crash when the panel lands in an already-floating active group on mobile", () => {
    const api = mockDockviewApi();
    (api.addPanel as ReturnType<typeof vi.fn>).mockImplementationOnce((opts) => ({
      id: opts.id,
      api: { location: { type: "floating" } },
    }));
    const { result } = setup({ dockviewApi: api, layout: PHONE_LAYOUT });

    expect(() =>
      result.current.onOpenBrowserUrl(1, "https://example.com", "Example"),
    ).not.toThrow();
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });
});

describe("usePanelOpener — onOpenBlankBrowser", () => {
  it("always creates a fresh empty external browser panel, never open-or-focus", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenBlankBrowser();
    result.current.onOpenBlankBrowser();

    expect(api.addPanel).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls;
    expect(firstCall[0].id).not.toBe(secondCall[0].id);
    expect(firstCall[0]).toEqual(
      expect.objectContaining({
        component: "browser",
        title: "Browser · Preview",
        params: { kind: "external" },
      }),
    );
    expect(String(firstCall[0].id)).toMatch(/^browser-ext-/);
  });

  it("maximizes the group on mobile", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api, layout: PHONE_LAYOUT });

    result.current.onOpenBlankBrowser();

    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });

  it("no-ops when dockviewApi is null", () => {
    const { result } = setup({ dockviewApi: null });
    expect(() => result.current.onOpenBlankBrowser()).not.toThrow();
  });

  // Same scenario as onOpenBrowserUrl's own test above — see its comment.
  it("does not crash when the panel lands in an already-floating active group on mobile", () => {
    const api = mockDockviewApi();
    (api.addPanel as ReturnType<typeof vi.fn>).mockImplementationOnce((opts) => ({
      id: opts.id,
      api: { location: { type: "floating" } },
    }));
    const { result } = setup({ dockviewApi: api, layout: PHONE_LAYOUT });

    expect(() => result.current.onOpenBlankBrowser()).not.toThrow();
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });
});

// Self-review (code-review high) — every other opener in this hook gets its
// own describe block; onOpenDevice had none.
describe("usePanelOpener — onOpenDevice", () => {
  // These are the grid-pane path: a device last seen landscape (#3748).
  beforeEach(() => {
    deviceOrientations = { 1: "landscape" };
  });

  it("opens the device's panel", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenDevice(DEVICE);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "device-1",
        component: "device",
        title: "My Pixel",
        params: { deviceId: 1, platform: "android" },
      }),
    );
  });

  it("focuses an already-open panel instead of adding a second one", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "device-1", component: "device", params: { deviceId: 1 } });
    const existing = api.getPanel("device-1")!;
    existing.api.setActive = vi.fn();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenDevice(DEVICE);

    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    expect(api.addPanel).toHaveBeenCalledTimes(1); // only the setup call above
  });

  it("no-ops when dockviewApi is null", () => {
    const { result } = setup({ dockviewApi: null });
    expect(() => result.current.onOpenDevice(DEVICE)).not.toThrow();
  });

  // Deliberate open of a STOPPED device must bring it up (otherwise the
  // panel lands on a 404ing WS and is useless), but start-then-open only —
  // an ACTIVE device is never started again.
  it("starts a stopped device on the way in, and still opens its panel", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenDevice({ ...DEVICE, status: "killed" });

    expect(startDevice).toHaveBeenCalledWith(1);
    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "device-1", params: { deviceId: 1, platform: "android" } }),
    );
  });

  it("does not start an already-active device", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenDevice(DEVICE);

    expect(startDevice).not.toHaveBeenCalled();
    expect(api.addPanel).toHaveBeenCalledTimes(1);
  });

  // Fire-and-forget: the start round trip can take seconds (an emulator
  // spawn is awaited server-side), so a failure must not eat the click —
  // the pane's own "Start device" affordance is the recovery path.
  it("opens the panel even when the start rejects", () => {
    startDevice.mockRejectedValueOnce(new Error("no emulator"));
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    expect(() => result.current.onOpenDevice({ ...DEVICE, status: "killed" })).not.toThrow();
    expect(api.addPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "device-1" }));
  });
});

// #3748 — a portrait device (or one never seen) shows its screen in the right
// sidebar's Devices view instead of a grid pane.
describe("usePanelOpener — onOpenDevice in the Devices view (#3748)", () => {
  it.each([["portrait"], [undefined]] as const)(
    "shows a %s device's screen in the view, not a pane",
    (orientation) => {
      deviceOrientations = orientation ? { 1: orientation } : {};
      const api = mockDockviewApi();
      const { result } = setup({ dockviewApi: api });

      result.current.onOpenDevice(DEVICE);

      expect(openRightSidebarView).toHaveBeenCalledWith("devices");
      expect(setDevicesView).toHaveBeenCalledWith({ mode: "screen", deviceId: 1 });
      expect(api.addPanel).not.toHaveBeenCalled();
      // The view is not behind the Tasks board, so the board stays up.
      expect(setViewMode).not.toHaveBeenCalled();
    },
  );

  it("opens a landscape device as a grid pane", () => {
    deviceOrientations = { 1: "landscape" };
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenDevice(DEVICE);

    expect(api.addPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "device-1" }));
    expect(setDevicesView).not.toHaveBeenCalled();
  });

  it("focuses a portrait device's open pane instead of streaming it twice", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "device-1", component: "device", params: { deviceId: 1 } });
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenDevice(DEVICE);

    expect(api.getPanel("device-1")!.api.setActive).toHaveBeenCalled();
    expect(setDevicesView).not.toHaveBeenCalled();
  });

  it("starts a stopped device it shows in the view, and needs no grid", () => {
    const { result } = setup({ dockviewApi: null });

    result.current.onOpenDevice({ ...DEVICE, status: "killed" });

    expect(startDevice).toHaveBeenCalledWith(1);
    expect(setDevicesView).toHaveBeenCalledWith({ mode: "screen", deviceId: 1 });
  });

  it("on the phone, focuses a device's existing pane and closes the view over it", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "device-1", component: "device", params: { deviceId: 1 } });
    const { result } = setup({ dockviewApi: api, layout: { tier: "phone" } });

    result.current.onOpenDevice(DEVICE);

    expect(closeRightSidebar).toHaveBeenCalled();
    expect(setDevicesView).not.toHaveBeenCalled();
    expect(api.addPanel).toHaveBeenCalledTimes(1); // only the setup call above
  });

  it("shows even a landscape device in the view on the phone", () => {
    deviceOrientations = { 1: "landscape" };
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api, layout: { tier: "phone" } });

    result.current.onOpenDevice(DEVICE);

    expect(setDevicesView).toHaveBeenCalledWith({ mode: "screen", deviceId: 1 });
    expect(api.addPanel).not.toHaveBeenCalled();
  });
});

describe("usePanelOpener — onPopOutDevice (#3748)", () => {
  it("leaves the view's screen before opening the pane, starting a stopped device", () => {
    devicesView = { mode: "screen", deviceId: 1 };
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onPopOutDevice({ ...DEVICE, status: "killed" });

    // The view's stream closes before the pane's opens: one stream per device.
    expect(setDevicesView).toHaveBeenCalledWith({ mode: "list" });
    expect(setDevicesView.mock.invocationCallOrder[0]).toBeLessThan(
      (api.addPanel as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
    );
    expect(startDevice).toHaveBeenCalledWith(1);
    expect(api.addPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "device-1" }));
    expect(setViewMode).toHaveBeenCalledWith("list");
  });

  it("no-ops without a dockview api", () => {
    const { result } = setup({ dockviewApi: null });
    expect(() => result.current.onPopOutDevice(DEVICE)).not.toThrow();
  });
});

describe("usePanelOpener — onOpenPreview (#2016)", () => {
  it("opens one browser pane per preview slug, focusing it on a second open", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });

    result.current.onOpenPreview(1, "s1", "feat/x");
    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "browser-preview-s1",
        component: "browser",
        title: "Browser · Preview: feat/x",
        params: { projectId: 1, previewSlug: "s1" },
      }),
    );
    const panel = api.getPanel("browser-preview-s1")!;
    result.current.onOpenPreview(1, "s1", "feat/x");
    expect(api.addPanel).toHaveBeenCalledTimes(1);
    expect(panel.api.setActive).toHaveBeenCalled();
    // #3371 — the pane may show Agent's browser by now; the preview was asked for.
    expect(panel.api.updateParameters).toHaveBeenCalledWith({ mode: "preview" });

    result.current.onOpenPreview(1, "s2", null);
    expect((api.addPanel as ReturnType<typeof vi.fn>).mock.calls[1][0].title).toBe(
      "Browser · Preview",
    );
  });

  it("preserves target identity when reopening a named preview", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });
    result.current.onOpenPreview(1, "target-slug", null, "Docker web");
    const panel = api.getPanel("browser-preview-target-slug")!;
    result.current.onOpenPreview(1, "target-slug", null, "Docker web");
    expect(panel.api.updateParameters).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 1,
        previewSlug: "target-slug",
        targetName: "Docker web",
        targetRev: expect.any(Number),
      }),
    );
    expect(api.addPanel).toHaveBeenCalledTimes(1);
  });

  it("no-ops without a dockview api and maximizes on a phone", () => {
    const { result } = setup({ dockviewApi: null });
    expect(() => result.current.onOpenPreview(1, "s1", "x")).not.toThrow();
    const api = mockDockviewApi();
    const phone = setup({ dockviewApi: api, layout: PHONE_LAYOUT });
    phone.result.current.onOpenPreview(1, "s1", "x");
    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });
});

// #3372, decision 2: below 1100px every preview entry point opens the rail's
// Browser view in Preview on its target, and no pane.
const BAND_QUERY: Record<"phone" | "rails-full" | "rails-halves" | "desktop-narrow", string> = {
  phone: "(max-width: 699.98px)",
  "rails-full": "(min-width: 700px) and (max-width: 799.98px)",
  "rails-halves": "(min-width: 800px) and (max-width: 1099.98px)",
  "desktop-narrow": "(min-width: 1100px) and (max-width: 1279.98px)",
};

function atBand(band: keyof typeof BAND_QUERY) {
  layoutMode = "auto";
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({ matches: query === BAND_QUERY[band], media: query })),
  );
}

describe("usePanelOpener — previews below 1100px open the rail's Browser view (#3372)", () => {
  afterEach(() => vi.unstubAllGlobals());

  describe.each(["rails-halves", "rails-full", "phone"] as const)("in %s", (band) => {
    beforeEach(() => atBand(band));

    it("the project's preview (Dock, Inbox, picker's default)", () => {
      const api = mockDockviewApi();
      const { result } = setup({ dockviewApi: api });
      result.current.onOpenBrowser(2);
      expect(openRailBrowserPreview).toHaveBeenCalledWith(null, 2);
      expect(api.addPanel).not.toHaveBeenCalled();
      expect(setViewMode).toHaveBeenCalledWith("list");
    });

    it("a saved URL from the palette", () => {
      const api = mockDockviewApi();
      const { result } = setup({ dockviewApi: api });
      result.current.onOpenBrowserUrl(1, "https://example.com/", "Example");
      expect(openRailBrowserPreview).toHaveBeenCalledWith(
        { kind: "external", url: "https://example.com/", projectId: 1 },
        1,
      );
      expect(api.addPanel).not.toHaveBeenCalled();
    });

    it("a blank preview, on whatever project the rail follows", () => {
      const api = mockDockviewApi();
      const { result } = setup({ dockviewApi: api });
      result.current.onOpenBlankBrowser();
      expect(openRailBrowserPreview).toHaveBeenCalledWith({ kind: "external" });
      expect(api.addPanel).not.toHaveBeenCalled();
    });

    it("a branch or PR preview, and a named target from the picker", () => {
      const api = mockDockviewApi();
      const { result } = setup({ dockviewApi: api });
      result.current.onOpenPreview(1, "s1", "feat/x");
      expect(openRailBrowserPreview).toHaveBeenLastCalledWith(
        { projectId: 1, previewSlug: "s1", targetName: undefined },
        1,
      );
      result.current.onOpenPreview(1, "t1", null, "Docker web");
      expect(openRailBrowserPreview).toHaveBeenLastCalledWith(
        { projectId: 1, previewSlug: "t1", targetName: "Docker web" },
        1,
      );
      expect(api.addPanel).not.toHaveBeenCalled();
    });

    it("works before the grid exists", () => {
      const { result } = setup({ dockviewApi: null });
      result.current.onOpenBrowser(1);
      expect(openRailBrowserPreview).toHaveBeenCalledWith(null, 1);
    });
  });

  it("from 1100px a preview stays a grid pane", () => {
    atBand("desktop-narrow");
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });
    result.current.onOpenPreview(1, "s1", "feat/x");
    result.current.onOpenBlankBrowser();
    expect(api.addPanel).toHaveBeenCalledTimes(2);
    expect(openRailBrowserPreview).not.toHaveBeenCalled();
  });
});

// #3373 — ⇄ can open another address in a preview pane. An opener that
// focuses that pane asked for the pane's own target, so it resets it.
describe("usePanelOpener — a preview pane ⇄ retargeted (#3373)", () => {
  function withParams(api: DockviewApi, id: string, params: Record<string, unknown>) {
    const panel = api.getPanel(id)!;
    (panel.api as unknown as { getParameters: () => unknown }).getParameters = () => params;
    return panel;
  }

  it("onOpenPreview resets a pane that ⇄ pointed at an external address", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });
    result.current.onOpenPreview(1, "s1", "feat/x");
    const panel = withParams(api, "browser-preview-s1", {
      projectId: 1,
      kind: "external",
      url: "https://example.com/",
    });
    result.current.onOpenPreview(1, "s1", "feat/x");
    expect(panel.api.updateParameters).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: "preview",
        projectId: 1,
        previewSlug: "s1",
        kind: undefined,
        url: undefined,
        previewRev: expect.any(Number),
      }),
    );
  });

  it("onOpenBrowser resets the project's pane, and leaves one showing its preview alone", () => {
    const api = mockDockviewApi();
    const { result } = setup({ dockviewApi: api });
    result.current.onOpenBrowser(1);
    const panel = withParams(api, "browser-1", { projectId: 1 });
    result.current.onOpenBrowser(1);
    expect(panel.api.updateParameters).toHaveBeenLastCalledWith({ mode: "preview" });
    withParams(api, "browser-1", { projectId: 1, previewSlug: "br", previewPath: "/x" });
    result.current.onOpenBrowser(1);
    expect(panel.api.updateParameters).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: "preview",
        previewSlug: undefined,
        previewPath: undefined,
        previewRev: expect.any(Number),
      }),
    );
  });
});

// @vitest-environment jsdom
// The panel openers: sessions (and their phone/tablet positioning), the
// timeline, browser, device, task-detail, project and file panels, plus
// closing and dropping them. Its siblings, split out of this file by concern
// (#3699): panelUtils.layout (persisted-layout stripping, presentation and
// group sizing) and panelUtils.queries (the pure derivations over panels,
// sessions and children); the shared doubles live in
// ./test/panelUtilsFixtures.ts.
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  openSessionPanel,
  openTimelinePanel,
  openBrowserPanePanel,
  openDevicePanel,
  openTaskDetailPanel,
  openOrFocusProjectPanel,
  openFileEditorPanel,
  openFileOnlyPanel,
  closeFilePanelsUnder,
  filePanelId,
  openExternalFilePanel,
  closeLegacyPanels,
  dropSessionPanel,
} from "./panelUtils.js";
import type { DockviewGroupPanel } from "dockview-react";
import type { Device } from "./api/index.js";
import {
  mockGroup,
  mockDockviewApi,
  PROJECTS,
  DESKTOP_LAYOUT,
  PHONE_LAYOUT,
  TABLET_LAYOUT,
  EXISTING_SESSION,
  NEW_SESSION,
  SESSION_NO_PROJECT,
  makeTask,
} from "./test/panelUtilsFixtures.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openSessionPanel", () => {
  it("focuses an existing panel without creating a new one", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} });
    const existing = api.getPanel("session-1")!;
    existing.api.setActive = vi.fn();

    openSessionPanel(api, EXISTING_SESSION, DESKTOP_LAYOUT, PROJECTS);

    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    expect(api.addPanel).toHaveBeenCalledTimes(1); // only the setup call
  });

  it("docks full-screen into an empty workspace (issue #121)", () => {
    const api = mockDockviewApi();

    openSessionPanel(api, NEW_SESSION, DESKTOP_LAYOUT, PROJECTS);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "session-2",
        position: { direction: "right" },
      }),
    );
    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(addCall).not.toHaveProperty("floating");
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("floats (peeks) when a tiled panel already exists, sized above the terminal floor", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} }); // tiled

    openSessionPanel(api, NEW_SESSION, DESKTOP_LAYOUT, PROJECTS);

    // An explicit size, not dockview's own 300x300 default (constants.js) —
    // that comes out under pty-manager.ts's MIN_TERMINAL_COLS/ROWS floor at
    // the terminal's default fontSize, which is exactly what made a
    // freshly-floated session ignore keyboard input (issue: small panes/
    // floating windows ignoring input). See desktopPositioning's own comment
    // in panelUtils.ts for the derivation.
    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "session-2",
        floating: { width: 720, height: 460 },
      }),
    );
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("does not float on mobile; maximizes instead", () => {
    const api = mockDockviewApi();

    openSessionPanel(api, NEW_SESSION, PHONE_LAYOUT, PROJECTS);

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(addCall.id).toBe("session-2");
    expect(addCall).not.toHaveProperty("floating");
    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });

  it("creates a panel with the session command as title", () => {
    const api = mockDockviewApi();

    openSessionPanel(api, NEW_SESSION, DESKTOP_LAYOUT, PROJECTS);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining("codex"),
      }),
    );
  });

  it("handles a session with no matching project gracefully", () => {
    const api = mockDockviewApi();

    openSessionPanel(api, SESSION_NO_PROJECT, DESKTOP_LAYOUT, PROJECTS);

    expect(api.addPanel).toHaveBeenCalledTimes(1);
  });

  // Bug fix (independent review) — refocusing an "existing" panel on mobile
  // used to call `api.maximizeGroup(existing)` unconditionally. A panel
  // opened on desktop (where a tiled panel already existing floats every
  // later one — desktopPositioning above) stays floating across a later
  // breakpoint crossing into mobile (applyLayoutPresentation deliberately
  // never re-tiles it — panelUtils.ts's own comment), so reopening that
  // exact panel while mobile hit `maximizeGroup` on a floating panel and
  // threw the same way applyLayoutPresentation's pre-fix bug did.
  it("does not crash refocusing an existing FLOATING panel on mobile", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {}, floating: {} });
    const existing = api.getPanel("session-1")!;
    existing.api.setActive = vi.fn();

    expect(() => openSessionPanel(api, EXISTING_SESSION, PHONE_LAYOUT, PROJECTS)).not.toThrow();

    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });
});

// #1440 (b) — phonePositioning itself isn't exported (a private helper
// alongside desktopPositioning/tabletPositioning), exercised the same
// indirect way through openSessionPanel with a phone LayoutContext.
describe("phonePositioning (via openSessionPanel)", () => {
  it("bare-adds into activeGroup when it's tiled (the pre-#1440 default)", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} });
    (api as unknown as { activeGroup: DockviewGroupPanel }).activeGroup = mockGroup(
      "group-1",
      "grid",
    );

    openSessionPanel(api, NEW_SESSION, PHONE_LAYOUT, PROJECTS);

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[1][0];
    expect(addCall.id).toBe("session-2");
    expect(addCall).not.toHaveProperty("position");
    expect(addCall).not.toHaveProperty("floating");
  });

  it("targets the first tiled panel instead of a bare add when activeGroup is floating", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} }); // tiled
    (api as unknown as { activeGroup: DockviewGroupPanel }).activeGroup = mockGroup(
      "float-group",
      "floating",
    );

    openSessionPanel(api, NEW_SESSION, PHONE_LAYOUT, PROJECTS);

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[1][0];
    expect(addCall.id).toBe("session-2");
    expect(addCall).toEqual(
      expect.objectContaining({
        position: {
          referencePanel: expect.objectContaining({ id: "session-1" }),
          direction: "within",
        },
      }),
    );
    expect(addCall).not.toHaveProperty("floating");
    // Phone's own single-maximized-group model still applies on top.
    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });

  it("still bare-adds (docks full-screen) when there's no activeGroup and nothing tiled", () => {
    const api = mockDockviewApi();

    openSessionPanel(api, NEW_SESSION, PHONE_LAYOUT, PROJECTS);

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(addCall).not.toHaveProperty("position");
    expect(addCall).not.toHaveProperty("floating");
  });
});

// Tablet tier plan, PR 4 — tabletPositioning itself isn't exported (a
// private helper alongside desktopPositioning), so this exercises it the
// same indirect way desktopPositioning's own float-vs-dock behavior is
// covered above: through openSessionPanel with a tablet LayoutContext.
// Pre-populates `api`'s existing panels via real addPanel() calls (each
// carrying an explicit `group: { id }` override — mockDockviewApi's own
// addPanel mock spreads its options onto the returned mock panel) so
// tabletPositioning's own group.id-based counting has something to count.
describe("tabletPositioning (via openSessionPanel)", () => {
  it("docks as a new column when under the cap", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} });
    (api.getPanel("session-1") as unknown as { group: { id: string } }).group = { id: "group-1" };

    openSessionPanel(api, NEW_SESSION, TABLET_LAYOUT, PROJECTS);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "session-2", position: { direction: "right" } }),
    );
    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[1][0];
    expect(addCall).not.toHaveProperty("floating");
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("docks as a tab into a tiled group once the cap is reached", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} });
    (api.getPanel("session-1") as unknown as { group: { id: string } }).group = { id: "group-1" };
    api.addPanel({ id: "session-3", component: "terminal", params: {} });
    (api.getPanel("session-3") as unknown as { group: { id: string } }).group = { id: "group-2" };

    openSessionPanel(api, NEW_SESSION, TABLET_LAYOUT, PROJECTS);

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[2][0];
    expect(addCall.id).toBe("session-2");
    // Independent review — no `activePanel` set here, so this falls back to
    // the first tiled panel (session-1), same fallback
    // applyLayoutPresentation itself uses to pick a maximize target. An
    // explicit `referencePanel`, not a bare add relying on dockview's own
    // `activeGroup` default — see tabletPositioning's own comment on why
    // that ambiguity is exactly what the next test below exploits.
    expect(addCall).toEqual(
      expect.objectContaining({
        position: {
          referencePanel: expect.objectContaining({ id: "session-1" }),
          direction: "within",
        },
      }),
    );
    expect(addCall).not.toHaveProperty("floating");
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  // Bug fix (independent review) — the at-cap branch used to return a bare
  // `{}`, relying on dockview's own default of attaching to
  // `api.activeGroup`. That default is not always tiled: a workspace
  // narrowed from desktop width into tablet range can have a floating
  // group as `activeGroup` (applyLayoutPresentation's tablet branch never
  // closes or re-tiles pre-existing floats — only phone's own single-pane
  // maximize path ever interacts with floating panels at all). A bare add
  // there tabbed the new panel into that FLOATING group, reintroducing the
  // exact floating-window touch interaction the "never floats on tablet"
  // test above exists to rule out.
  it("docks into a tiled group, not a floating activePanel/activeGroup, once the cap is reached", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} });
    (api.getPanel("session-1") as unknown as { group: { id: string } }).group = { id: "group-1" };
    api.addPanel({ id: "session-3", component: "terminal", params: {} });
    (api.getPanel("session-3") as unknown as { group: { id: string } }).group = { id: "group-2" };
    // Simulates the narrowed-from-desktop scenario: activePanel is a
    // leftover floating panel, not one of the two tiled groups above.
    api.addPanel({ id: "floating-1", component: "terminal", params: {}, floating: {} });
    (api as unknown as { activePanel: unknown }).activePanel = api.getPanel("floating-1");

    openSessionPanel(api, NEW_SESSION, TABLET_LAYOUT, PROJECTS);

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[3][0];
    expect(addCall.id).toBe("session-2");
    expect(addCall).toEqual(
      expect.objectContaining({
        position: {
          referencePanel: expect.objectContaining({ id: "session-1" }),
          direction: "within",
        },
      }),
    );
    expect(addCall).not.toHaveProperty("floating");
  });

  it("counts a group already holding two tabs as ONE column, not two, against the cap", () => {
    const api = mockDockviewApi();
    // Both panels share the same group id — one prior open, tabbed by the
    // user (or PR 1's now-scrollable strip), not two separate columns.
    api.addPanel({ id: "session-1", component: "terminal", params: {} });
    (api.getPanel("session-1") as unknown as { group: { id: string } }).group = { id: "group-1" };
    api.addPanel({ id: "session-3", component: "terminal", params: {} });
    (api.getPanel("session-3") as unknown as { group: { id: string } }).group = { id: "group-1" };

    openSessionPanel(api, NEW_SESSION, TABLET_LAYOUT, PROJECTS);

    // Only 1 distinct group so far (< cap 2) -> still docks as its own
    // column, not a tab.
    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "session-2", position: { direction: "right" } }),
    );
  });

  it("never floats on tablet, even under the cap — no floating-window touch interaction", () => {
    const api = mockDockviewApi();

    openSessionPanel(api, NEW_SESSION, TABLET_LAYOUT, PROJECTS);

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(addCall).not.toHaveProperty("floating");
  });
});

describe("openTimelinePanel", () => {
  it("focuses an existing timeline panel without creating a new one", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "timeline-1", component: "timeline", params: {} });
    const existing = api.getPanel("timeline-1")!;
    existing.api.setActive = vi.fn();

    openTimelinePanel(api, EXISTING_SESSION, DESKTOP_LAYOUT);

    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    expect(api.addPanel).toHaveBeenCalledTimes(1); // only the setup call
  });

  it("docks full-screen into an empty workspace, same as openSessionPanel", () => {
    const api = mockDockviewApi();

    openTimelinePanel(api, NEW_SESSION, DESKTOP_LAYOUT);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "timeline-2",
        component: "timeline",
        params: { sessionIds: [2] },
        position: { direction: "right" },
      }),
    );
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("floats (peeks) when a tiled panel already exists", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} }); // tiled

    openTimelinePanel(api, NEW_SESSION, DESKTOP_LAYOUT);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "timeline-2", floating: { width: 720, height: 460 } }),
    );
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("does not float on mobile (per matchMedia); maximizes instead", () => {
    const api = mockDockviewApi();

    openTimelinePanel(api, NEW_SESSION, PHONE_LAYOUT);

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(addCall.id).toBe("timeline-2");
    expect(addCall).not.toHaveProperty("floating");
    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });

  it("titles the panel using the session's name, falling back to its command", () => {
    const api = mockDockviewApi();

    openTimelinePanel(api, NEW_SESSION, DESKTOP_LAYOUT);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("codex") }),
    );
  });
});

describe("openBrowserPanePanel", () => {
  it("focuses an existing browser pane without creating a new one", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "browserPane-1", component: "browserPane", params: {} });
    const existing = api.getPanel("browserPane-1")!;
    existing.api.setActive = vi.fn();

    openBrowserPanePanel(api, EXISTING_SESSION, DESKTOP_LAYOUT);

    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    expect(api.addPanel).toHaveBeenCalledTimes(1); // only the setup call
  });

  it("docks full-screen into an empty workspace, same as openSessionPanel/openTimelinePanel", () => {
    const api = mockDockviewApi();

    openBrowserPanePanel(api, NEW_SESSION, DESKTOP_LAYOUT);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "browserPane-2",
        component: "browserPane",
        params: { sessionId: 2 },
        position: { direction: "right" },
      }),
    );
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("floats (peeks) when a tiled panel already exists", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} }); // tiled

    openBrowserPanePanel(api, NEW_SESSION, DESKTOP_LAYOUT);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "browserPane-2", floating: { width: 720, height: 460 } }),
    );
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("does not float on mobile (per matchMedia); maximizes instead", () => {
    const api = mockDockviewApi();

    openBrowserPanePanel(api, NEW_SESSION, PHONE_LAYOUT);

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(addCall.id).toBe("browserPane-2");
    expect(addCall).not.toHaveProperty("floating");
    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });

  it("titles the panel using the session's name, falling back to its command", () => {
    const api = mockDockviewApi();

    openBrowserPanePanel(api, NEW_SESSION, DESKTOP_LAYOUT);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("codex") }),
    );
  });
});

describe("openDevicePanel (PR #1324)", () => {
  const TEST_DEVICE: Device = {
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

  it("focuses an existing panel when already open", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "device-1", component: "device", params: { deviceId: 1 } });
    const existing = api.getPanel("device-1")!;
    existing.api.setActive = vi.fn();

    openDevicePanel(api, TEST_DEVICE, DESKTOP_LAYOUT);

    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
  });

  it("adds a panel with id, component, and title", () => {
    const api = mockDockviewApi();

    openDevicePanel(api, TEST_DEVICE, DESKTOP_LAYOUT);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "device-1",
        component: "device",
        title: "My Pixel",
        params: { deviceId: 1, platform: "android" },
      }),
    );
  });

  it("carries the device's platform in the panel params (#3540)", () => {
    const api = mockDockviewApi();

    openDevicePanel(api, { ...TEST_DEVICE, platform: "ios" }, DESKTOP_LAYOUT);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ params: { deviceId: 1, platform: "ios" } }),
    );
  });

  it("falls back to avdName when name is null", () => {
    const api = mockDockviewApi();

    openDevicePanel(api, { ...TEST_DEVICE, name: null }, DESKTOP_LAYOUT);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "pixel_7",
      }),
    );
  });

  it("falls back to serial when name and avdName are both null (a physical device)", () => {
    const api = mockDockviewApi();
    const physicalDevice: Device = {
      ...TEST_DEVICE,
      name: null,
      kind: "physical",
      avdName: null,
      serial: "192.168.1.23:37251",
    };

    openDevicePanel(api, physicalDevice, DESKTOP_LAYOUT);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "192.168.1.23:37251",
      }),
    );
  });

  it("maximizes when opened on phone layout", () => {
    const api = mockDockviewApi();

    openDevicePanel(api, TEST_DEVICE, PHONE_LAYOUT);

    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });

  it("maximizes an existing panel when focused on phone layout", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "device-1", component: "device", params: { deviceId: 1 } });
    const existing = api.getPanel("device-1")!;
    existing.api.setActive = vi.fn();

    openDevicePanel(api, TEST_DEVICE, PHONE_LAYOUT);

    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });
});

// Phase 6 (6.5/#218) — same open-or-focus/float-if-tiled shape as
// openTimelinePanel above, called from TasksPanelWrapper via
// props.containerApi.
describe("openTaskDetailPanel", () => {
  it("focuses an existing task detail panel without creating a new one", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "task-popout-1", component: "task-popout", params: {} });
    const existing = api.getPanel("task-popout-1")!;
    existing.api.setActive = vi.fn();

    openTaskDetailPanel(api, makeTask({ id: 1 }), DESKTOP_LAYOUT);

    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    expect(api.addPanel).toHaveBeenCalledTimes(1); // only the setup call
  });

  it("docks full-screen into an empty workspace, same as openTimelinePanel", () => {
    const api = mockDockviewApi();

    openTaskDetailPanel(api, makeTask({ id: 2, title: "Add widget" }), DESKTOP_LAYOUT);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "task-popout-2",
        component: "task-popout",
        params: { taskId: 2 },
        title: "Task: Add widget",
        position: { direction: "right" },
      }),
    );
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });
});

// PR 34h — generalizes the six near-identical project-scoped `onOpen*`
// callbacks App.tsx used to declare inline (GitHub, Git, Agent Rules, Dock
// Config, Skills, Browser). Same open-or-focus/float-if-tiled shape as
// openTaskDetailPanel above, keyed by project id with a config table instead
// of six hardcoded copies.
describe("openOrFocusProjectPanel", () => {
  const GITHUB_CONFIG = { kind: "github", titleLabel: "GitHub", applyDesktopPositioning: true };

  it("focuses an existing panel without creating a new one (desktop)", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "github-1", component: "github", params: {} });
    const existing = api.getPanel("github-1")!;
    existing.api.setActive = vi.fn();

    openOrFocusProjectPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, GITHUB_CONFIG);

    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    expect(api.maximizeGroup).not.toHaveBeenCalled();
    expect(api.addPanel).toHaveBeenCalledTimes(1); // only the setup call
  });

  it("focuses an existing panel and maximizes it on mobile", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "github-1", component: "github", params: {} });
    const existing = api.getPanel("github-1")!;

    openOrFocusProjectPanel(api, 1, PROJECTS, PHONE_LAYOUT, GITHUB_CONFIG);

    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    expect(api.maximizeGroup).toHaveBeenCalledWith(existing);
  });

  it("docks full-screen into an empty workspace, titled from the matching project", () => {
    const api = mockDockviewApi();

    openOrFocusProjectPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, GITHUB_CONFIG);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "github-1",
        component: "github",
        title: "GitHub: project-alpha",
        params: { projectId: 1 },
        position: { direction: "right" },
      }),
    );
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("floats (peeks) when a tiled panel already exists", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} }); // tiled

    openOrFocusProjectPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, GITHUB_CONFIG);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "github-1", floating: { width: 720, height: 460 } }),
    );
  });

  it("does not float on mobile when creating a new panel; maximizes instead", () => {
    const api = mockDockviewApi();

    openOrFocusProjectPanel(api, 1, PROJECTS, PHONE_LAYOUT, GITHUB_CONFIG);

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(addCall).not.toHaveProperty("floating");
    expect(addCall).not.toHaveProperty("position");
    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });

  it("falls back to the bare label when no matching project is found", () => {
    const api = mockDockviewApi();

    openOrFocusProjectPanel(api, 999, PROJECTS, DESKTOP_LAYOUT, GITHUB_CONFIG);

    expect(api.addPanel).toHaveBeenCalledWith(expect.objectContaining({ title: "GitHub" }));
  });

  it("derives the panel id/component from `kind`, distinctly per panel type", () => {
    const api = mockDockviewApi();

    openOrFocusProjectPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, {
      kind: "dock-config",
      titleLabel: "Dock",
      applyDesktopPositioning: true,
    });

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "dock-config-1", component: "dock-config" }),
    );
  });

  // Regression guard for onOpenBrowser's pre-existing asymmetry (see this
  // config field's own doc comment in panelUtils.ts): with
  // applyDesktopPositioning: false, a newly-created desktop panel gets
  // neither `floating` nor `position` — even when a tiled panel already
  // exists, unlike every other panel kind.
  it("applyDesktopPositioning: false omits both floating and position, even with a tiled panel present", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} }); // tiled

    openOrFocusProjectPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, {
      kind: "browser",
      titleLabel: "Preview",
      applyDesktopPositioning: false,
    });

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[1][0];
    expect(addCall).not.toHaveProperty("floating");
    expect(addCall).not.toHaveProperty("position");
  });

  // Issue #1452 — applyDesktopPositioning: false (the Browser pane's real
  // config, BROWSER_CONFIG in usePanelOpener.ts) used to gate ALL tiers,
  // which meant phonePositioning's float-avoidance fix (#1450) never
  // reached the Browser pane: a bare add on phone landed right back inside
  // a stranded floating activeGroup. Phone now gets its own gate,
  // independent of applyDesktopPositioning, so this must still position
  // explicitly even with the config that suppresses desktop/tablet.
  it("phone: still targets a tiled panel when activeGroup is floating, even with applyDesktopPositioning: false", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} }); // tiled
    (api as unknown as { activeGroup: DockviewGroupPanel }).activeGroup = mockGroup(
      "float-group",
      "floating",
    );

    openOrFocusProjectPanel(api, 1, PROJECTS, PHONE_LAYOUT, {
      kind: "browser",
      titleLabel: "Preview",
      applyDesktopPositioning: false,
    });

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[1][0];
    expect(addCall).toEqual(
      expect.objectContaining({
        position: {
          referencePanel: expect.objectContaining({ id: "session-1" }),
          direction: "within",
        },
      }),
    );
    expect(addCall).not.toHaveProperty("floating");
    expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
  });

  // Tablet still must be suppressed by applyDesktopPositioning: false — the
  // phone-specific gate above must not accidentally widen to tablet too.
  it("tablet: applyDesktopPositioning: false still suppresses positioning (bare add)", () => {
    const api = mockDockviewApi();

    openOrFocusProjectPanel(api, 1, PROJECTS, TABLET_LAYOUT, {
      kind: "browser",
      titleLabel: "Preview",
      applyDesktopPositioning: false,
    });

    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(addCall).not.toHaveProperty("floating");
    expect(addCall).not.toHaveProperty("position");
  });
});

describe("closeLegacyPanels", () => {
  it("closes a restored legacy panel and reports it closed", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "tasks", component: "tasks", params: {} });
    const panel = api.getPanel("tasks")!;

    const closed = closeLegacyPanels(api);

    expect(closed).toBe(true);
    expect(panel.api.close).toHaveBeenCalledTimes(1);
  });

  it("closes retired git and github panels by component kind, whatever their per-project id", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "git-3", component: "git", params: { projectId: 3 } });
    api.addPanel({ id: "git-9", component: "git", params: { projectId: 9 } });
    api.addPanel({ id: "github-3", component: "github", params: { projectId: 3 } });
    for (const p of api.panels) {
      (p.api as unknown as { component: string }).component = (
        p as unknown as { component: string }
      ).component;
    }

    const swept: unknown[] = [];
    const closed = closeLegacyPanels(api, (kind, projectId) => swept.push([kind, projectId]));

    expect(closed).toBe(true);
    expect(swept).toEqual([
      ["git", 3],
      ["git", 9],
      ["github", 3],
    ]);
    expect(api.getPanel("git-3")!.api.close).toHaveBeenCalledTimes(1);
    expect(api.getPanel("git-9")!.api.close).toHaveBeenCalledTimes(1);
    expect(api.getPanel("github-3")!.api.close).toHaveBeenCalledTimes(1);
  });

  // #3406 — the retired Project panel and the five setup panels it replaced
  // join the same by-kind sweep. Whether a swept kind opens anything is the
  // caller's call (useWorkspacePersistence opens nothing for these).
  it.each([
    "project-hub",
    "agent-rules",
    "project-briefing",
    "project-setup",
    "dock-config",
    "skills",
  ])("sweeps a retired %s panel by kind and reports it, like git/github", (kind) => {
    const api = mockDockviewApi();
    api.addPanel({ id: `${kind}-4`, component: kind, params: { projectId: 4 } });
    api.addPanel({ id: "file-editor-4", component: "file-editor", params: { projectId: 4 } });
    for (const p of api.panels) {
      (p.api as unknown as { component: string }).component = (
        p as unknown as { component: string }
      ).component;
    }
    const onRetired = vi.fn();

    const closed = closeLegacyPanels(api, onRetired);

    expect(closed).toBe(true);
    expect(api.getPanel(`${kind}-4`)!.api.close).toHaveBeenCalledTimes(1);
    expect(api.getPanel("file-editor-4")!.api.close).not.toHaveBeenCalled();
    expect(onRetired).toHaveBeenCalledWith(kind, 4);
  });

  it("is a no-op and reports false when no legacy panel is present", () => {
    const api = mockDockviewApi();

    const closed = closeLegacyPanels(api);

    expect(closed).toBe(false);
    expect(api.getPanel).toHaveBeenCalledWith("tasks");
  });

  // #2963 — a saved `task-detail-<id>` is not a project panel. Close it and
  // report the task (params, else the id) plus whether it was active, so the
  // restore can open one of them in the sidebar. Pop-out still uses this
  // kind; the sweep only runs on restore.
  it("sweeps restored task-detail panels and reports each task id", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "task-detail-4", component: "task-detail", params: { taskId: 4 } });
    api.addPanel({ id: "task-detail-9", component: "task-detail", params: {} });
    api.addPanel({ id: "task-detail-nope", component: "task-detail", params: {} });
    api.addPanel({ id: "task-popout-4", component: "task-popout", params: { taskId: 4 } });
    api.addPanel({ id: "session-1", component: "terminal", params: { sessionId: 1 } });
    for (const p of api.panels) {
      const src = p as unknown as { component: string };
      (p.api as unknown as { component: string }).component = src.component;
    }
    (api.getPanel("task-detail-4")!.api as unknown as { isActive: boolean }).isActive = true;
    const swept: unknown[] = [];

    const closed = closeLegacyPanels(api, undefined, (taskId, active) =>
      swept.push([taskId, active]),
    );

    expect(closed).toBe(true);
    expect(swept).toEqual([
      [4, true],
      [9, false],
    ]);
    expect(api.getPanel("task-detail-4")!.api.close).toHaveBeenCalledTimes(1);
    expect(api.getPanel("task-detail-9")!.api.close).toHaveBeenCalledTimes(1);
    expect(api.getPanel("task-detail-nope")!.api.close).toHaveBeenCalledTimes(1);
    expect(api.getPanel("task-popout-4")!.api.close).not.toHaveBeenCalled();
    expect(api.getPanel("session-1")!.api.close).not.toHaveBeenCalled();
  });
});

describe("dropSessionPanel", () => {
  it("focuses an existing panel", () => {
    const api = mockDockviewApi();
    const target = null;
    api.addPanel({ id: "session-2", component: "terminal", params: {} });
    const existing = api.getPanel("session-2")!;
    existing.api.setActive = vi.fn();

    dropSessionPanel(api, NEW_SESSION, PROJECTS, target);

    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    expect(api.addPanel).toHaveBeenCalledTimes(1);
  });

  it("docks into the grid when dropped on empty space (issue #121)", () => {
    const api = mockDockviewApi();

    dropSessionPanel(api, NEW_SESSION, PROJECTS, null);

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "session-2",
        position: { direction: "right" },
      }),
    );
    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(addCall).not.toHaveProperty("floating");
  });

  it("docks into the grid when the drop target is a floating group, not floats onto it", () => {
    const api = mockDockviewApi();
    const floatingGroup = mockGroup("float-group-1", "floating");

    dropSessionPanel(api, NEW_SESSION, PROJECTS, {
      group: floatingGroup,
      location: "content",
      position: "center",
    });

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "session-2",
        position: { direction: "right" },
      }),
    );
    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(addCall).not.toHaveProperty("floating");
  });

  it("adds a panel within a group when dropped on the center", () => {
    const api = mockDockviewApi();
    const group = mockGroup("group-1");

    dropSessionPanel(api, NEW_SESSION, PROJECTS, {
      group,
      location: "content",
      position: "center",
    });

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "session-2",
        position: { referenceGroup: group, direction: "within" },
      }),
    );
  });

  it("adds a panel on the edge of a group with the correct direction", () => {
    const api = mockDockviewApi();
    const group = mockGroup("group-1");

    dropSessionPanel(api, NEW_SESSION, PROJECTS, {
      group,
      location: "edge",
      position: "right",
    });

    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "session-2",
      }),
    );
    const addCall = (api.addPanel as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(addCall.position.referenceGroup).toBe(group);
    expect(addCall.position.direction).toBe("right");
  });
});

describe("filePanelId / openFileOnlyPanel / closeFilePanelsUnder", () => {
  it("keeps one panel per file per checkout, and no file name can fake the session segment", () => {
    expect(filePanelId(1, "src/a.ts")).toBe("file-1-src%2Fa.ts");
    expect(filePanelId(1, "src/a.ts", 5)).toBe("file-1-@5-src%2Fa.ts");
    // a project file literally named "@5-x" can't collide with session 5's "x"
    expect(filePanelId(1, "@5-x")).not.toBe(filePanelId(1, "x", 5));
    expect(filePanelId(1, "s5-x")).not.toBe(filePanelId(1, "x", 5));
  });

  it("opens an editor-only panel carrying the session root", () => {
    const api = mockDockviewApi();
    openFileOnlyPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, "src/a.ts", 9);
    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "file-1-@9-src%2Fa.ts",
        component: "file-editor",
        title: "a.ts — project-alpha",
        params: expect.objectContaining({
          projectId: 1,
          path: "src/a.ts",
          sessionId: 9,
          mode: "editor",
        }),
      }),
    );
  });

  it("focuses the existing panel for the same file and checkout instead of opening another", () => {
    const api = mockDockviewApi();
    openFileOnlyPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, "a.ts");
    const existing = api.getPanel("file-1-a.ts")!;
    openFileOnlyPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, "a.ts");
    expect(api.addPanel).toHaveBeenCalledTimes(1);
    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    // the same path in a worktree is a different file: its own panel
    openFileOnlyPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, "a.ts", 9);
    expect(api.addPanel).toHaveBeenCalledTimes(2);
  });

  it("maximizes a re-focused panel on phone", () => {
    const api = mockDockviewApi();
    openFileOnlyPanel(api, 1, PROJECTS, PHONE_LAYOUT, "a.ts");
    const existing = api.getPanel("file-1-a.ts")!;
    openFileOnlyPanel(api, 1, PROJECTS, PHONE_LAYOUT, "a.ts");
    expect(api.maximizeGroup).toHaveBeenCalledWith(existing);
  });

  it("closes the panel for a path, and for everything under a folder, in that checkout only", () => {
    const api = mockDockviewApi();
    for (const [path, sid] of [
      ["src/a.ts", undefined],
      ["src/deep/b.ts", undefined],
      ["src2/c.ts", undefined],
      ["src/a.ts", 9],
    ] as const) {
      openFileOnlyPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, path, sid);
    }
    openFileOnlyPanel(api, 2, PROJECTS, DESKTOP_LAYOUT, "src/a.ts");
    closeFilePanelsUnder(api, 1, "src");
    const closed = (id: string) =>
      (api.getPanel(id)!.api.close as ReturnType<typeof vi.fn>).mock.calls.length > 0;
    expect(closed("file-1-src%2Fa.ts")).toBe(true);
    expect(closed("file-1-src%2Fdeep%2Fb.ts")).toBe(true);
    expect(closed("file-1-src2%2Fc.ts")).toBe(false); // sibling with the same prefix
    expect(closed("file-1-@9-src%2Fa.ts")).toBe(false); // the worktree's own copy
    expect(closed("file-2-src%2Fa.ts")).toBe(false); // another project
  });

  it("closes exactly one file's panel, and a worktree's when given its session", () => {
    const api = mockDockviewApi();
    openFileOnlyPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, "a.ts", 9);
    openFileOnlyPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, "a.ts");
    closeFilePanelsUnder(api, 1, "a.ts", 9);
    expect(
      (api.getPanel("file-1-@9-a.ts")!.api.close as ReturnType<typeof vi.fn>).mock.calls,
    ).toHaveLength(1);
    expect(
      (api.getPanel("file-1-a.ts")!.api.close as ReturnType<typeof vi.fn>).mock.calls,
    ).toHaveLength(0);
  });
});

describe("openFileEditorPanel", () => {
  it("opens a new file-editor panel with the path and session root", () => {
    const api = mockDockviewApi();
    openFileEditorPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, {
      path: "src/a.ts",
      sessionId: 9,
      line: 42,
    });
    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "file-editor-1",
        component: "file-editor",
        title: "Files: project-alpha",
        params: expect.objectContaining({
          projectId: 1,
          path: "src/a.ts",
          sessionId: 9,
          line: 42,
        }),
      }),
    );
  });

  it("falls back to a bare title for an unknown project", () => {
    const api = mockDockviewApi();
    openFileEditorPanel(api, 99, PROJECTS, DESKTOP_LAYOUT, { path: "a" });
    expect(api.addPanel).toHaveBeenCalledWith(expect.objectContaining({ title: "Files" }));
  });

  it("re-targets and focuses an existing panel instead of opening a second", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "file-editor-1", component: "file-editor", params: {} });
    const existing = api.getPanel("file-editor-1")!;

    openFileEditorPanel(api, 1, PROJECTS, DESKTOP_LAYOUT, { path: ".env" });

    expect(api.addPanel).toHaveBeenCalledTimes(1);
    expect(existing.api.updateParameters).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 1, path: ".env", rev: expect.any(Number) }),
    );
    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("maximizes the re-targeted panel on phone", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "file-editor-1", component: "file-editor", params: {} });
    const existing = api.getPanel("file-editor-1")!;
    openFileEditorPanel(api, 1, PROJECTS, PHONE_LAYOUT, { path: "a" });
    expect(api.maximizeGroup).toHaveBeenCalledWith(existing);
  });
});

describe("openExternalFilePanel", () => {
  it("gives each re-open a strictly larger rev, even within one millisecond", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    try {
      const api = mockDockviewApi();
      openExternalFilePanel(api, 1, PROJECTS, DESKTOP_LAYOUT, { path: "/x/y.md" });
      const existing = api.getPanel(`external-file-1-${encodeURIComponent("/x/y.md")}`)!;
      openExternalFilePanel(api, 1, PROJECTS, DESKTOP_LAYOUT, { path: "/x/y.md", line: 1 });
      openExternalFilePanel(api, 1, PROJECTS, DESKTOP_LAYOUT, { path: "/x/y.md", line: 2 });
      const revs = vi
        .mocked(existing.api.updateParameters)
        .mock.calls.map(([p]) => (p as { rev: number }).rev);
      expect(revs).toHaveLength(2);
      expect(revs[1]).toBeGreaterThan(revs[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens one read-only viewer per path, titled by the file name", () => {
    const api = mockDockviewApi();
    openExternalFilePanel(api, 1, PROJECTS, DESKTOP_LAYOUT, {
      path: "~/.claude/plans/p.md",
      line: 3,
    });
    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `external-file-1-${encodeURIComponent("~/.claude/plans/p.md")}`,
        component: "external-file",
        title: "p.md — project-alpha",
        params: { projectId: 1, path: "~/.claude/plans/p.md", line: 3, rev: expect.any(Number) },
      }),
    );
  });

  it("opens a blank viewer when no path is given", () => {
    const api = mockDockviewApi();
    openExternalFilePanel(api, 99, PROJECTS, DESKTOP_LAYOUT, {});
    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "external-file-99-blank",
        title: "Open file",
        params: expect.objectContaining({ path: "" }),
      }),
    );
  });

  it("re-targets the existing panel for the same path instead of opening a second", () => {
    const api = mockDockviewApi();
    openExternalFilePanel(api, 1, PROJECTS, DESKTOP_LAYOUT, { path: "/x/y.md" });
    const existing = api.getPanel(`external-file-1-${encodeURIComponent("/x/y.md")}`)!;
    openExternalFilePanel(api, 1, PROJECTS, DESKTOP_LAYOUT, { path: "/x/y.md", line: 8 });
    expect(api.addPanel).toHaveBeenCalledTimes(1);
    expect(existing.api.updateParameters).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/x/y.md", line: 8, rev: expect.any(Number) }),
    );
    expect(existing.api.setActive).toHaveBeenCalledTimes(1);
  });
});

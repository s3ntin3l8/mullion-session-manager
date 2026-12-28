// @vitest-environment jsdom
// Persisted-layout stripping/serialization, layout presentation, and tiled
// group sizing/balancing. Split out of panelUtils.test.ts (#3699).
import { DockviewApi as RealDockviewApi, DockviewComponent } from "dockview-react";
import { sameArrangement } from "./lib/layoutArrangement.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  stripFloatingPanels,
  stripMaximizedNode,
  stripHiddenHeaders,
  stripEmptyHiddenGroups,
  stripSessionPanelTitles,
  reseedSessionPanelTitles,
  serializeForPersist,
  applyLayoutPresentation,
  snapshotTiledGroupWidths,
  restoreTiledGroupWidths,
  balanceSiblingsOf,
  canBalanceSiblingsOf,
  findParentBranch,
  otherTiledGroups,
} from "./panelUtils.js";
import type { DockviewApi, DockviewGroupPanel, SerializedDockview } from "dockview-react";
import { mockPanel, mockGroup, PROJECTS, EXISTING_SESSION } from "./test/panelUtilsFixtures.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("stripFloatingPanels", () => {
  const GRID_PANEL = { id: "session-1", contentComponent: "terminal", title: "alpha" };
  const FLOAT_PANEL_SINGLE = { id: "session-2", contentComponent: "terminal", title: "bravo" };
  const FLOAT_PANEL_GRID = { id: "session-3", contentComponent: "terminal", title: "charlie" };

  function makeSerialized(overrides?: {
    floatingGroups?: unknown[];
    activeGroup?: string;
    extraPanels?: Record<string, unknown>;
  }): SerializedDockview {
    const panels: Record<string, unknown> = {
      "session-1": GRID_PANEL,
      "session-2": FLOAT_PANEL_SINGLE,
      ...(overrides?.extraPanels ?? {}),
    };
    const floatingGroups =
      overrides && "floatingGroups" in overrides
        ? overrides.floatingGroups
        : [
            {
              data: { views: ["session-2"], activeView: "session-2", id: "float-group-1" },
              position: { width: 400, height: 300, x: 100, y: 100 },
            },
          ];
    return {
      grid: {
        root: {
          type: "leaf" as const,
          data: { views: ["session-1"], activeView: "session-1", id: "main-group" },
        },
        height: 500,
        width: 800,
        orientation: "HORIZONTAL",
      },
      panels,
      activeGroup: overrides?.activeGroup ?? "main-group",
      floatingGroups,
    } as unknown as SerializedDockview;
  }

  it("strips a floating group backed by fg.data", () => {
    const serialized = makeSerialized();
    const result = stripFloatingPanels(serialized);

    expect(result.panels).not.toHaveProperty("session-2");
    expect(result.panels).toHaveProperty("session-1");
  });

  it("strips a floating group backed by fg.grid", () => {
    const serialized = makeSerialized({
      extraPanels: { "session-3": FLOAT_PANEL_GRID },
      floatingGroups: [
        {
          grid: {
            root: {
              type: "leaf" as const,
              data: { views: ["session-3"], activeView: "session-3", id: "float-group-2" },
            },
            width: 300,
            height: 200,
            orientation: "HORIZONTAL" as const,
          },
          position: { width: 400, height: 300, x: 200, y: 100 },
        },
      ],
    });

    const result = stripFloatingPanels(serialized);
    expect(result.panels).not.toHaveProperty("session-3");
  });

  it("preserves the main grid panels untouched", () => {
    const serialized = makeSerialized();
    const result = stripFloatingPanels(serialized);

    expect(result.panels).toHaveProperty("session-1");
    expect(result.panels["session-1"]).toEqual(GRID_PANEL);
    expect(result.panels).not.toHaveProperty("session-2");
  });

  it("clears activeGroup when it points to a floating group", () => {
    const serialized = makeSerialized({ activeGroup: "session-2" });
    const result = stripFloatingPanels(serialized);

    expect(result).not.toHaveProperty("activeGroup");
  });

  it("preserves activeGroup when it points to the main grid", () => {
    const serialized = makeSerialized({ activeGroup: "session-1" });
    const result = stripFloatingPanels(serialized);

    expect(result.activeGroup).toBe("session-1");
  });

  it("removes the floatingGroups key from the output", () => {
    const serialized = makeSerialized();
    const result = stripFloatingPanels(serialized);

    expect(result).not.toHaveProperty("floatingGroups");
  });

  it("returns the input unchanged when there are no floating groups", () => {
    const serialized = makeSerialized({ floatingGroups: undefined });
    const result = stripFloatingPanels(serialized);

    expect(result).toBe(serialized);
    expect(result.panels).toHaveProperty("session-1");
    expect(result.panels).toHaveProperty("session-2");
  });

  it("does not mutate the input", () => {
    const serialized = makeSerialized();
    const copy = makeSerialized();

    stripFloatingPanels(serialized);

    expect(serialized).toEqual(copy);
  });

  describe("stripMaximizedNode (issue #85)", () => {
    it("removes grid.maximizedNode from the output", () => {
      const serialized = makeSerialized();
      const withMaximized = {
        ...serialized,
        grid: { ...serialized.grid, maximizedNode: { location: [0] } },
      } as unknown as SerializedDockview;

      const result = stripMaximizedNode(withMaximized);

      expect(result.grid).not.toHaveProperty("maximizedNode");
    });

    it("returns the input unchanged when there is no maximizedNode", () => {
      const serialized = makeSerialized();

      const result = stripMaximizedNode(serialized);

      expect(result).toBe(serialized);
    });

    it("returns the input unchanged when grid itself is missing (defensive guard)", () => {
      const serialized = { ...makeSerialized(), grid: undefined } as unknown as SerializedDockview;

      const result = stripMaximizedNode(serialized);

      expect(result).toBe(serialized);
    });

    it("does not mutate the input", () => {
      const serialized = makeSerialized();
      const withMaximized = {
        ...serialized,
        grid: { ...serialized.grid, maximizedNode: { location: [0] } },
      } as unknown as SerializedDockview;
      const copy = JSON.parse(JSON.stringify(withMaximized));

      stripMaximizedNode(withMaximized);

      expect(withMaximized).toEqual(copy);
    });

    it("preserves the rest of grid untouched", () => {
      const serialized = makeSerialized();
      const withMaximized = {
        ...serialized,
        grid: { ...serialized.grid, maximizedNode: { location: [0] } },
      } as unknown as SerializedDockview;

      const result = stripMaximizedNode(withMaximized);

      expect(result.grid.root).toEqual(serialized.grid.root);
      expect(result.grid.height).toBe(serialized.grid.height);
      expect(result.grid.width).toBe(serialized.grid.width);
    });
  });

  // Mobile UI/UX overhaul, item A.3 — mirrors stripMaximizedNode's own test
  // shape one field over: `hideHeader` (set by applyLayoutPresentation) is
  // pure viewport presentation and must never round-trip through a saved
  // workspace layout, exactly like grid.maximizedNode above.
  describe("stripHiddenHeaders", () => {
    it("removes hideHeader from a leaf group node", () => {
      const serialized = makeSerialized();
      const withHidden = {
        ...serialized,
        grid: {
          ...serialized.grid,
          root: {
            ...serialized.grid.root,
            data: { ...serialized.grid.root.data, hideHeader: true },
          },
        },
      } as unknown as SerializedDockview;

      const result = stripHiddenHeaders(withHidden);

      expect(result.grid.root.data).not.toHaveProperty("hideHeader");
    });

    it("recurses into a branch node's children", () => {
      const serialized = makeSerialized();
      const withHidden = {
        ...serialized,
        grid: {
          ...serialized.grid,
          root: {
            type: "branch",
            data: [
              { type: "leaf", data: { views: ["session-1"], id: "group-1", hideHeader: true } },
              { type: "leaf", data: { views: ["session-2"], id: "group-2" } },
            ],
          },
        },
      } as unknown as SerializedDockview;

      const result = stripHiddenHeaders(withHidden);

      const [first, second] = result.grid.root.data as unknown as Array<{ data: unknown }>;
      expect(first?.data).not.toHaveProperty("hideHeader");
      expect(second?.data).toEqual({ views: ["session-2"], id: "group-2" });
    });

    it("returns the input unchanged when there is no hideHeader", () => {
      const serialized = makeSerialized();

      const result = stripHiddenHeaders(serialized);

      expect(result.grid.root).toEqual(serialized.grid.root);
    });

    it("returns the input unchanged when grid.root is missing (defensive guard)", () => {
      const serialized = { ...makeSerialized(), grid: undefined } as unknown as SerializedDockview;

      const result = stripHiddenHeaders(serialized);

      expect(result).toBe(serialized);
    });
  });

  // Workspace-autosave rate-limit-storm fix — a terminal panel's title
  // ticks roughly once a second while an agent CLI is "thinking" (issue
  // #69's live-title feature), and dockview-core feeds panel title changes
  // into the same emitter that backs onDidLayoutChange. Stripping it here is
  // the actual fix (see panelUtils.ts's own comment on this function); the
  // throttle in registry.tsx's TerminalPanelWrapper and the dedupe in
  // useWorkspacePersistence.ts are the other two legs of the same fix.
  describe("stripSessionPanelTitles", () => {
    it("removes title from a session panel", () => {
      const serialized = makeSerialized();

      const result = stripSessionPanelTitles(serialized);

      expect(result.panels["session-1"]).not.toHaveProperty("title");
      expect(result.panels["session-1"]).toMatchObject({ contentComponent: "terminal" });
    });

    it("leaves a non-session panel's title untouched", () => {
      const serialized = makeSerialized({
        extraPanels: {
          github: { id: "github", contentComponent: "github", title: "GitHub: repo" },
        },
      });

      const result = stripSessionPanelTitles(serialized);

      expect(result.panels.github).toHaveProperty("title", "GitHub: repo");
    });

    it("returns the input unchanged when no panel has a session- id", () => {
      const serialized = makeSerialized({
        extraPanels: {},
      });
      const noSessionPanels = {
        ...serialized,
        panels: { github: { id: "github", contentComponent: "github", title: "GitHub: repo" } },
      } as unknown as SerializedDockview;

      const result = stripSessionPanelTitles(noSessionPanels);

      expect(result).toBe(noSessionPanels);
    });

    it("does not mutate the input", () => {
      const serialized = makeSerialized();
      const copy = JSON.parse(JSON.stringify(serialized));

      stripSessionPanelTitles(serialized);

      expect(serialized).toEqual(copy);
    });
  });

  describe("serializeForPersist (issue #85)", () => {
    function mockApiWithJSON(serialized: SerializedDockview): DockviewApi {
      return { toJSON: vi.fn(() => serialized) } as unknown as DockviewApi;
    }

    it("strips floating panels, maximizedNode, hideHeader, and session titles in one pass", () => {
      const serialized = makeSerialized({ activeGroup: "session-2" });
      const withMaximized = {
        ...serialized,
        grid: {
          ...serialized.grid,
          maximizedNode: { location: [0] },
          root: {
            ...serialized.grid.root,
            data: { ...serialized.grid.root.data, hideHeader: true },
          },
        },
      } as unknown as SerializedDockview;
      const api = mockApiWithJSON(withMaximized);

      const result = serializeForPersist(api);

      expect(result.panels).not.toHaveProperty("session-2");
      expect(result).not.toHaveProperty("floatingGroups");
      expect(result.grid).not.toHaveProperty("maximizedNode");
      expect(result.grid.root.data).not.toHaveProperty("hideHeader");
      expect(result.panels["session-1"]).not.toHaveProperty("title");
    });

    it("is a no-op pass-through when there is nothing to strip", () => {
      const serialized = makeSerialized({ floatingGroups: undefined });
      const api = mockApiWithJSON(serialized);

      const result = serializeForPersist(api);

      expect(result.panels).toHaveProperty("session-1");
      expect(result.panels).toHaveProperty("session-2");
      expect(result.grid).not.toHaveProperty("maximizedNode");
    });

    it("a title-only difference between two calls produces an identical result (pins the storm fix)", () => {
      const first = makeSerialized();
      const second = {
        ...first,
        panels: {
          ...first.panels,
          "session-1": { ...first.panels["session-1"], title: "a different title entirely" },
        },
      } as unknown as SerializedDockview;

      const resultFirst = serializeForPersist(mockApiWithJSON(first));
      const resultSecond = serializeForPersist(mockApiWithJSON(second));

      expect(resultSecond).toEqual(resultFirst);
    });
  });

  describe("reseedSessionPanelTitles", () => {
    function mockTitledPanel(id: string, params: Record<string, unknown> = {}) {
      return { id, params, api: { setTitle: vi.fn() } };
    }

    it("re-derives a session panel's title from the live session, not the (now title-less) blob", () => {
      const panel = mockTitledPanel("session-1", { sessionId: 1 });
      const api = { panels: [panel] } as unknown as DockviewApi;

      reseedSessionPanelTitles(api, [EXISTING_SESSION], PROJECTS);

      expect(panel.api.setTitle).toHaveBeenCalledTimes(1);
      expect(panel.api.setTitle).toHaveBeenCalledWith(expect.any(String));
    });

    it("skips a non-session panel entirely", () => {
      const panel = mockTitledPanel("github-1");
      const api = { panels: [panel] } as unknown as DockviewApi;

      reseedSessionPanelTitles(api, [EXISTING_SESSION], PROJECTS);

      expect(panel.api.setTitle).not.toHaveBeenCalled();
    });

    it("skips a session panel with no matching live session (e.g. mid-teardown)", () => {
      const panel = mockTitledPanel("session-404", { sessionId: 404 });
      const api = { panels: [panel] } as unknown as DockviewApi;

      reseedSessionPanelTitles(api, [EXISTING_SESSION], PROJECTS);

      expect(panel.api.setTitle).not.toHaveBeenCalled();
    });

    it("skips a session panel whose params carry no sessionId", () => {
      const panel = mockTitledPanel("session-1", {});
      const api = { panels: [panel] } as unknown as DockviewApi;

      reseedSessionPanelTitles(api, [EXISTING_SESSION], PROJECTS);

      expect(panel.api.setTitle).not.toHaveBeenCalled();
    });
  });
});

describe("stripEmptyHiddenGroups (#2120)", () => {
  const RESIDUE = { type: "leaf", data: { id: "7", views: [] }, size: 306, visible: false };
  const NORMAL = { type: "leaf", data: { id: "1", views: ["session-1"] }, size: 500 };
  const layout = (children: unknown[], activeGroup = "1") =>
    ({
      grid: { root: { type: "branch", data: children }, orientation: "HORIZONTAL" },
      panels: {},
      activeGroup,
    }) as unknown as SerializedDockview;
  const children = (result: SerializedDockview) => (result.grid.root as { data: unknown[] }).data;

  it("removes an empty hidden group next to a normal one", () => {
    const result = stripEmptyHiddenGroups(layout([NORMAL, RESIDUE]));
    expect(children(result)).toEqual([NORMAL]);
    expect(result.activeGroup).toBe("1");
  });

  it("removes a nested branch that becomes empty", () => {
    const nested = { type: "branch", data: [{ type: "branch", data: [RESIDUE] }] };
    expect(children(stripEmptyHiddenGroups(layout([NORMAL, nested])))).toEqual([NORMAL]);
  });

  it("keeps a hidden group with panels and a visible empty group, returning the same object", () => {
    const hidden = { ...NORMAL, visible: false };
    const empty = { type: "leaf", data: { id: "8", views: [] } };
    const serialized = layout([hidden, empty]);
    expect(stripEmptyHiddenGroups(serialized)).toBe(serialized);
  });

  it("drops an activeGroup that names a removed group", () => {
    expect(stripEmptyHiddenGroups(layout([NORMAL, RESIDUE], "7"))).not.toHaveProperty(
      "activeGroup",
    );
  });

  it("keeps an empty root branch when nothing is left", () => {
    expect(children(stripEmptyHiddenGroups(layout([RESIDUE], "7")))).toEqual([]);
  });

  it("turns a lone empty hidden root leaf into an empty root branch", () => {
    const serialized = { grid: { root: RESIDUE }, panels: {} } as unknown as SerializedDockview;
    expect(stripEmptyHiddenGroups(serialized).grid.root).toEqual({ type: "branch", data: [] });
  });

  it("is applied by serializeForPersist", () => {
    const api = { toJSON: () => layout([NORMAL, RESIDUE]) } as unknown as DockviewApi;
    expect(children(serializeForPersist(api))).toEqual([NORMAL]);
  });
});

describe("applyLayoutPresentation (issue #85; tri-state as of tablet tier plan, PR 4)", () => {
  function mockApiForPresentation(opts: {
    maximized: boolean;
    panels?: ReturnType<DockviewApi["getPanel"]>[];
    activePanel?: ReturnType<DockviewApi["getPanel"]> | null;
    groups?: DockviewGroupPanel[];
  }): DockviewApi {
    return {
      hasMaximizedGroup: vi.fn(() => opts.maximized),
      exitMaximizedGroup: vi.fn(),
      maximizeGroup: vi.fn(),
      panels: opts.panels ?? [],
      activePanel: opts.activePanel ?? null,
      groups: opts.groups ?? [],
    } as unknown as DockviewApi;
  }

  it("maximizes the active panel when mobile and nothing is maximized", () => {
    const active = mockPanel("session-1");
    const api = mockApiForPresentation({ maximized: false, panels: [active], activePanel: active });

    applyLayoutPresentation(api, "phone");

    expect(api.maximizeGroup).toHaveBeenCalledWith(active);
  });

  it("falls back to the first panel when activePanel is null", () => {
    const first = mockPanel("session-1");
    const api = mockApiForPresentation({ maximized: false, panels: [first], activePanel: null });

    applyLayoutPresentation(api, "phone");

    expect(api.maximizeGroup).toHaveBeenCalledWith(first);
  });

  it("is idempotent — no-ops when mobile and already maximized", () => {
    const active = mockPanel("session-1");
    const api = mockApiForPresentation({ maximized: true, panels: [active], activePanel: active });

    applyLayoutPresentation(api, "phone");

    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("no-ops on an empty panel list", () => {
    const api = mockApiForPresentation({ maximized: false, panels: [], activePanel: null });

    applyLayoutPresentation(api, "phone");

    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  // Bug fix (independent code review) — a floating activePanel used to be
  // passed straight to maximizeGroup, which throws inside dockview-core
  // (getGridLocation walks DOM ancestry for a `dv-grid-view` class and never
  // finds one for a floating panel's element). See panelUtils.ts's own
  // comment on applyLayoutPresentation for the verified root cause.
  it("falls back to a tiled panel when activePanel is floating", () => {
    const floatingActive = mockPanel("floating-1", "floating");
    const tiled = mockPanel("session-1", "grid");
    const api = mockApiForPresentation({
      maximized: false,
      panels: [floatingActive, tiled],
      activePanel: floatingActive,
    });

    applyLayoutPresentation(api, "phone");

    expect(api.maximizeGroup).toHaveBeenCalledWith(tiled);
    expect(api.maximizeGroup).not.toHaveBeenCalledWith(floatingActive);
  });

  it("maximizes nothing, and does not throw, when every panel is floating", () => {
    const floatingActive = mockPanel("floating-1", "floating");
    const floatingOther = mockPanel("floating-2", "floating");
    const api = mockApiForPresentation({
      maximized: false,
      panels: [floatingActive, floatingOther],
      activePanel: floatingActive,
    });

    expect(() => applyLayoutPresentation(api, "phone")).not.toThrow();
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("exits maximization when leaving mobile with something maximized", () => {
    const api = mockApiForPresentation({ maximized: true });

    applyLayoutPresentation(api, "desktop");

    expect(api.exitMaximizedGroup).toHaveBeenCalledTimes(1);
  });

  it("no-ops when leaving mobile with nothing maximized", () => {
    const api = mockApiForPresentation({ maximized: false });

    applyLayoutPresentation(api, "desktop");

    expect(api.exitMaximizedGroup).not.toHaveBeenCalled();
  });

  // Mobile UI/UX overhaul, item A.2 — the fix for the reported "doubled pane
  // switcher": dockview's own tab strip must not render alongside App.tsx's
  // phone session switcher. Every group, not just the one being (de)maximized — a
  // desktop-authored layout can have several groups, and only one becomes
  // the maximized/visible one here (see applyLayoutPresentation's own
  // comment on why).
  it("hides every group's header when entering mobile", () => {
    const active = mockPanel("session-1");
    const visibleGroup = mockGroup("group-1");
    const backgroundGroup = mockGroup("group-2");
    const api = mockApiForPresentation({
      maximized: false,
      panels: [active],
      activePanel: active,
      groups: [visibleGroup, backgroundGroup],
    });

    applyLayoutPresentation(api, "phone");

    expect(visibleGroup.header.hidden).toBe(true);
    expect(backgroundGroup.header.hidden).toBe(true);
  });

  it("restores every group's header when leaving mobile", () => {
    const group = mockGroup("group-1");
    group.header.hidden = true;
    const api = mockApiForPresentation({ maximized: true, groups: [group] });

    applyLayoutPresentation(api, "desktop");

    expect(group.header.hidden).toBe(false);
  });

  // A floating group's header is its only drag handle and close button
  // (panelUtils.ts's own comment) — hiding it entering mobile would strand
  // the user with no way to move or close it.
  it("leaves a floating group's header visible when entering mobile", () => {
    const tiled = mockGroup("group-1", "grid");
    const floating = mockGroup("group-2", "floating");
    const api = mockApiForPresentation({
      maximized: false,
      panels: [mockPanel("session-1")],
      activePanel: mockPanel("session-1"),
      groups: [tiled, floating],
    });

    applyLayoutPresentation(api, "phone");

    expect(tiled.header.hidden).toBe(true);
    expect(floating.header.hidden).toBe(false);
  });

  // Restore must cover both kinds of group, not just tiled ones: a group
  // hidden while tiled and then dragged into a floating position before the
  // next breakpoint change must still come back on the way out of mobile.
  it("restores a group's header when leaving mobile even if it is now floating", () => {
    const group = mockGroup("group-1", "floating");
    group.header.hidden = true;
    const api = mockApiForPresentation({ maximized: false, groups: [group] });

    applyLayoutPresentation(api, "desktop");

    expect(group.header.hidden).toBe(false);
  });

  // Tablet tier plan, PR 4 — tablet shares desktop's "not phone" branch
  // (exit any stale maximize, restore every header) but never proactively
  // maximizes for tier reasons of its own: PR 1's touch-scrollable tab strip
  // is how a tablet user reaches a group's other tabs, not App.tsx's
  // phone-only single-pane switcher.
  describe("tablet tier", () => {
    it("never maximizes, even with an active tiled panel and nothing already maximized", () => {
      const active = mockPanel("session-1");
      const api = mockApiForPresentation({
        maximized: false,
        panels: [active],
        activePanel: active,
      });

      applyLayoutPresentation(api, "tablet");

      expect(api.maximizeGroup).not.toHaveBeenCalled();
    });

    it("exits a maximize left over from the phone tier", () => {
      const api = mockApiForPresentation({ maximized: true });

      applyLayoutPresentation(api, "tablet");

      expect(api.exitMaximizedGroup).toHaveBeenCalledTimes(1);
    });

    it("restores every group's header, tiled or floating, rather than hiding any", () => {
      const tiled = mockGroup("group-1", "grid");
      const floating = mockGroup("group-2", "floating");
      tiled.header.hidden = true;
      const api = mockApiForPresentation({ maximized: false, groups: [tiled, floating] });

      applyLayoutPresentation(api, "tablet");

      expect(tiled.header.hidden).toBe(false);
      expect(floating.header.hidden).toBe(false);
    });
  });
});

describe("snapshotTiledGroupWidths / restoreTiledGroupWidths (fold/unfold pane-skew fix)", () => {
  function mockApiWithGroups(groups: DockviewGroupPanel[]): DockviewApi {
    return { groups } as unknown as DockviewApi;
  }

  describe("snapshotTiledGroupWidths", () => {
    it("captures each tiled group's width as a proportion of the total", () => {
      const left = mockGroup("left", "grid", { width: 300, height: 600 });
      const right = mockGroup("right", "grid", { width: 700, height: 600 });
      const api = mockApiWithGroups([left, right]);

      const snapshot = snapshotTiledGroupWidths(api);

      expect(snapshot.get("left")).toBeCloseTo(0.3);
      expect(snapshot.get("right")).toBeCloseTo(0.7);
    });

    it("ignores floating groups", () => {
      const tiled = mockGroup("tiled", "grid", { width: 500, height: 600 });
      const floating = mockGroup("floating", "floating", { width: 500, height: 600 });
      const api = mockApiWithGroups([tiled, floating]);

      const snapshot = snapshotTiledGroupWidths(api);

      expect(snapshot.has("floating")).toBe(false);
      expect(snapshot.get("tiled")).toBeCloseTo(1);
    });

    it("returns an empty snapshot when the total width is zero", () => {
      const api = mockApiWithGroups([mockGroup("a", "grid", { width: 0, height: 0 })]);

      expect(snapshotTiledGroupWidths(api).size).toBe(0);
    });
  });

  describe("restoreTiledGroupWidths", () => {
    it("redistributes the current total width per the snapshotted proportions", () => {
      // Mirrors the actual bug: a snapshot taken at 50/50 across a
      // 1000px-wide row, then read back after dockview's own maximize/exit
      // clamp has already skewed the SAME two groups to 100/900 at whatever
      // width the grid happens to be at right now (790px here, simulating a
      // tablet width different from the original 1000px snapshot) — the fix
      // must redistribute the CURRENT total, not replay the old pixel sizes.
      const left = mockGroup("left", "grid", { width: 100, height: 600 });
      const right = mockGroup("right", "grid", { width: 690, height: 600 });
      const api = mockApiWithGroups([left, right]);
      const snapshot = new Map([
        ["left", 0.5],
        ["right", 0.5],
      ]);

      restoreTiledGroupWidths(api, snapshot);

      // Only the non-last group gets an explicit setSize (see the function's
      // own comment on why) — asserting on `left` alone, not `right`, is
      // deliberate.
      expect(left.api.setSize).toHaveBeenCalledWith({ width: 395 });
      expect(right.api.setSize).not.toHaveBeenCalled();
    });

    it("no-ops with fewer than two matching groups", () => {
      const only = mockGroup("only", "grid", { width: 400, height: 600 });
      const api = mockApiWithGroups([only]);

      restoreTiledGroupWidths(api, new Map([["only", 1]]));

      expect(only.api.setSize).not.toHaveBeenCalled();
    });

    it("no-ops when the current group count no longer matches the snapshot", () => {
      // A pane was opened or closed during the phone excursion — the
      // snapshot describes a layout that no longer exists.
      const left = mockGroup("left", "grid", { width: 300, height: 600 });
      const right = mockGroup("right", "grid", { width: 700, height: 600 });
      const extra = mockGroup("extra", "grid", { width: 0, height: 600 });
      const api = mockApiWithGroups([left, right, extra]);
      const snapshot = new Map([
        ["left", 0.5],
        ["right", 0.5],
      ]);

      restoreTiledGroupWidths(api, snapshot);

      expect(left.api.setSize).not.toHaveBeenCalled();
      expect(right.api.setSize).not.toHaveBeenCalled();
    });

    it("no-ops across multiple rows (mismatched heights) rather than mis-redistributing", () => {
      const topRow = mockGroup("top", "grid", { width: 300, height: 300 });
      const bottomRow = mockGroup("bottom", "grid", { width: 700, height: 600 });
      const api = mockApiWithGroups([topRow, bottomRow]);
      const snapshot = new Map([
        ["top", 0.5],
        ["bottom", 0.5],
      ]);

      restoreTiledGroupWidths(api, snapshot);

      expect(topRow.api.setSize).not.toHaveBeenCalled();
      expect(bottomRow.api.setSize).not.toHaveBeenCalled();
    });

    it("no-ops on an empty snapshot", () => {
      const group = mockGroup("a", "grid", { width: 400, height: 600 });
      const api = mockApiWithGroups([group]);

      expect(() => restoreTiledGroupWidths(api, new Map())).not.toThrow();
      expect(group.api.setSize).not.toHaveBeenCalled();
    });
  });

  describe("restoreTiledGroupWidths return value", () => {
    it("is true when the proportions were applied, false on every no-op", () => {
      const left = mockGroup("left", "grid", { width: 300, height: 600 });
      const right = mockGroup("right", "grid", { width: 700, height: 600 });
      const api = mockApiWithGroups([left, right]);
      expect(
        restoreTiledGroupWidths(
          api,
          new Map([
            ["left", 0.5],
            ["right", 0.5],
          ]),
        ),
      ).toBe(true);
      expect(restoreTiledGroupWidths(api, new Map())).toBe(false);
      expect(restoreTiledGroupWidths(api, new Map([["left", 1]]))).toBe(false); // count changed
      expect(
        restoreTiledGroupWidths(
          api,
          new Map([
            ["x", 0.5],
            ["y", 0.5],
          ]),
        ),
      ).toBe(false); // ids differ
      expect(restoreTiledGroupWidths(mockApiWithGroups([left]), new Map([["left", 1]]))).toBe(
        false,
      );
    });
  });

  describe("otherTiledGroups", () => {
    it("lists the other tiled groups, numbered among all tiled groups, excluding the own group", () => {
      const a = mockGroup("a", "grid", { width: 300, height: 600 });
      const b = mockGroup("b", "grid", { width: 300, height: 600 });
      const c = mockGroup("c", "grid", { width: 300, height: 600 });
      const api = mockApiWithGroups([a, b, c]);

      expect(otherTiledGroups(api, b)).toEqual([
        { group: a, number: 1 },
        { group: c, number: 3 },
      ]);
    });

    it("never offers a floating group as a target, and doesn't count it in the numbering", () => {
      const a = mockGroup("a", "grid", { width: 300, height: 600 });
      const float = mockGroup("f", "floating", { width: 300, height: 600 });
      const b = mockGroup("b", "grid", { width: 300, height: 600 });
      const api = mockApiWithGroups([a, float, b]);

      expect(otherTiledGroups(api, a)).toEqual([{ group: b, number: 2 }]);
    });

    it("is empty when the own group is the only tiled one", () => {
      const only = mockGroup("only", "grid", { width: 800, height: 600 });
      expect(otherTiledGroups(mockApiWithGroups([only]), only)).toEqual([]);
    });
  });
});

describe("findParentBranch / balanceSiblingsOf / canBalanceSiblingsOf", () => {
  const leaf = (id: string) => ({ type: "leaf" as const, data: { id } });
  const branch = (...data: unknown[]) => ({ type: "branch" as const, data });
  // dockview serializes a hidden node (e.g. a popout's reference group) with `visible: false`.
  const hidden = (id: string) => ({ ...leaf(id), visible: false });

  function mockApi(
    grid: { root: unknown; orientation: string },
    groups: ReturnType<typeof mockGroup>[],
    maximized = false,
  ): DockviewApi {
    return {
      toJSON: () => ({ grid }),
      getGroup: (id: string) => groups.find((g) => g.id === id),
      hasMaximizedGroup: () => maximized,
    } as unknown as DockviewApi;
  }

  describe("findParentBranch", () => {
    it("finds a horizontal row's siblings and reports the width axis", () => {
      const grid = { root: branch(leaf("a"), leaf("b"), leaf("c")), orientation: "HORIZONTAL" };
      const found = findParentBranch(grid, "b");
      expect(found?.axis).toBe("width");
      expect(found?.siblings).toHaveLength(3);
    });

    it("reports the height axis for a vertical root", () => {
      const grid = { root: branch(leaf("a"), leaf("b")), orientation: "VERTICAL" };
      expect(findParentBranch(grid, "a")?.axis).toBe("height");
    });

    it("flips the axis for a nested branch", () => {
      const grid = {
        root: branch(leaf("a"), branch(leaf("b"), leaf("c"))),
        orientation: "HORIZONTAL",
      };
      expect(findParentBranch(grid, "c")?.axis).toBe("height");
    });

    it("leaves a hidden sibling out, so a pane beside only a hidden group is an only child", () => {
      const grid = { root: branch(hidden("h"), leaf("a"), leaf("b")), orientation: "HORIZONTAL" };
      expect(findParentBranch(grid, "a")?.siblings).toHaveLength(2);
      const lone = { root: branch(hidden("h"), leaf("a")), orientation: "HORIZONTAL" };
      expect(findParentBranch(lone, "a")).toBeNull();
    });

    it("returns null for a missing group or an only child", () => {
      const grid = { root: branch(leaf("a")), orientation: "HORIZONTAL" };
      expect(findParentBranch(grid, "a")).toBeNull();
      expect(findParentBranch(grid, "zzz")).toBeNull();
      expect(findParentBranch({ root: leaf("a"), orientation: "HORIZONTAL" }, "a")).toBeNull();
    });
  });

  describe("balanceSiblingsOf", () => {
    it("evens out a 50/25/25 row, leaving the last group to absorb the rest", () => {
      const a = mockGroup("a", "grid", { width: 500, height: 600 });
      const b = mockGroup("b", "grid", { width: 250, height: 600 });
      const c = mockGroup("c", "grid", { width: 250, height: 600 });
      const api = mockApi(
        { root: branch(leaf("a"), leaf("b"), leaf("c")), orientation: "HORIZONTAL" },
        [a, b, c],
      );

      expect(balanceSiblingsOf(api, "b")).toBe(true);

      expect(a.api.setSize).toHaveBeenCalledWith({ width: 333 });
      expect(b.api.setSize).toHaveBeenCalledWith({ width: 333 });
      expect(c.api.setSize).not.toHaveBeenCalled();
    });

    it("ignores a hidden group, so three visible panes get a third each (not 25/25/50)", () => {
      const h = mockGroup("h", "grid", { width: 0, height: 600 });
      const a = mockGroup("a", "grid", { width: 250, height: 600 });
      const b = mockGroup("b", "grid", { width: 250, height: 600 });
      const c = mockGroup("c", "grid", { width: 500, height: 600 });
      const api = mockApi(
        {
          root: branch(hidden("h"), leaf("a"), leaf("b"), leaf("c")),
          orientation: "HORIZONTAL",
        },
        [h, a, b, c],
      );

      expect(balanceSiblingsOf(api, "b")).toBe(true);

      expect(a.api.setSize).toHaveBeenCalledWith({ width: 333 });
      expect(b.api.setSize).toHaveBeenCalledWith({ width: 333 });
      expect(c.api.setSize).not.toHaveBeenCalled();
      expect(h.api.setSize).not.toHaveBeenCalled();
    });

    it("resizes a branch sibling through its visible direct leaf, skipping a hidden one", () => {
      const a = mockGroup("a", "grid", { width: 700, height: 600 });
      const h = mockGroup("h", "grid", { width: 0, height: 300 });
      const top = mockGroup("top", "grid", { width: 300, height: 300 });
      const c = mockGroup("c", "grid", { width: 500, height: 600 });
      const api = mockApi(
        {
          root: branch(leaf("a"), branch(hidden("h"), leaf("top")), leaf("c")),
          orientation: "HORIZONTAL",
        },
        [a, h, top, c],
      );

      balanceSiblingsOf(api, "a");

      expect(top.api.setSize).toHaveBeenCalledWith({ width: 500 });
      expect(h.api.setSize).not.toHaveBeenCalled();
    });

    it("balances heights in a vertical column", () => {
      const a = mockGroup("a", "grid", { width: 800, height: 600 });
      const b = mockGroup("b", "grid", { width: 800, height: 200 });
      const api = mockApi({ root: branch(leaf("a"), leaf("b")), orientation: "VERTICAL" }, [a, b]);

      expect(balanceSiblingsOf(api, "a")).toBe(true);

      expect(a.api.setSize).toHaveBeenCalledWith({ height: 400 });
    });

    it("resizes a branch sibling through its direct leaf child", () => {
      const a = mockGroup("a", "grid", { width: 700, height: 600 });
      const top = mockGroup("top", "grid", { width: 300, height: 300 });
      const bottom = mockGroup("bottom", "grid", { width: 300, height: 300 });
      const c = mockGroup("c", "grid", { width: 300, height: 600 });
      const api = mockApi(
        {
          root: branch(leaf("a"), branch(leaf("top"), leaf("bottom")), leaf("c")),
          orientation: "HORIZONTAL",
        },
        [a, top, bottom, c],
      );

      balanceSiblingsOf(api, "a");

      expect(a.api.setSize).toHaveBeenCalledWith({ width: 433 });
      expect(top.api.setSize).toHaveBeenCalledWith({ width: 433 });
      expect(bottom.api.setSize).not.toHaveBeenCalled();
    });

    it("bails when a branch sibling has no direct leaf child", () => {
      const a = mockGroup("a", "grid", { width: 700, height: 600 });
      const b = mockGroup("b", "grid", { width: 300, height: 600 });
      const x = mockGroup("x", "grid", { width: 100, height: 100 });
      const y = mockGroup("y", "grid", { width: 100, height: 100 });
      const api = mockApi(
        {
          root: branch(leaf("a"), branch(branch(leaf("x")), branch(leaf("y"))), leaf("b")),
          orientation: "HORIZONTAL",
        },
        [a, b, x, y],
      );

      expect(balanceSiblingsOf(api, "a")).toBe(false);
      expect(canBalanceSiblingsOf(api, "a")).toBe(false);
      expect(a.api.setSize).not.toHaveBeenCalled();
    });

    it("sizes a branch sibling by its direct leaf child, not a deeper leaf", () => {
      const a = mockGroup("a", "grid", { width: 400, height: 600 });
      const top = mockGroup("top", "grid", { width: 400, height: 300 });
      const deep = mockGroup("deep", "grid", { width: 100, height: 300 });
      const api = mockApi(
        {
          root: branch(leaf("a"), branch(branch(leaf("deep")), leaf("top"))),
          orientation: "HORIZONTAL",
        },
        [a, top, deep],
      );

      balanceSiblingsOf(api, "a");

      expect(a.api.setSize).toHaveBeenCalledWith({ width: 400 });
    });

    it("no-ops when maximized, for an only child, or with zero total size", () => {
      const a = mockGroup("a", "grid", { width: 0, height: 0 });
      const b = mockGroup("b", "grid", { width: 0, height: 0 });
      const grid = { root: branch(leaf("a"), leaf("b")), orientation: "HORIZONTAL" };

      expect(balanceSiblingsOf(mockApi(grid, [a, b], true), "a")).toBe(false);
      expect(balanceSiblingsOf(mockApi(grid, [a, b]), "a")).toBe(false);
      expect(
        balanceSiblingsOf(
          mockApi({ root: branch(leaf("a")), orientation: "HORIZONTAL" }, [a]),
          "a",
        ),
      ).toBe(false);
      expect(a.api.setSize).not.toHaveBeenCalled();
    });
  });

  describe("canBalanceSiblingsOf", () => {
    it("agrees with balanceSiblingsOf's eligibility", () => {
      const a = mockGroup("a", "grid", { width: 500, height: 600 });
      const b = mockGroup("b", "grid", { width: 500, height: 600 });
      const grid = { root: branch(leaf("a"), leaf("b")), orientation: "HORIZONTAL" };

      expect(canBalanceSiblingsOf(mockApi(grid, [a, b]), "a")).toBe(true);
      expect(canBalanceSiblingsOf(mockApi(grid, [a, b], true), "a")).toBe(false);
      expect(canBalanceSiblingsOf(mockApi(grid, [a, b]), "nope")).toBe(false);
    });
  });
});

// #4806 — a real dockview, so fromJSON's own scaling is what is under test.
describe("one arrangement on two screens", () => {
  function screen(width: number, height: number) {
    const component = new DockviewComponent(document.createElement("div"), {
      createComponent: () => ({ element: document.createElement("div"), init: () => {} }),
    });
    component.layout(width, height);
    return new RealDockviewApi(component);
  }
  function laptop() {
    const api = screen(1251, 1261);
    api.addPanel({ id: "a", component: "x" });
    api.addPanel({ id: "b", component: "x", position: { direction: "right" } });
    api.addPanel({ id: "c", component: "x", position: { direction: "below" } });
    api.getPanel("a")!.group.api.setSize({ width: 400 });
    return api;
  }

  it("is not a change on the second screen, whatever its size", () => {
    const first = serializeForPersist(laptop());
    const desktop = screen(1600, 900);
    desktop.fromJSON(first);
    expect(sameArrangement(first, serializeForPersist(desktop))).toBe(true);
  });

  it("restores a layout an older release saved in pixels", () => {
    const api = laptop();
    const desktop = screen(1600, 900);
    desktop.fromJSON(api.toJSON());
    expect(sameArrangement(serializeForPersist(api), serializeForPersist(desktop))).toBe(true);
  });

  it("is a change once a divider moves by more than the tolerance", () => {
    const api = laptop();
    const before = serializeForPersist(api);
    api.getPanel("a")!.group.api.setSize({ width: 430 });
    expect(sameArrangement(before, serializeForPersist(api))).toBe(false);
  });
});

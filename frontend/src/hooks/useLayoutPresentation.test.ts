// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { useLayoutPresentation } from "./useLayoutPresentation.js";
import {
  PHONE_BREAKPOINT_QUERY,
  TABLET_BREAKPOINT_QUERY,
  DESKTOP_BREAKPOINT_QUERY,
  RAILS_FULL_BAND_QUERY,
  RAILS_HALVES_BAND_QUERY,
  DESKTOP_NARROW_BAND_QUERY,
} from "../lib/layoutTier.js";
import type { LayoutTier } from "../lib/layoutTier.js";
import type { DockviewApi } from "dockview-react";
import { DockviewApi as RealDockviewApi, DockviewComponent } from "dockview-react";
import type { DockviewGroupPanel } from "dockview";

// A real EventTarget (not a bare vi.fn() addEventListener no-op) so the
// breakpoint effect's own `change` subscription and its cleanup are actually
// observable — same pattern as useVisualViewportInset.test.tsx's
// FakeVisualViewport. `matches` is mutated directly by tests, then a `change`
// event dispatched, mirroring how a real MediaQueryList behaves.
class FakeMediaQueryList extends EventTarget {
  constructor(
    public media: string,
    public matches: boolean,
  ) {
    super();
  }
}

// Tri-state stand-in for window.matchMedia — the hook (in "auto" layoutMode)
// resolves the tier by querying all three width queries fresh each time
// (lib/layoutTier.ts's resolveLayoutTier), and subscribes to `change` on the
// phone/desktop boundary ones only (tablet is "neither of the other two",
// so a change on either boundary is what can flip it — see that hook's own
// comment). `setTier` flips all three `.matches` flags consistently;
// callers still have to dispatch `change` on whichever boundary MQL they
// want the hook to observe.
// #3010 — the hook also listens at the band boundaries (800 and 1100px), so
// the stub answers those too. "halves" is the tablet tier inside the
// two-halves band (800-1099px); plain "tablet" stands for the 1100-1279px band,
// which keeps the grid.
type StubWidth = LayoutTier | "halves";
// Whether each query the hook asks about matches at a given stub width — the
// one table both the initial state and `setTier` read.
const MATCHES_AT: Record<string, (width: StubWidth) => boolean> = {
  [PHONE_BREAKPOINT_QUERY]: (w) => w === "phone",
  [TABLET_BREAKPOINT_QUERY]: (w) => w === "tablet" || w === "halves",
  [DESKTOP_BREAKPOINT_QUERY]: (w) => w === "desktop",
  [RAILS_FULL_BAND_QUERY]: () => false,
  [RAILS_HALVES_BAND_QUERY]: (w) => w === "halves",
  [DESKTOP_NARROW_BAND_QUERY]: (w) => w === "tablet",
};
function stubBreakpointMedia(initialTier: StubWidth) {
  const mqls = new Map(
    Object.entries(MATCHES_AT).map(([q, at]) => [q, new FakeMediaQueryList(q, at(initialTier))]),
  );
  const mql = (query: string) => {
    const found = mqls.get(query);
    if (!found) throw new Error(`unexpected matchMedia query in test: ${query}`);
    return found;
  };
  const setTier = (tier: StubWidth) => mqls.forEach((m, q) => (m.matches = MATCHES_AT[q](tier)));
  vi.stubGlobal("matchMedia", vi.fn(mql));
  const [phone, desktop, railsHalves, desktopNarrow] = [
    PHONE_BREAKPOINT_QUERY,
    DESKTOP_BREAKPOINT_QUERY,
    RAILS_HALVES_BAND_QUERY,
    DESKTOP_NARROW_BAND_QUERY,
  ].map(mql);
  return {
    phone,
    desktop,
    railsHalves,
    desktopNarrow,
    setTier,
    // A live crossing: move the window to `tier`, then fire `change` on the
    // boundary query `via` that the move crossed.
    cross: (tier: StubWidth, via: "phone" | "desktop" | "railsHalves") => {
      setTier(tier);
      ({ phone, desktop, railsHalves })[via].dispatchEvent(new Event("change"));
    },
  };
}

// A minimal fake DockviewApi covering exactly the surface applyLayoutPresentation
// (panelUtils.ts) and the header-sync effect touch: groups/hasMaximizedGroup/
// exitMaximizedGroup/maximizeGroup/activePanel/panels for the former,
// onDidMaximizedGroupChange/onDidAddGroup for the latter — same shape as
// useWorkspacePersistence.test.ts's own makeMockApi, extended with the two
// group-event emitters this hook additionally subscribes to.
// A dockview event: subscribing records the listener and hands back a
// disposable (a fresh spy per subscription unless one is given).
function mockEvent<A extends unknown[]>(dispose?: () => void) {
  const listeners: Array<(...args: A) => void> = [];
  return {
    on: vi.fn((cb: (...args: A) => void) => {
      listeners.push(cb);
      return { dispose: dispose ?? vi.fn() };
    }),
    fire: (...args: A) => listeners.forEach((cb) => cb(...args)),
  };
}

// Deliberately carries `api.location.type` but no `panels` array at
// all — real dockview-core fires `onDidAddGroup` immediately after
// group creation, strictly before any panel is attached (verified
// against the installed package; see isTiledGroup's own comment in
// panelUtils.ts), so `group.panels` is reliably `[]` at the exact
// moment this hook's onDidAddGroup listener fires. Omitting it here
// pins isTiledGroup to reading the group's own location rather than a
// panels-derived fallback that would mask a regression back to that
// broken timing assumption. Pass "floating" to exercise the
// onDidAddGroup skip-floating path (useLayoutPresentation.ts).
// `width`/`height`/`id` default to values the pane-skew tests below
// override explicitly — every pre-existing call site only ever reads
// `.header.hidden`, so these defaults are inert for them. `setSize`
// writes back into `width`/`height` the same way `mockGroup` in
// panelUtils.test.ts does, mirroring the real dockview-core
// GridviewPanel/GridviewPanelApi relationship (see that helper's own
// comment).
function mockGroup(
  id: string,
  locationType: "grid" | "floating",
  options: { width?: number; height?: number },
) {
  let width = options.width ?? 0;
  let height = options.height ?? 0;
  return {
    id,
    header: { hidden: false },
    api: {
      location: { type: locationType as string },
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
  };
}

function makeMockApi(options: { activePanel?: unknown } = {}) {
  const maximized = mockEvent<[{ group: DockviewGroupPanel }]>();
  const added = mockEvent<[DockviewGroupPanel]>();
  const removeGroupDispose = vi.fn();
  const removed = mockEvent<[]>(removeGroupDispose);
  const groups: Array<ReturnType<typeof mockGroup>> = [];
  const api = {
    groups,
    hasMaximizedGroup: vi.fn(() => false),
    exitMaximizedGroup: vi.fn(),
    maximizeGroup: vi.fn(),
    activePanel: options.activePanel,
    panels: [] as unknown[],
    onDidMaximizedGroupChange: maximized.on,
    onDidAddGroup: added.on,
    onDidRemoveGroup: removed.on,
  };
  return {
    api: api as unknown as DockviewApi,
    groups,
    addGroup: (
      locationType: "grid" | "floating" = "grid",
      options: { id?: string; width?: number; height?: number } = {},
    ) => {
      const group = mockGroup(options.id ?? `group-${groups.length + 1}`, locationType, options);
      groups.push(group);
      return group;
    },
    fireRemoveGroup: () => removed.fire(),
    removeGroupDispose,
    fireMaximizedGroupChange: (group: { header: { hidden: boolean } }) =>
      maximized.fire({ group: group as unknown as DockviewGroupPanel }),
    fireAddGroup: (group: { header: { hidden: boolean } }) =>
      added.fire(group as unknown as DockviewGroupPanel),
  };
}

// The window at `tier`, plus a fresh mock grid.
function setupAt(tier: StubWidth, apiOptions?: Parameters<typeof makeMockApi>[0]) {
  return { media: stubBreakpointMedia(tier), ...makeMockApi(apiOptions) };
}

// The hook as most tests mount it: "auto" layoutMode, a fresh setLayoutTier
// spy (handed back for the assertions), and any extra params; `rerender`
// takes params to change.
function renderPresentation(
  dockviewApi: DockviewApi | null,
  over: Partial<Parameters<typeof useLayoutPresentation>[0]> = {},
) {
  const setLayoutTier = vi.fn();
  const view = renderHook(
    (props: Partial<Parameters<typeof useLayoutPresentation>[0]>) =>
      useLayoutPresentation({ dockviewApi, layoutMode: "auto", setLayoutTier, ...over, ...props }),
    { initialProps: {} },
  );
  return { ...view, setLayoutTier };
}

// Two tiled 500x600 groups side by side: the 50/50 split the fold tests snapshot.
function addHalves(addGroup: ReturnType<typeof makeMockApi>["addGroup"]) {
  return {
    left: addGroup("grid", { id: "left", width: 500, height: 600 }),
    right: addGroup("grid", { id: "right", width: 500, height: 600 }),
  };
}

// The active panel the phone tests expect maximized: a tiled one.
const GRID_PANEL = { id: "session-1", api: { location: { type: "grid" } } };

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useLayoutPresentation", () => {
  describe("breakpoint detection effect", () => {
    it("sets layoutTier to phone and maximizes the active group when already phone on mount", () => {
      const { api } = setupAt("phone", { activePanel: GRID_PANEL });

      const { setLayoutTier } = renderPresentation(api);

      expect(setLayoutTier).toHaveBeenCalledWith("phone");
      expect(api.maximizeGroup).toHaveBeenCalledWith(GRID_PANEL);
    });

    it("sets layoutTier to desktop and exits any maximized group when desktop on mount", () => {
      const { api } = setupAt("desktop");
      vi.mocked(api.hasMaximizedGroup).mockReturnValue(true);

      const { setLayoutTier } = renderPresentation(api);

      expect(setLayoutTier).toHaveBeenCalledWith("desktop");
      expect(api.exitMaximizedGroup).toHaveBeenCalledTimes(1);
    });

    // Tablet tier plan, PR 4 — the tier applyLayoutPresentation gives real,
    // different behavior to: never maximizes, and (via the shared
    // "not phone" branch) restores every header rather than hiding any.
    it("sets layoutTier to tablet and neither maximizes nor hides any header on mount", () => {
      const { api, addGroup } = setupAt("tablet");
      const group = addGroup();

      const { setLayoutTier } = renderPresentation(api);

      expect(setLayoutTier).toHaveBeenCalledWith("tablet");
      expect(api.maximizeGroup).not.toHaveBeenCalled();
      expect(group.header.hidden).toBe(false);
    });

    it("still updates layoutTier when dockviewApi is null, but never calls applyLayoutPresentation", () => {
      stubBreakpointMedia("phone");

      // Should not throw despite there being no api to apply presentation to.
      let view: ReturnType<typeof renderPresentation> | undefined;
      expect(() => (view = renderPresentation(null))).not.toThrow();

      expect(view?.setLayoutTier).toHaveBeenCalledWith("phone");
    });

    it("re-applies presentation when dockviewApi transitions from null to non-null on the same tier", () => {
      const { api } = setupAt("phone", { activePanel: GRID_PANEL });

      const { rerender } = renderPresentation(null);
      expect(api.maximizeGroup).not.toHaveBeenCalled();

      // dockviewApi becomes ready (e.g. DockviewReact's onReady firing after
      // this first render) — the effect's [dockviewApi] dependency change
      // re-runs it, covering "first mount while already phone" without a
      // separate call.
      rerender({ dockviewApi: api });

      expect(api.maximizeGroup).toHaveBeenCalledTimes(1);
    });

    it("flips layoutTier and re-applies presentation on a live phone-to-tablet crossing", () => {
      const { media, api, addGroup } = setupAt("phone");
      const group = addGroup();

      const { setLayoutTier } = renderPresentation(api);
      expect(group.header.hidden).toBe(true);
      setLayoutTier.mockClear();

      media.cross("tablet", "phone");

      expect(setLayoutTier).toHaveBeenCalledWith("tablet");
      // applyLayoutPresentation restores every header once the tier is no
      // longer phone — a direct, non-vacuous observation that the `change`
      // handler actually re-ran presentation, not just re-derived the tier.
      expect(group.header.hidden).toBe(false);
    });

    // The reverse crossing — tablet's own "not phone" branch exits any
    // maximize and keeps headers visible on entry; going back to phone
    // exercises the hide-and-maximize path again from a clean (non-desktop)
    // starting tier.
    it("flips layoutTier and hides tiled headers again on a live tablet-to-phone crossing", () => {
      const { media, api, addGroup } = setupAt("tablet", { activePanel: GRID_PANEL });
      const group = addGroup();

      const { setLayoutTier } = renderPresentation(api);
      expect(group.header.hidden).toBe(false);
      setLayoutTier.mockClear();

      media.cross("phone", "phone");

      expect(setLayoutTier).toHaveBeenCalledWith("phone");
      expect(group.header.hidden).toBe(true);
      expect(api.maximizeGroup).toHaveBeenCalledWith(GRID_PANEL);
    });

    it("flips layoutTier and un-hides headers on a live phone-to-desktop crossing", () => {
      const { media, api, addGroup } = setupAt("phone");
      vi.mocked(api.hasMaximizedGroup).mockReturnValue(true);
      const group = addGroup();
      group.header.hidden = true;

      const { setLayoutTier } = renderPresentation(api);
      setLayoutTier.mockClear();

      media.cross("desktop", "desktop");

      expect(setLayoutTier).toHaveBeenCalledWith("desktop");
      expect(api.exitMaximizedGroup).toHaveBeenCalledTimes(1);
      expect(group.header.hidden).toBe(false);
    });

    // layoutMode as an explicit override (the plan's own "escape hatch for
    // a foldable whose reported metrics are ambiguous") must not react to
    // window width at all — only its own value changing can flip the
    // resolved tier.
    it("does not subscribe to width-boundary queries when layoutMode is an explicit override", () => {
      const matchMediaSpy = vi.fn((query: string) => new FakeMediaQueryList(query, false));
      vi.stubGlobal("matchMedia", matchMediaSpy);
      const { api } = makeMockApi();

      const { setLayoutTier } = renderPresentation(api, { layoutMode: "tablet" });

      expect(setLayoutTier).toHaveBeenCalledWith("tablet");
      // resolveLayoutTier itself never calls matchMedia for a non-"auto"
      // mode (lib/layoutTier.ts), so no subscription — and therefore no
      // addEventListener call — should exist to remove either.
      expect(matchMediaSpy).not.toHaveBeenCalled();
    });

    it("re-resolves the tier when the layoutMode override itself changes, without any width change", () => {
      const { api } = setupAt("phone");

      const { rerender, setLayoutTier } = renderPresentation(api);
      expect(setLayoutTier).toHaveBeenLastCalledWith("phone");

      rerender({ layoutMode: "desktop" });

      expect(setLayoutTier).toHaveBeenLastCalledWith("desktop");
    });

    // Pane-skew fix (panelUtils.ts's snapshotTiledGroupWidths/
    // restoreTiledGroupWidths) — this is the actual fold/unfold repro: two
    // 50/50 groups on tablet, fold to phone, something (dockview's own
    // maximize/exit cache, standing in here for the mock's `setSize` calls
    // between the two events) skews them, unfold back to tablet, and the
    // restore should redistribute the CURRENT total back to the snapshotted
    // 50/50 proportions rather than leaving the skew in place.
    it("restores tiled group widths to their pre-fold proportions on a phone-to-tablet crossing", async () => {
      const { media, api, addGroup } = setupAt("tablet");
      const { left, right } = addHalves(addGroup);

      renderPresentation(api);

      // Enter phone — the hook snapshots {left: 0.5, right: 0.5} just before
      // this. Standing in for dockview's own hide-cache clamp (the actual
      // bug's mechanism, verified against the installed dockview-core —
      // see panelUtils.ts's own comment), simulate the skew directly: total
      // width unchanged at 1000, but now 100/900 instead of 500/500.
      media.cross("phone", "phone");
      left.api.setSize({ width: 100 });
      right.api.setSize({ width: 900 });
      left.api.setSize.mockClear();
      right.api.setSize.mockClear();

      // Exit back to tablet — the restore is deferred one rAF past this.
      media.cross("tablet", "phone");
      await nextFrame();

      // Only the non-last group gets an explicit corrective setSize (see
      // restoreTiledGroupWidths's own comment on why) — asserting on `left`
      // alone is deliberate. 0.5 * (100 + 900) = 500, back to the original
      // pre-fold width despite the skewed 100/900 it was reading from.
      expect(left.api.setSize).toHaveBeenCalledWith({ width: 500 });
      expect(right.api.setSize).not.toHaveBeenCalled();
    });

    // #3010 — the two halves (800-1099px) are a one-pane presentation like
    // the phone, inside the tablet tier.
    it("presents the halves as one pane, and folds and unfolds keeping the snapshot", async () => {
      const { media, api, addGroup } = setupAt("tablet");
      const { left, right } = addHalves(addGroup);
      const onUnfold = vi.fn();
      const preferPanel = vi.fn(() => null);
      const { setLayoutTier } = renderPresentation(api, { onUnfold, preferPanel });
      expect(left.header.hidden).toBe(false);

      // Into the halves (1100 -> 900px): one pane, headers hidden, the
      // proportions snapshotted.
      media.cross("halves", "railsHalves");
      expect(left.header.hidden).toBe(true);
      expect(preferPanel).toHaveBeenLastCalledWith("halves");
      expect(setLayoutTier).toHaveBeenLastCalledWith("tablet");

      // Fold to the phone and back: both one-pane, no restore in between.
      media.cross("phone", "phone");
      expect(preferPanel).toHaveBeenLastCalledWith("phone");
      media.cross("halves", "phone");
      expect(preferPanel).toHaveBeenLastCalledWith("halves");
      await nextFrame();
      expect(onUnfold).not.toHaveBeenCalled();

      // Back to a grid width: the snapshot from leaving the grid restores.
      left.api.setSize({ width: 100 });
      right.api.setSize({ width: 900 });
      left.api.setSize.mockClear();
      media.cross("tablet", "railsHalves");
      await nextFrame();
      expect(left.header.hidden).toBe(false);
      expect(left.api.setSize).toHaveBeenCalledWith({ width: 500 });
      expect(onUnfold).toHaveBeenCalledTimes(1);
    });

    it("does not call onUnfold when no width snapshot was taken (opened at phone width)", async () => {
      // Mounted already at phone, so no snapshot was ever taken: the proportions
      // can't be trusted, so the #1426 save suspension must stay.
      const { media, api } = setupAt("phone");
      const onUnfold = vi.fn();

      renderPresentation(api, { onUnfold });
      media.cross("tablet", "phone");
      await nextFrame();
      expect(onUnfold).not.toHaveBeenCalled();
    });

    it("calls onUnfold, after the widths are restored, on a tablet -> phone -> tablet fold cycle", async () => {
      const { media, api, addGroup } = setupAt("tablet");
      addHalves(addGroup);
      const onUnfold = vi.fn();

      renderPresentation(api, { onUnfold });
      media.cross("phone", "phone");
      media.cross("tablet", "phone");
      expect(onUnfold).not.toHaveBeenCalled(); // deferred one frame
      await nextFrame();
      expect(onUnfold).toHaveBeenCalledTimes(1);
    });

    it("does not call onUnfold when the restore no-ops because the pane count changed while folded", async () => {
      const { media, api, addGroup } = setupAt("tablet");
      addHalves(addGroup);
      const onUnfold = vi.fn();

      renderPresentation(api, { onUnfold });
      media.cross("phone", "phone");
      addGroup("grid", { id: "third", width: 300, height: 600 });
      media.cross("tablet", "phone");
      await nextFrame();
      expect(onUnfold).not.toHaveBeenCalled();
    });

    it("does not call onUnfold on a tablet <-> desktop crossing", async () => {
      const { media, api } = setupAt("tablet");
      const onUnfold = vi.fn();

      renderPresentation(api, { onUnfold });
      media.cross("desktop", "desktop");
      await nextFrame();
      expect(onUnfold).not.toHaveBeenCalled();
    });

    it("does not snapshot or restore on a tablet-to-desktop crossing that never touched phone", async () => {
      const { media, api, addGroup } = setupAt("tablet");
      const { left, right } = addHalves(addGroup);

      renderPresentation(api);

      media.cross("desktop", "desktop");
      await nextFrame();

      expect(left.api.setSize).not.toHaveBeenCalled();
      expect(right.api.setSize).not.toHaveBeenCalled();
    });

    it("does not treat mounting directly on phone as an entering-phone transition", async () => {
      // No prior tier to snapshot FROM — the very first onChange() call on
      // mount must not be mistaken for a tablet/desktop-to-phone crossing
      // (prevTierRef's own comment in the hook).
      const { media, api, addGroup } = setupAt("phone", { activePanel: GRID_PANEL });
      const { left, right } = addHalves(addGroup);

      renderPresentation(api);

      media.cross("tablet", "phone");
      await nextFrame();

      // Nothing was ever snapshotted, so exiting phone must not redistribute
      // anything either, however the two groups' widths happen to compare.
      expect(left.api.setSize).not.toHaveBeenCalled();
      expect(right.api.setSize).not.toHaveBeenCalled();
    });

    it("removes every boundary-query change listener on unmount", () => {
      const { media, api } = setupAt("phone");

      const { unmount, setLayoutTier } = renderPresentation(api);
      unmount();
      setLayoutTier.mockClear();

      media.setTier("tablet");
      media.phone.dispatchEvent(new Event("change"));
      media.desktop.dispatchEvent(new Event("change"));
      media.railsHalves.dispatchEvent(new Event("change"));
      media.desktopNarrow.dispatchEvent(new Event("change"));

      expect(setLayoutTier).not.toHaveBeenCalled();
    });
  });

  describe("header-sync effect", () => {
    // Each case: the tier, whether the group's header starts hidden, and
    // whether it is hidden once dockview reports the group maximized.
    // Tablet tier plan, PR 4 — tablet shares desktop's "not phone" behavior
    // here too: a group that somehow gets maximized (e.g. a direct
    // dockviewApi.maximizeGroup() call elsewhere) still doesn't have its
    // header hidden on tablet.
    for (const [title, tier, startsHidden, hidden] of [
      ["hides a group's header on onDidMaximizedGroupChange while phone", "phone", false, true],
      [
        "un-hides a group's header on onDidMaximizedGroupChange while desktop",
        "desktop",
        true,
        false,
      ],
      [
        "un-hides a group's header on onDidMaximizedGroupChange while tablet",
        "tablet",
        true,
        false,
      ],
    ] as const) {
      it(title, () => {
        const { api, addGroup, fireMaximizedGroupChange } = setupAt(tier);
        const group = addGroup();
        group.header.hidden = startsHidden;

        renderPresentation(api);
        fireMaximizedGroupChange(group);

        expect(group.header.hidden).toBe(hidden);
      });
    }

    // Dockview exits the maximize when a group is removed, which on the phone
    // left the whole grid on screen after the open pane closed.
    describe("a group removed while one pane is maximized", () => {
      const tiledPanel = (id: string) => ({
        id,
        api: { location: { type: "grid" }, setActive: vi.fn() },
        group: { api: { location: { type: "grid" } } },
      });

      // The mock grid on `width` with session-2 as the panel dockview made
      // active, the hook mounted, and the mount's own maximize forgotten.
      function mountWithNextActive(width: StubWidth) {
        stubBreakpointMedia(width);
        const next = tiledPanel("session-2");
        const mock = makeMockApi({ activePanel: next });
        const { unmount } = renderPresentation(mock.api);
        vi.mocked(mock.api.maximizeGroup).mockClear();
        return { ...mock, next, unmount };
      }

      // Real dockview, so the premise is pinned too: it does drop the
      // maximize when a group is removed (three groups, as two leave one).
      it("keeps one pane on screen in a real three-pane grid when the open one closes", async () => {
        stubBreakpointMedia("phone");
        // Dockview asks about the pointer too; the stub knows only the widths.
        const widths = window.matchMedia;
        vi.stubGlobal("matchMedia", (query: string) => {
          try {
            return widths(query);
          } catch {
            return new FakeMediaQueryList(query, false);
          }
        });
        const container = document.createElement("div");
        document.body.appendChild(container);
        const component = new DockviewComponent(container, {
          createComponent: () => ({ element: document.createElement("div"), init: () => {} }),
        });
        const real = new RealDockviewApi(component);
        const first = real.addPanel({ id: "session-1", component: "terminal" });
        real.addPanel({
          id: "session-2",
          component: "terminal",
          position: { referencePanel: first, direction: "right" },
        });
        const open = real.addPanel({
          id: "session-3",
          component: "terminal",
          position: { referencePanel: first, direction: "below" },
        });
        expect(real.groups).toHaveLength(3);
        renderPresentation(real as unknown as DockviewApi);
        expect(open.api.isActive).toBe(true);
        expect(open.group.api.isMaximized()).toBe(true);

        open.api.close();
        expect(real.groups).toHaveLength(2);
        // What the phone showed before this fix: every remaining group.
        expect(real.hasMaximizedGroup()).toBe(false);
        await Promise.resolve();

        expect(real.hasMaximizedGroup()).toBe(true);
        expect(real.activePanel?.group.api.isMaximized()).toBe(true);
        component.dispose();
        container.remove();
      });

      it("maximizes the pane dockview made active, on the phone", async () => {
        stubBreakpointMedia("phone");
        const next = tiledPanel("session-2");
        const { api, fireRemoveGroup } = makeMockApi({ activePanel: next });
        (api as unknown as { panels: unknown[] }).panels = [next];
        renderPresentation(api);
        (api.maximizeGroup as ReturnType<typeof vi.fn>).mockClear();

        fireRemoveGroup();
        // Deferred: dockview has not picked its next active panel yet.
        expect(api.maximizeGroup).not.toHaveBeenCalled();
        await Promise.resolve();

        expect(api.maximizeGroup).toHaveBeenCalledWith(next);
      });

      it("leaves a group that is still maximized alone", async () => {
        const { api, fireRemoveGroup } = mountWithNextActive("phone");
        (api.hasMaximizedGroup as ReturnType<typeof vi.fn>).mockReturnValue(true);

        fireRemoveGroup();
        await Promise.resolve();

        expect(api.maximizeGroup).not.toHaveBeenCalled();
      });

      it.each(["tablet", "desktop", "halves"] as const)("does nothing on %s", async (width) => {
        const { api, fireRemoveGroup } = mountWithNextActive(width);

        fireRemoveGroup();
        await Promise.resolve();

        expect(api.maximizeGroup).not.toHaveBeenCalled();
      });

      it("does nothing once unmounted, and drops its listener", async () => {
        const { api, fireRemoveGroup, removeGroupDispose, unmount } = mountWithNextActive("phone");

        fireRemoveGroup();
        unmount();
        await Promise.resolve();

        expect(api.maximizeGroup).not.toHaveBeenCalled();
        expect(removeGroupDispose).toHaveBeenCalled();
      });

      it("logs, rather than throws, when dockview refuses the maximize", async () => {
        const { api, fireRemoveGroup } = mountWithNextActive("phone");
        (api.maximizeGroup as ReturnType<typeof vi.fn>).mockImplementation(() => {
          throw new Error("nope");
        });
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        fireRemoveGroup();
        await Promise.resolve();

        expect(error).toHaveBeenCalled();
        error.mockRestore();
      });
    });

    // Each case: the tier, the new group's location, and whether its header
    // is hidden once dockview reports the group added.
    // Independent code review — onDidAddGroup fires for a newly created
    // floating group too (e.g. desktopPositioning's `{floating: ...}`
    // branch), and hiding a floating group's header removes its only drag
    // handle and close button, so this path needs the same isTiledGroup
    // check applyLayoutPresentation uses.
    for (const [title, tier, location, hidden] of [
      ["hides a newly added group's header via onDidAddGroup while phone", "phone", "grid", true],
      [
        "leaves a newly added group's header visible via onDidAddGroup while tablet",
        "tablet",
        "grid",
        false,
      ],
      [
        "leaves a newly added floating group's header visible via onDidAddGroup while phone",
        "phone",
        "floating",
        false,
      ],
    ] as const) {
      it(title, () => {
        const { api, addGroup, fireAddGroup } = setupAt(tier);
        const group = addGroup(location);

        renderPresentation(api);
        fireAddGroup(group);

        expect(group.header.hidden).toBe(hidden);
      });
    }

    it("does not subscribe to group events when dockviewApi is null", () => {
      stubBreakpointMedia("desktop");

      expect(() => renderPresentation(null)).not.toThrow();
    });

    it("disposes both group-event subscriptions on unmount", () => {
      const { api } = setupAt("desktop");

      const { unmount } = renderPresentation(api);
      const maximizedDisposable = vi.mocked(api.onDidMaximizedGroupChange).mock.results[0]
        .value as { dispose: ReturnType<typeof vi.fn> };
      const addedDisposable = vi.mocked(api.onDidAddGroup).mock.results[0].value as {
        dispose: ReturnType<typeof vi.fn>;
      };

      unmount();

      expect(maximizedDisposable.dispose).toHaveBeenCalledTimes(1);
      expect(addedDisposable.dispose).toHaveBeenCalledTimes(1);
    });

    it("re-subscribes group events when dockviewApi changes identity", () => {
      const { api: api1 } = setupAt("desktop");
      const { api: api2 } = makeMockApi();

      const { rerender } = renderPresentation(api1);
      expect(api1.onDidMaximizedGroupChange).toHaveBeenCalledTimes(1);

      rerender({ dockviewApi: api2 });

      expect(api2.onDidMaximizedGroupChange).toHaveBeenCalledTimes(1);
    });
  });
});

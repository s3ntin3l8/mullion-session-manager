// @vitest-environment jsdom
// Dock's own pinned second log pane (#1239: the width/stacked gate and the
// persisted pin; its onUnpin-clearing cases are DockProjectGroup's and live in
// dock/DockProjectGroup.selection.test.tsx), its draggable divider (#1244)
// and the unified rail's active-project switching. The pin, the split ratio
// and the active project are Dock.tsx's state (readPinnedRow,
// readPaneSplitRatio, readActiveProjectId and the width gate on the second
// pane), so these suites test Dock, not the DockMonitor row they click; moved
// here from dock/DockMonitor.test.tsx (#3734). They mount the full <Dock>
// through the fake backend in ./test/dockMonitorHarness.tsx.
import { describe, it, expect, vi } from "vitest";
import { screen, waitFor, act, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockTerminalPaneFactory } from "./test/dockTerminalPaneMock.js";
import {
  dockByProject,
  installResizeCapture,
  renderDock,
  twoRunningControls,
  installDockHarness,
} from "./test/dockMonitorHarness.js";
import { PROJECT, STACKED_WIDTH, TWO_PANE_WIDTH } from "./test/dockFixtures.js";
import { useDashboardStore } from "./store/index.js";
import { makeProject, makeSession } from "./test/fixtures.js";

vi.mock("./TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();
  describe("issue #1239 — pinned second log pane", () => {
    const resizeTo = installResizeCapture();

    it("never shows the second pane in stacked mode, even with room-by-width-alone and an active pin", async () => {
      const sessions = twoRunningControls();
      useDashboardStore.setState({ sessions, sessionsLoaded: true });

      const { user } = renderDock();
      resizeTo(TWO_PANE_WIDTH);
      await screen.findByTestId("terminal-pane");
      await user.click(screen.getByText("pin"));
      expect(await screen.findAllByTestId("terminal-pane")).toHaveLength(2);

      resizeTo(STACKED_WIDTH);
      await waitFor(() => {
        expect(document.querySelector(".dock-split--stacked")).not.toBeNull();
      });
      expect(screen.getAllByTestId("terminal-pane")).toHaveLength(1);
      expect(document.querySelector(".dock-monitor-pin--hidden")).not.toBeNull();
    });

    it("persists the pin across a remount, keyed by crs.dockPinnedRow under the active workspace (unified-rail dock rework)", async () => {
      // Unified-rail dock rework — the pin used to live inside
      // `crs.dockSelectedRows`'s own per-project `pinned` field (#1238's
      // storage key, extended additively by #1239); it's now Dock-level,
      // cross-project state, so it moved to its own key,
      // `crs.dockPinnedRow`, carrying BOTH the owning project id and the
      // row key (a bare row key alone is no longer enough — a plain
      // `dock-config:<id>` key isn't unique across projects).
      const sessions = twoRunningControls();
      localStorage.setItem(
        "crs.dockSelectedRows",
        JSON.stringify({ "1": { selected: "dock-config:dev" } }),
      );
      localStorage.setItem(
        "crs.dockPinnedRow",
        JSON.stringify({ "7": { projectId: 1, rowKey: "dock-config:worker" } }),
      );
      useDashboardStore.setState({
        sessions,
        sessionsLoaded: true,
        activeWorkspaceId: 7,
      });

      renderDock();
      resizeTo(TWO_PANE_WIDTH);

      const panes = await screen.findAllByTestId("terminal-pane");
      expect(panes).toHaveLength(2);
      expect(panes[0]).toHaveAttribute("data-session-id", "10");
      expect(panes[1]).toHaveAttribute("data-session-id", "20");
      expect(screen.getByText("pinned")).toBeInTheDocument();
    });

    // Issue #1244 — the draggable divider between the two panes. Extends
    // this suite (rather than a new sibling `describe`) to reuse its own
    // `resizeTo()`/`resizeCallbacks` ResizeObserver fake and threshold
    // constants above — the only other drag idiom in the repo is
    // useDragResize.test.ts's own hand-rolled `window.dispatchEvent(new
    // MouseEvent(...))` + fake mousedown pattern, reused here at component
    // level for what's the first such test in this file.
    //
    // Numbers below are all derived from the SAME defaults `logPaneMinWidth`
    // (364, dockHelpers.test.ts) and `railWidth`/`RAIL_DIVIDER_WIDTH_PX`/
    // `PANE_DIVIDER_WIDTH_PX` (Dock.tsx: 280 + 6 + 6 = 292) that
    // `ONE_PANE_WIDTH`/`TWO_PANE_WIDTH` above are: at TWO_PANE_WIDTH (1100),
    // `paneAreaWidth` (the two panes + their divider) is 1100 - 292 = 808,
    // so the legal ratio band is [364/808, 1 - 364/808] ≈ [0.4505, 0.5495].
    describe("issue #1244 — draggable pane divider", () => {
      function primaryPaneEl(): HTMLElement {
        return document.querySelectorAll(".dock-log-pane")[0] as HTMLElement;
      }

      function dividerEl(): HTMLElement {
        return document.querySelector(".dock-pane-divider") as HTMLElement;
      }

      it("drags the primary pane's flex-basis and persists a ratio keyed by the active workspace id", async () => {
        const sessions = twoRunningControls();
        useDashboardStore.setState({
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 5,
        });

        const { user } = renderDock();
        resizeTo(TWO_PANE_WIDTH);
        await screen.findByTestId("terminal-pane");
        await user.click(screen.getByText("pin"));
        expect(await screen.findAllByTestId("terminal-pane")).toHaveLength(2);

        // Nothing stored yet for workspace 5 — starts at the 0.5 default:
        // 0.5 * 808 = 404px.
        expect(primaryPaneEl().style.flex).toBe("0 0 404px");

        fireEvent.mouseDown(dividerEl(), { clientX: 0 });
        act(() => {
          window.dispatchEvent(new MouseEvent("mousemove", { clientX: 20 }));
        });
        // 404 + 20 = 424px, comfortably inside the legal band (max 444).
        expect(primaryPaneEl().style.flex).toBe("0 0 424px");

        act(() => {
          window.dispatchEvent(new MouseEvent("mouseup"));
        });

        const stored = JSON.parse(localStorage.getItem("crs.dockPaneSplitRatio") ?? "{}");
        expect(stored["5"]).toBeCloseTo(424 / 808);
      });

      it("clamps the drag so both panes stay at or above logPaneMinWidth", async () => {
        const sessions = twoRunningControls();
        useDashboardStore.setState({
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 5,
        });

        const { user } = renderDock();
        resizeTo(TWO_PANE_WIDTH);
        await screen.findByTestId("terminal-pane");
        await user.click(screen.getByText("pin"));
        expect(await screen.findAllByTestId("terminal-pane")).toHaveLength(2);

        // Far past the LEFT edge — the primary pane's own floor wins
        // (logPaneMinWidth, 364), not a negative/zero width.
        fireEvent.mouseDown(dividerEl(), { clientX: 0 });
        act(() => {
          window.dispatchEvent(new MouseEvent("mousemove", { clientX: -100_000 }));
        });
        expect(primaryPaneEl().style.flex).toBe("0 0 364px");
        act(() => {
          window.dispatchEvent(new MouseEvent("mouseup"));
        });

        // Far past the RIGHT edge — the PINNED pane's floor wins instead:
        // paneAreaWidth (808) - logPaneMinWidth (364) = 444.
        fireEvent.mouseDown(dividerEl(), { clientX: 0 });
        act(() => {
          window.dispatchEvent(new MouseEvent("mousemove", { clientX: 100_000 }));
        });
        expect(primaryPaneEl().style.flex).toBe("0 0 444px");
        act(() => {
          window.dispatchEvent(new MouseEvent("mouseup"));
        });
      });

      it("clamps an out-of-range STORED ratio at render time without touching the stored value, and restores it once a wider column has room", async () => {
        const sessions = twoRunningControls();
        // 0.75 is legal in a WIDE column but pushes the pinned pane below
        // its floor at TWO_PANE_WIDTH (legal band there tops out at
        // ≈0.5495) — seeded directly, no drag involved, the exact gap the
        // issue's own scope statement misses.
        localStorage.setItem("crs.dockPaneSplitRatio", JSON.stringify({ "9": 0.75 }));
        useDashboardStore.setState({
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 9,
        });

        renderDock();
        resizeTo(TWO_PANE_WIDTH);
        await screen.findByTestId("terminal-pane");
        const user = userEvent.setup();
        await user.click(screen.getByText("pin"));
        expect(await screen.findAllByTestId("terminal-pane")).toHaveLength(2);

        // RENDERED basis is clamped to the column's own ceiling (808 - 364
        // = 444)...
        expect(primaryPaneEl().style.flex).toBe("0 0 444px");
        // ...while the STORED value is untouched — no drag happened, so
        // nothing should have rewritten it.
        expect(JSON.parse(localStorage.getItem("crs.dockPaneSplitRatio") ?? "{}")["9"]).toBe(0.75);

        // Widen well past the point 0.75 becomes legal again (paneAreaWidth
        // >= 364 / 0.25 = 1456, i.e. colWidth >= 1748): the user's actual
        // chosen ratio is honored again with no re-drag. 1800 -> paneAreaWidth
        // 1508 -> 0.75 * 1508 = 1131.
        resizeTo(1800);
        await waitFor(() => {
          expect(primaryPaneEl().style.flex).toBe("0 0 1131px");
        });
        expect(JSON.parse(localStorage.getItem("crs.dockPaneSplitRatio") ?? "{}")["9"]).toBe(0.75);
      });

      it("a stray click on the divider (mousedown/mouseup, no movement) does not overwrite a clamped stored ratio", async () => {
        // Regression coverage: `useDragResize`'s own `onUp` fires `onCommit`
        // unconditionally on every `mouseup`, including a bare click with no
        // `mousemove` in between — `lastValueRef` is seeded to `value` at
        // mousedown and never updated without a real move, so a no-op
        // "drag" commits with the CLAMPED render value
        // (`effectivePanePx`), not the raw stored ratio. Without a guard at
        // the call site, this would silently replace the user's actual
        // 0.75 with the narrow column's own clamped ≈0.5495 on every stray
        // click — for every column sharing this workspace's ratio, not just
        // this narrow one.
        const sessions = twoRunningControls();
        localStorage.setItem("crs.dockPaneSplitRatio", JSON.stringify({ "9": 0.75 }));
        useDashboardStore.setState({
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 9,
        });

        renderDock();
        resizeTo(TWO_PANE_WIDTH);
        await screen.findByTestId("terminal-pane");
        const user = userEvent.setup();
        await user.click(screen.getByText("pin"));
        expect(await screen.findAllByTestId("terminal-pane")).toHaveLength(2);
        expect(primaryPaneEl().style.flex).toBe("0 0 444px");

        fireEvent.mouseDown(dividerEl(), { clientX: 0 });
        act(() => {
          window.dispatchEvent(new MouseEvent("mouseup")); // no mousemove
        });

        expect(JSON.parse(localStorage.getItem("crs.dockPaneSplitRatio") ?? "{}")["9"]).toBe(0.75);
      });

      it("persists a real drag that ends back at its own starting pixel (Hermes review) — a moved-during-drag flag, not final-vs-start px", async () => {
        // Regression coverage for a real bug caught in review on the FIRST
        // version of the stray-click guard above: that version compared
        // `onCommit`'s final px against the px captured at drag start, and
        // skipped the persist whenever they matched — which also matches a
        // completely genuine drag that moves away and back to the exact
        // same pixel before release. `onChange` fired (the divider visibly
        // moved), so this MUST persist; the guard has to track whether any
        // movement happened, not whether the net position changed.
        const sessions = twoRunningControls();
        useDashboardStore.setState({
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 5,
        });

        const { user } = renderDock();
        resizeTo(TWO_PANE_WIDTH);
        await screen.findByTestId("terminal-pane");
        await user.click(screen.getByText("pin"));
        expect(await screen.findAllByTestId("terminal-pane")).toHaveLength(2);
        expect(primaryPaneEl().style.flex).toBe("0 0 404px"); // 0.5 default

        fireEvent.mouseDown(dividerEl(), { clientX: 0 });
        act(() => {
          window.dispatchEvent(new MouseEvent("mousemove", { clientX: 20 })); // -> 424px
          window.dispatchEvent(new MouseEvent("mousemove", { clientX: 0 })); // back to 404px
        });
        expect(primaryPaneEl().style.flex).toBe("0 0 404px");
        act(() => {
          window.dispatchEvent(new MouseEvent("mouseup"));
        });

        const stored = JSON.parse(localStorage.getItem("crs.dockPaneSplitRatio") ?? "{}");
        expect(stored["5"]).toBeCloseTo(404 / 808);
      });

      it("unified-rail dock rework — the ratio clamps against the dock's OWN single measured width, not a per-project one, even when the pin belongs to a different project than the active one", async () => {
        // Regression coverage for the unified-rail dock rework
        // (.claude/plans/we-have-an-unintended-jaunty-globe.md): this used
        // to assert two INDEPENDENT `.dock-column`s, each with its own
        // ResizeObserver-driven ceiling — that premise no longer exists.
        // There is exactly ONE `.dock-split` now, shared by every tiled
        // project, and the pin can point at a row in a DIFFERENT project
        // than the one currently active (the main point of this rework) —
        // this proves the shared ratio's own clamp still applies correctly
        // in exactly that cross-project case.
        const PROJECT2 = makeProject({ id: 2, name: "second", cwd: "/home/x/second" });
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        dockByProject[2] = [{ id: "dev2", title: "Second dev", command: "npm run second-dev" }];
        const sessions = [
          makeSession({
            id: 10,
            projectId: 1,
            command: "npm run dev",
            kind: "dock",
            status: "active",
          }),
          makeSession({
            id: 30,
            projectId: 2,
            command: "npm run second-dev",
            kind: "dock",
            status: "active",
          }),
        ];
        localStorage.setItem("crs.dockPaneSplitRatio", JSON.stringify({ "3": 0.6 }));
        useDashboardStore.setState({
          projects: [PROJECT, PROJECT2],
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 3,
        });

        const { user } = renderDock([1, 2]);
        // Exactly one shared split for both tiled projects — the whole
        // point of the rework.
        expect(document.querySelectorAll(".dock-split")).toHaveLength(1);
        resizeTo(TWO_PANE_WIDTH);

        // Adopt-on-empty makes project 1 (the first column) active, with
        // its own only row selected as the primary pane.
        expect(await screen.findByTestId("terminal-pane")).toHaveAttribute("data-session-id", "10");

        // Pin project 2's row — a DIFFERENT project than the active one.
        await user.click(screen.getByText("pin"));
        const panes = await screen.findAllByTestId("terminal-pane");
        expect(panes).toHaveLength(2);
        expect(panes[0]).toHaveAttribute("data-session-id", "10");
        expect(panes[1]).toHaveAttribute("data-session-id", "30");

        // 0.6 exceeds this split's own ≈0.5495 ceiling at TWO_PANE_WIDTH
        // (paneAreaWidth 808), so it clamps to 444 — the SAME number the
        // pre-rework per-column version of this test asserted for a
        // column measured at this same width, since the underlying
        // paneAreaWidth formula is unchanged, just no longer duplicated
        // per project.
        const primaryPane = document.querySelectorAll(".dock-log-pane")[0] as HTMLElement;
        expect(primaryPane.style.flex).toBe("0 0 444px");
      });

      it("defaults to a 0.5 split and persists nothing when there is no active workspace", async () => {
        const sessions = twoRunningControls();
        useDashboardStore.setState({
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: null,
        });

        const { user } = renderDock();
        resizeTo(TWO_PANE_WIDTH);
        await screen.findByTestId("terminal-pane");
        await user.click(screen.getByText("pin"));
        expect(await screen.findAllByTestId("terminal-pane")).toHaveLength(2);

        expect(primaryPaneEl().style.flex).toBe("0 0 404px");

        fireEvent.mouseDown(dividerEl(), { clientX: 0 });
        act(() => {
          window.dispatchEvent(new MouseEvent("mousemove", { clientX: 20 }));
          window.dispatchEvent(new MouseEvent("mouseup"));
        });

        expect(localStorage.getItem("crs.dockPaneSplitRatio")).toBeNull();
      });
    });
  });

  // Unified-rail dock rework (.claude/plans/we-have-an-unintended-jaunty-globe.md)
  // — every project's rows now render in one shared rail regardless of
  // which project is "active"; only the active one's own selection drives
  // the dock's single primary pane. This is the one path where
  // `onActivate` and the primary-pane portal swap actually interact.
  describe("unified-rail dock rework — active project switching", () => {
    it("selecting a row in an inactive project's section makes that project active and moves the primary pane to it", async () => {
      const PROJECT_2 = makeProject({ id: 2, name: "second", cwd: "/home/x/second" });
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      dockByProject[2] = [{ id: "dev2", title: "Second dev", command: "npm run second-dev" }];
      const sessions = [
        makeSession({
          id: 10,
          projectId: 1,
          command: "npm run dev",
          kind: "dock",
          status: "active",
        }),
        makeSession({
          id: 30,
          projectId: 2,
          command: "npm run second-dev",
          kind: "dock",
          status: "active",
        }),
      ];
      useDashboardStore.setState({
        projects: [PROJECT, PROJECT_2],
        sessions,
        sessionsLoaded: true,
        activeWorkspaceId: 11,
      });

      renderDock([1, 2]);
      // Adopt-on-empty makes project 1 (the first tiled project, with no
      // persisted `crs.dockActiveProject` entry yet) active by default,
      // showing its own only row in the primary pane.
      expect(await screen.findByTestId("terminal-pane")).toHaveAttribute("data-session-id", "10");
      // Exactly one shared rail holding both projects' rows, regardless of
      // which one is active.
      expect(document.querySelectorAll(".dock-group")).toHaveLength(2);
      expect(screen.getByText("Second dev")).toBeInTheDocument();

      const user = userEvent.setup();
      await user.click(screen.getByText("Second dev"));

      await waitFor(() => {
        expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "30");
      });
      const stored = JSON.parse(localStorage.getItem("crs.dockActiveProject") ?? "{}");
      expect(stored["11"]).toBe(2);
    });
  });
});

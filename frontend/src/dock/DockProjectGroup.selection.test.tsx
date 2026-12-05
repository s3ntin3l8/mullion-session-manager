// @vitest-environment jsdom
// DockProjectGroup's own per-project state, driven through the full <Dock>:
// the persisted rail-row selection (#1238, `crs.dockSelectedRows`), the
// pin-vanish/reassignment effect that reports a vanished, unmatched or
// newly-primary pinned row back to Dock (onUnpin), and the
// collapsible project section (`crs.dockCollapsedGroups`). Moved here from
// DockMonitor.test.tsx (#3734): all three live in DockProjectGroup.tsx, not in
// the DockMonitor row. Fake backend: ../test/dockMonitorHarness.tsx.
import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockTerminalPaneFactory } from "../test/dockTerminalPaneMock.js";
import {
  dockByProject,
  installResizeCapture,
  renderDock,
  twoRunningControls,
  installDockHarness,
} from "../test/dockMonitorHarness.js";
import { PROJECT, TWO_PANE_WIDTH } from "../test/dockFixtures.js";
import { useDashboardStore } from "../store/index.js";
import { makeProject, makeSession } from "../test/fixtures.js";

vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();
  describe("issue #1238 — persisted rail-row selection survives reload", () => {
    it("restores the persisted row and shows its log pane in the same commit adopt-on-empty would have used for the wrong row", async () => {
      const sessions = twoRunningControls();
      localStorage.setItem(
        "crs.dockSelectedRows",
        JSON.stringify({ "1": { selected: "dock-config:worker" } }),
      );
      useDashboardStore.setState({ sessions, sessionsLoaded: true });

      renderDock();

      // Same "find the terminal pane, assert its session id" technique the
      // existing master-detail tests already use (e.g. "clicking a running
      // row's body SELECTS it" above) as this suite's own proof of no
      // visible flicker to the wrong row — the pane that appears is already
      // showing the persisted session, not a first-render "dev" that a
      // later correction would have to fix up.
      await waitFor(() => {
        expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "20");
      });
      expect(screen.queryByText("Select a row to view its log")).not.toBeInTheDocument();
    });

    it("falls back to the adopt-on-empty rule when the persisted row no longer matches any control", async () => {
      const sessions = twoRunningControls();
      localStorage.setItem(
        "crs.dockSelectedRows",
        JSON.stringify({ "1": { selected: "dock-config:ghost" } }),
      );
      useDashboardStore.setState({ sessions, sessionsLoaded: true });

      renderDock();

      await waitFor(() => {
        expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "10");
      });
    });

    it("falls back to no selection when the persisted row is gone and nothing is running", async () => {
      dockByProject[1] = [
        { id: "dev", title: "Dev server", command: "npm run dev" },
        { id: "worker", title: "Worker", command: "npm run worker" },
      ];
      localStorage.setItem(
        "crs.dockSelectedRows",
        JSON.stringify({ "1": { selected: "dock-config:ghost" } }),
      );
      useDashboardStore.setState({ sessions: [], sessionsLoaded: true });

      renderDock();

      await screen.findByText("Dev server");
      expect(screen.getByText("Select a row to view its log")).toBeInTheDocument();
      expect(screen.queryByTestId("terminal-pane")).not.toBeInTheDocument();
    });

    it("persists a new selection via read-modify-write — preserves this project's own pinned field and another project's entry untouched", async () => {
      const PROJECT2 = makeProject({ id: 2, name: "other", cwd: "/home/x/other" });
      const sessions = twoRunningControls();
      // A third, non-running control (no session — its own row's existence
      // is all this test needs) — issue #1239's own reconciliation now
      // clears a pin that collides with the CURRENT (or, after the
      // reconciliation's own neighbour-search, the ABOUT-TO-BE-current)
      // primary selection, so with only "dev"/"worker" to choose from, any
      // pinned value would necessarily equal one or the other at some point
      // in this test (the initial selection, "dev", or the row clicked
      // below, "worker"). "logs" is real (a genuine row DockColumn will
      // render) but distinct from both, so the read-modify-write this test
      // actually checks — the `pinned` field surviving untouched — isn't
      // confounded by that collision guard.
      dockByProject[1] = [
        { id: "dev", title: "Dev server", command: "npm run dev" },
        { id: "worker", title: "Worker", command: "npm run worker" },
        { id: "logs", title: "Logs", command: "tail -f log" },
      ];
      dockByProject[2] = [];
      localStorage.setItem(
        "crs.dockSelectedRows",
        JSON.stringify({
          "1": { selected: "dock-config:dev", pinned: "dock-config:logs" },
          "2": { selected: "untouched" },
        }),
      );
      const user = userEvent.setup();
      useDashboardStore.setState({
        projects: [PROJECT, PROJECT2],
        sessions,
        sessionsLoaded: true,
      });

      const { unmount } = renderDock([1, 2]);

      const workerRow = await screen.findByText("Worker");
      await user.click(workerRow);

      // The write effect's own read-modify-write is what this test exists
      // to prove: project "1"'s entry picks up the new selection while its
      // pre-existing `pinned` field survives untouched (it names a
      // different, still-live row — see the fixture's own comment above),
      // and project "2"'s entry — a second column tiled in the same dock —
      // is never clobbered by project "1"'s write.
      await waitFor(() => {
        const stored = JSON.parse(localStorage.getItem("crs.dockSelectedRows") ?? "{}");
        expect(stored["1"]).toEqual({
          selected: "dock-config:worker",
          pinned: "dock-config:logs",
        });
        expect(stored["2"]).toEqual({ selected: "untouched" });
      });

      // The round trip this whole feature depends on: what the write
      // effect just produced is fed back through the mount-time read on a
      // fresh mount (same project set, same underlying fake backend and
      // store — only `beforeEach` resets those, not this remount) — proving
      // the write and read sides agree on the SAME shape, not just that
      // each independently matches a hand-authored fixture.
      unmount();
      renderDock([1, 2]);
      await waitFor(() => {
        expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "20");
      });
    });

    it("does not clobber a not-yet-consumed persisted seed with null before controls ever load", async () => {
      // Regression coverage for the persist effect's own guard — without
      // it, the very first commit (before the mocked `GET .../dock` fetch
      // resolves, so `controls` is still `[]`) would write `selected: null`
      // straight over the seed below, and a project whose dock config never
      // loads at all (a dead backend, matching this test's own empty
      // `dockByProject[1]`) would never get a later commit to correct it.
      dockByProject[1] = [];
      localStorage.setItem(
        "crs.dockSelectedRows",
        JSON.stringify({ "1": { selected: "dock-config:dev", pinned: "keep-me" } }),
      );
      useDashboardStore.setState({ sessions: [], sessionsLoaded: true });

      renderDock();

      // `DockLogPane` renders unconditionally (Dock.tsx's own render, keyed
      // off `selectedSession?.id`), so its empty-hint text is a stable
      // signal that the empty-controls poll has settled, without depending
      // on any control-specific text that (deliberately) never appears here.
      await screen.findByText("Select a row to view its log");
      const stored = JSON.parse(localStorage.getItem("crs.dockSelectedRows") ?? "{}");
      expect(stored["1"]).toEqual({ selected: "dock-config:dev", pinned: "keep-me" });
    });
  });

  describe("issue #1239 — pinned second log pane", () => {
    const resizeTo = installResizeCapture();

    it("clears pinnedKey (with no reassignment) when the pinned row's own control vanishes", async () => {
      const sessions = twoRunningControls();
      useDashboardStore.setState({
        sessions,
        sessionsLoaded: true,
        activeWorkspaceId: 7,
      });

      const { user } = renderDock();
      resizeTo(TWO_PANE_WIDTH);
      await screen.findByTestId("terminal-pane");
      await user.click(screen.getByText("pin"));
      expect(await screen.findAllByTestId("terminal-pane")).toHaveLength(2);

      // The pinned control ("worker") drops out of the next poll entirely —
      // no orphan session survives it either (unlike issue #1240's own
      // case), so the row itself disappears, not just its stream.
      // `bumpDockConfigRefreshTrigger()` forces the `.../dock` poll to
      // refetch immediately (same technique the PR2b "holding a docker
      // control" suite above uses) rather than waiting out the real
      // DOCKER_POLL_INTERVAL_MS.
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      useDashboardStore.setState({
        sessions: [sessions[0]],
        sessionsLoaded: true,
      });
      useDashboardStore.getState().bumpDockConfigRefreshTrigger();

      await waitFor(() => {
        expect(screen.queryByText("Worker")).not.toBeInTheDocument();
      });
      // No neighbour reassignment — the second pane is simply gone, not
      // reassigned to whatever row happens to remain. Wrapped in its own
      // `waitFor` — this clears via DockProjectGroup's own pin-vanish
      // `useEffect` (rowKeys no longer includes the pinned key), which
      // calls Dock's `onUnpin`, a genuine effect that lands one commit
      // AFTER the render the `waitFor` above already observed, not the
      // same one (unified-rail dock rework — the pin is Dock-level,
      // cross-project state now, so this can no longer be corrected in the
      // SAME render-phase pass `selectedKey`'s own reconciliation uses).
      await waitFor(() => {
        expect(screen.getAllByTestId("terminal-pane")).toHaveLength(1);
      });
      // Persisted to `crs.dockPinnedRow` (unified-rail dock rework — keyed
      // by workspace rather than folded into `crs.dockSelectedRows`'s
      // per-project `pinned` field).
      await waitFor(() => {
        const stored = JSON.parse(localStorage.getItem("crs.dockPinnedRow") ?? "{}");
        expect(stored["7"]).toBeNull();
      });
    });

    it("clears the pin when the currently-pinned row is selected as the new primary — no auto-swap", async () => {
      const sessions = twoRunningControls();
      useDashboardStore.setState({ sessions, sessionsLoaded: true });

      const { user } = renderDock();
      resizeTo(TWO_PANE_WIDTH);
      await screen.findByTestId("terminal-pane");
      await user.click(screen.getByText("pin"));
      expect(await screen.findAllByTestId("terminal-pane")).toHaveLength(2);

      // Selecting "Worker" (the pinned row) as the new primary clears the
      // pin outright — it does NOT promote "dev" (the old primary) into
      // the now-empty pin slot.
      await user.click(screen.getByText("Worker"));

      await waitFor(() => {
        expect(screen.getAllByTestId("terminal-pane")).toHaveLength(1);
      });
      expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "20");
      expect(screen.queryByText("pinned")).not.toBeInTheDocument();
    });

    it("clears the pin when the PRIMARY row's own reconciliation (not a click) reassigns onto the pinned row", async () => {
      // Regression coverage for a real bug caught in review: the primary
      // selection's own neighbour-search reconciliation (this suite's
      // "clears pinnedKey ... when the pinned row's own control vanishes"
      // test above covers the reverse case) can land on the CURRENTLY
      // PINNED row when the old primary's row vanishes instead — nothing
      // upstream of this test's fix excluded the pinned row as a candidate
      // neighbour. Before the fix, this rendered two `DockLogPane`s for the
      // SAME session (a React duplicate-key warning) with no way to unpin
      // it, since the pin affordance is hidden on the now-selected row.
      const sessions = twoRunningControls();
      useDashboardStore.setState({
        sessions,
        sessionsLoaded: true,
        activeWorkspaceId: 7,
      });

      const { user } = renderDock();
      resizeTo(TWO_PANE_WIDTH);
      // Adopt-on-empty selects "dev" (first live row); pin "worker".
      expect(await screen.findByTestId("terminal-pane")).toHaveAttribute("data-session-id", "10");
      await user.click(screen.getByText("pin"));
      expect(await screen.findAllByTestId("terminal-pane")).toHaveLength(2);

      // "dev" — the PRIMARY selection, not the pin — drops out of
      // discovery entirely (its own control removed, no session at all),
      // leaving "worker" (the pinned row) as the only surviving row. The
      // neighbour-search reconciliation has nowhere else to land but
      // "worker", which is exactly the collision this test exists to catch.
      dockByProject[1] = [{ id: "worker", title: "Worker", command: "npm run worker" }];
      useDashboardStore.setState({
        sessions: [sessions[1]],
        sessionsLoaded: true,
      });
      useDashboardStore.getState().bumpDockConfigRefreshTrigger();

      await waitFor(() => {
        expect(screen.queryByText("Dev server")).not.toBeInTheDocument();
      });
      // Exactly one pane (the newly-primary "worker"), never two for the
      // same session, and the pin is gone rather than silently duplicated.
      // Wrapped in `waitFor`, not a synchronous read right after the
      // reconciliation's own DOM update above — unlike the OLD per-column
      // design (an unconditional check in the SAME render that moved
      // `selectedKey`, so the correction landed in the identical commit),
      // this now clears via DockProjectGroup's own pin effect (the row is
      // still active AND now equals `selectedKey`, the collision case that
      // effect exists to catch — see its own doc comment): a genuine
      // `useEffect`, so its `onUnpin` call — and Dock's own re-render
      // dropping the second pane — lands one commit AFTER the render this
      // test's first `waitFor` above already observed, not the same one.
      await waitFor(() => {
        const panes = screen.getAllByTestId("terminal-pane");
        expect(panes).toHaveLength(1);
        expect(panes[0]).toHaveAttribute("data-session-id", "20");
      });
      expect(screen.queryByText("pinned")).not.toBeInTheDocument();
      // Persisted to `crs.dockPinnedRow` keyed by workspace (unified-rail
      // dock rework — see this suite's earlier "control vanishes" test for
      // why the key moved off `crs.dockSelectedRows`). The "falls back to
      // unpinned..." test further below asserts the same key for the same
      // reason.
      await waitFor(() => {
        const stored = JSON.parse(localStorage.getItem("crs.dockPinnedRow") ?? "{}");
        expect(stored["7"]).toBeNull();
      });
    });

    it("falls back to unpinned when the previously-pinned row key no longer matches any row", async () => {
      const sessions = twoRunningControls();
      localStorage.setItem(
        "crs.dockSelectedRows",
        JSON.stringify({ "1": { selected: "dock-config:dev" } }),
      );
      localStorage.setItem(
        "crs.dockPinnedRow",
        JSON.stringify({ "7": { projectId: 1, rowKey: "dock-config:ghost" } }),
      );
      useDashboardStore.setState({
        sessions,
        sessionsLoaded: true,
        activeWorkspaceId: 7,
      });

      renderDock();
      resizeTo(TWO_PANE_WIDTH);

      await screen.findByTestId("terminal-pane");
      expect(screen.getAllByTestId("terminal-pane")).toHaveLength(1);
      expect(screen.getByText("pin")).toBeInTheDocument();
      await waitFor(() => {
        const stored = JSON.parse(localStorage.getItem("crs.dockPinnedRow") ?? "{}");
        expect(stored["7"]).toBeNull();
      });
    });
  });

  // Hermes review (PR #1276) — a dedicated cross-project regression test
  // for DockProjectGroup's pin-vanish `useEffect`, separate from the
  // same-project vanish/collision cases already covered in the "issue
  // #1239" suite above: the pin belongs to a DIFFERENT project than the
  // one currently active, so this is the one case where a render-phase
  // "adjust state during render" correction (safe only for a component's
  // own state) genuinely cannot apply — Dock (the pin's actual owner) only
  // ever learns about a vanished pinned row via this effect's `onUnpin`
  // call.
  describe("unified-rail dock rework — cross-project pin", () => {
    it("clears via the pin-vanish effect when the pinned row's project is different from the active one and its control disappears", async () => {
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
        activeWorkspaceId: 13,
      });

      renderDock([1, 2]);
      // Project 1 (the first tiled project) is active by default.
      expect(await screen.findByTestId("terminal-pane")).toHaveAttribute("data-session-id", "10");

      // Pin project 2's row while project 1 stays active — the pin
      // affordance isn't gated on `canShowSecondPane` (only its dimmed
      // styling is), so this doesn't need a wide enough dock to actually
      // show a second pane.
      const secondDevRow = screen.getByText("Second dev").closest(".dock-monitor") as HTMLElement;
      const pinTag = secondDevRow.querySelector(".dock-monitor-pin") as HTMLElement;
      const user = userEvent.setup();
      await user.click(pinTag);

      await waitFor(() => {
        const stored = JSON.parse(localStorage.getItem("crs.dockPinnedRow") ?? "{}");
        expect(stored["13"]).toEqual({ projectId: 2, rowKey: "dock-config:dev2" });
      });
      // Pinning a row in project 2 doesn't disturb project 1's own primary
      // selection.
      expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "10");

      // Project 2's pinned control disappears from discovery entirely (no
      // orphan session survives it either).
      dockByProject[2] = [];
      useDashboardStore.setState({
        projects: [PROJECT, PROJECT_2],
        sessions: [sessions[0]],
        sessionsLoaded: true,
      });
      useDashboardStore.getState().bumpDockConfigRefreshTrigger();

      await waitFor(() => {
        expect(screen.queryByText("Second dev")).not.toBeInTheDocument();
      });
      await waitFor(() => {
        const stored = JSON.parse(localStorage.getItem("crs.dockPinnedRow") ?? "{}");
        expect(stored["13"]).toBeNull();
      });
      // Project 1 stays active and its own primary pane is unaffected
      // throughout.
      expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "10");
    });
  });

  // Unified-rail dock rework — a project section can be collapsed to hide
  // its own rows without affecting any other project's, or the dock's
  // panes.
  describe("unified-rail dock rework — collapsible project sections", () => {
    it("collapsing a project section hides its rows and persists the flag per workspace", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      useDashboardStore.setState({
        sessionsLoaded: true,
        activeWorkspaceId: 11,
      });

      renderDock();
      await screen.findByText("Dev server");

      const user = userEvent.setup();
      await user.click(screen.getByTitle("Collapse"));

      await waitFor(() => {
        expect(screen.queryByText("Dev server")).not.toBeInTheDocument();
      });
      const stored = JSON.parse(localStorage.getItem("crs.dockCollapsedGroups") ?? "{}");
      expect(stored["11"]).toEqual([1]);

      await user.click(screen.getByTitle("Expand"));
      expect(await screen.findByText("Dev server")).toBeInTheDocument();
    });
  });
});

// @vitest-environment jsdom
// A single dock monitor's own header — split out of the former monolithic
// Dock.test.tsx (PR 28, Wave 5 of .claude/plans/can-we-do-a-warm-cocke.md).
// Still mounts the full `<Dock>` (same reasoning as
// session-row/Header.test.tsx's own header comment) — DockMonitor's own
// props are computed inside DockColumn's map loop from a lot of column-level
// state, so a full render through a fake in-memory backend
// (../test/dockMonitorHarness.tsx) is the simplest way to exercise the real
// wiring.
//
// This file owns the plain start/kill toggle, the persisted rail-row
// selection (#1238), the pinned second log pane (#1239) and the unified-rail
// project sections. Its siblings, split out of it to stay under the
// file-size ceiling (#3699): DockMonitor.docker.test.tsx (the Docker Compose
// kebab/check-update/pull-restart surface), DockMonitor.worktree.test.tsx
// (the worktree/branch selector, including the U5/U8/Hermes-round-1
// relaunch-race regressions and its own keyboard nav) and
// DockMonitor.a11y.test.tsx (P10's keyboard accessibility).
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, act, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  mockTerminalPaneFactory,
  PROJECT,
  DEV_LAUNCH,
  dockByProject,
  installDockHarness,
} from "../test/dockMonitorHarness.js";
import { Dock } from "../Dock.js";
import { useDashboardStore } from "../store/index.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import type { Session } from "../api/index.js";
import { makeProject, makeSession } from "../test/fixtures.js";

// xterm.js can't run in jsdom; see mockTerminalPaneFactory's own comment. The
// harness is imported before ../Dock.js, so the factory can reference it.
vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();
  describe("monitor toggle", () => {
    it("toggles a configured monitor on/off via createSession/deleteSession", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const user = userEvent.setup();
      const createSession = vi.fn().mockResolvedValue({});
      const deleteSession = vi.fn().mockResolvedValue(undefined);
      useDashboardStore.setState({
        projects: [PROJECT],
        sessions: [],
        createSession,
        deleteSession,
        // U8 — this test is about the plain toggle round-trip, not the new
        // arm-then-confirm gate on the kill half of that toggle (see the
        // dedicated "U8" describe block below), so confirmBeforeKill is
        // explicitly off here rather than left at DEFAULT_SETTINGS' own
        // `true`.
        settings: {
          ...DEFAULT_SETTINGS,
          sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: false },
        },
      });

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      const header = await screen.findByText("Dev server");
      expect(screen.getByText("off")).toBeInTheDocument();
      await user.click(header);

      expect(createSession).toHaveBeenCalledWith(1, "npm run dev", {
        cwd: undefined,
        ...DEV_LAUNCH,
      });

      const runningSession: Session = makeSession({
        id: 99,
        command: "npm run dev",
        cwd: null,
        env: null,
        kind: "dock",
        activity: "idle",
        sessionStatus: "idle",
        sessionStatusSeverity: "dormant",
      });
      useDashboardStore.setState({
        projects: [PROJECT],
        sessions: [runningSession],
        createSession,
        deleteSession,
      });

      // Dock master-detail rework — stopping a running stream is now the
      // trailing "on"/"off" tag's own job, not the row body's (clicking the
      // row body only SELECTS; see DockMonitor.tsx's own header comment on
      // the select-vs-toggle split, and the dedicated tests below for that
      // split itself).
      await screen.findByText("Dev server");
      const onTag = screen.getByText("on");
      await user.click(onTag);

      expect(deleteSession).toHaveBeenCalledWith(99);
    });

    it("dock master-detail rework — clicking a running row's body SELECTS it without stopping its stream", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const user = userEvent.setup();
      const deleteSession = vi.fn().mockResolvedValue(undefined);
      const runningSession: Session = makeSession({
        id: 99,
        command: "npm run dev",
        kind: "dock",
      });
      useDashboardStore.setState({
        projects: [PROJECT],
        sessions: [runningSession],
        deleteSession,
        settings: {
          ...DEFAULT_SETTINGS,
          sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: false },
        },
      });

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      const row = await screen.findByText("Dev server");
      await user.click(row);

      expect(deleteSession).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "99");
      });
    });
  });

  describe("issue #1238 — persisted rail-row selection survives reload", () => {
    // Both rows already have a live stream (reload-with-streams-already-
    // running), same setup the adopt-on-empty reconciliation itself is
    // built around (Dock.tsx's own doc comment on `lastRows`). Without a
    // persisted selection, adopt-on-empty would pick "dev" — it's first in
    // `dockByProject[1]` and therefore first in `liveRowKeys`. Persisting
    // "worker" (a non-docker, dock.json-style control, so its row key is
    // `dock-config:worker` per dockRowKey's own doc comment) proves the
    // persisted value is consulted BEFORE that fallback, not just as a
    // tiebreaker for a case adopt-on-empty would already get right.
    function twoRunningControls() {
      dockByProject[1] = [
        { id: "dev", title: "Dev server", command: "npm run dev" },
        { id: "worker", title: "Worker", command: "npm run worker" },
      ];
      return [
        makeSession({ id: 10, command: "npm run dev", kind: "dock", status: "active" }),
        makeSession({ id: 20, command: "npm run worker", kind: "dock", status: "active" }),
      ];
    }

    it("restores the persisted row and shows its log pane in the same commit adopt-on-empty would have used for the wrong row", async () => {
      const sessions = twoRunningControls();
      localStorage.setItem(
        "crs.dockSelectedRows",
        JSON.stringify({ "1": { selected: "dock-config:worker" } }),
      );
      useDashboardStore.setState({ projects: [PROJECT], sessions, sessionsLoaded: true });

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
      useDashboardStore.setState({ projects: [PROJECT], sessions, sessionsLoaded: true });

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
      useDashboardStore.setState({ projects: [PROJECT], sessions: [], sessionsLoaded: true });

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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

      const { unmount } = render(
        <Dock workspaceProjectIds={[1, 2]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );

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
      render(<Dock workspaceProjectIds={[1, 2]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
      useDashboardStore.setState({ projects: [PROJECT], sessions: [], sessionsLoaded: true });

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
    // Both rows already running — the same twoRunningControls() shape the
    // #1238 suite above uses, duplicated rather than shared across
    // describe blocks (each block's own beforeEach reassigns dockByProject
    // independently, and this file's own convention — see the #1240 suite
    // further down — is a per-suite local helper rather than a single
    // shared one threaded through every describe).
    function twoRunningControls() {
      dockByProject[1] = [
        { id: "dev", title: "Dev server", command: "npm run dev" },
        { id: "worker", title: "Worker", command: "npm run worker" },
      ];
      return [
        makeSession({ id: 10, command: "npm run dev", kind: "dock", status: "active" }),
        makeSession({ id: 20, command: "npm run worker", kind: "dock", status: "active" }),
      ];
    }

    // Overrides the outer beforeEach's own no-op ResizeObserver stub with
    // one that captures every constructed observer's callback — this
    // suite, unlike every other one in this file, actually needs to FIRE
    // the callback to simulate the column crossing `twoPaneThresholdPx`
    // (Dock.tsx). Runs after the outer beforeEach (nested `beforeEach`s run
    // outer-to-inner), so this simply replaces the earlier stub.
    let resizeCallbacks: Array<(entries: Array<{ contentRect: { width: number } }>) => void>;
    beforeEach(() => {
      resizeCallbacks = [];
      vi.stubGlobal(
        "ResizeObserver",
        vi.fn(function (cb: (entries: Array<{ contentRect: { width: number } }>) => void) {
          resizeCallbacks.push(cb);
          return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
        }),
      );
    });

    // Fires every captured observer's callback with a synthetic
    // contentRect width — jsdom never actually resizes anything, so this
    // is the hand-driven equivalent of a real layout engine reporting a
    // new column width.
    function resizeTo(width: number) {
      act(() => {
        for (const cb of resizeCallbacks) {
          cb([{ contentRect: { width } }]);
        }
      });
    }

    // Derived from the SAME defaults `stackedThresholdPx`/
    // `twoPaneThresholdPx` (Dock.tsx) are: DEFAULT_RAIL_WIDTH 280 +
    // RAIL_DIVIDER_WIDTH_PX 6 + `dockMonitorMinWidthPx(14, 4)`, pinned at
    // 364 by dockHelpers.test.ts, plus (for two panes only)
    // PANE_DIVIDER_WIDTH_PX 6 — issue #1244's draggable divider between the
    // two panes, which replaced the earlier fixed `.dock-log-pane +
    // .dock-log-pane` CSS margin an earlier version of this threshold
    // omitted entirely (mullion-reviewer). One pane's floor:
    // 280 + 6 + 364 = 650. Two panes' floor: 280 + 6 + 364*2 + 6 = 1020.
    const STACKED_WIDTH = 500; // below 650 — rail flips to stacked mode too
    const ONE_PANE_WIDTH = 800; // between 650 and 1020 — one pane fits
    const TWO_PANE_WIDTH = 1100; // above 1020 — both panes fit

    it("pins a non-selected row as a second log pane, and unpins it on a second click", async () => {
      const sessions = twoRunningControls();
      useDashboardStore.setState({ projects: [PROJECT], sessions, sessionsLoaded: true });
      const user = userEvent.setup();

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
      resizeTo(TWO_PANE_WIDTH);

      // Adopt-on-empty picks "dev" (first live row) as the primary
      // selection — its pin affordance is hidden (it's the selected row),
      // leaving "Worker"'s the only "pin" text on screen.
      expect(await screen.findByTestId("terminal-pane")).toHaveAttribute("data-session-id", "10");

      await user.click(screen.getByText("pin"));

      const panes = await screen.findAllByTestId("terminal-pane");
      expect(panes).toHaveLength(2);
      expect(panes[1]).toHaveAttribute("data-session-id", "20");
      expect(screen.getByText("pinned")).toBeInTheDocument();

      await user.click(screen.getByText("pinned"));
      await waitFor(() => {
        expect(screen.getAllByTestId("terminal-pane")).toHaveLength(1);
      });
      expect(screen.getByText("pin")).toBeInTheDocument();
    });

    it("gates the second pane on column width in both directions, without ever clearing pinnedKey itself", async () => {
      const sessions = twoRunningControls();
      useDashboardStore.setState({ projects: [PROJECT], sessions, sessionsLoaded: true });
      const user = userEvent.setup();

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
      resizeTo(TWO_PANE_WIDTH);
      await screen.findByTestId("terminal-pane");

      await user.click(screen.getByText("pin"));
      expect(await screen.findAllByTestId("terminal-pane")).toHaveLength(2);
      expect(document.querySelector(".dock-monitor-pin--pinned")).not.toBeNull();
      expect(document.querySelector(".dock-monitor-pin--hidden")).toBeNull();

      // Narrow past `twoPaneThresholdPx` but still above `stackedThresholdPx`
      // — the second pane disappears, but the pin itself survives: the
      // indicator switches to its dimmed `--hidden` variant instead of
      // reverting to a plain unpinned "pin" tag, proving the pin state
      // (not just the pane) is what this asserts.
      resizeTo(ONE_PANE_WIDTH);
      await waitFor(() => {
        expect(screen.getAllByTestId("terminal-pane")).toHaveLength(1);
      });
      expect(document.querySelector(".dock-monitor-pin--hidden")).not.toBeNull();
      expect(document.querySelector(".dock-monitor-pin--pinned")).toBeNull();
      expect(screen.getByText("pinned")).toBeInTheDocument();

      // Widen back past the threshold — restores with no re-click.
      resizeTo(TWO_PANE_WIDTH);
      await waitFor(() => {
        expect(screen.getAllByTestId("terminal-pane")).toHaveLength(2);
      });
      expect(document.querySelector(".dock-monitor-pin--pinned")).not.toBeNull();
      expect(document.querySelector(".dock-monitor-pin--hidden")).toBeNull();
    });

    it("never shows the second pane in stacked mode, even with room-by-width-alone and an active pin", async () => {
      const sessions = twoRunningControls();
      useDashboardStore.setState({ projects: [PROJECT], sessions, sessionsLoaded: true });
      const user = userEvent.setup();

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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

    it("clears pinnedKey (with no reassignment) when the pinned row's own control vanishes", async () => {
      const sessions = twoRunningControls();
      useDashboardStore.setState({
        projects: [PROJECT],
        sessions,
        sessionsLoaded: true,
        activeWorkspaceId: 7,
      });
      const user = userEvent.setup();

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
        projects: [PROJECT],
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
      useDashboardStore.setState({ projects: [PROJECT], sessions, sessionsLoaded: true });
      const user = userEvent.setup();

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
        projects: [PROJECT],
        sessions,
        sessionsLoaded: true,
        activeWorkspaceId: 7,
      });
      const user = userEvent.setup();

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
        projects: [PROJECT],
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
        projects: [PROJECT],
        sessions,
        sessionsLoaded: true,
        activeWorkspaceId: 7,
      });

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
      resizeTo(TWO_PANE_WIDTH);

      const panes = await screen.findAllByTestId("terminal-pane");
      expect(panes).toHaveLength(2);
      expect(panes[0]).toHaveAttribute("data-session-id", "10");
      expect(panes[1]).toHaveAttribute("data-session-id", "20");
      expect(screen.getByText("pinned")).toBeInTheDocument();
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
        projects: [PROJECT],
        sessions,
        sessionsLoaded: true,
        activeWorkspaceId: 7,
      });

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
      resizeTo(TWO_PANE_WIDTH);

      await screen.findByTestId("terminal-pane");
      expect(screen.getAllByTestId("terminal-pane")).toHaveLength(1);
      expect(screen.getByText("pin")).toBeInTheDocument();
      await waitFor(() => {
        const stored = JSON.parse(localStorage.getItem("crs.dockPinnedRow") ?? "{}");
        expect(stored["7"]).toBeNull();
      });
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
          projects: [PROJECT],
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 5,
        });
        const user = userEvent.setup();

        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
          projects: [PROJECT],
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 5,
        });
        const user = userEvent.setup();

        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
          projects: [PROJECT],
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 9,
        });

        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
          projects: [PROJECT],
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 9,
        });

        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
          projects: [PROJECT],
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 5,
        });
        const user = userEvent.setup();

        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
            // Issue #1727 — the session's host: the raw column (null = inherits
            // its project's) and the resolved one the host badge shows.
            hostId: null,
            resolvedHostId: "local",
            // Issue #1852 — the placement decision's own words; null when
            // nothing was decided here (a test session's default).
            placementReason: null,
          }),
          makeSession({
            id: 30,
            projectId: 2,
            command: "npm run second-dev",
            kind: "dock",
            status: "active",
            // Issue #1727 — the session's host: the raw column (null = inherits
            // its project's) and the resolved one the host badge shows.
            hostId: null,
            resolvedHostId: "local",
            // Issue #1852 — the placement decision's own words; null when
            // nothing was decided here (a test session's default).
            placementReason: null,
          }),
        ];
        localStorage.setItem("crs.dockPaneSplitRatio", JSON.stringify({ "3": 0.6 }));
        useDashboardStore.setState({
          projects: [PROJECT, PROJECT2],
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: 3,
        });
        const user = userEvent.setup();

        render(
          <Dock workspaceProjectIds={[1, 2]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
        );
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
          projects: [PROJECT],
          sessions,
          sessionsLoaded: true,
          activeWorkspaceId: null,
        });
        const user = userEvent.setup();

        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
        }),
        makeSession({
          id: 30,
          projectId: 2,
          command: "npm run second-dev",
          kind: "dock",
          status: "active",
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
        }),
      ];
      useDashboardStore.setState({
        projects: [PROJECT, PROJECT_2],
        sessions,
        sessionsLoaded: true,
        activeWorkspaceId: 11,
      });

      render(<Dock workspaceProjectIds={[1, 2]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
        }),
        makeSession({
          id: 30,
          projectId: 2,
          command: "npm run second-dev",
          kind: "dock",
          status: "active",
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
        }),
      ];
      useDashboardStore.setState({
        projects: [PROJECT, PROJECT_2],
        sessions,
        sessionsLoaded: true,
        activeWorkspaceId: 13,
      });

      render(<Dock workspaceProjectIds={[1, 2]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
        projects: [PROJECT],
        sessions: [],
        sessionsLoaded: true,
        activeWorkspaceId: 11,
      });

      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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

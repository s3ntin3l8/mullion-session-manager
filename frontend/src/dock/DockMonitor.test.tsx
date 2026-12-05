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
// This file owns the plain start/kill toggle and the row's pin tag. Its
// siblings: DockMonitor.docker.test.tsx (the row's Docker Compose surface:
// service kebab, check-update, held and orphaned rows),
// DockMonitor.worktree.test.tsx (the row's worktree/branch selector and U8's
// confirm-before-kill) and DockMonitor.a11y.test.tsx (P10's keyboard
// accessibility). What these suites used to cover beyond the row itself
// moved to the module that decides it (#3734): ../Dock.pinnedPane.test.tsx,
// DockProjectGroup.selection.test.tsx, DockStackHeader.dock.test.tsx,
// DockLogPane.dock.test.tsx, useDockProject.docker.test.tsx,
// useDockProject.worktree.test.tsx and ../ui/CustomSelect.dockWorktree.test.tsx.
import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { mockTerminalPaneFactory } from "../test/dockTerminalPaneMock.js";
import {
  dockByProject,
  installResizeCapture,
  renderDock,
  twoRunningControls,
  installDockHarness,
} from "../test/dockMonitorHarness.js";
import { DEV_LAUNCH, ONE_PANE_WIDTH, TWO_PANE_WIDTH } from "../test/dockFixtures.js";
import { useDashboardStore } from "../store/index.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import type { Session } from "../api/index.js";
import { makeSession } from "../test/fixtures.js";

// xterm.js can't run in jsdom; see mockTerminalPaneFactory's own comment. The
// harness is imported before ../Dock.js, so the factory can reference it.
vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();
  describe("monitor toggle", () => {
    it("toggles a configured monitor on/off via createSession/deleteSession", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      const deleteSession = vi.fn().mockResolvedValue(undefined);
      useDashboardStore.setState({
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

      const { user } = renderDock();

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
      const deleteSession = vi.fn().mockResolvedValue(undefined);
      const runningSession: Session = makeSession({
        id: 99,
        command: "npm run dev",
        kind: "dock",
      });
      useDashboardStore.setState({
        sessions: [runningSession],
        deleteSession,
        settings: {
          ...DEFAULT_SETTINGS,
          sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: false },
        },
      });

      const { user } = renderDock();

      const row = await screen.findByText("Dev server");
      await user.click(row);

      expect(deleteSession).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "99");
      });
    });
  });

  describe("issue #1239 — pinned second log pane", () => {
    const resizeTo = installResizeCapture();

    it("pins a non-selected row as a second log pane, and unpins it on a second click", async () => {
      const sessions = twoRunningControls();
      useDashboardStore.setState({ sessions, sessionsLoaded: true });

      const { user } = renderDock();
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
      useDashboardStore.setState({ sessions, sessionsLoaded: true });

      const { user } = renderDock();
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
  });
});

// @vitest-environment jsdom
// DockLogPane's own props on the column's one log pane — the terminal it
// mounts gets inputAffordances={false} and the pane carries the min-width/
// min-height floor. Moved here from DockMonitor.docker.test.tsx (#3734): the
// DockMonitor row renders no terminal, DockLogPane.tsx sets both.
import { describe, it, expect, vi } from "vitest";
import { screen } from "@testing-library/react";
import { mockTerminalPaneFactory } from "../test/dockTerminalPaneMock.js";
import { dockByProject, renderDock, installDockHarness } from "../test/dockMonitorHarness.js";
import { dockerControl } from "../test/dockFixtures.js";
import { useDashboardStore } from "../store/index.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import { makeSession } from "../test/fixtures.js";

vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();
  describe("Docker Compose services (issue #73)", () => {
    it("PR3 — a running dock monitor's terminal gets inputAffordances={false} — no attach-image or mic button over a log stream", async () => {
      dockByProject[1] = [dockerControl()];
      const runningSession = makeSession({
        id: 42,
        kind: "dock",
        name: "docker-logs:sanctuary-web",
        command: dockerControl().command,
      });
      useDashboardStore.setState({ sessions: [runningSession] });
      renderDock();

      const pane = await screen.findByTestId("terminal-pane");
      expect(pane).toHaveAttribute("data-input-affordances", "false");
    });

    it("dock master-detail rework — the column's one log pane carries an inline min-width/min-height (on .dock-log-pane itself, not its body) derived from the user's live terminal settings", async () => {
      // The pane itself must reserve room for the server's minimum grid
      // because the body can be clipped by the pane's overflow.
      dockByProject[1] = [dockerControl()];
      const runningSession = makeSession({
        id: 42,
        kind: "dock",
        name: "docker-logs:sanctuary-web",
        command: dockerControl().command,
      });
      useDashboardStore.setState({
        sessions: [runningSession],
        settings: {
          ...DEFAULT_SETTINGS,
          terminal: { ...DEFAULT_SETTINGS.terminal, fontSize: 14, padding: 4 },
        },
      });
      renderDock();

      const pane = await screen.findByTestId("terminal-pane");
      const body = pane.closest(".dock-log-pane-body") as HTMLElement;
      const logPane = body.closest(".dock-log-pane") as HTMLElement;
      // dockMonitorMinWidthPx(14, 4) === 364 and the body-only
      // dockMonitorMinHeightPx(14, 4) === 88. See the worked derivations
      // in dockHelpers.test.ts.
      expect(logPane.style.minWidth).toBe("364px");
      expect(logPane.style.minHeight).toBe("88px");
      // The body itself carries no inline min-height/min-width of its own —
      // the pane's own explicit floor is what has to force room for it, per
      // the mechanism this test's own header comment documents.
      expect(body.style.minHeight).toBe("");
      expect(body.style.minWidth).toBe("");
    });
  });
});

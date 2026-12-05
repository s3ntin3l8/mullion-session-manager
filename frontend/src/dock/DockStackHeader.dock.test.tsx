// @vitest-environment jsdom
// The compose-stack header's kebab (#73): which of its actions must be
// armed before they fire, and its "running…" indicator. Moved here from
// DockMonitor.docker.test.tsx (#3734): the stack menu and its confirm flags
// are DockStackHeader.tsx's, not the DockMonitor row's (whose own service
// kebab stays tested there). Which actions a stack offers (canPull/canRebuild)
// is decided by useDockProject, so those tests are in useDockProject.docker.
// Mounts the full <Dock> via ../test/dockMonitorHarness.tsx.
import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { mockTerminalPaneFactory } from "../test/dockTerminalPaneMock.js";
import {
  dockByProject,
  updateByProject,
  rebuildByProject,
  stackActionByProject,
  fetchMock,
  renderDock,
  stackKebab,
  installDockHarness,
} from "../test/dockMonitorHarness.js";
import { dockerControl } from "../test/dockFixtures.js";
import { useDashboardStore } from "../store/index.js";

vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();
  describe("Docker Compose services (issue #73)", () => {
    it("'Pull & restart stack' requires arming (two clicks) before it fires", async () => {
      dockByProject[1] = [dockerControl()];
      updateByProject[1] = {
        sessionId: 42,
        control: {
          id: "docker-update:sanctuary",
          title: "Update sanctuary",
          command:
            "docker compose -p 'sanctuary' ... pull && docker compose -p 'sanctuary' ... up -d",
          source: "docker",
        },
      };
      const refreshSessions = vi.fn().mockResolvedValue(undefined);
      useDashboardStore.setState({ sessions: [], refreshSessions });
      const { user } = renderDock();

      await screen.findByText("web");
      await user.click(stackKebab());
      const item = await screen.findByText("Pull & restart stack");

      await user.click(item);
      expect(fetchMock).not.toHaveBeenCalledWith(
        "/api/projects/1/docker/update",
        expect.anything(),
      );
      expect(await screen.findByText("Click again — restarts the whole stack")).toBeInTheDocument();

      await user.click(screen.getByText("Click again — restarts the whole stack"));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/projects/1/docker/update",
          expect.objectContaining({ method: "POST" }),
        );
      });
      expect(refreshSessions).toHaveBeenCalled();
    });

    it("Hermes review — no persistent 'running' indicator when nothing is running", async () => {
      dockByProject[1] = [dockerControl()];
      renderDock();

      await screen.findByText("web");
      expect(document.querySelector(".dock-stack-action-running")).toBeNull();
    });

    it("'Rebuild & restart stack' requires arming before it fires the rebuild route", async () => {
      dockByProject[1] = [
        dockerControl({ docker: { ...dockerControl().docker, buildable: true, pullable: false } }),
      ];
      rebuildByProject[1] = {
        sessionId: 43,
        control: { id: "docker-rebuild:sanctuary", title: "Rebuild sanctuary", source: "docker" },
      };
      const refreshSessions = vi.fn().mockResolvedValue(undefined);
      useDashboardStore.setState({ sessions: [], refreshSessions });
      const { user } = renderDock();

      await screen.findByText("web");
      await user.click(stackKebab());
      await user.click(await screen.findByText("Rebuild & restart stack"));

      expect(fetchMock).not.toHaveBeenCalledWith(
        "/api/projects/1/docker/stack/rebuild",
        expect.anything(),
      );
      await user.click(
        await screen.findByText("Click again — rebuilds and restarts the whole stack"),
      );

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/projects/1/docker/stack/rebuild",
          expect.objectContaining({ method: "POST" }),
        );
      });
      expect(refreshSessions).toHaveBeenCalled();
    });

    it("stack Restart/Apply fire immediately and Stop stack requires arming", async () => {
      dockByProject[1] = [dockerControl()];
      stackActionByProject[1] = {
        sessionId: 44,
        control: { id: "docker-restart:sanctuary", title: "Restart sanctuary", source: "docker" },
      };
      const refreshSessions = vi.fn().mockResolvedValue(undefined);
      useDashboardStore.setState({ sessions: [], refreshSessions });
      const { user } = renderDock();

      await screen.findByText("web");
      await user.click(stackKebab());
      await user.click(await screen.findByText("Restart stack"));
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/projects/1/docker/stack/restart",
          expect.objectContaining({ method: "POST" }),
        );
      });
      expect(refreshSessions).toHaveBeenCalled();

      await user.click(stackKebab());
      await user.click(await screen.findByText("Apply config"));
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/projects/1/docker/stack/apply",
          expect.objectContaining({ method: "POST" }),
        );
      });

      await user.click(stackKebab());
      await user.click(await screen.findByText("Stop stack"));
      expect(fetchMock).not.toHaveBeenCalledWith(
        "/api/projects/1/docker/stack/stop",
        expect.anything(),
      );
      await user.click(await screen.findByText("Click again — stops the whole stack"));
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/projects/1/docker/stack/stop",
          expect.objectContaining({ method: "POST" }),
        );
      });
    });
  });
});

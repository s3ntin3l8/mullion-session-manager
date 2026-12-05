// @vitest-environment jsdom
// CustomSelect's keyboard navigation, as the dock row's worktree picker uses
// it (ArrowDown opens and focuses, Enter selects, Escape/Tab close, the
// arrows wrap). Moved here from dock/DockMonitor.worktree.test.tsx (#3734):
// every key handled here is CustomSelect.tsx's, DockMonitor only passes it
// options. Mounts the full <Dock> through ../test/dockMonitorHarness.tsx.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen } from "@testing-library/react";
import { mockTerminalPaneFactory } from "../test/dockTerminalPaneMock.js";
import {
  dockByProject,
  renderDock,
  setupStore,
  installDockHarness,
} from "../test/dockMonitorHarness.js";
import { MULTI_WORKTREE } from "../test/dockFixtures.js";

vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();
  describe("worktree selector", () => {
    describe("keyboard navigation", () => {
      beforeEach(() => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      });

      it("opens the menu via ArrowDown and focuses the first option", async () => {
        setupStore({ gitBranchesByProject: { 1: MULTI_WORKTREE } });
        const { container, user } = renderDock();
        await screen.findByText("Dev server");

        const wrapper = container.querySelector(".dock-monitor-worktree-select") as HTMLElement;
        const trigger = wrapper.querySelector(".custom-select-trigger") as HTMLButtonElement;
        trigger.focus();
        await user.keyboard("{ArrowDown}");

        expect(document.querySelector(".custom-select-menu")).toBeInTheDocument();
        expect(trigger.getAttribute("aria-expanded")).toBe("true");
        expect(document.querySelector(".custom-select-item.focused")).toBeInTheDocument();
        expect(trigger.getAttribute("aria-activedescendant")).toBe("custom-select-opt-0");
      });

      it("selects the focused option via Enter, updating the selected value", async () => {
        setupStore({ gitBranchesByProject: { 1: MULTI_WORKTREE } });
        const { container, user } = renderDock();
        await screen.findByText("Dev server");

        const wrapper = container.querySelector(".dock-monitor-worktree-select") as HTMLElement;
        const trigger = wrapper.querySelector(".custom-select-trigger") as HTMLButtonElement;
        trigger.focus();

        // ArrowDown twice navigates from main (index 0) to feature-x (index 1)
        await user.keyboard("{ArrowDown}{ArrowDown}");
        await user.keyboard("{Enter}");

        // Menu closes and the selected value updates
        expect(trigger.getAttribute("data-selected-value")).toBe(
          "/home/x/mullion/.mullion-worktrees/feature-x",
        );
      });

      it("closes the menu via Escape", async () => {
        setupStore({ gitBranchesByProject: { 1: MULTI_WORKTREE } });
        const { container, user } = renderDock();
        await screen.findByText("Dev server");

        const wrapper = container.querySelector(".dock-monitor-worktree-select") as HTMLElement;
        const trigger = wrapper.querySelector(".custom-select-trigger") as HTMLButtonElement;
        trigger.focus();
        await user.keyboard("{ArrowDown}");
        expect(document.querySelector(".custom-select-menu")).toBeInTheDocument();

        await user.keyboard("{Escape}");
        expect(trigger.getAttribute("aria-expanded")).toBe("false");
      });

      it("closes the menu via Tab", async () => {
        setupStore({ gitBranchesByProject: { 1: MULTI_WORKTREE } });
        const { container, user } = renderDock();
        await screen.findByText("Dev server");

        const wrapper = container.querySelector(".dock-monitor-worktree-select") as HTMLElement;
        const trigger = wrapper.querySelector(".custom-select-trigger") as HTMLButtonElement;
        trigger.focus();
        await user.keyboard("{ArrowDown}");
        expect(document.querySelector(".custom-select-menu")).toBeInTheDocument();

        await user.keyboard("{Tab}");
        expect(trigger.getAttribute("aria-expanded")).toBe("false");
      });

      it("navigates up and down through options via arrow keys", async () => {
        setupStore({ gitBranchesByProject: { 1: MULTI_WORKTREE } });
        const { container, user } = renderDock();
        await screen.findByText("Dev server");

        const wrapper = container.querySelector(".dock-monitor-worktree-select") as HTMLElement;
        const trigger = wrapper.querySelector(".custom-select-trigger") as HTMLButtonElement;
        trigger.focus();
        await user.keyboard("{ArrowDown}");

        // Down moves from main (0) to feature-x (1)
        await user.keyboard("{ArrowDown}");
        let focused = document.querySelectorAll(".custom-select-item.focused");
        expect(focused).toHaveLength(1);
        expect(trigger.getAttribute("aria-activedescendant")).toBe("custom-select-opt-1");

        // Up moves back to main (0)
        await user.keyboard("{ArrowUp}");
        focused = document.querySelectorAll(".custom-select-item.focused");
        expect(focused).toHaveLength(1);
        expect(trigger.getAttribute("aria-activedescendant")).toBe("custom-select-opt-0");

        // Up wraps around to last option
        await user.keyboard("{ArrowUp}");
        focused = document.querySelectorAll(".custom-select-item.focused");
        expect(focused).toHaveLength(1);
        expect(trigger.getAttribute("aria-activedescendant")).toBe("custom-select-opt-1");
      });
    });
  });
});

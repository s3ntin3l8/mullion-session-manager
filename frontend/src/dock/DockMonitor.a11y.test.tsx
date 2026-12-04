// @vitest-environment jsdom
// #3357 — the dock monitor row is a container with one keyboard control.
// A sibling of DockMonitor.test.tsx: that file is past the line ceiling.
// The "Dock > P10" suite below moved here from it (#3699): it mounts the
// full <Dock> through the fake backend in ../test/dockMonitorHarness.tsx.
import {
  mockTerminalPaneFactory,
  PROJECT,
  DEV_LAUNCH,
  dockByProject,
  installDockHarness,
} from "../test/dockMonitorHarness.js";
import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DockMonitor } from "./DockMonitor.js";
import type { DockControl, GitBranchesResult, Session } from "../api/index.js";
import type { CustomSelectOption } from "../ui/CustomSelect.js";
import { expectNameHasVisibleText, expectNoNestedInteractive } from "../test/a11y.js";
import { Dock } from "../Dock.js";
import { useDashboardStore } from "../store/index.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import { makeSession } from "../test/fixtures.js";

// xterm.js can't run in jsdom; see mockTerminalPaneFactory's own comment. The
// harness is imported before ../Dock.js, so the factory can reference it.
vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

const CONTROL: DockControl = { id: "dev", title: "Dev server", command: "npm run dev" };

const OPTIONS: CustomSelectOption[] = [
  { value: "/home/x/mullion", label: "main" },
  { value: "branch:feature-y", label: "feature-y" },
];

function renderMonitor(onSelect = vi.fn()) {
  return render(
    <DockMonitor
      control={CONTROL}
      running={undefined}
      selected={false}
      showSelector
      selectedValue="/home/x/mullion"
      worktreeOptions={OPTIONS}
      onWorktreeChange={vi.fn()}
      updateAvailable={false}
      dockerStatus={null}
      checkStatus={undefined}
      armed={false}
      confirmBeforeKill={false}
      onSelect={onSelect}
      onToggleStream={vi.fn()}
      pinned={false}
      canShowSecondPane={false}
      onTogglePin={vi.fn()}
      onCheckUpdate={vi.fn()}
      onServiceRestart={vi.fn()}
      onServiceStop={vi.fn()}
      onServiceStart={vi.fn()}
    />,
  );
}

describe("DockMonitor accessibility (#3357)", () => {
  it("is a container: one open button first in tab order, no nested controls", async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    const { container } = renderMonitor(onSelect);
    const row = container.querySelector(".dock-monitor") as HTMLElement;
    expect(row).not.toHaveAttribute("role");
    expect(row).not.toHaveAttribute("tabindex");
    expectNoNestedInteractive(row);

    const open = screen.getByRole("button", { name: /Dev server, main, off, pin/ });
    expect(open).toHaveClass("dock-monitor-open");
    // The header's text nodes sit flush against each other, so the row's
    // combined text is not a sequence of words. The open button carries the
    // title, which is what a voice-control user reads as the row's name.
    expectNameHasVisibleText(open, row.querySelector(".dock-monitor-name")!);

    const worktree = screen.getByRole("button", { name: "Dev server worktree: main" });
    expectNameHasVisibleText(worktree);
    const stream = screen.getByRole("button", { name: "Dev server, log streaming off" });
    expectNameHasVisibleText(stream);
    const pin = screen.getByRole("button", { name: "Dev server, pin second log pane" });
    expectNameHasVisibleText(pin);

    await user.tab();
    expect(open).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledTimes(1);

    await user.tab();
    expect(worktree).toHaveFocus();
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("names a docker row with the status, image pill and logs tag it shows", () => {
    const control: DockControl = {
      id: "docker:sanctuary:web",
      title: "web",
      command: "docker compose logs web",
      source: "docker",
      docker: {
        composeProject: "sanctuary",
        service: "web",
        containerName: "sanctuary-web",
        state: "running",
        status: "Up",
        imageRef: "ghcr.io/s3ntin3l8/sanctuary:edge",
        imageId: "sha256:current",
        buildable: false,
        pullable: true,
      },
    };
    const { container } = render(
      <DockMonitor
        control={control}
        running={{ id: 1 } as Session}
        selected={false}
        showSelector={false}
        selectedValue=""
        worktreeOptions={[]}
        onWorktreeChange={vi.fn()}
        updateAvailable={false}
        dockerStatus={{ label: "running", colorToken: "--g" }}
        checkStatus={undefined}
        armed={false}
        confirmBeforeKill={false}
        onSelect={vi.fn()}
        onToggleStream={vi.fn()}
        pinned={false}
        canShowSecondPane
        onTogglePin={vi.fn()}
        onCheckUpdate={vi.fn()}
        onServiceRestart={vi.fn()}
        onServiceStop={vi.fn()}
        onServiceStart={vi.fn()}
      />,
    );
    const row = container.querySelector(".dock-monitor") as HTMLElement;
    expectNoNestedInteractive(row);
    const open = row.querySelector(".dock-monitor-open") as HTMLElement;
    expect(open).toHaveAccessibleName("running, web, edge, logs on, pin");
    expectNameHasVisibleText(open, row.querySelector(".dock-monitor-name")!);
    expectNameHasVisibleText(screen.getByRole("button", { name: "web, log streaming logs on" }));
  });
});

describe("Dock", () => {
  installDockHarness();

  // P10 — the monitor header was a bare <div onClick> with no keyboard
  // support, on top of U8's separate "one unconfirmed click kills a running
  // dev server" finding. Same role="button"/tabIndex/Enter-Space pattern as
  // Sidebar.tsx's SessionRow/ProjectHeader.
  describe("P10 — keyboard accessibility", () => {
    // The single-worktree shape `resolveSelectedValue`'s `mainCheckout`
    // needs to resolve `control.cwd`-less launches against the project's
    // own checkout path — without it, `gitBranchesByProject` has no entry
    // for this project (the "not yet fetched" state) and the launched
    // session's cwd falls back to `control.cwd` (unset for these fixtures),
    // i.e. no `cwd` key at all. Explicit here (rather than relying on the
    // "worktree selector" describe block's own MULTI_WORKTREE/MAIN_WORKTREE
    // consts, out of scope from this describe block) since a previous
    // version of this suite let this leak in from whichever earlier test
    // happened to run first — a real cross-test isolation bug resetStore()
    // (test/resetStore.ts) now catches instead of silently passing.
    const SINGLE_WORKTREE: GitBranchesResult = {
      branches: [{ name: "main", isCurrent: true }],
      worktrees: [{ path: "/home/x/mullion", branch: "main", isMain: true }],
      remoteBranches: [],
    };

    it("is a focusable role=button that starts a monitor on Enter", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      useDashboardStore.setState({
        projects: [PROJECT],
        sessions: [],
        createSession,
        deleteSession: vi.fn().mockResolvedValue(undefined),
        gitBranchesByProject: { 1: SINGLE_WORKTREE },
        settings: {
          ...DEFAULT_SETTINGS,
          sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: false },
        },
      });
      const user = userEvent.setup();
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );
      await screen.findByText("Dev server");
      // Dock master-detail rework — role/tabIndex moved from
      // `.dock-monitor-header` up to `.dock-monitor` itself (DockMonitor.
      // tsx's own comment on why: a valid listbox needs `option` as a
      // direct child; this settled on plain `role="button"` instead, but
      // kept the relocation).
      const row = container.querySelector(".dock-monitor") as HTMLElement;
      expect(row.querySelector(".dock-monitor-open")?.tagName).toBe("BUTTON");
      expect(row).not.toHaveAttribute("role");

      (row.querySelector(".dock-monitor-open") as HTMLElement).focus();
      await user.keyboard("{Enter}");

      expect(createSession).toHaveBeenCalledWith(1, "npm run dev", {
        cwd: "/home/x/mullion",
        ...DEV_LAUNCH,
      });
    });

    it("starts a monitor on Space too", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      useDashboardStore.setState({
        projects: [PROJECT],
        sessions: [],
        createSession,
        deleteSession: vi.fn().mockResolvedValue(undefined),
        gitBranchesByProject: { 1: SINGLE_WORKTREE },
        settings: {
          ...DEFAULT_SETTINGS,
          sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: false },
        },
      });
      const user = userEvent.setup();
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );
      await screen.findByText("Dev server");
      const row = container.querySelector(".dock-monitor-open") as HTMLElement;

      row.focus();
      await user.keyboard(" ");

      expect(createSession).toHaveBeenCalledWith(1, "npm run dev", {
        cwd: "/home/x/mullion",
        ...DEV_LAUNCH,
      });
    });

    it("does not double-fire the header's own action when the worktree selector's own trigger is clicked", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      const deleteSession = vi.fn().mockResolvedValue(undefined);
      const MULTI: GitBranchesResult = {
        branches: [
          { name: "main", isCurrent: false },
          { name: "feature-x", isCurrent: true },
        ],
        worktrees: [
          { path: "/home/x/mullion", branch: "main", isMain: true },
          {
            path: "/home/x/mullion/.mullion-worktrees/feature-x",
            branch: "feature-x",
            isMain: false,
          },
        ],
        remoteBranches: [],
      };
      useDashboardStore.setState({
        projects: [PROJECT],
        sessions: [
          makeSession({
            id: 99,
            command: "npm run dev",
            cwd: "/home/x/mullion",
            kind: "dock",
            activity: "idle",
            sessionStatus: "idle",
            sessionStatusSeverity: "dormant",
          }),
        ],
        createSession,
        deleteSession,
        gitBranchesByProject: { 1: MULTI },
        settings: {
          ...DEFAULT_SETTINGS,
          sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: false },
        },
      });
      const user = userEvent.setup();
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );
      await waitFor(() => expect(screen.getByText("on")).toBeInTheDocument());

      const wrapper = container.querySelector(".dock-monitor-worktree-select") as HTMLElement;
      const trigger = wrapper.querySelector(".custom-select-trigger") as HTMLButtonElement;
      await user.click(trigger);

      // A click on the worktree picker's own trigger must not ALSO kill the
      // running monitor via the header's onClick.
      expect(deleteSession).not.toHaveBeenCalled();
    });

    it("Hermes review — a click on the worktree selector's own trigger does not ALSO select that row", async () => {
      // Two running monitors so adopt-on-empty (Dock.tsx) has something to
      // pick besides the one under test — with only one row, "did clicking
      // its own selector select it" is indistinguishable from "it was
      // already the sole adopted row." "a" sorts first alphabetically among
      // the discovered controls' own ids, so it's the one adopt-on-empty
      // picks.
      dockByProject[1] = [
        { id: "a", title: "A server", command: "npm run a" },
        { id: "b", title: "B server", command: "npm run b" },
      ];
      const MULTI: GitBranchesResult = {
        branches: [
          { name: "main", isCurrent: false },
          { name: "feature-x", isCurrent: true },
        ],
        worktrees: [
          { path: "/home/x/mullion", branch: "main", isMain: true },
          {
            path: "/home/x/mullion/.mullion-worktrees/feature-x",
            branch: "feature-x",
            isMain: false,
          },
        ],
        remoteBranches: [],
      };
      useDashboardStore.setState({
        projects: [PROJECT],
        sessions: [
          makeSession({ id: 10, command: "npm run a", kind: "dock" }),
          makeSession({ id: 20, command: "npm run b", kind: "dock" }),
        ],
        gitBranchesByProject: { 1: MULTI },
      });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
      await screen.findByText("A server");
      await screen.findByText("B server");
      await waitFor(() => {
        expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "10");
      });

      // Click "B server"'s own worktree-selector trigger — not its row body.
      const bRow = screen.getByText("B server").closest(".dock-monitor") as HTMLElement;
      const trigger = bRow.querySelector(".custom-select-trigger") as HTMLButtonElement;
      await user.click(trigger);

      // Still showing "A"'s session — the click didn't bubble into
      // selecting "B"'s row.
      expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "10");
      expect(bRow).not.toHaveClass("dock-monitor--selected");
    });
  });
});

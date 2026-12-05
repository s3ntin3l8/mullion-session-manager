// @vitest-environment jsdom
// DockMonitor's worktree/branch selector, U8's confirm-before-kill on the
// row, and (issue #2495) the searchable branch picker. The relaunch races and
// preview-worktree resolution moved to useDockProject.worktree.test.tsx, the
// picker's keyboard nav to ../ui/CustomSelect.dockWorktree.test.tsx (#3734). Split out of DockMonitor.test.tsx (#3699), whose
// header comment explains why the selector suites mount the full `<Dock>`
// through the fake backend in ../test/dockMonitorHarness.tsx; the branch
// picker suite below renders DockMonitor directly instead.
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockTerminalPaneFactory } from "../test/dockTerminalPaneMock.js";
import {
  dockByProject,
  getSelectedWorktreeValue,
  getWorktreeOptionValues,
  renderDock,
  selectWorktreeOption,
  setupStore,
  installDockHarness,
} from "../test/dockMonitorHarness.js";
import {
  DEV_LAUNCH,
  MAIN_WORKTREE,
  MULTI_WORKTREE,
  makeRunningDockSession,
} from "../test/dockFixtures.js";
import { Dock } from "../Dock.js";
import { DockMonitor } from "./DockMonitor.js";
import { useDashboardStore } from "../store/index.js";
import { ApiError, DEFAULT_SETTINGS } from "../api/index.js";
import type { DockControl, Session } from "../api/index.js";
import type { CustomSelectOption } from "../ui/CustomSelect.js";
import { makeSession } from "../test/fixtures.js";

// xterm.js can't run in jsdom; see mockTerminalPaneFactory's own comment. The
// harness is imported before ../Dock.js, so the factory can reference it.
vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();

  describe("worktree selector", () => {
    it("shows no worktree selector when gitBranchesByProject is undefined (not yet fetched)", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      setupStore({ gitBranchesByProject: {} });
      const { container } = renderDock();

      await screen.findByText("Dev server");
      expect(container.querySelector(".dock-monitor-worktree-select")).not.toBeInTheDocument();
    });

    it("shows no worktree selector when project has only the main checkout", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      setupStore({ gitBranchesByProject: { 1: MAIN_WORKTREE } });
      const { container } = renderDock();

      await screen.findByText("Dev server");
      expect(container.querySelector(".dock-monitor-worktree-select")).not.toBeInTheDocument();
    });

    it("shows a worktree selector when project has multiple worktrees", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      setupStore({ gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const { container } = renderDock();

      await screen.findByText("Dev server");

      expect(container.querySelector(".dock-monitor-worktree-select")).toBeInTheDocument();
    });

    it("lists all worktree branches in the selector", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      setupStore({ gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const { container, user } = renderDock();

      await screen.findByText("Dev server");

      const wrapper = container.querySelector(".dock-monitor-worktree-select") as HTMLElement;
      (wrapper.querySelector(".custom-select-trigger") as HTMLButtonElement).focus();
      await user.keyboard("{ArrowDown}");
      await waitFor(() => {
        expect(document.querySelector(".custom-select-menu")).toBeInTheDocument();
      });
      const options = getWorktreeOptionValues();
      expect(options).toContain("/home/x/mullion");
      expect(options).toContain("/home/x/mullion/.mullion-worktrees/feature-x");
    });

    it("defaults to the main checkout worktree", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      setupStore({ gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const { container } = renderDock();

      await screen.findByText("Dev server");

      expect(getSelectedWorktreeValue(container)).toBe("/home/x/mullion");
    });

    it("passes the default worktree path as cwd when toggling on (first use)", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      setupStore({ createSession, gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const { user } = renderDock();

      const header = (await screen.findByText("Dev server")).closest(".dock-monitor-header")!;
      await user.click(header);

      expect(createSession).toHaveBeenCalledWith(1, "npm run dev", {
        cwd: "/home/x/mullion",
        ...DEV_LAUNCH,
      });
    });

    it("passes the selected worktree path as cwd when toggling on", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      setupStore({ createSession, gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const { container, user } = renderDock();

      await screen.findByText("Dev server");
      await selectWorktreeOption(user, container, "/home/x/mullion/.mullion-worktrees/feature-x");

      const header = screen.getByText("Dev server").closest(".dock-monitor-header")!;
      await user.click(header);

      expect(createSession).toHaveBeenCalledWith(1, "npm run dev", {
        cwd: "/home/x/mullion/.mullion-worktrees/feature-x",
        ...DEV_LAUNCH,
      });
    });

    it("shows the worktree selector even when running, reflecting the session's cwd", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      const deleteSession = vi.fn().mockResolvedValue(undefined);
      setupStore({ createSession, deleteSession, gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const { container } = renderDock();

      await screen.findByText("Dev server");

      const runningSession: Session = makeSession({
        id: 99,
        command: "npm run dev",
        cwd: "/home/x/mullion/.mullion-worktrees/feature-x",
        kind: "dock",
        activity: "idle",
        sessionStatus: "idle",
        sessionStatusSeverity: "dormant",
      });
      useDashboardStore.setState({
        sessions: [runningSession],
        gitBranchesByProject: { 1: MULTI_WORKTREE },
      });

      // The select is still visible when running
      await waitFor(() => {
        expect(container.querySelector(".dock-monitor-worktree-select")).toBeInTheDocument();
      });
      // And it reflects the running session's worktree path
      expect(getSelectedWorktreeValue(container)).toBe(
        "/home/x/mullion/.mullion-worktrees/feature-x",
      );
      expect(screen.getByText("on")).toBeInTheDocument();
    });

    describe("U8 — confirm before killing a running dock monitor from its header", () => {
      it("arms on the first click instead of killing immediately, then kills on a second click", async () => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        const createSession = vi.fn().mockResolvedValue({});
        const deleteSession = vi.fn().mockResolvedValue(undefined);
        setupStore({
          createSession,
          deleteSession,
          settings: {
            ...DEFAULT_SETTINGS,
            sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: true },
          },
        });
        const { user } = renderDock();
        await screen.findByText("Dev server");

        useDashboardStore.setState({ sessions: [makeRunningDockSession()] });
        await waitFor(() => expect(screen.getByText("on")).toBeInTheDocument());

        // Dock master-detail rework — killing (and arming) is the trailing
        // tag's own job now, not the row body's.
        await user.click(screen.getByText("on"));

        // Armed, not killed — the tag flips to "confirm?" and deleteSession
        // must not have fired yet.
        const confirmTag = await screen.findByText("confirm?");
        expect(deleteSession).not.toHaveBeenCalled();

        await user.click(confirmTag);

        expect(deleteSession).toHaveBeenCalledWith(99);
      });

      it("start (nothing running) always fires immediately regardless of confirmBeforeKill", async () => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        const createSession = vi.fn().mockResolvedValue({});
        setupStore({
          createSession,
          // Explicit, not inherited — earlier tests in this describe block
          // set gitBranchesByProject on the shared store singleton, and
          // setupStore's own defaults don't reset it, so leaving this out
          // would non-deterministically resolve a mainCheckoutPath from
          // whichever test happened to run before this one.
          gitBranchesByProject: {},
          settings: {
            ...DEFAULT_SETTINGS,
            sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: true },
          },
        });
        const { user } = renderDock();
        const header = await screen.findByText("Dev server");

        await user.click(header);

        expect(createSession).toHaveBeenCalledWith(1, "npm run dev", DEV_LAUNCH);
      });

      // Hermes review round 1 — the header's start affordance used to
      // discard launchForValue's promise with a bare `void`, so a failed
      // createSession (dead remote host, a bad worktree path, ...) was an
      // unhandled rejection with nothing shown — the exact P9 silent-
      // failure class this PR fixes everywhere else.
      it("surfaces an inline error when starting a monitor fails, instead of an unhandled rejection", async () => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        const createSession = vi.fn().mockRejectedValue(new Error("Host is unreachable"));
        setupStore({ createSession, gitBranchesByProject: {} });
        const { user } = renderDock();
        const header = await screen.findByText("Dev server");

        await user.click(header);

        expect(await screen.findByText("Failed to start")).toBeInTheDocument();
      });

      // Issue #2069 — a 409 port_in_use is a refusal with something to act on,
      // not a generic failure: the row says who holds the port and offers the
      // holder's two actions when a Mullion session does.
      it("shows a port_in_use refusal on the row, with Open holder / Stop holder and start", async () => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        const createSession = vi
          .fn()
          .mockRejectedValueOnce(
            new ApiError("Port 5173 is in use by session 7", 409, "port_in_use", {
              port: 5173,
              holderSessionId: 7,
            }),
          )
          .mockResolvedValue({});
        const deleteSession = vi.fn().mockResolvedValue(undefined);
        const holder = makeSession({ id: 7, command: "vite", kind: "terminal" });
        setupStore({ createSession, deleteSession, gitBranchesByProject: {} });
        useDashboardStore.setState({ sessions: [holder] });
        const onOpenSession = vi.fn();
        const user = userEvent.setup();
        render(
          <Dock
            workspaceProjectIds={[1]}
            onOpenGitHub={vi.fn()}
            onOpenBrowser={vi.fn()}
            onOpenSession={onOpenSession}
          />,
        );

        await user.click(await screen.findByText("Dev server"));
        expect(await screen.findByText(/Port 5173 is in use by session 7/)).toBeInTheDocument();
        expect(screen.queryByText("Failed to start")).not.toBeInTheDocument();

        await user.click(screen.getByText("Open holder"));
        expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }));

        await user.click(screen.getByText("Stop holder and start"));
        await waitFor(() => expect(deleteSession).toHaveBeenCalledWith(7));
        await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
        expect(screen.queryByText(/Port 5173 is in use/)).not.toBeInTheDocument();
      });

      it("offers no holder actions when another process holds the port", async () => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        const createSession = vi.fn().mockRejectedValue(
          new ApiError("Port 5173 is in use by another process", 409, "port_in_use", {
            port: 5173,
          }),
        );
        setupStore({ createSession, gitBranchesByProject: {} });
        const { user } = renderDock();

        await user.click(await screen.findByText("Dev server"));
        expect(await screen.findByText(/in use by another process/)).toBeInTheDocument();
        expect(screen.queryByText("Open holder")).not.toBeInTheDocument();
        expect(screen.queryByText("Stop holder and start")).not.toBeInTheDocument();
      });

      // Audit finding 10 — the kill path was the ONE sibling in this file
      // that did not report its failure: `void
      // useDashboardStore.getState().deleteSession(running.id)` with no
      // catch at all, so a failed kill rejected unhandled and the row just
      // sat there looking alive. Its two siblings — "Failed to start — try
      // again" and "Failed to switch — try again" — already reported
      // theirs.
      it("surfaces an inline error when killing a monitor fails, instead of an unhandled rejection", async () => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        const deleteSession = vi.fn().mockRejectedValue(new Error("Host is unreachable"));
        setupStore({
          deleteSession,
          gitBranchesByProject: {},
          settings: {
            ...DEFAULT_SETTINGS,
            sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: false },
          },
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
        useDashboardStore.setState({ sessions: [runningSession] });

        const user = userEvent.setup();
        renderDock();

        const onTag = await screen.findByText("on");
        await user.click(onTag);

        expect(deleteSession).toHaveBeenCalledWith(99);
        expect(await screen.findByText("Failed to kill — try again")).toBeInTheDocument();
      });
    });
  });
});

// Issue #2495 — the dock row's branch picker (`main ⌄` on the "Dev server"
// row) opened a list that ran off the LEFT edge of the screen, clipped long
// branch names on that side, and offered no way to find one branch among
// dozens. The behaviour itself lives in ui/CustomSelect.tsx (`searchable`,
// middle-truncation, the viewport width cap) and is covered there; this suite
// covers the DOCK'S OWN wiring of it — that the picker is searchable, that
// it names the empty state, and that the full branch name survives in the
// option's tooltip and accessible name.
//
// DockMonitor is presentational — every value it renders is a prop — so
// this suite renders it directly rather than mounting the whole <Dock>
// through the fake backend. (Moved here from DockMonitor.branchPicker.test.tsx, #3699.)

const CONTROL: DockControl = { id: "dev", title: "Dev server", command: "npm run dev" };

// Long enough that the middle-ellipsis has to cut it at a narrow width, and
// shaped like the branch names the issue's screenshot showed: a shared
// `fix(...)` prefix with the distinguishing words at the tail.
const LONG_BRANCH = "fix(dock): the dock branch picker runs off-screen and cannot be searched";
const LONG_BRANCH_LABEL = `${LONG_BRANCH} (preview)`;

const OPTIONS: CustomSelectOption[] = [
  { value: "/home/x/mullion", label: "main" },
  { value: "branch:feature-y", label: "feature-y (preview)" },
  { value: `branch:${LONG_BRANCH}`, label: LONG_BRANCH_LABEL },
];

function renderMonitor(onWorktreeChange = vi.fn()) {
  return render(
    <DockMonitor
      control={CONTROL}
      running={undefined}
      selected={false}
      showSelector
      selectedValue="/home/x/mullion"
      worktreeOptions={OPTIONS}
      onWorktreeChange={onWorktreeChange}
      updateAvailable={false}
      dockerStatus={null}
      checkStatus={undefined}
      armed={false}
      confirmBeforeKill={false}
      onSelect={vi.fn()}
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

async function openPicker() {
  const user = userEvent.setup();
  renderMonitor();
  await user.click(screen.getByRole("button", { name: /Dev server worktree/ }));
  return user;
}

describe("dock branch picker (issue #2495)", () => {
  const originalInnerWidth = window.innerWidth;

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, "innerWidth", {
      value: originalInnerWidth,
      configurable: true,
    });
  });

  it("is searchable: a filter input narrows the branch list as the user types", async () => {
    const user = await openPicker();

    const filter = screen.getByRole("combobox");
    expect(filter).toHaveFocus();
    await user.type(filter, "FEATURE");

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveAttribute("data-value", "branch:feature-y");
  });

  it("names the empty state in the picker's own words when nothing matches", async () => {
    const user = await openPicker();
    await user.type(screen.getByRole("combobox"), "zzz-no-such-branch");

    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("No matching branches")).toBeInTheDocument();
  });

  it("selects a filtered branch, keeping the (preview) suffix on branch-only entries", async () => {
    const user = userEvent.setup();
    const onWorktreeChange = vi.fn();
    renderMonitor(onWorktreeChange);
    await user.click(screen.getByRole("button", { name: /Dev server worktree/ }));
    await user.type(screen.getByRole("combobox"), "feature");

    const option = screen.getByRole("option");
    expect(option).toHaveTextContent("feature-y (preview)");
    await user.click(option);

    expect(onWorktreeChange).toHaveBeenCalledWith("branch:feature-y");
  });

  it("middle-truncates a long branch label but keeps the full name in its title and accessible name", async () => {
    // A narrow dock: the trigger sits near the right edge, so the menu has
    // little room to grow into and the label budget is small.
    Object.defineProperty(window, "innerWidth", { value: 360, configurable: true });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      top: 300,
      bottom: 340,
      left: 260,
      right: 340,
      width: 80,
      height: 40,
      x: 260,
      y: 300,
      toJSON: () => ({}),
    } as DOMRect);

    await openPicker();

    const option = screen.getByRole("option", { name: LONG_BRANCH_LABEL });
    const shown = option.textContent ?? "";
    expect(shown).toContain("…");
    expect(shown.length).toBeLessThan(LONG_BRANCH_LABEL.length);
    // The full name is still there — for the tooltip and for assistive tech.
    expect(option).toHaveAttribute("title", LONG_BRANCH_LABEL);
    expect(option).toHaveAttribute("aria-label", LONG_BRANCH_LABEL);
  });
});

// @vitest-environment jsdom
// DockMonitor's worktree/branch selector: the U5/U8/Hermes-round-1
// relaunch-race regressions, its keyboard nav, and (issue #2495) the
// searchable branch picker. Split out of DockMonitor.test.tsx (#3699), whose
// header comment explains why the selector suites mount the full `<Dock>`
// through the fake backend in ../test/dockMonitorHarness.tsx; the branch
// picker suite below renders DockMonitor directly instead.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  mockTerminalPaneFactory,
  PROJECT,
  DEV_LAUNCH,
  dockByProject,
  installDockHarness,
} from "../test/dockMonitorHarness.js";
import { Dock } from "../Dock.js";
import { DockMonitor } from "./DockMonitor.js";
import { useDashboardStore } from "../store/index.js";
import { ApiError, DEFAULT_SETTINGS } from "../api/index.js";
import type { DockControl, GitBranchesResult, Session } from "../api/index.js";
import type { CustomSelectOption } from "../ui/CustomSelect.js";
import { makeSession } from "../test/fixtures.js";

// xterm.js can't run in jsdom; see mockTerminalPaneFactory's own comment. The
// harness is imported before ../Dock.js, so the factory can reference it.
vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();
  // Helpers for interacting with CustomSelect in tests.
  async function selectWorktreeOption(
    u: ReturnType<typeof userEvent.setup>,
    c: HTMLElement,
    value: string,
  ) {
    const wrapper = c.querySelector(".dock-monitor-worktree-select") as HTMLElement;
    await u.click(wrapper.querySelector(".custom-select-trigger")!);
    await waitFor(() => {
      expect(document.querySelector(".custom-select-menu")).toBeInTheDocument();
    });
    const items = document.querySelectorAll(".custom-select-item");
    const target = Array.from(items).find((el) => el.getAttribute("data-value") === value);
    if (target) await u.click(target);
  }

  function getSelectedWorktreeValue(c: HTMLElement): string | null {
    const wrapper = c.querySelector(".dock-monitor-worktree-select") as HTMLElement;
    return (
      wrapper.querySelector(".custom-select-trigger")?.getAttribute("data-selected-value") ?? null
    );
  }

  function getWorktreeOptionValues(): string[] {
    const items = document.querySelectorAll(".custom-select-item");
    return Array.from(items).map((el) => el.getAttribute("data-value")!);
  }

  describe("worktree selector", () => {
    const MAIN_WORKTREE: GitBranchesResult = {
      branches: [{ name: "main", isCurrent: true }],
      worktrees: [{ path: "/home/x/mullion", branch: "main", isMain: true }],
      remoteBranches: [],
    };

    const MULTI_WORKTREE: GitBranchesResult = {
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

    function setupStore(overrides: Partial<Parameters<typeof useDashboardStore.setState>[0]> = {}) {
      useDashboardStore.setState({
        projects: [PROJECT],
        sessions: [],
        createSession: vi.fn().mockResolvedValue({}),
        deleteSession: vi.fn().mockResolvedValue(undefined),
        ...overrides,
      });
    }

    it("shows no worktree selector when gitBranchesByProject is undefined (not yet fetched)", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      setupStore({ gitBranchesByProject: {} });
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );

      await screen.findByText("Dev server");
      expect(container.querySelector(".dock-monitor-worktree-select")).not.toBeInTheDocument();
    });

    it("shows no worktree selector when project has only the main checkout", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      setupStore({ gitBranchesByProject: { 1: MAIN_WORKTREE } });
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );

      await screen.findByText("Dev server");
      expect(container.querySelector(".dock-monitor-worktree-select")).not.toBeInTheDocument();
    });

    it("shows a worktree selector when project has multiple worktrees", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      setupStore({ gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );

      await screen.findByText("Dev server");

      expect(container.querySelector(".dock-monitor-worktree-select")).toBeInTheDocument();
    });

    it("lists all worktree branches in the selector", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      setupStore({ gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const user = userEvent.setup();
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );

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
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );

      await screen.findByText("Dev server");

      expect(getSelectedWorktreeValue(container)).toBe("/home/x/mullion");
    });

    it("passes the default worktree path as cwd when toggling on (first use)", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      setupStore({ createSession, gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
      const user = userEvent.setup();
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );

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
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );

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

    it("kills and restarts the session when worktree selection changes while running", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      const deleteSession = vi.fn().mockResolvedValue(undefined);
      setupStore({ createSession, deleteSession, gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const user = userEvent.setup();
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );

      await screen.findByText("Dev server");

      const runningSession: Session = makeSession({
        id: 99,
        command: "npm run dev",
        cwd: "/home/x/mullion",
        kind: "dock",
        activity: "idle",
        sessionStatus: "idle",
        sessionStatusSeverity: "dormant",
      });
      useDashboardStore.setState({
        sessions: [runningSession],
        gitBranchesByProject: { 1: MULTI_WORKTREE },
      });

      // Wait for the component to re-render with the running session
      await waitFor(() => {
        expect(screen.getByText("on")).toBeInTheDocument();
      });

      await selectWorktreeOption(user, container, "/home/x/mullion/.mullion-worktrees/feature-x");

      expect(deleteSession).toHaveBeenCalledWith(99);
      expect(createSession).toHaveBeenCalledWith(1, "npm run dev", {
        cwd: "/home/x/mullion/.mullion-worktrees/feature-x",
        ...DEV_LAUNCH,
      });
    });

    function makeRunningDockSession(overrides: Partial<Session> = {}): Session {
      return {
        id: 99,
        projectId: 1,
        parentSessionId: null,
        name: null,
        nameLocked: false,
        command: "npm run dev",
        cwd: "/home/x/mullion",
        env: null,
        liveCwd: null,
        previewBranch: null,
        kind: "dock",
        status: "active",
        // Issue #1727 — the session's host: the raw column (null = inherits
        // its project's) and the resolved one the host badge shows.
        hostId: null,
        resolvedHostId: "local",
        // Issue #1852 — the placement decision's own words; null when
        // nothing was decided here (a test session's default).
        placementReason: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastAttachedAt: null,
        alive: true,
        subscriberCount: 0,
        activity: "idle",
        lastActivityAt: null,
        attention: false,
        attentionAt: null,
        lastTitle: null,
        gateState: "idle",
        gates: [],
        gatePrompt: null,
        promoteState: "idle",
        promoteSummary: null,
        promoteSuggestedBaseRef: null,
        permissionState: "idle",
        planState: "idle",
        errorState: "idle",
        endedReason: null,
        liveBranch: null,
        exitCode: null,
        attentionKind: null,
        errorDetail: null,
        lastAssistantMessage: null,
        currentTodo: null,
        compactState: "idle",
        subagentCount: 0,
        subagents: [],
        elicitationState: "idle",
        elicitationServer: null,
        lastTurnEndedAt: null,
        stateRestored: true,
        staleHooks: false,
        restoredVersion: null,
        sessionStatus: "idle",
        sessionStatusSeverity: "dormant",
        sessionStatusDetail: null,
        hookEmits: [],
        pendingDevServerPort: null,
        outstandingBackgroundTasks: [],
        sessionStatusAttentionRequired: false,
        ...overrides,
      };
    }

    // U5 regression — the original bug: Dock.tsx's switch handler decided
    // whether to relaunch by re-reading `sessions` off the store AFTER
    // awaiting `deleteSession`, but the REAL `store.deleteSession`
    // (store.ts) itself awaits `refreshSessions()` before resolving — so by
    // the time that check ran, the just-deleted row already read "killed"
    // and the relaunch branch was unreachable. Every OTHER test in this
    // file mocks `deleteSession` as a bare `vi.fn().mockResolvedValue(...)`
    // that never touches `sessions` at all, which can't catch this — it
    // would pass identically whether the fix was in place or not. This one
    // mocks `deleteSession` to actually mutate `sessions` to "killed" the
    // same way the real store action does, so it fails against the
    // original code and passes against the fix.
    it("U5 — relaunches at the new worktree even though the just-deleted row already reads 'killed' by the time the check runs", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      const deleteSession = vi.fn(async (id: number) => {
        useDashboardStore.setState((s) => ({
          sessions: s.sessions.map((sess) =>
            sess.id === id ? { ...sess, status: "killed" as const } : sess,
          ),
        }));
      });
      setupStore({ createSession, deleteSession, gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const user = userEvent.setup();
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );
      await screen.findByText("Dev server");

      useDashboardStore.setState({
        sessions: [makeRunningDockSession()],
        gitBranchesByProject: { 1: MULTI_WORKTREE },
      });
      await waitFor(() => expect(screen.getByText("on")).toBeInTheDocument());

      await selectWorktreeOption(user, container, "/home/x/mullion/.mullion-worktrees/feature-x");

      await waitFor(() => expect(deleteSession).toHaveBeenCalledWith(99));
      await waitFor(() =>
        expect(createSession).toHaveBeenCalledWith(1, "npm run dev", {
          cwd: "/home/x/mullion/.mullion-worktrees/feature-x",
          ...DEV_LAUNCH,
        }),
      );
    });

    // U5 nuance — the ORIGINAL code's live-state re-check existed to avoid
    // relaunching a monitor the user manually toggled off during the async
    // delete-then-relaunch window. The fix preserves that with a
    // toggleGenRef bumped only by an explicit header click, not by
    // re-deriving from session status. This proves the preserved intent:
    // clicking the header (which, with confirmBeforeKill off, kills
    // immediately) WHILE the worktree-switch's own delete is in flight must
    // suppress that switch's pending relaunch.
    it("U5 nuance — a manual header click during the in-flight switch suppresses the pending relaunch", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      let deleteCalls = 0;
      let resolveSwitchDelete: (() => void) | undefined;
      const markKilled = (id: number) =>
        useDashboardStore.setState((s) => ({
          sessions: s.sessions.map((sess) =>
            sess.id === id ? { ...sess, status: "killed" as const } : sess,
          ),
        }));
      const deleteSession = vi.fn((id: number) => {
        deleteCalls += 1;
        if (deleteCalls === 1) {
          // The switch's own delete — deliberately stays pending (not
          // mutating `sessions` yet) until resolveSwitchDelete() fires
          // below, the same "sessions still reads active mid-flight" window
          // the real store.deleteSession has during its own network round
          // trip, before its refreshSessions() call lands.
          return new Promise<void>((resolve) => {
            resolveSwitchDelete = () => {
              markKilled(id);
              resolve();
            };
          });
        }
        // The header's own manual kill (this test's second deleteSession
        // call) — resolves immediately, same as this file's other mocks.
        markKilled(id);
        return Promise.resolve();
      });
      setupStore({
        createSession,
        deleteSession,
        gitBranchesByProject: { 1: MULTI_WORKTREE },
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

      useDashboardStore.setState({
        sessions: [makeRunningDockSession()],
        gitBranchesByProject: { 1: MULTI_WORKTREE },
      });
      await waitFor(() => expect(screen.getByText("on")).toBeInTheDocument());

      // Kicks off the switch's own deleteSession call, which hangs (still
      // "on" in the UI) until resolveSwitchDelete() fires below.
      await selectWorktreeOption(user, container, "/home/x/mullion/.mullion-worktrees/feature-x");
      await waitFor(() => expect(deleteSession).toHaveBeenCalledTimes(1));
      expect(screen.getByText("on")).toBeInTheDocument();

      // The user manually clicks the stream-toggle tag (still reads "on" —
      // the switch's own delete hasn't resolved yet) while that switch is
      // in flight — confirmBeforeKill is off, so this kills immediately.
      // Dock master-detail rework — killing moved from the row body to this
      // tag; see DockMonitor.tsx's own header comment on the split.
      await user.click(screen.getByText("on"));
      expect(deleteSession).toHaveBeenCalledTimes(2);

      // Now let the switch's own delete resolve.
      resolveSwitchDelete?.();
      await waitFor(() => expect(deleteSession).toHaveBeenCalledTimes(2));

      // Neither the manual click (a kill, not a start) nor the switch's own
      // now-superseded relaunch should ever call createSession.
      await new Promise((r) => setTimeout(r, 0));
      expect(createSession).not.toHaveBeenCalled();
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
        const user = userEvent.setup();
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
        const user = userEvent.setup();
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
        const user = userEvent.setup();
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
        const user = userEvent.setup();
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

        const onTag = await screen.findByText("on");
        await user.click(onTag);

        expect(deleteSession).toHaveBeenCalledWith(99);
        expect(await screen.findByText("Failed to kill — try again")).toBeInTheDocument();
      });
    });

    // Hermes review round 1 (suggestion) — the toggleGenRef generation
    // counter previously only advanced on an explicit header click, so two
    // rapid worktree switches on the same control could race: each starts
    // its own delete-then-relaunch IIFE, and if both deletes resolved, the
    // FIRST switch's relaunch could still fire (at its own, now-stale
    // path) after the SECOND switch had already moved the select on to a
    // newer one. The fix bumps the counter at the START of every switch
    // too, not just on a manual header toggle.
    it("Hermes review round 1 — a second, newer worktree switch invalidates a still in-flight first switch's relaunch", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      const resolvers: Array<() => void> = [];
      const deleteSession = vi.fn((id: number) => {
        return new Promise<void>((resolve) => {
          resolvers.push(() => {
            useDashboardStore.setState((s) => ({
              sessions: s.sessions.map((sess) =>
                sess.id === id ? { ...sess, status: "killed" as const } : sess,
              ),
            }));
            resolve();
          });
        });
      });
      const THREE_WORKTREE: GitBranchesResult = {
        branches: [
          { name: "main", isCurrent: false },
          { name: "feature-x", isCurrent: false },
          { name: "feature-y", isCurrent: true },
        ],
        worktrees: [
          { path: "/home/x/mullion", branch: "main", isMain: true },
          {
            path: "/home/x/mullion/.mullion-worktrees/feature-x",
            branch: "feature-x",
            isMain: false,
          },
          {
            path: "/home/x/mullion/.mullion-worktrees/feature-y",
            branch: "feature-y",
            isMain: false,
          },
        ],
        remoteBranches: [],
      };
      setupStore({ createSession, deleteSession, gitBranchesByProject: { 1: THREE_WORKTREE } });
      const user = userEvent.setup();
      const { container } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );
      await screen.findByText("Dev server");

      useDashboardStore.setState({
        sessions: [makeRunningDockSession()],
        gitBranchesByProject: { 1: THREE_WORKTREE },
      });
      await waitFor(() => expect(screen.getByText("on")).toBeInTheDocument());

      // First switch — its own deleteSession call stays pending.
      await selectWorktreeOption(user, container, "/home/x/mullion/.mullion-worktrees/feature-x");
      await waitFor(() => expect(deleteSession).toHaveBeenCalledTimes(1));

      // Before the first switch's delete resolves, a second, newer switch
      // starts — its own deleteSession call also stays pending. Both
      // target the same still-running session id (99): the first switch
      // hasn't mutated `sessions` yet (its own delete is still in flight),
      // so the select still reads this session as running.
      await selectWorktreeOption(user, container, "/home/x/mullion/.mullion-worktrees/feature-y");
      await waitFor(() => expect(deleteSession).toHaveBeenCalledTimes(2));

      // Resolve the FIRST switch's delete now — its relaunch must be
      // suppressed (superseded by the second switch), not fire at the
      // stale feature-x path.
      resolvers[0]!();
      await waitFor(() => expect(createSession).not.toHaveBeenCalled());

      // Resolve the SECOND (newer) switch's delete — its relaunch, at
      // feature-y, is the only one that should ever fire.
      resolvers[1]!();
      await waitFor(() =>
        expect(createSession).toHaveBeenCalledWith(1, "npm run dev", {
          cwd: "/home/x/mullion/.mullion-worktrees/feature-y",
          ...DEV_LAUNCH,
        }),
      );
      expect(createSession).toHaveBeenCalledTimes(1);
    });

    // PR #341 review: preview worktrees are checked out with a detached
    // HEAD (git-worktree.ts's checkoutBranchWorktree), so listWorktrees
    // reports `branch: null` for one — it must be filtered out of the
    // worktree options (else it'd show up a second time, labeled by its raw
    // path) while its "<branch> (preview)" option stays available. A
    // running preview session's `cwd` is therefore never an option value,
    // so the select must resolve through the session's `previewBranch`
    // field instead — with a non-blank fallback when that's null.
    describe("preview worktrees (detached HEAD)", () => {
      const PREVIEW_WORKTREE_PATH =
        "/home/x/mullion/.mullion-worktrees/dock-preview-feature-y-abc123";

      const WITH_PREVIEW: GitBranchesResult = {
        branches: [
          { name: "main", isCurrent: true },
          { name: "feature-y", isCurrent: false },
        ],
        worktrees: [
          { path: "/home/x/mullion", branch: "main", isMain: true },
          { path: PREVIEW_WORKTREE_PATH, branch: null, isMain: false },
        ],
        remoteBranches: [],
      };

      function makeRunningSession(overrides: Partial<Session>): Session {
        return {
          id: 99,
          projectId: 1,
          parentSessionId: null,
          name: null,
          nameLocked: false,
          command: "npm run dev",
          cwd: null,
          env: null,
          liveCwd: null,
          previewBranch: null,
          kind: "dock",
          status: "active",
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          lastAttachedAt: null,
          alive: true,
          subscriberCount: 0,
          activity: "idle",
          lastActivityAt: null,
          attention: false,
          attentionAt: null,
          lastTitle: null,
          gateState: "idle",
          gates: [],
          gatePrompt: null,
          promoteState: "idle",
          promoteSummary: null,
          promoteSuggestedBaseRef: null,
          permissionState: "idle",
          planState: "idle",
          errorState: "idle",
          endedReason: null,
          liveBranch: null,
          exitCode: null,
          attentionKind: null,
          errorDetail: null,
          lastAssistantMessage: null,
          currentTodo: null,
          compactState: "idle",
          subagentCount: 0,
          subagents: [],
          elicitationState: "idle",
          elicitationServer: null,
          lastTurnEndedAt: null,
          sessionStatus: "idle",
          sessionStatusSeverity: "dormant",
          sessionStatusDetail: null,
          hookEmits: [],
          pendingDevServerPort: null,
          outstandingBackgroundTasks: [],
          sessionStatusAttentionRequired: false,
          stateRestored: true,
          staleHooks: false,
          restoredVersion: null,
          ...overrides,
        };
      }

      it("excludes the preview worktree's raw path from the select options, keeping the branch option", async () => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        setupStore({ gitBranchesByProject: { 1: WITH_PREVIEW } });
        const user = userEvent.setup();
        const { container } = render(
          <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
        );

        await screen.findByText("Dev server");

        const wrapper = container.querySelector(".dock-monitor-worktree-select") as HTMLElement;
        (wrapper.querySelector(".custom-select-trigger") as HTMLButtonElement).focus();
        await user.keyboard("{ArrowDown}");
        await waitFor(() => {
          expect(document.querySelector(".custom-select-menu")).toBeInTheDocument();
        });
        const options = getWorktreeOptionValues();

        expect(options).toContain("/home/x/mullion");
        expect(options).toContain("branch:feature-y");
        expect(options).not.toContain(PREVIEW_WORKTREE_PATH);
      });

      it("resolves a running preview session to its branch option via previewBranch", async () => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        setupStore({ gitBranchesByProject: { 1: WITH_PREVIEW } });
        const { container } = render(
          <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
        );
        await screen.findByText("Dev server");

        useDashboardStore.setState({
          sessions: [
            makeRunningSession({ cwd: PREVIEW_WORKTREE_PATH, previewBranch: "feature-y" }),
          ],
          gitBranchesByProject: { 1: WITH_PREVIEW },
        });

        await waitFor(() => {
          expect(getSelectedWorktreeValue(container)).toBe("branch:feature-y");
        });
      });

      it("falls back to the main checkout, never blank, when a running preview session has no previewBranch (server restart)", async () => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        setupStore({ gitBranchesByProject: { 1: WITH_PREVIEW } });
        const { container } = render(
          <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
        );
        await screen.findByText("Dev server");

        useDashboardStore.setState({
          sessions: [makeRunningSession({ cwd: PREVIEW_WORKTREE_PATH, previewBranch: null })],
          gitBranchesByProject: { 1: WITH_PREVIEW },
        });

        await waitFor(() => {
          expect(getSelectedWorktreeValue(container)).toBe("/home/x/mullion");
        });
      });
    });

    describe("keyboard navigation", () => {
      beforeEach(() => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      });

      it("opens the menu via ArrowDown and focuses the first option", async () => {
        setupStore({ gitBranchesByProject: { 1: MULTI_WORKTREE } });
        const user = userEvent.setup();
        const { container } = render(
          <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
        );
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
        const user = userEvent.setup();
        const { container } = render(
          <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
        );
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
        const user = userEvent.setup();
        const { container } = render(
          <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
        );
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
        const user = userEvent.setup();
        const { container } = render(
          <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
        );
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
        const user = userEvent.setup();
        const { container } = render(
          <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
        );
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

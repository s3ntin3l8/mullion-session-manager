// @vitest-environment jsdom
// useDockProject's worktree switch on a running dock control: kill and
// relaunch at the new cwd, and the U5 / Hermes-round-1 races around that
// relaunch; plus how it resolves preview (detached-HEAD) worktrees to branch
// options. Moved here from DockMonitor.worktree.test.tsx (#3734): the switch
// handler and the option list are the hook's, the DockMonitor row only shows
// the select. Fake backend: ../test/dockMonitorHarness.tsx.
import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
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
import { DEV_LAUNCH, MULTI_WORKTREE, makeRunningDockSession } from "../test/dockFixtures.js";
import { useDashboardStore } from "../store/index.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import type { GitBranchesResult, Session } from "../api/index.js";
import { makeSession } from "../test/fixtures.js";

vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();

  describe("worktree selector", () => {
    it("kills and restarts the session when worktree selection changes while running", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      const createSession = vi.fn().mockResolvedValue({});
      const deleteSession = vi.fn().mockResolvedValue(undefined);
      setupStore({ createSession, deleteSession, gitBranchesByProject: { 1: MULTI_WORKTREE } });
      const { container, user } = renderDock();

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
      const { container, user } = renderDock();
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
      const { container, user } = renderDock();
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
      const { container, user } = renderDock();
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

      // The running "dev" session, at no recorded cwd unless a test gives one.
      function makeRunningSession(overrides: Partial<Session>): Session {
        return makeRunningDockSession({ cwd: null, ...overrides });
      }

      it("excludes the preview worktree's raw path from the select options, keeping the branch option", async () => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        setupStore({ gitBranchesByProject: { 1: WITH_PREVIEW } });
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
        expect(options).toContain("branch:feature-y");
        expect(options).not.toContain(PREVIEW_WORKTREE_PATH);
      });

      it("resolves a running preview session to its branch option via previewBranch", async () => {
        dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
        setupStore({ gitBranchesByProject: { 1: WITH_PREVIEW } });
        const { container } = renderDock();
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
        const { container } = renderDock();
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
  });
});

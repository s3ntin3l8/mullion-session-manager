// @vitest-environment jsdom
// useDockProject's Docker Compose lifecycle, driven through the full <Dock>:
// auto-attaching container logs (PR3), holding a vanished service across a
// discovery gap (PR2b), which stack actions a stack offers (canPull/
// canRebuild) and which service each hits, the ephemeral stack-action row
// and the status it reports, and the orphaned docker-logs session (#1240). Moved here from
// DockMonitor.docker.test.tsx (#3734): the hook decides all of it, the
// DockMonitor row only renders what it is handed. Fake backend:
// ../test/dockMonitorHarness.tsx.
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
import { Dock } from "../Dock.js";
import { useDashboardStore } from "../store/index.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import { makeSession } from "../test/fixtures.js";

vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();
  describe("Docker Compose services (issue #73)", () => {
    describe("auto-attach Docker logs (PR3, settings.dock.autoAttachDockerLogs)", () => {
      it("does not auto-attach a running container's logs when the setting is off (default)", async () => {
        dockByProject[1] = [dockerControl()];
        const createSession = vi.fn().mockResolvedValue({});
        useDashboardStore.setState({
          createSession,
          settings: { ...DEFAULT_SETTINGS, dock: { ...DEFAULT_SETTINGS.dock } },
        });
        renderDock();

        await screen.findByText("web");
        expect(createSession).not.toHaveBeenCalled();
      });

      it("auto-attaches a running container with no session when the setting is on", async () => {
        dockByProject[1] = [dockerControl()];
        const createSession = vi.fn().mockResolvedValue({});
        useDashboardStore.setState({
          sessionsLoaded: true,
          createSession,
          settings: {
            ...DEFAULT_SETTINGS,
            dock: { ...DEFAULT_SETTINGS.dock, autoAttachDockerLogs: true },
          },
        });
        renderDock();

        await waitFor(() => {
          expect(createSession).toHaveBeenCalledWith(1, dockerControl().command, {
            kind: "dock",
            name: "docker-logs:sanctuary-web",
            nameLocked: true,
          });
        });
      });

      it("does not fight a manual stop — a poll that still shows the container running does not re-attach", async () => {
        dockByProject[1] = [dockerControl()];
        const createSession = vi.fn().mockResolvedValue({});
        useDashboardStore.setState({
          sessionsLoaded: true,
          createSession,
          settings: {
            ...DEFAULT_SETTINGS,
            dock: { ...DEFAULT_SETTINGS.dock, autoAttachDockerLogs: true },
          },
        });
        renderDock();

        await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));

        // Simulate the user manually stopping the log stream (deleteSession)
        // — the session is gone, but the container itself (dockByProject)
        // never stopped, so this is NOT a state transition.
        useDashboardStore.setState({ sessions: [] });
        dockByProject[1] = [dockerControl()]; // fresh array; state still "running"
        useDashboardStore.getState().bumpDockConfigRefreshTrigger();

        await screen.findByText("web");
        // Flush the refetch's promise chain before asserting no wrongful
        // second call landed.
        await new Promise((r) => setTimeout(r, 0));
        expect(createSession).toHaveBeenCalledTimes(1);
      });

      it("re-attaches after the container disappears from discovery entirely and comes back (compose down/up)", async () => {
        // Hermes review — the eligibility map used to grow monotonically,
        // never dropping an identity absent from the current poll. A plain
        // container-state change ("running" -> "exited") is covered by the
        // "does not fight a manual stop" test above, but `docker compose
        // down` removes the container from `docker ps -a` entirely, so the
        // control vanishes from discovery rather than merely changing
        // state — without pruning, the stale `true` survived that gap and
        // silently suppressed the re-attach edge once `up -d` recreated it.
        dockByProject[1] = [dockerControl()];
        const createSession = vi.fn().mockResolvedValue({});
        useDashboardStore.setState({
          sessionsLoaded: true,
          createSession,
          settings: {
            ...DEFAULT_SETTINGS,
            dock: { ...DEFAULT_SETTINGS.dock, autoAttachDockerLogs: true },
          },
        });
        renderDock();

        await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));

        // "docker compose down" — the control disappears from discovery.
        // PR2b: the row no longer vanishes instantly — it's held (labeled
        // "recreating…") for RECREATE_GRACE_MS, so a brief mid-rebuild
        // discovery gap doesn't resize every sibling monitor. The auto-attach
        // effect this test is actually about reads the RAW (un-held) poll
        // result, so its own eligibility prune fires exactly as before —
        // proven below by the second createSession call, not by the row's
        // own visibility.
        dockByProject[1] = [];
        useDashboardStore.getState().bumpDockConfigRefreshTrigger();
        await screen.findByText("recreating…");

        // "docker compose up -d" — same identity, running again, no session.
        dockByProject[1] = [dockerControl()];
        useDashboardStore.getState().bumpDockConfigRefreshTrigger();

        await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.queryByText("recreating…")).not.toBeInTheDocument());
      });

      it("shows a transient status instead of an unhandled rejection when the auto-attach itself fails", async () => {
        dockByProject[1] = [dockerControl()];
        const createSession = vi.fn().mockRejectedValue(new Error("no free pty slots"));
        useDashboardStore.setState({
          sessionsLoaded: true,
          createSession,
          settings: {
            ...DEFAULT_SETTINGS,
            dock: { ...DEFAULT_SETTINGS.dock, autoAttachDockerLogs: true },
          },
        });
        renderDock();

        const status = await screen.findByText("Auto-attach failed");
        expect(status).toHaveClass("dock-monitor-check-status", "error");
      });

      it("retries a failed auto-attach once the cooldown elapses, without waiting for a real eligibility edge", async () => {
        // Hermes review, round 2 — recording `eligible: true` on a FAILED
        // attempt (indistinguishable from a successful one) meant the
        // false→true edge that's supposed to retry never fired again for
        // that identity until the container itself cycled through
        // non-running or the setting was toggled — a single transient
        // failure permanently and silently lost auto-attach for a
        // long-lived container. `Date.now()` is mocked (not real timers)
        // so this doesn't need to actually wait 60s.
        const T0 = 1_700_000_000_000;
        const dateSpy = vi.spyOn(Date, "now").mockReturnValue(T0);
        try {
          dockByProject[1] = [dockerControl()];
          const createSession = vi.fn().mockRejectedValueOnce(new Error("no free pty slots"));
          useDashboardStore.setState({
            sessionsLoaded: true,
            createSession,
            settings: {
              ...DEFAULT_SETTINGS,
              dock: { ...DEFAULT_SETTINGS.dock, autoAttachDockerLogs: true },
            },
          });
          renderDock();

          await screen.findByText("Auto-attach failed");
          expect(createSession).toHaveBeenCalledTimes(1);

          // Still within the cooldown — a poll must NOT retry yet.
          createSession.mockResolvedValue({});
          dockByProject[1] = [dockerControl()];
          useDashboardStore.getState().bumpDockConfigRefreshTrigger();
          await screen.findByText("web");
          await new Promise((r) => setTimeout(r, 0));
          expect(createSession).toHaveBeenCalledTimes(1);

          // Cooldown elapsed — the next poll retries even with no state
          // transition at all.
          dateSpy.mockReturnValue(T0 + 61_000);
          dockByProject[1] = [dockerControl()];
          useDashboardStore.getState().bumpDockConfigRefreshTrigger();

          await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
        } finally {
          dateSpy.mockRestore();
        }
      });
    });

    describe("PR2b — holding a docker control across a brief discovery gap", () => {
      it("keeps a vanished service's row and its running terminal mounted (same DOM node, not unmounted+remounted), labeled recreating…", async () => {
        dockByProject[1] = [dockerControl()];
        const runningSession = makeSession({
          id: 42,
          kind: "dock",
          name: "docker-logs:sanctuary-web",
          command: dockerControl().command,
        });
        useDashboardStore.setState({
          sessions: [runningSession],
          sessionsLoaded: true,
        });
        renderDock();

        await screen.findByText("web");
        // Captured by reference — this is the assertion that actually pins
        // "stayed mounted" vs. "unmounted, then a different instance
        // remounted": a getBy* re-query alone can't tell the two apart,
        // since both would satisfy toBeInTheDocument() once settled.
        const paneBefore = screen.getByTestId("terminal-pane");

        // "compose up -d" recreate: the old container is deleted before the
        // new one appears, so the service is briefly absent from discovery.
        dockByProject[1] = [];
        useDashboardStore.getState().bumpDockConfigRefreshTrigger();

        await screen.findByText("recreating…");
        // The row — and its still-live log session's terminal — stays
        // mounted rather than unmounting for the gap.
        expect(screen.getByText("web")).toBeInTheDocument();
        expect(screen.getByTestId("terminal-pane")).toBe(paneBefore);

        // New container appears with the same identity.
        dockByProject[1] = [dockerControl()];
        useDashboardStore.getState().bumpDockConfigRefreshTrigger();

        await waitFor(() => expect(screen.queryByText("recreating…")).not.toBeInTheDocument());
        expect(screen.getByText("web")).toBeInTheDocument();
        expect(screen.getByTestId("terminal-pane")).toBe(paneBefore);
      });

      it("drops the row once the grace window elapses without the service reappearing", async () => {
        // Date.now() mocked (not real timers) — same technique as the
        // auto-attach cooldown test above — so this doesn't need to
        // actually wait out RECREATE_GRACE_MS.
        const T0 = 1_700_000_000_000;
        const dateSpy = vi.spyOn(Date, "now").mockReturnValue(T0);
        try {
          dockByProject[1] = [dockerControl()];
          useDashboardStore.setState({ sessions: [], sessionsLoaded: true });
          renderDock();
          await screen.findByText("web");

          dockByProject[1] = [];
          useDashboardStore.getState().bumpDockConfigRefreshTrigger();
          await screen.findByText("recreating…");

          // Still within the grace window (RECREATE_GRACE_MS = 2 poll
          // intervals + a 5s margin, Dock.tsx) — a poll must keep holding it.
          dateSpy.mockReturnValue(T0 + 34_000);
          useDashboardStore.getState().bumpDockConfigRefreshTrigger();
          await new Promise((r) => setTimeout(r, 0));
          expect(screen.queryByText("web")).toBeInTheDocument();

          // Grace elapsed with no reappearance — the row finally drops.
          dateSpy.mockReturnValue(T0 + 36_000);
          useDashboardStore.getState().bumpDockConfigRefreshTrigger();
          await waitFor(() => expect(screen.queryByText("web")).not.toBeInTheDocument());
        } finally {
          dateSpy.mockRestore();
        }
      });
    });

    it("dock master-detail rework — a live stack-action control renders as an ordinary rail row after its stack's services, not inside .dock-stack-monitors", async () => {
      // Superseded history: originally (PR2a) rebuilding a stack opened a
      // second CARD inside .dock-stack-monitors, N-way splitting "web"'s
      // WIDTH with the new panel via the group's own flexGrow — fixed (PR2b
      // era) by moving it into its own `.dock-stack-action-strip` sibling
      // instead. The master-detail rework removes the strip entirely: every
      // row (service or stack-action) is now a 28px rail row with no
      // per-row width to fight over in the first place, so there's nothing
      // left for a special strip to protect against — an ephemeral control
      // just renders where any other row would, after its stack's services.
      dockByProject[1] = [dockerControl()]; // just "web"
      const rebuildCommand =
        "docker compose -p 'sanctuary' build --pull && docker compose -p 'sanctuary' up -d";
      updateByProject[1] = {
        sessionId: 42,
        control: {
          id: "docker-update:sanctuary",
          title: "Update sanctuary",
          command: rebuildCommand,
          source: "docker",
        },
      };
      const rebuildSession = makeSession({
        id: 42,
        kind: "dock",
        command: rebuildCommand,
      });
      useDashboardStore.setState({
        sessions: [rebuildSession],
        refreshSessions: vi.fn().mockResolvedValue(undefined),
      });
      const { user } = renderDock();

      await screen.findByText("web");
      await user.click(stackKebab());
      await user.click(await screen.findByText("Pull & restart stack"));
      await user.click(await screen.findByText("Click again — restarts the whole stack"));

      // The ephemeral "Update sanctuary" row is a sibling of
      // .dock-stack-monitors within the group — not inside it.
      const transientRow = await screen.findByText("Update sanctuary");
      const transientMonitor = transientRow.closest(".dock-monitor") as HTMLElement;
      expect(transientMonitor.closest(".dock-stack-monitors")).toBeNull();
      const group = document.querySelector(".dock-stack-group") as HTMLElement;
      expect(group.contains(transientMonitor)).toBe(true);

      // "web" is still the only control inside .dock-stack-monitors.
      const servicesRow = document.querySelector(".dock-stack-monitors") as HTMLElement;
      expect(servicesRow.querySelectorAll(".dock-monitor")).toHaveLength(1);
      expect(servicesRow.textContent).toContain("web");

      // No `.dock-stack-action-strip` anywhere — the mechanism it existed
      // for (protecting a service row's WIDTH share) doesn't apply to a
      // column of uniform 28px rows.
      expect(document.querySelector(".dock-stack-action-strip")).toBeNull();
      // Nor an inline flexGrow — every row is content-sized now.
      expect(group.style.flexGrow).toBe("");
    });

    it("dock log-streaming resize fix (symptom 3) — a live stack action survives a workspace switch, reconstructed from its session", async () => {
      // Before this fix, Dock.tsx's `ephemeralControls` was component-local
      // useState, populated only by the POST response that started the
      // action — a workspace switch unmounts the whole DockColumn (this
      // component's own parent), losing that state even though the backend
      // session (named `docker-stack:<composeProject>`, nameLocked) is
      // untouched. Simulated here by re-rendering with `workspaceProjectIds`
      // dropping project 1 and then bringing it back — the same unmount/
      // remount App.tsx's own workspaceProjectIds derivation puts a
      // DockColumn through on a real workspace switch.
      dockByProject[1] = [dockerControl()]; // just "web"
      const rebuildCommand =
        "docker compose -p 'sanctuary' build --pull && docker compose -p 'sanctuary' up -d";
      updateByProject[1] = {
        sessionId: 42,
        control: {
          id: "docker-update:sanctuary",
          title: "Update sanctuary",
          command: rebuildCommand,
          source: "docker",
          composeProject: "sanctuary",
        },
      };
      // The real backend always names a stack-action session
      // `docker-stack:<composeProject>` (stackSessionName, routes/
      // projects.ts) — that's the identity the reconstruction below reads.
      const rebuildSession = makeSession({
        id: 42,
        kind: "dock",
        name: "docker-stack:sanctuary",
        command: rebuildCommand,
      });
      useDashboardStore.setState({
        sessions: [rebuildSession],
        refreshSessions: vi.fn().mockResolvedValue(undefined),
      });
      const { rerender, user } = renderDock();

      await screen.findByText("web");
      await user.click(stackKebab());
      await user.click(await screen.findByText("Pull & restart stack"));
      await user.click(await screen.findByText("Click again — restarts the whole stack"));
      await screen.findByText("Update sanctuary");

      // Workspace switch away — DockColumn (and its ephemeralControls
      // state) unmounts. The session itself is untouched in the store.
      rerender(<Dock workspaceProjectIds={[]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
      expect(screen.queryByText("web")).not.toBeInTheDocument();

      // Workspace switch back — a fresh DockColumn mount, with none of its
      // own optimistic ephemeralControls state.
      rerender(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
      await screen.findByText("web");

      // The row is back, reconstructed from the still-live session — its
      // title is the reconstruction's own generic "Stack action running —
      // sanctuary" (Dock.tsx's reconstructedEphemeralControls), not the
      // original "Update sanctuary" the optimistic control had before the
      // unmount lost it (deliberately: the verb was never persisted
      // anywhere durable to recover it from — see Dock.tsx's own comment).
      // Grouped correctly under "sanctuary" via the reconstructed control's
      // own `composeProject` field (issue #1112), not left in `ungrouped`.
      const transientRow = screen.getByText("Stack action running — sanctuary");
      const group = document.querySelector(".dock-stack-group") as HTMLElement;
      expect(group.contains(transientRow)).toBe(true);
      expect(document.querySelector(".dock-stack-action-strip")).toBeNull();

      // Hermes review — a persistent "running" indicator lives in the
      // always-visible DockStackHeader, independent of the transient status
      // message (which only ever fires from a click, never from this
      // reconstruction path).
      expect(screen.getByTitle("A stack action is running — see the log row below")).toHaveClass(
        "dock-stack-action-running",
      );
    });

    it("Hermes review — .dock-stack-monitors doesn't render when a group has no service controls left", async () => {
      // Every service dropped from discovery past its own RECREATE_GRACE_MS
      // hold, leaving only the live ephemeral stack-action control — a
      // narrow but real case (PR2b's own grace-window expiry test below
      // reaches it the same way). Originally (pre-master-detail-rework)
      // .dock-stack-monitors still rendered with its inline min-height,
      // reserving ~231px of dead space with nothing inside it; post-rework
      // an empty content-sized column costs nothing layout-wise either way,
      // but it's skipped anyway as a plain "don't render a pointless empty
      // wrapper" cleanup (Dock.tsx).
      const T0 = 1_700_000_000_000;
      const dateSpy = vi.spyOn(Date, "now").mockReturnValue(T0);
      try {
        dockByProject[1] = [dockerControl()];
        const rebuildCommand =
          "docker compose -p 'sanctuary' build --pull && docker compose -p 'sanctuary' up -d";
        updateByProject[1] = {
          sessionId: 42,
          control: {
            id: "docker-update:sanctuary",
            title: "Update sanctuary",
            command: rebuildCommand,
            source: "docker",
            composeProject: "sanctuary",
          },
        };
        const rebuildSession = makeSession({ id: 42, kind: "dock", command: rebuildCommand });
        useDashboardStore.setState({
          sessions: [rebuildSession],
          refreshSessions: vi.fn().mockResolvedValue(undefined),
        });
        const { user } = renderDock();

        await screen.findByText("web");
        await user.click(stackKebab());
        await user.click(await screen.findByText("Pull & restart stack"));
        await user.click(await screen.findByText("Click again — restarts the whole stack"));
        await screen.findByText("Update sanctuary");

        // The container vanishes mid-rebuild (recreate) — held at first,
        // then the grace window itself expires (same two-step poll the
        // "floors a group's flexGrow at 1" test below uses).
        dockByProject[1] = [];
        useDashboardStore.getState().bumpDockConfigRefreshTrigger();
        await screen.findByText("recreating…");

        dateSpy.mockReturnValue(T0 + 36_000);
        useDashboardStore.getState().bumpDockConfigRefreshTrigger();
        await waitFor(() => expect(screen.queryByText("web")).not.toBeInTheDocument());

        expect(document.querySelector(".dock-stack-monitors")).toBeNull();
        // The ephemeral row itself is untouched — only the (now genuinely
        // empty) services block is gone. No `.dock-stack-action-strip`
        // exists post-rework; the row lives directly in `.dock-stack-group`.
        const group = document.querySelector(".dock-stack-group") as HTMLElement;
        expect(group.textContent).toContain("Update sanctuary");
      } finally {
        dateSpy.mockRestore();
      }
    });

    it("a reused stack action (another one already running on this stack) surfaces a status message instead of adding a mismatched ephemeral row", async () => {
      // Issue #73 follow-up plan (5a), Hermes review — `reused: true` means
      // the backend refused to start a second concurrent operation on this
      // stack. `result.control` here would describe THIS click's action
      // (restart), not whatever's actually running, so adding it as an
      // ephemeral would render a row that never matches any live session
      // (command mismatch) and vanish again next render.
      dockByProject[1] = [dockerControl()];
      stackActionByProject[1] = {
        sessionId: 44,
        control: { id: "docker-restart:sanctuary", title: "Restart sanctuary", source: "docker" },
        reused: true,
      };
      const refreshSessions = vi.fn().mockResolvedValue(undefined);
      useDashboardStore.setState({ sessions: [], refreshSessions });
      const { user } = renderDock();

      await screen.findByText("web");
      await user.click(stackKebab());
      await user.click(await screen.findByText("Restart stack"));

      expect(await screen.findByText("Already running another stack action")).toBeInTheDocument();
      // No mismatched ephemeral row, and no wasted refresh — the early
      // return skips both.
      expect(screen.queryByText("Restart sanctuary")).not.toBeInTheDocument();
      expect(refreshSessions).not.toHaveBeenCalled();
    });

    it("two compose projects in one column each get their own stack header, acting on their own stack", async () => {
      // Mirrors a real setup this repo's own dock plan calls out: a project
      // with a dev compose file (project name X) and a prod one (project
      // name Y) both discovered in the same column at once.
      const web = dockerControl();
      const api = dockerControl({
        id: "docker:pocket-dev:api",
        title: "api",
        docker: { ...dockerControl().docker, composeProject: "pocket-dev", service: "api" },
      });
      dockByProject[1] = [web, api];
      stackActionByProject[1] = {
        sessionId: 50,
        control: { id: "docker-restart:sanctuary", title: "Restart sanctuary", source: "docker" },
      };
      const { user } = renderDock();

      await screen.findByText("web");
      await screen.findByText("api");
      // Sorted by compose project name (dockHelpers.ts's groupDockerControls).
      const headers = document.querySelectorAll(".dock-stack-header-label");
      expect(Array.from(headers).map((h) => h.textContent)).toEqual(["pocket-dev", "sanctuary"]);

      const stackHeaders = document.querySelectorAll(".dock-stack-header .kebab-trigger-btn");
      expect(stackHeaders).toHaveLength(2);
      // The SECOND header is "sanctuary" (alphabetically after "pocket-dev")
      // — fire its Restart stack and confirm the request carries THAT
      // stack's own controlId, not the other group's.
      await user.click(stackHeaders[1]);
      await user.click(await screen.findByText("Restart stack"));
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/projects/1/docker/stack/restart",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ controlId: "docker:sanctuary:web" }),
          }),
        );
      });
    });

    it("a hoisted stack action's outcome reports on ITS OWN group's stack header, not the other group's or any service row", async () => {
      // Guards the statusKey override Dock.tsx's handleStackAction/
      // handlePullAndRestart/handleRebuildAndRestart all take: without it,
      // a hoisted action's transient message would key off the
      // REPRESENTATIVE service's own control.id (like the old per-row
      // handlers did) and surface on that arbitrary row instead of the
      // group header the button that was actually clicked lives on.
      const web = dockerControl();
      const api = dockerControl({
        id: "docker:pocket-dev:api",
        title: "api",
        docker: { ...dockerControl().docker, composeProject: "pocket-dev", service: "api" },
      });
      dockByProject[1] = [web, api];
      stackActionByProject[1] = {
        sessionId: 55,
        control: {
          id: "docker-apply:sanctuary",
          title: "Apply config sanctuary",
          source: "docker",
        },
        willRecreate: true,
      };
      useDashboardStore.setState({
        refreshSessions: vi.fn().mockResolvedValue(undefined),
      });
      const { user } = renderDock();

      await screen.findByText("web");
      await screen.findByText("api");
      const groups = document.querySelectorAll(".dock-stack-group");
      expect(groups).toHaveLength(2);
      // Sorted by compose project name: pocket-dev first, sanctuary second.
      const [pocketDevGroup, sanctuaryGroup] = Array.from(groups);
      expect(sanctuaryGroup.querySelector(".dock-stack-header-label")?.textContent).toBe(
        "sanctuary",
      );

      await user.click(sanctuaryGroup.querySelector(".kebab-trigger-btn")!);
      await user.click(await screen.findByText("Apply config"));

      const status = await screen.findByText("Applying — will recreate");
      // Lands inside sanctuary's own stack header...
      expect(sanctuaryGroup.contains(status)).toBe(true);
      // ...not in the OTHER group's header...
      expect(pocketDevGroup.contains(status)).toBe(false);
      // ...and not on either service's own row (checkStatusById[control.id],
      // the per-row mechanism this one is deliberately NOT using).
      expect(status.closest(".dock-monitor-header")).toBeNull();
    });

    it("a mixed stack (one registry-image service, one build-only) offers BOTH Pull and Rebuild in one stack menu, each hitting the correct service", async () => {
      const registryService = dockerControl({
        id: "docker:sanctuary:web",
        title: "web",
        docker: { ...dockerControl().docker, service: "web", buildable: false, pullable: true },
      });
      const buildOnlyService = dockerControl({
        id: "docker:sanctuary:api",
        title: "api",
        docker: { ...dockerControl().docker, service: "api", buildable: true, pullable: false },
      });
      dockByProject[1] = [registryService, buildOnlyService];
      updateByProject[1] = {
        sessionId: 51,
        control: { id: "docker-update:sanctuary", title: "Update sanctuary", source: "docker" },
      };
      rebuildByProject[1] = {
        sessionId: 52,
        control: { id: "docker-rebuild:sanctuary", title: "Rebuild sanctuary", source: "docker" },
      };
      const refreshSessions = vi.fn().mockResolvedValue(undefined);
      useDashboardStore.setState({ sessions: [], refreshSessions });
      const { user } = renderDock();

      await screen.findByText("web");
      await screen.findByText("api");
      await user.click(stackKebab());

      // Both present in the SAME menu — not an either/or like the old
      // per-row menu.
      expect(await screen.findByText("Pull & restart stack")).toBeInTheDocument();
      expect(screen.getByText("Rebuild & restart stack")).toBeInTheDocument();

      await user.click(screen.getByText("Pull & restart stack"));
      await user.click(await screen.findByText("Click again — restarts the whole stack"));
      // The exact 400 this test guards against: /docker/update rejects a
      // build-only controlId (src/routes/projects.ts), so the request MUST
      // carry the registry-image service's id, not the build-only one's.
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/projects/1/docker/update",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ controlId: "docker:sanctuary:web" }),
          }),
        );
      });
      expect(refreshSessions).toHaveBeenCalled();

      await user.click(stackKebab());
      await user.click(await screen.findByText("Rebuild & restart stack"));
      await user.click(
        await screen.findByText("Click again — rebuilds and restarts the whole stack"),
      );
      // Mirror-image guard: /docker/stack/rebuild rejects a NON-build-only
      // controlId, so this one must carry the build-only service's id.
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/projects/1/docker/stack/rebuild",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ controlId: "docker:sanctuary:api" }),
          }),
        );
      });
    });

    // Issue #1243 — the shape the buildable/pullable split newly enables: a
    // SINGLE service that is both buildable and pullable, so it's selected
    // as both pullRep and rebuildRep at once (dockHelpers.ts's
    // selectRepresentatives). Before the split this was structurally
    // impossible — one boolean could only ever pick one of the two.
    it("a single service that is both buildable and pullable offers BOTH Pull and Rebuild in its stack menu", async () => {
      dockByProject[1] = [
        dockerControl({ docker: { ...dockerControl().docker, buildable: true, pullable: true } }),
      ];
      updateByProject[1] = {
        sessionId: 61,
        control: { id: "docker-update:sanctuary", title: "Update sanctuary", source: "docker" },
      };
      rebuildByProject[1] = {
        sessionId: 62,
        control: { id: "docker-rebuild:sanctuary", title: "Rebuild sanctuary", source: "docker" },
      };
      const refreshSessions = vi.fn().mockResolvedValue(undefined);
      useDashboardStore.setState({ sessions: [], refreshSessions });
      const { user } = renderDock();

      await screen.findByText("web");
      await user.click(stackKebab());

      expect(await screen.findByText("Pull & restart stack")).toBeInTheDocument();
      expect(screen.getByText("Rebuild & restart stack")).toBeInTheDocument();
    });

    describe("issue #1240 — an orphaned dock session (control dropped out of discovery)", () => {
      it("ordering: a control still inside its RECREATE_GRACE_MS hold window renders ONLY as its held row, never also as a duplicate orphaned row", async () => {
        // This is the ordering the implementation is required to get right —
        // orphan detection must run AFTER holdVanishedDockerControls' own
        // merge, so a control still within its hold window (already present
        // in the rendered-controls list via the hold, matched by the same
        // dockerSessionIdentity) is correctly excluded from the orphan set.
        // Getting this backwards would render the same session as BOTH a
        // held row (recreating…) AND a separate orphaned row in one commit.
        const T0 = 1_700_000_000_000;
        const dateSpy = vi.spyOn(Date, "now").mockReturnValue(T0);
        try {
          dockByProject[1] = [dockerControl()];
          const runningSession = makeSession({
            id: 42,
            kind: "dock",
            name: "docker-logs:sanctuary-web",
            command: dockerControl().command,
            status: "active",
          });
          useDashboardStore.setState({
            sessions: [runningSession],
            sessionsLoaded: true,
          });
          renderDock();
          await screen.findByText("web");

          // The service drops out of discovery — still within the grace
          // window, so it must be HELD, not orphaned.
          dockByProject[1] = [];
          useDashboardStore.getState().bumpDockConfigRefreshTrigger();
          await screen.findByText("recreating…");

          const monitors = document.querySelectorAll(".dock-monitor");
          expect(monitors.length).toBe(1);
          expect(monitors[0]).not.toHaveClass("dock-monitor--orphaned");
          expect(document.querySelector(".dock-monitor--orphaned")).toBeNull();
        } finally {
          dateSpy.mockRestore();
        }
      });

      it("selecting an orphan row shows its log in the log pane, and stopping its stream calls deleteSession — the row then disappears on the next poll", async () => {
        dockByProject[1] = [];
        const orphanSession = makeSession({
          id: 77,
          kind: "dock",
          name: "docker-logs:ghost-web-1",
          command:
            "docker compose -p 'ghost' --project-directory '/x/ghost' logs -f --tail=200 'web'",
          status: "active",
        });
        const deleteSession = vi.fn().mockResolvedValue(undefined);
        useDashboardStore.setState({
          sessions: [orphanSession],
          sessionsLoaded: true,
          deleteSession,
          settings: {
            ...DEFAULT_SETTINGS,
            sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: false },
          },
        });
        const { user } = renderDock();

        const row = await screen.findByText("ghost-web-1");
        await user.click(row);
        await waitFor(() => {
          expect(screen.getByTestId("terminal-pane")).toHaveAttribute("data-session-id", "77");
        });

        // No `.docker` field at all on a synthetic orphan control, so the
        // stream-toggle tag reads "on"/"off" (not "logs on"/"logs off" —
        // DockMonitor.tsx's own label logic keys off `control.docker`).
        await user.click(screen.getByText("on"));
        expect(deleteSession).toHaveBeenCalledWith(77);

        // Simulate the next poll observing the session actually gone.
        useDashboardStore.setState({ sessions: [] });
        await waitFor(() => expect(screen.queryByText("ghost-web-1")).not.toBeInTheDocument());
      });

      it("attaches an orphan under its former stack's group when that group still has other live services", async () => {
        dockByProject[1] = [dockerControl()]; // "web" service still live, group "sanctuary"
        const orphanSession = makeSession({
          id: 55,
          kind: "dock",
          // compose's own deterministic <project>-<service>-<replica> naming
          // — "sanctuary-worker-1" parses back to project "sanctuary".
          name: "docker-logs:sanctuary-worker-1",
          command: "docker compose -p 'sanctuary' logs -f --tail=200 'worker'",
          status: "active",
        });
        useDashboardStore.setState({
          sessions: [orphanSession],
          sessionsLoaded: true,
        });
        renderDock();

        await screen.findByText("web");
        const orphanName = await screen.findByText("sanctuary-worker-1");
        const group = document.querySelector(".dock-stack-group") as HTMLElement;
        expect(group.contains(orphanName)).toBe(true);
        expect(orphanName.closest(".dock-monitor")).toHaveClass("dock-monitor--orphaned");
      });

      it("renders standalone when the whole former stack is gone, not just this one service", async () => {
        dockByProject[1] = []; // no live services in ANY compose project
        const orphanSession = makeSession({
          id: 56,
          kind: "dock",
          name: "docker-logs:sanctuary-web-1",
          command: "docker compose -p 'sanctuary' logs -f --tail=200 'web'",
          status: "active",
        });
        useDashboardStore.setState({
          sessions: [orphanSession],
          sessionsLoaded: true,
        });
        renderDock();

        const orphanName = await screen.findByText("sanctuary-web-1");
        expect(orphanName.closest(".dock-stack-group")).toBeNull();
      });

      it("renders standalone when the container name doesn't match compose's <project>-<service>-<replica> convention (a container_name: override)", async () => {
        // dockerControl()'s own "sanctuary" group is still live, but the
        // orphan's container name doesn't parse against the naming
        // convention at all (e.g. an explicit `container_name:` override in
        // the compose file) — composeProjectFromContainerName returns null,
        // so this must render standalone rather than guessing a group.
        dockByProject[1] = [dockerControl()];
        const orphanSession = makeSession({
          id: 57,
          kind: "dock",
          name: "docker-logs:my-custom-name",
          command: "docker compose -p 'sanctuary' logs -f --tail=200 'worker'",
          status: "active",
        });
        useDashboardStore.setState({
          sessions: [orphanSession],
          sessionsLoaded: true,
        });
        renderDock();

        await screen.findByText("web");
        const orphanName = await screen.findByText("my-custom-name");
        expect(orphanName.closest(".dock-stack-group")).toBeNull();
      });
    });
  });
});

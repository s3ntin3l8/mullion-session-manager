// @vitest-environment jsdom
// DockMonitor's Docker Compose surface (issue #73): the kebab, check-update,
// pull-restart and stack actions. Split out of DockMonitor.test.tsx (#3699),
// whose header comment explains why these suites mount the full `<Dock>`
// through the fake backend in ../test/dockMonitorHarness.tsx.
import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  mockTerminalPaneFactory,
  PROJECT,
  dockByProject,
  checkUpdateByProject,
  updateByProject,
  rebuildByProject,
  serviceActionResult,
  stackActionByProject,
  fetchMock,
  installDockHarness,
} from "../test/dockMonitorHarness.js";
import { Dock } from "../Dock.js";
import { useDashboardStore } from "../store/index.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import { makeSession } from "../test/fixtures.js";

// xterm.js can't run in jsdom; see mockTerminalPaneFactory's own comment. The
// harness is imported before ../Dock.js, so the factory can reference it.
vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();
  describe("Docker Compose services (issue #73)", () => {
    function dockerControl(overrides: Record<string, unknown> = {}) {
      return {
        id: "docker:sanctuary:web",
        title: "web",
        command:
          "docker compose -p 'sanctuary' --project-directory '/x/sanctuary' logs -f --tail=200 'web'",
        source: "docker",
        docker: {
          composeProject: "sanctuary",
          service: "web",
          containerName: "sanctuary-web",
          state: "running",
          status: "Up 6 days",
          imageRef: "ghcr.io/s3ntin3l8/sanctuary:edge",
          imageId: "sha256:current",
          // Issue #1243 — split from a single `buildOnly` boolean. This
          // factory is `Record<string, unknown>`-typed, so a missed field
          // here would NOT be a compile error — update it deliberately.
          buildable: false,
          pullable: true,
        },
        ...overrides,
      };
    }

    // Two DIFFERENT kebabs now coexist for a single discovered service: the
    // per-service one inside .dock-monitor-header (Restart/Stop/Start
    // service, Check for update) and the per-compose-project one inside
    // .dock-stack-header (Restart/Apply/Pull-or-Rebuild/Stop stack) —
    // hoisted out of the row so it stops repeating once per service in the
    // same stack. A plain `document.querySelector(".dock-monitor .kebab-trigger-btn")`
    // would silently grab whichever renders first in the DOM, so every test
    // below picks the one it actually means to exercise.
    function serviceKebab(): HTMLElement {
      return document.querySelector(".dock-monitor-header .kebab-trigger-btn") as HTMLElement;
    }
    function stackKebab(): HTMLElement {
      return document.querySelector(".dock-stack-header .kebab-trigger-btn") as HTMLElement;
    }

    it("renders a discovered control under its compose-project stack header, with a status dot, image pill, and kebab", async () => {
      dockByProject[1] = [
        { id: "dev", title: "Dev server", command: "npm run dev" },
        dockerControl(),
      ];
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(await screen.findByText("Dev server")).toBeInTheDocument();
      expect(screen.getByText("sanctuary")).toHaveClass("dock-group-label");
      expect(screen.getByText("web")).toBeInTheDocument();
      expect(screen.getByText("edge")).toBeInTheDocument();
      expect(serviceKebab()).toBeInTheDocument();
      expect(stackKebab()).toBeInTheDocument();
      // The kebab wrapper carries .dock-monitor-kebab (pinned flex-shrink:0
      // in CSS) so a squeezed header never clips it. jsdom does no layout —
      // this only proves the class is wired up, not that the kebab stays
      // visible at a real narrow width. That's a manual check (see this
      // repo's dock kebab plan / PR description), not something a jsdom
      // test can assert.
      expect(serviceKebab().parentElement).toHaveClass("dock-monitor-kebab");
      expect(stackKebab().parentElement).toHaveClass("dock-monitor-kebab");
    });

    it("clicking the service kebab trigger does not toggle the monitor on/off", async () => {
      dockByProject[1] = [dockerControl()];
      const createSession = vi.fn().mockResolvedValue({});
      useDashboardStore.setState({ projects: [PROJECT], sessions: [], createSession });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      await user.click(serviceKebab());

      expect(await screen.findByText("Check for update")).toBeInTheDocument();
      expect(createSession).not.toHaveBeenCalled();
    });

    it("the service kebab no longer offers any stack-wide action — only service-scoped ones", async () => {
      dockByProject[1] = [dockerControl()];
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      await user.click(serviceKebab());

      expect(await screen.findByText("Check for update")).toBeInTheDocument();
      expect(screen.getByText("Restart service")).toBeInTheDocument();
      expect(screen.getByText("Stop service")).toBeInTheDocument();
      expect(screen.queryByText("Restart stack")).not.toBeInTheDocument();
      expect(screen.queryByText("Apply config")).not.toBeInTheDocument();
      expect(screen.queryByText("Pull & restart stack")).not.toBeInTheDocument();
      expect(screen.queryByText("Stop stack")).not.toBeInTheDocument();
    });

    describe("auto-attach Docker logs (PR3, settings.dock.autoAttachDockerLogs)", () => {
      it("does not auto-attach a running container's logs when the setting is off (default)", async () => {
        dockByProject[1] = [dockerControl()];
        const createSession = vi.fn().mockResolvedValue({});
        useDashboardStore.setState({
          projects: [PROJECT],
          sessions: [],
          createSession,
          settings: { ...DEFAULT_SETTINGS, dock: { ...DEFAULT_SETTINGS.dock } },
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

        await screen.findByText("web");
        expect(createSession).not.toHaveBeenCalled();
      });

      it("auto-attaches a running container with no session when the setting is on", async () => {
        dockByProject[1] = [dockerControl()];
        const createSession = vi.fn().mockResolvedValue({});
        useDashboardStore.setState({
          projects: [PROJECT],
          sessions: [],
          sessionsLoaded: true,
          createSession,
          settings: {
            ...DEFAULT_SETTINGS,
            dock: { ...DEFAULT_SETTINGS.dock, autoAttachDockerLogs: true },
          },
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
          projects: [PROJECT],
          sessions: [],
          sessionsLoaded: true,
          createSession,
          settings: {
            ...DEFAULT_SETTINGS,
            dock: { ...DEFAULT_SETTINGS.dock, autoAttachDockerLogs: true },
          },
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
          projects: [PROJECT],
          sessions: [],
          sessionsLoaded: true,
          createSession,
          settings: {
            ...DEFAULT_SETTINGS,
            dock: { ...DEFAULT_SETTINGS.dock, autoAttachDockerLogs: true },
          },
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
          projects: [PROJECT],
          sessions: [],
          sessionsLoaded: true,
          createSession,
          settings: {
            ...DEFAULT_SETTINGS,
            dock: { ...DEFAULT_SETTINGS.dock, autoAttachDockerLogs: true },
          },
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
            projects: [PROJECT],
            sessions: [],
            sessionsLoaded: true,
            createSession,
            settings: {
              ...DEFAULT_SETTINGS,
              dock: { ...DEFAULT_SETTINGS.dock, autoAttachDockerLogs: true },
            },
          });
          render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
          projects: [PROJECT],
          sessions: [runningSession],
          sessionsLoaded: true,
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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

      it("hides the kebab and makes the row/stream-toggle inert while held — control.docker is a frozen pre-vanish snapshot the backend can't resolve", async () => {
        // Hermes review, PR #1176 — before this, the kebab's "Restart
        // service"/"Stop service"/"Check for update" and the header's own
        // start/kill both stayed live against `control.docker` while held,
        // even though that snapshot no longer matches anything live
        // discovery knows about — every one of those actions would 404
        // into a failure toast for the ~1 poll interval the row is held.
        // Dock master-detail rework — `role="button"`/`aria-disabled` moved
        // from `.dock-monitor-header` up to `.dock-monitor` itself
        // (DockMonitor.tsx's own comment on why), and killing a running
        // stream moved from the row's own click to the trailing tag's —
        // this test now pins BOTH relocations, not just the kebab.
        dockByProject[1] = [dockerControl()];
        const runningSession = makeSession({
          id: 42,
          kind: "dock",
          name: "docker-logs:sanctuary-web",
          command: dockerControl().command,
        });
        const deleteSession = vi.fn().mockResolvedValue(undefined);
        useDashboardStore.setState({
          projects: [PROJECT],
          sessions: [runningSession],
          sessionsLoaded: true,
          deleteSession,
          settings: {
            ...DEFAULT_SETTINGS,
            sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: false },
          },
        });
        const user = userEvent.setup();
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

        await screen.findByText("web");
        expect(document.querySelector(".dock-monitor .kebab-trigger-btn")).not.toBeNull();
        expect(document.querySelector(".dock-monitor-open")).not.toHaveAttribute(
          "aria-disabled",
          "true",
        );
        // The stream-toggle tag is interactive (carries its own class and
        // role) while not held.
        expect(document.querySelector(".dock-monitor-stream-toggle")).not.toBeNull();

        dockByProject[1] = [];
        useDashboardStore.getState().bumpDockConfigRefreshTrigger();
        await screen.findByText("recreating…");

        // The kebab is gone entirely rather than merely disabled.
        expect(document.querySelector(".dock-monitor .kebab-trigger-btn")).toBeNull();
        const row = document.querySelector(".dock-monitor-open") as HTMLElement;
        expect(row).toHaveAttribute("aria-disabled", "true");
        // The tag renders as a plain, non-interactive span while held — no
        // role/onClick, so clicking it can't 404 against a container
        // discovery no longer knows about.
        expect(document.querySelector(".dock-monitor-stream-toggle")).toBeNull();
        expect(screen.getByText("logs on")).not.toHaveAttribute("role");

        // Neither the row's own click (which only ever SELECTS, never
        // kills — see DockMonitor.tsx) nor the (now absent) tag can fire
        // deleteSession while held.
        await user.click(screen.getByText("web"));
        await new Promise((r) => setTimeout(r, 0));
        expect(deleteSession).not.toHaveBeenCalled();

        // Same for the keyboard path (P10) — Enter/Space on the held row is
        // also a no-op.
        row.focus();
        await user.keyboard("{Enter}");
        await new Promise((r) => setTimeout(r, 0));
        expect(deleteSession).not.toHaveBeenCalled();
      });

      it("drops the row once the grace window elapses without the service reappearing", async () => {
        // Date.now() mocked (not real timers) — same technique as the
        // auto-attach cooldown test above — so this doesn't need to
        // actually wait out RECREATE_GRACE_MS.
        const T0 = 1_700_000_000_000;
        const dateSpy = vi.spyOn(Date, "now").mockReturnValue(T0);
        try {
          dockByProject[1] = [dockerControl()];
          useDashboardStore.setState({ projects: [PROJECT], sessions: [], sessionsLoaded: true });
          render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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

    // Previously uncovered (issue #73 follow-up plan) — every other test in
    // this describe block exercises the kebab menu, never the header click
    // that actually starts the log stream for a `source: "docker"` control.
    it("clicking the header starts the log-stream session for a discovered Docker control", async () => {
      dockByProject[1] = [dockerControl()];
      const createSession = vi.fn().mockResolvedValue({});
      useDashboardStore.setState({ projects: [PROJECT], sessions: [], createSession });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      const header = await screen.findByText("web");
      expect(screen.getByText("logs off")).toBeInTheDocument();
      await user.click(header);

      expect(createSession).toHaveBeenCalledWith(1, dockerControl().command, {
        cwd: undefined,
        kind: "dock",
        dockControlId: "docker:sanctuary:web",
        name: "docker-logs:sanctuary-web",
        nameLocked: true,
      });
    });

    it("PR3 — a running dock monitor's terminal gets inputAffordances={false} — no attach-image or mic button over a log stream", async () => {
      dockByProject[1] = [dockerControl()];
      const runningSession = makeSession({
        id: 42,
        kind: "dock",
        name: "docker-logs:sanctuary-web",
        command: dockerControl().command,
      });
      useDashboardStore.setState({ projects: [PROJECT], sessions: [runningSession] });
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      const pane = await screen.findByTestId("terminal-pane");
      expect(pane).toHaveAttribute("data-input-affordances", "false");
    });

    it("dock master-detail rework — the column's one log pane carries an inline min-width/min-height (on .dock-log-pane itself, not its body) derived from the user's live terminal settings", async () => {
      // Confirmed live (pre-rework): without an explicit floor on the right
      // element, every dock terminal was permanently below pty-manager.ts's
      // MIN_TERMINAL_ROWS (10) on any dock height (a real GeometryMessage
      // echo read {"cols":63,"rows":10,"minCols":40,"minRows":10} — rows
      // floored exactly at the minimum), which latches TerminalPane's
      // cappedBelowFloor permanently true and skips applyClampedFit() from
      // ever running. The floor has to be applied to `.dock-log-pane`
      // itself, not `.dock-log-pane-body` — the same review-caught bug this
      // test's predecessor pinned for `.dock-monitor`/`.dock-monitor-body`,
      // now on the box that actually holds the terminal post-rework.
      dockByProject[1] = [dockerControl()];
      const runningSession = makeSession({
        id: 42,
        kind: "dock",
        name: "docker-logs:sanctuary-web",
        command: dockerControl().command,
      });
      useDashboardStore.setState({
        projects: [PROJECT],
        sessions: [runningSession],
        settings: {
          ...DEFAULT_SETTINGS,
          terminal: { ...DEFAULT_SETTINGS.terminal, fontSize: 14, padding: 4 },
        },
      });
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      const pane = await screen.findByTestId("terminal-pane");
      const body = pane.closest(".dock-log-pane-body") as HTMLElement;
      const logPane = body.closest(".dock-log-pane") as HTMLElement;
      // dockMonitorMinWidthPx(14, 4) === 364, dockMonitorMinHeightPx(14, 4)
      // === 201 — the BODY-only number, not the full 231 the old
      // .dock-monitor floor used: `.dock-log-pane` has no 28px header of
      // its own to add back in. See dockHelpers.test.ts's own worked
      // derivations for both.
      expect(logPane.style.minWidth).toBe("364px");
      expect(logPane.style.minHeight).toBe("201px");
      // The body itself carries no inline min-height/min-width of its own —
      // the pane's own explicit floor is what has to force room for it, per
      // the mechanism this test's own header comment documents.
      expect(body.style.minHeight).toBe("");
      expect(body.style.minWidth).toBe("");
    });

    it("'Check for update' calls the check-update endpoint and tints the image pill on an update", async () => {
      dockByProject[1] = [dockerControl()];
      checkUpdateByProject[1] = {
        updateAvailable: true,
        currentImageId: "sha256:current",
        latestImageId: "sha256:new",
        imageRef: "ghcr.io/s3ntin3l8/sanctuary:edge",
        checkedAt: "2026-01-01T00:00:00.000Z",
      };
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      await user.click(serviceKebab());
      await user.click(await screen.findByText("Check for update"));

      await waitFor(() => {
        expect(screen.getByText("edge").closest(".dock-monitor-image")).toHaveClass(
          "dock-monitor-image-update",
        );
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/projects/1/docker/check-update",
        expect.objectContaining({ method: "POST" }),
      );
    });

    // Hermes review — a pull-failed/up-to-date check result was stored but
    // never surfaced anywhere, so a slow or failed check read as "nothing
    // happened."
    it("shows a transient 'Up to date' status when no update is available", async () => {
      dockByProject[1] = [dockerControl()];
      checkUpdateByProject[1] = { updateAvailable: false };
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      await user.click(serviceKebab());
      await user.click(await screen.findByText("Check for update"));

      const status = await screen.findByText("Up to date");
      expect(status).toHaveClass("dock-monitor-check-status");
      expect(status).not.toHaveClass("error");
    });

    it("shows a transient error status when the check-update pull fails", async () => {
      dockByProject[1] = [dockerControl()];
      checkUpdateByProject[1] = { updateAvailable: false, reason: "pull-failed" };
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      await user.click(serviceKebab());
      await user.click(await screen.findByText("Check for update"));

      const status = await screen.findByText("Check failed — pull error");
      expect(status).toHaveClass("dock-monitor-check-status", "error");
    });

    it("does not mangle a digest image ref into the literal string 'sha256'", async () => {
      dockByProject[1] = [
        dockerControl({
          docker: {
            ...dockerControl().docker,
            imageRef:
              "ghcr.io/s3ntin3l8/sanctuary@sha256:c14dd0e39e89f0c15c2bf462d8a2e05fb17a3b89dc8fe59b60e9f7daa48d7837",
          },
        }),
      ];
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      expect(screen.queryByText("sha256")).not.toBeInTheDocument();
      expect(
        document.querySelector(".dock-monitor-image .dock-monitor-url-text")?.textContent,
      ).toMatch(/^sha256:[0-9a-f]{12}$/);
    });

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
      useDashboardStore.setState({ projects: [PROJECT], sessions: [], refreshSessions });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
        projects: [PROJECT],
        sessions: [rebuildSession],
        refreshSessions: vi.fn().mockResolvedValue(undefined),
      });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
        projects: [PROJECT],
        sessions: [rebuildSession],
        refreshSessions: vi.fn().mockResolvedValue(undefined),
      });
      const user = userEvent.setup();
      const { rerender } = render(
        <Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
      );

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

    it("Hermes review — no persistent 'running' indicator when nothing is running", async () => {
      dockByProject[1] = [dockerControl()];
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      expect(document.querySelector(".dock-stack-action-running")).toBeNull();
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
          projects: [PROJECT],
          sessions: [rebuildSession],
          refreshSessions: vi.fn().mockResolvedValue(undefined),
        });
        const user = userEvent.setup();
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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

    it("a build-only service disables Check for update but offers an enabled Rebuild & restart, not a disabled Pull & restart", async () => {
      dockByProject[1] = [
        dockerControl({ docker: { ...dockerControl().docker, buildable: true, pullable: false } }),
      ];
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      await user.click(serviceKebab());

      await screen.findByText("Check for update");
      const checkBtn = screen.getByText("Check for update").closest("button");
      // Issue #1106 — aria-disabled, not the native `disabled` attribute
      // (see KebabMenu.tsx's own comment): a `disabled` button can't
      // reliably carry an explanatory `title`, so the click guard lives in
      // handleItemClick instead and this stays presentational.
      expect(checkBtn).toHaveAttribute("aria-disabled", "true");
      expect(checkBtn).not.toBeDisabled();
      expect(checkBtn).toHaveAttribute(
        "title",
        "No registry image to compare — this service is built from source",
      );

      // The bug #857 fixed: previously BOTH menu items were disabled for a
      // build-only stack, leaving no lifecycle action reachable at all. Now
      // on the stack kebab (hoisted out of the service row — see this
      // describe block's own serviceKebab/stackKebab helpers).
      await user.click(stackKebab());
      expect(screen.queryByText("Pull & restart stack")).not.toBeInTheDocument();
      const rebuildBtn = await screen.findByText("Rebuild & restart stack");
      expect(rebuildBtn.closest("button")).not.toBeDisabled();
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
      useDashboardStore.setState({ projects: [PROJECT], sessions: [], refreshSessions });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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

    it("service Restart/Start fire immediately (no arming) and Stop requires arming", async () => {
      dockByProject[1] = [
        dockerControl({ docker: { ...dockerControl().docker, state: "exited" } }),
      ];
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      await user.click(serviceKebab());

      await user.click(await screen.findByText("Restart service"));
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/projects/1/docker/service/restart",
          expect.objectContaining({ method: "POST" }),
        );
      });

      await user.click(serviceKebab());
      // state:"exited" (≠ running) — "Start service" must be offered.
      await user.click(await screen.findByText("Start service"));
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/projects/1/docker/service/start",
          expect.objectContaining({ method: "POST" }),
        );
      });

      await user.click(serviceKebab());
      await user.click(await screen.findByText("Stop service"));
      expect(fetchMock).not.toHaveBeenCalledWith(
        "/api/projects/1/docker/service/stop",
        expect.anything(),
      );
      await user.click(await screen.findByText("Click again — stops this service"));
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/projects/1/docker/service/stop",
          expect.objectContaining({ method: "POST" }),
        );
      });
    });

    it("does not offer 'Start service' when the container is already running", async () => {
      dockByProject[1] = [dockerControl()]; // default state: "running"
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      const user = userEvent.setup();
      await screen.findByText("web");
      await user.click(serviceKebab());

      await screen.findByText("Restart service");
      expect(screen.queryByText("Start service")).not.toBeInTheDocument();
    });

    it.each(["paused", "restarting", "dead"])(
      "does not offer 'Start service' for state:%s — docker compose start errors on it",
      async (state) => {
        dockByProject[1] = [dockerControl({ docker: { ...dockerControl().docker, state } })];
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

        const user = userEvent.setup();
        await screen.findByText("web");
        await user.click(serviceKebab());

        await screen.findByText("Restart service");
        expect(screen.queryByText("Start service")).not.toBeInTheDocument();
      },
    );

    it("a failed service action shows a transient error status instead of silently no-op'ing", async () => {
      dockByProject[1] = [dockerControl()];
      serviceActionResult.success = false;
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      await user.click(serviceKebab());
      await user.click(await screen.findByText("Restart service"));

      const status = await screen.findByText("Restart failed");
      expect(status).toHaveClass("dock-monitor-check-status", "error");
    });

    it("stack Restart/Apply fire immediately and Stop stack requires arming", async () => {
      dockByProject[1] = [dockerControl()];
      stackActionByProject[1] = {
        sessionId: 44,
        control: { id: "docker-restart:sanctuary", title: "Restart sanctuary", source: "docker" },
      };
      const refreshSessions = vi.fn().mockResolvedValue(undefined);
      useDashboardStore.setState({ projects: [PROJECT], sessions: [], refreshSessions });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
      useDashboardStore.setState({ projects: [PROJECT], sessions: [], refreshSessions });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      await user.click(stackKebab());
      await user.click(await screen.findByText("Restart stack"));

      expect(await screen.findByText("Already running another stack action")).toBeInTheDocument();
      // No mismatched ephemeral row, and no wasted refresh — the early
      // return skips both.
      expect(screen.queryByText("Restart sanctuary")).not.toBeInTheDocument();
      expect(refreshSessions).not.toHaveBeenCalled();
    });

    it("a manual dock.json control (no `docker` field) never renders a kebab or a stack header", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("Dev server");
      expect(document.querySelector(".dock-monitor .kebab-trigger-btn")).not.toBeInTheDocument();
      expect(document.querySelector(".dock-stack-header")).not.toBeInTheDocument();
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
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
        projects: [PROJECT],
        sessions: [],
        refreshSessions: vi.fn().mockResolvedValue(undefined),
      });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
      useDashboardStore.setState({ projects: [PROJECT], sessions: [], refreshSessions });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
      useDashboardStore.setState({ projects: [PROJECT], sessions: [], refreshSessions });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("web");
      await user.click(stackKebab());

      expect(await screen.findByText("Pull & restart stack")).toBeInTheDocument();
      expect(screen.getByText("Rebuild & restart stack")).toBeInTheDocument();
    });

    describe("issue #1240 — an orphaned dock session (control dropped out of discovery)", () => {
      it("a docker-logs:<containerName> session with no matching control renders as a marked-orphaned, standalone row", async () => {
        dockByProject[1] = []; // no discovered services at all — the whole stack is gone
        const orphanSession = makeSession({
          id: 99,
          kind: "dock",
          name: "docker-logs:ghost-web-1",
          command:
            "docker compose -p 'ghost' --project-directory '/x/ghost' logs -f --tail=200 'web'",
          status: "active",
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
        });
        useDashboardStore.setState({
          projects: [PROJECT],
          sessions: [orphanSession],
          sessionsLoaded: true,
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

        const nameEl = await screen.findByText("ghost-web-1");
        const row = nameEl.closest(".dock-monitor") as HTMLElement;
        expect(row).toHaveClass("dock-monitor--orphaned");
        expect(row.querySelector(".dock-monitor-open")).toHaveAttribute(
          "aria-label",
          expect.stringContaining("orphaned, no matching service"),
        );
        // No discovered service behind it — not inside a stack group.
        expect(row.closest(".dock-stack-group")).toBeNull();
      });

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
            // Issue #1727 — the session's host: the raw column (null = inherits
            // its project's) and the resolved one the host badge shows.
            hostId: null,
            resolvedHostId: "local",
            // Issue #1852 — the placement decision's own words; null when
            // nothing was decided here (a test session's default).
            placementReason: null,
          });
          useDashboardStore.setState({
            projects: [PROJECT],
            sessions: [runningSession],
            sessionsLoaded: true,
          });
          render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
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
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
        });
        const deleteSession = vi.fn().mockResolvedValue(undefined);
        useDashboardStore.setState({
          projects: [PROJECT],
          sessions: [orphanSession],
          sessionsLoaded: true,
          deleteSession,
          settings: {
            ...DEFAULT_SETTINGS,
            sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: false },
          },
        });
        const user = userEvent.setup();
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
        });
        useDashboardStore.setState({
          projects: [PROJECT],
          sessions: [orphanSession],
          sessionsLoaded: true,
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
        });
        useDashboardStore.setState({
          projects: [PROJECT],
          sessions: [orphanSession],
          sessionsLoaded: true,
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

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
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
        });
        useDashboardStore.setState({
          projects: [PROJECT],
          sessions: [orphanSession],
          sessionsLoaded: true,
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

        await screen.findByText("web");
        const orphanName = await screen.findByText("my-custom-name");
        expect(orphanName.closest(".dock-stack-group")).toBeNull();
      });

      it("does NOT mark a reconstructed live stack-action row (docker-stack:<composeProject>) as orphaned", async () => {
        // Regression guard for the `!control.docker` gating mistake this
        // issue's own implementation notes warn about: `reconstructedEphemeralControls`
        // (Dock.tsx) also builds a `source: "docker"` control with no
        // `.docker` field, for a completely different reason (a live stack
        // action surviving a workspace switch, not an orphaned log
        // session) — its id is always `docker-stack:<composeProject>`, a
        // different, non-overlapping prefix from `docker-logs:`.
        dockByProject[1] = [];
        const rebuildCommand =
          "docker compose -p 'sanctuary' build --pull && docker compose -p 'sanctuary' up -d";
        const rebuildSession = makeSession({
          id: 88,
          kind: "dock",
          name: "docker-stack:sanctuary",
          command: rebuildCommand,
          status: "active",
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
        });
        useDashboardStore.setState({
          projects: [PROJECT],
          sessions: [rebuildSession],
          sessionsLoaded: true,
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

        const reconstructedRow = await screen.findByText("Stack action running — sanctuary");
        expect(reconstructedRow.closest(".dock-monitor")).not.toHaveClass("dock-monitor--orphaned");
      });

      it("code-review — does NOT mark a plain .crs/dock.json control as orphaned even when its id is crafted to match a docker-logs: session name (the documented override escape hatch)", async () => {
        // docs/dock.md documents a dock.json control's own `id` colliding
        // with a discovered control's id as a supported override escape
        // hatch, and dockerSessionIdentity's own "never collides" test
        // (dockHelpers.test.ts) crafts exactly this shape: a plain config
        // control (source undefined, no `.docker`) whose `id` happens to
        // equal a real `docker-logs:<containerName>` string. This control
        // is ordinary and working — DockMonitor must not flag it as
        // orphaned just because its `id` happens to start with
        // "docker-logs:"; only a control whose `source` is also "docker"
        // (the shape Dock.tsx's own synthetic orphan controls always carry)
        // should ever get the orphaned marker.
        dockByProject[1] = [
          { id: "docker-logs:sanctuary-web", title: "My override", command: "npm run dev" },
        ];
        useDashboardStore.setState({
          projects: [PROJECT],
          sessions: [],
          sessionsLoaded: true,
        });
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

        const row = await screen.findByText("My override");
        expect(row.closest(".dock-monitor")).not.toHaveClass("dock-monitor--orphaned");
      });

      it("code-review — a SELECTED orphaned row still carries the selected class alongside orphaned, for CSS's compound override to key off", async () => {
        dockByProject[1] = [];
        const orphanSession = makeSession({
          id: 66,
          kind: "dock",
          name: "docker-logs:ghost-web-1",
          command: "docker compose -p 'ghost' logs -f --tail=200 'web'",
          status: "active",
          // Issue #1727 — the session's host: the raw column (null = inherits
          // its project's) and the resolved one the host badge shows.
          hostId: null,
          resolvedHostId: "local",
          // Issue #1852 — the placement decision's own words; null when
          // nothing was decided here (a test session's default).
          placementReason: null,
        });
        useDashboardStore.setState({
          projects: [PROJECT],
          sessions: [orphanSession],
          sessionsLoaded: true,
        });
        const user = userEvent.setup();
        render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

        const row = await screen.findByText("ghost-web-1");
        await user.click(row);

        const monitorRow = row.closest(".dock-monitor") as HTMLElement;
        await waitFor(() => expect(monitorRow).toHaveClass("dock-monitor--selected"));
        expect(monitorRow).toHaveClass("dock-monitor--orphaned");
      });
    });
  });
});

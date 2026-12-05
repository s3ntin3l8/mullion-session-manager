// @vitest-environment jsdom
// The DockMonitor row's Docker Compose surface (issue #73): its service
// kebab, check-update, the held (recreating) and orphaned row. The stack
// menu, the hook's docker lifecycle and the log pane moved to
// DockStackHeader.dock, useDockProject.docker and DockLogPane.dock test
// files (#3734). Split out of DockMonitor.test.tsx (#3699),
// whose header comment explains why these suites mount the full `<Dock>`
// through the fake backend in ../test/dockMonitorHarness.tsx.
import { describe, it, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockTerminalPaneFactory } from "../test/dockTerminalPaneMock.js";
import {
  dockByProject,
  checkUpdateByProject,
  serviceActionResult,
  fetchMock,
  renderDock,
  serviceKebab,
  stackKebab,
  installDockHarness,
} from "../test/dockMonitorHarness.js";
import { dockerControl } from "../test/dockFixtures.js";
import { useDashboardStore } from "../store/index.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import { makeSession } from "../test/fixtures.js";

// xterm.js can't run in jsdom; see mockTerminalPaneFactory's own comment. The
// harness is imported before ../Dock.js, so the factory can reference it.
vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory());

describe("Dock", () => {
  installDockHarness();
  describe("Docker Compose services (issue #73)", () => {
    it("renders a discovered control under its compose-project stack header, with a status dot, image pill, and kebab", async () => {
      dockByProject[1] = [
        { id: "dev", title: "Dev server", command: "npm run dev" },
        dockerControl(),
      ];
      renderDock();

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
      useDashboardStore.setState({ sessions: [], createSession });
      const { user } = renderDock();

      await screen.findByText("web");
      await user.click(serviceKebab());

      expect(await screen.findByText("Check for update")).toBeInTheDocument();
      expect(createSession).not.toHaveBeenCalled();
    });

    it("the service kebab no longer offers any stack-wide action — only service-scoped ones", async () => {
      dockByProject[1] = [dockerControl()];
      const { user } = renderDock();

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

    describe("PR2b — holding a docker control across a brief discovery gap", () => {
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
          sessions: [runningSession],
          sessionsLoaded: true,
          deleteSession,
          settings: {
            ...DEFAULT_SETTINGS,
            sessions: { ...DEFAULT_SETTINGS.sessions, confirmBeforeKill: false },
          },
        });
        const { user } = renderDock();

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
    });

    // Previously uncovered (issue #73 follow-up plan) — every other test in
    // this describe block exercises the kebab menu, never the header click
    // that actually starts the log stream for a `source: "docker"` control.
    it("clicking the header starts the log-stream session for a discovered Docker control", async () => {
      dockByProject[1] = [dockerControl()];
      const createSession = vi.fn().mockResolvedValue({});
      useDashboardStore.setState({ sessions: [], createSession });
      const { user } = renderDock();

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

    it("'Check for update' calls the check-update endpoint and tints the image pill on an update", async () => {
      dockByProject[1] = [dockerControl()];
      checkUpdateByProject[1] = {
        updateAvailable: true,
        currentImageId: "sha256:current",
        latestImageId: "sha256:new",
        imageRef: "ghcr.io/s3ntin3l8/sanctuary:edge",
        checkedAt: "2026-01-01T00:00:00.000Z",
      };
      const { user } = renderDock();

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
      const { user } = renderDock();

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
      const { user } = renderDock();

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
      renderDock();

      await screen.findByText("web");
      expect(screen.queryByText("sha256")).not.toBeInTheDocument();
      expect(
        document.querySelector(".dock-monitor-image .dock-monitor-url-text")?.textContent,
      ).toMatch(/^sha256:[0-9a-f]{12}$/);
    });

    it("a build-only service disables Check for update but offers an enabled Rebuild & restart, not a disabled Pull & restart", async () => {
      dockByProject[1] = [
        dockerControl({ docker: { ...dockerControl().docker, buildable: true, pullable: false } }),
      ];
      const { user } = renderDock();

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

    it("service Restart/Start fire immediately (no arming) and Stop requires arming", async () => {
      dockByProject[1] = [
        dockerControl({ docker: { ...dockerControl().docker, state: "exited" } }),
      ];
      const { user } = renderDock();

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
      renderDock();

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
        renderDock();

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
      const { user } = renderDock();

      await screen.findByText("web");
      await user.click(serviceKebab());
      await user.click(await screen.findByText("Restart service"));

      const status = await screen.findByText("Restart failed");
      expect(status).toHaveClass("dock-monitor-check-status", "error");
    });

    it("a manual dock.json control (no `docker` field) never renders a kebab or a stack header", async () => {
      dockByProject[1] = [{ id: "dev", title: "Dev server", command: "npm run dev" }];
      renderDock();

      await screen.findByText("Dev server");
      expect(document.querySelector(".dock-monitor .kebab-trigger-btn")).not.toBeInTheDocument();
      expect(document.querySelector(".dock-stack-header")).not.toBeInTheDocument();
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
        });
        useDashboardStore.setState({
          sessions: [orphanSession],
          sessionsLoaded: true,
        });
        renderDock();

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
        });
        useDashboardStore.setState({
          sessions: [rebuildSession],
          sessionsLoaded: true,
        });
        renderDock();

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
          sessionsLoaded: true,
        });
        renderDock();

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
        });
        useDashboardStore.setState({
          sessions: [orphanSession],
          sessionsLoaded: true,
        });
        const { user } = renderDock();

        const row = await screen.findByText("ghost-web-1");
        await user.click(row);

        const monitorRow = row.closest(".dock-monitor") as HTMLElement;
        await waitFor(() => expect(monitorRow).toHaveClass("dock-monitor--selected"));
        expect(monitorRow).toHaveClass("dock-monitor--orphaned");
      });
    });
  });
});

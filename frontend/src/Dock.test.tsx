// @vitest-environment jsdom
// Dock's own project-list orchestration — split (PR 28, Wave 5 of
// .claude/plans/can-we-do-a-warm-cocke.md) alongside dock/*.tsx, then
// updated by the unified-rail dock rework
// (.claude/plans/we-have-an-unintended-jaunty-globe.md): a "column" is now a
// `.dock-group` section within the dock's single shared rail, not a
// `.dock-split` of its own. This file keeps every test that exercises
// Dock's OWN state rather than a single monitor's presentation: the derived
// + manually-pinned project set, and the dock's own collapse toggle.
// Per-region tests live in dock/DockGithubRow.test.tsx and
// dock/DockMonitor.test.tsx — see each file's own header comment.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dock } from "./Dock.js";
import { useDashboardStore } from "./store/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { makeProject, makeWorkspace } from "./test/fixtures.js";
import { mockFetch } from "./test/mockFetch.js";
import { resetStore } from "./test/resetStore.js";

// xterm.js's Terminal.open() reaches for browser APIs jsdom doesn't
// implement (e.g. matchMedia on the owner window) — TerminalPane itself is
// covered elsewhere; here we only need to know DockColumn decided to mount
// it (i.e. a monitor is "running"), not exercise the real terminal.
vi.mock("./TerminalPane.js", () => ({
  TerminalPane: ({ params }: { params: { sessionId: number } }) => (
    <div data-testid="terminal-pane" data-session-id={params.sessionId} />
  ),
}));

// Mirrors Settings.hosts.test.tsx's fake-in-memory-backend pattern — a
// mocked global fetch driving the real request()/store wiring (issue #27).

const PROJECT = makeProject({ id: 1, name: "mullion", cwd: "/home/x/mullion" });

const PROJECT_2 = makeProject({ id: 2, name: "widgets", cwd: "/home/x/widgets" });

const PROJECT_3 = makeProject({ id: 3, name: "gamma", cwd: "/home/x/gamma" });

// Per-project fixtures the fetch mock below serves, keyed by project id —
// defaults to an empty dock + a 204 (no GitHub integration) for any id not
// explicitly listed, so multi-column tests don't need to stub every id.
let dockByProject: Record<number, unknown> = {};

describe("Dock", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    dockByProject = {};
    ({ fetchMock } = mockFetch({
      "GET /api/projects/:id/github/prs": () => jsonResponse(204),
      "GET /api/projects/:id/dock": ({ params }) =>
        jsonResponse(200, dockByProject[Number(params.id)] ?? []),
      "GET /api/projects/:id/github": () => jsonResponse(204),
    }));
    vi.stubGlobal("fetch", fetchMock);
    // Dock master-detail rework — DockColumn's own `.dock-split--stacked`
    // ResizeObserver doesn't exist in jsdom; same stub DockMonitor.test.tsx
    // and PaneTab.test.tsx use for their own observers. `observe`/
    // `disconnect` only need to not throw.
    vi.stubGlobal(
      "ResizeObserver",
      vi.fn(function () {
        return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
      }),
    );
    resetStore({ projects: [PROJECT], sessions: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  describe("project sections", () => {
    it("renders one section per workspace project in the single shared rail", async () => {
      useDashboardStore.setState({ projects: [PROJECT, PROJECT_2], sessions: [] });
      render(<Dock workspaceProjectIds={[1, 2]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(await screen.findByText("mullion")).toBeInTheDocument();
      expect(await screen.findByText("widgets")).toBeInTheDocument();
      expect(document.querySelectorAll(".dock-group")).toHaveLength(2);
      // Exactly one shared split — the whole point of the unified-rail
      // rework — not one per project.
      expect(document.querySelectorAll(".dock-split")).toHaveLength(1);
    });

    it("shows the empty-workspace placeholder when no projects are tiled", () => {
      render(<Dock workspaceProjectIds={[]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(screen.getByText("No projects tiled in this workspace yet")).toBeInTheDocument();
      expect(document.querySelectorAll(".dock-group")).toHaveLength(0);
      expect(document.querySelector(".dock-split")).not.toBeInTheDocument();
    });

    // null is "not knowable yet", the same value App passes the sidebar on
    // a cold start. It must not reuse the known-empty copy.
    it("does not call an unknown scope empty, and lists every project", async () => {
      useDashboardStore.setState({ projects: [PROJECT, PROJECT_2], sessions: [] });
      render(<Dock workspaceProjectIds={null} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(screen.queryByText("No projects tiled in this workspace yet")).not.toBeInTheDocument();
      expect(await screen.findByText("mullion")).toBeInTheDocument();
      expect(screen.getByText("widgets")).toBeInTheDocument();
    });

    it("still shows a section (with its empty-monitors placeholder) for a project with no dock.json", async () => {
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(await screen.findByText("mullion")).toBeInTheDocument();
      expect(screen.getByText("No monitors configured")).toBeInTheDocument();
    });

    it("adds a manual project section via the add-project select and persists it", async () => {
      useDashboardStore.setState({ projects: [PROJECT, PROJECT_2], sessions: [] });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(await screen.findByText("mullion")).toBeInTheDocument();
      expect(
        screen.queryByText("widgets", { selector: ".dock-group-name" }),
      ).not.toBeInTheDocument();

      const wrapper = document.querySelector(".dock-add-select") as HTMLElement;
      await user.click(wrapper.querySelector(".custom-select-trigger")!);
      await user.click(screen.getByText("widgets"));

      expect(
        await screen.findByText("widgets", { selector: ".dock-group-name" }),
      ).toBeInTheDocument();
      expect(localStorage.getItem("crs.dockManualProjects")).toBe("[2]");
    });

    it("dedupes a manually-added project that also enters the workspace, dropping its remove button", async () => {
      localStorage.setItem("crs.dockManualProjects", "[2]");
      useDashboardStore.setState({ projects: [PROJECT, PROJECT_2], sessions: [] });
      render(<Dock workspaceProjectIds={[1, 2]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("widgets", { selector: ".dock-group-name" });
      expect(document.querySelectorAll(".dock-group")).toHaveLength(2);
      expect(document.querySelector(".dock-column-remove")).not.toBeInTheDocument();
    });

    it("removes a manual-only section when its remove button is clicked", async () => {
      localStorage.setItem("crs.dockManualProjects", "[2]");
      useDashboardStore.setState({ projects: [PROJECT, PROJECT_2], sessions: [] });
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("widgets", { selector: ".dock-group-name" });
      const removeBtn = document.querySelector(".dock-column-remove") as HTMLButtonElement;
      await user.click(removeBtn);

      await waitFor(() =>
        expect(
          screen.queryByText("widgets", { selector: ".dock-group-name" }),
        ).not.toBeInTheDocument(),
      );
      expect(localStorage.getItem("crs.dockManualProjects")).toBe("[]");
    });

    // Bug fix (independent review, tablet tier plan PR 4) — tablet.css's own
    // `.dock { display: none }` under `(pointer: coarse)` only hid this
    // element visually; DockProjectGroup (and therefore DockMonitor's own
    // TerminalPane, which registers with terminalInputRegistry on mount
    // regardless of CSS visibility) still mounted underneath it. Proves the
    // real fix: DockProjectGroup never mounts at all under a coarse
    // pointer, so it never gets the chance to register.
    it("does not mount any DockProjectGroup under a coarse pointer, even though the outer element still renders", async () => {
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          matches: query === "(pointer: coarse)",
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      );
      useDashboardStore.setState({ projects: [PROJECT, PROJECT_2], sessions: [] });
      render(<Dock workspaceProjectIds={[1, 2]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(document.querySelector(".dock")).toBeInTheDocument();
      expect(document.querySelectorAll(".dock-group")).toHaveLength(0);
      expect(screen.queryByText("mullion")).not.toBeInTheDocument();
    });

    // Issue #1881 — the Dock is hidden by mobile.css's phone-tier rule as
    // well, and a phone-tier window with a FINE pointer (a narrow window,
    // or `settings.layoutMode: "phone"`) is hidden by that rule alone. The
    // gate that keeps an invisible Dock from mounting its monitors has to
    // cover it too, or the phone tier mounts exactly the DockProjectGroups
    // the coarse-pointer gate exists to suppress.
    it("does not mount any DockProjectGroup on the phone layout, even though the outer element still renders", async () => {
      useDashboardStore.setState({
        settings: { ...useDashboardStore.getState().settings, layoutMode: "phone" },
      });
      useDashboardStore.setState({ projects: [PROJECT, PROJECT_2], sessions: [] });
      render(<Dock workspaceProjectIds={[1, 2]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(document.querySelector(".dock")).toBeInTheDocument();
      expect(document.querySelectorAll(".dock-group")).toHaveLength(0);
      expect(screen.queryByText("mullion")).not.toBeInTheDocument();
    });
  });

  // #4014 — a workspace pin is a Dock section, in the same order the sidebar
  // already uses. The helper's own unit tests do not render <Dock>.
  describe("workspace pins", () => {
    const sectionNames = () =>
      [...document.querySelectorAll(".dock-group-name")].map((el) => el.textContent);

    function activate(id: number, pins: { id: number; pinnedProjectIds: number[] }[]) {
      useDashboardStore.setState({
        activeWorkspaceId: id,
        workspaces: pins.map((pin) =>
          makeWorkspace({ id: pin.id, pinnedProjectIds: pin.pinnedProjectIds }),
        ),
      });
    }

    it("shows a pinned section when nothing is tiled, not the empty copy", async () => {
      useDashboardStore.setState({ projects: [PROJECT, PROJECT_2], sessions: [] });
      activate(7, [{ id: 7, pinnedProjectIds: [2] }]);
      render(<Dock workspaceProjectIds={[]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(
        await screen.findByText("widgets", { selector: ".dock-group-name" }),
      ).toBeInTheDocument();
      expect(screen.queryByText("No projects tiled in this workspace yet")).not.toBeInTheDocument();
      expect(document.querySelector(".dock-column-remove")).not.toBeInTheDocument();
    });

    it("does not show a project pinned only to another workspace", () => {
      useDashboardStore.setState({ projects: [PROJECT, PROJECT_2], sessions: [] });
      activate(7, [
        { id: 7, pinnedProjectIds: [] },
        { id: 8, pinnedProjectIds: [2] },
      ]);
      render(<Dock workspaceProjectIds={[]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(screen.getByText("No projects tiled in this workspace yet")).toBeInTheDocument();
      expect(
        screen.queryByText("widgets", { selector: ".dock-group-name" }),
      ).not.toBeInTheDocument();
    });

    it("adds the section when the project is pinned while mounted, and drops it on unpin", async () => {
      useDashboardStore.setState({ projects: [PROJECT, PROJECT_2], sessions: [] });
      activate(7, [{ id: 7, pinnedProjectIds: [] }]);
      render(<Dock workspaceProjectIds={[]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(screen.getByText("No projects tiled in this workspace yet")).toBeInTheDocument();

      activate(7, [{ id: 7, pinnedProjectIds: [2] }]);
      expect(
        await screen.findByText("widgets", { selector: ".dock-group-name" }),
      ).toBeInTheDocument();
      expect(screen.queryByText("No projects tiled in this workspace yet")).not.toBeInTheDocument();

      activate(7, [{ id: 7, pinnedProjectIds: [] }]);
      await waitFor(() =>
        expect(
          screen.queryByText("widgets", { selector: ".dock-group-name" }),
        ).not.toBeInTheDocument(),
      );
      expect(screen.getByText("No projects tiled in this workspace yet")).toBeInTheDocument();
    });

    it("orders tiled projects, then workspace pins, then Dock pins, and keeps the × off a workspace pin", async () => {
      // 2 is both workspace-pinned and Dock-pinned; only the Dock-only pin (3) removes.
      localStorage.setItem("crs.dockManualProjects", "[2, 3]");
      useDashboardStore.setState({
        projects: [PROJECT, PROJECT_2, PROJECT_3],
        sessions: [],
      });
      activate(7, [{ id: 7, pinnedProjectIds: [1, 2] }]);
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      await screen.findByText("gamma", { selector: ".dock-group-name" });
      expect(sectionNames()).toEqual(["mullion", "widgets", "gamma"]);
      const remove = document.querySelector(".dock-column-remove");
      expect(document.querySelectorAll(".dock-column-remove")).toHaveLength(1);
      expect(remove?.closest(".dock-group")).toHaveTextContent("gamma");
    });
  });

  describe("collapse", () => {
    it("hides the resize handle and the split while collapsed, and persists the flag", async () => {
      const user = userEvent.setup();
      render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);

      expect(document.querySelector(".dock-resize-handle")).toBeInTheDocument();

      await user.click(screen.getByTitle("Collapse dock"));

      expect(document.querySelector(".dock-resize-handle")).not.toBeInTheDocument();
      expect(document.querySelector(".dock-split")).not.toBeInTheDocument();
      expect(localStorage.getItem("crs.dockCollapsed")).toBe("1");
    });
  });
});

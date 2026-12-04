// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, screen, waitFor, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Sidebar } from "./Sidebar.js";
import { ApiError } from "./api/index.js";
import type * as ApiModule from "./api/index.js";
import { makeSession, makeProject, makeHost } from "./test/fixtures.js";
import {
  PROJECT,
  NOOP_PROPS,
  renderSidebar,
  stubVirtualizerLayout,
  installSidebarStore,
} from "./test/sidebarHarness.js";
import { store, refreshProjects, createProject } from "./test/sidebarStoreMock.js";
import { STORAGE_KEYS } from "./lib/persistedState.js";
import { writeDockManualProjectIds } from "./dock/dockHelpers.js";

// The sidebar's project list: the workspace scope it follows (#1877), its
// load state, the never-scaffolded badge and scaffold offers (Phase 4), and
// DiscoverProjects. Split out of Sidebar.test.tsx to stay under the file-size
// ceiling (#3699). The store mock, render helpers and per-test hooks are
// shared with the other Sidebar suites: test/sidebarStoreMock.ts and
// test/sidebarHarness.tsx (#3799).
vi.mock("./store/index.js", async () =>
  (await import("./test/sidebarStoreMock.js")).dashboardStoreModule(),
);

// SourceControlSection has its own store surface (activePanelId,
// fetchProjectGit, a module-level setState call) unrelated to anything this
// file tests — stubbed away rather than grown into the shared store mock, same
// "stub the unrelated child" pattern Dock.test.tsx uses for TerminalPane and
// UnifiedBoard.test.tsx uses for TaskDetail.
vi.mock("./SourceControlSection.js", () => ({
  SourceControlSection: () => <div data-testid="source-control" />,
}));

vi.mock("./api/index.js", async (importOriginal) =>
  (await import("./test/sidebarStoreMock.js")).sidebarApiModule(
    await importOriginal<typeof ApiModule>(),
  ),
);

installSidebarStore();

// Phase 4 (issue #1205's plan, Gap F) — "Scaffold Mullion" used to be
// reachable only from the Command Palette. These three describe blocks
// cover the badge/kebab-entry/post-create-offer discoverability surfaces
// added on top of that.
describe("Sidebar Phase 4 — never-scaffolded badge", () => {
  it("shows the indicator when the project has never been scaffolded (conventionsHash null)", () => {
    store.projects = [makeProject({ id: PROJECT.id, conventionsHash: null })];
    renderSidebar();

    expect(screen.getByTitle("Never scaffolded with Mullion")).toBeInTheDocument();
  });

  it("hides the indicator once the project has been scaffolded", () => {
    store.projects = [makeProject({ id: PROJECT.id, conventionsHash: "abc123" })];
    renderSidebar();

    expect(screen.queryByTitle("Never scaffolded with Mullion")).not.toBeInTheDocument();
  });
});

describe("Sidebar Phase 4 — 'Scaffold Mullion' kebab-menu entry", () => {
  it("calls onOpenProjectSetup with this project's id", async () => {
    const onOpenProjectSetup = vi.fn();
    const user = userEvent.setup();
    renderSidebar({ onOpenProjectSetup });

    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByText("Scaffold Mullion"));

    expect(onOpenProjectSetup).toHaveBeenCalledWith(PROJECT.id);
  });
});

describe("Sidebar Phase 4 — post-create scaffold offer (#944: dismissible, never a modal gate)", () => {
  it("offers to scaffold the newly created project, and accepting it opens setup and dismisses the offer", async () => {
    const created = makeProject({ id: 999, name: "widgets" });
    createProject.mockResolvedValueOnce(created);
    const onOpenProjectSetup = vi.fn();
    const user = userEvent.setup();
    renderSidebar({ onOpenProjectSetup });

    await user.click(screen.getByTitle("Add project"));
    await user.type(screen.getByPlaceholderText("~/code/my-project"), "/repos/widgets");
    await user.click(screen.getByText("Add project", { selector: "button" }));

    expect(
      await screen.findByText(/Set up Mullion.s conventions in .widgets./),
    ).toBeInTheDocument();

    await user.click(screen.getByText("Scaffold Mullion"));

    expect(onOpenProjectSetup).toHaveBeenCalledWith(999);
    expect(screen.queryByText(/Set up Mullion.s conventions in/)).not.toBeInTheDocument();
  });

  it("dismissing the offer hides it without opening setup", async () => {
    const created = makeProject({ id: 999, name: "widgets" });
    createProject.mockResolvedValueOnce(created);
    const onOpenProjectSetup = vi.fn();
    const user = userEvent.setup();
    renderSidebar({ onOpenProjectSetup });

    await user.click(screen.getByTitle("Add project"));
    await user.type(screen.getByPlaceholderText("~/code/my-project"), "/repos/widgets");
    await user.click(screen.getByText("Add project", { selector: "button" }));
    await screen.findByText(/Set up Mullion.s conventions in/);

    await user.click(screen.getByTitle("Dismiss"));

    expect(screen.queryByText(/Set up Mullion.s conventions in/)).not.toBeInTheDocument();
    expect(onOpenProjectSetup).not.toHaveBeenCalled();
  });

  it("never offers to scaffold when the modal is simply cancelled without creating anything", async () => {
    // This file's shared `createProject` mock isn't cleared between tests
    // (see the other Phase 4 tests above, which do call it) — clear here so
    // this test's "not called" assertion checks only this test's own gesture.
    createProject.mockClear();
    const user = userEvent.setup();
    renderSidebar();

    await user.click(screen.getByTitle("Add project"));
    await user.type(screen.getByPlaceholderText("~/code/my-project"), "/repos/widgets");
    await user.click(screen.getByText("Cancel"));

    expect(createProject).not.toHaveBeenCalled();
    expect(screen.queryByText(/Set up Mullion.s conventions in/)).not.toBeInTheDocument();
  });

  // code-review round 1 — reopening "Add project" while a previous offer is
  // still showing used to leave that stale offer's banner visible
  // alongside/underneath the new modal, so its "Scaffold Mullion" button
  // could fire for the WRONG project once the new create resolved.
  it("clears a still-showing offer from a previous create when 'Add project' is opened again", async () => {
    createProject.mockResolvedValueOnce(makeProject({ id: 999, name: "widgets" }));
    const user = userEvent.setup();
    renderSidebar();

    await user.click(screen.getByTitle("Add project"));
    await user.type(screen.getByPlaceholderText("~/code/my-project"), "/repos/widgets");
    await user.click(screen.getByText("Add project", { selector: "button" }));
    await screen.findByText(/Set up Mullion.s conventions in .widgets./);

    await user.click(screen.getByTitle("Add project"));

    expect(screen.queryByText(/Set up Mullion.s conventions in/)).not.toBeInTheDocument();
  });
});

describe("DiscoverProjects — a failed Add surfaces an inline error", () => {
  it("a rejected createProject shows an error next to the candidate row instead of an unhandled rejection", async () => {
    const { api } = await import("./api/index.js");
    vi.mocked(api.discoverProjects).mockResolvedValueOnce([
      { name: "widgets", cwd: "/repos/widgets", isGitRepo: true, isRegistered: false },
    ]);
    createProject.mockRejectedValueOnce(
      new ApiError("Directory /repos/widgets does not exist.", 400, "PROJECT_DIR_MISSING"),
    );
    const user = userEvent.setup();
    renderSidebar();

    await user.click(await screen.findByText("Discover projects"));
    await user.click(await screen.findByText("Add"));

    expect(await screen.findByText(/does not exist/i)).toBeInTheDocument();
    // Not marked as added on failure.
    expect(screen.getByText("Add")).toBeInTheDocument();
  });
});

describe("DiscoverProjects — a candidate that is a checkout of an existing project (issue #2231)", () => {
  const matched = {
    name: "widgets",
    cwd: "/repos/widgets",
    isGitRepo: true,
    isRegistered: false,
    matchedProject: { id: 7, name: "Widgets App", hostId: "mac", reason: "origin" as const },
  };

  it("offers 'Add as checkout of <project>' and attaches the path instead of creating a project", async () => {
    const { api } = await import("./api/index.js");
    vi.mocked(api.discoverProjects).mockResolvedValueOnce([matched]);
    vi.mocked(api.attachHostCheckout).mockResolvedValueOnce(makeProject({ id: 7 }));
    createProject.mockClear();
    const user = userEvent.setup();
    renderSidebar();

    await user.click(await screen.findByText("Discover projects"));
    await user.click(await screen.findByText("Add as checkout of Widgets App"));

    expect(api.attachHostCheckout).toHaveBeenCalledWith(7, "local", "/repos/widgets");
    expect(createProject).not.toHaveBeenCalled();
    // The candidate leaves the list once attached.
    await waitFor(() =>
      expect(screen.queryByText("Add as checkout of Widgets App")).not.toBeInTheDocument(),
    );
  });

  it("hides the attach action for a second clone on the project's own host", async () => {
    const { api } = await import("./api/index.js");
    vi.mocked(api.discoverProjects).mockResolvedValueOnce([
      { ...matched, matchedProject: { ...matched.matchedProject, hostId: "local" } },
    ]);
    const user = userEvent.setup();
    renderSidebar();

    await user.click(await screen.findByText("Discover projects"));
    expect(await screen.findByText("Create a separate project anyway")).toBeInTheDocument();
    expect(screen.queryByText("Add as checkout of Widgets App")).not.toBeInTheDocument();
  });

  it("shows the server's reason when the attach is refused", async () => {
    const { api } = await import("./api/index.js");
    vi.mocked(api.discoverProjects).mockResolvedValueOnce([matched]);
    vi.mocked(api.attachHostCheckout).mockRejectedValueOnce(
      new ApiError("That is the project's own host.", 400),
    );
    const user = userEvent.setup();
    renderSidebar();

    await user.click(await screen.findByText("Discover projects"));
    await user.click(await screen.findByText("Add as checkout of Widgets App"));

    expect(await screen.findByText("That is the project's own host.")).toBeInTheDocument();
  });

  it("'Create a separate project anyway' creates with allowDuplicate", async () => {
    const { api } = await import("./api/index.js");
    vi.mocked(api.discoverProjects).mockResolvedValueOnce([matched]);
    createProject.mockClear();
    createProject.mockResolvedValueOnce(makeProject({ id: 8 }));
    const user = userEvent.setup();
    renderSidebar();

    await user.click(await screen.findByText("Discover projects"));
    await user.click(await screen.findByText("Create a separate project anyway"));

    expect(createProject).toHaveBeenCalledWith("widgets", "/repos/widgets", "local", {
      allowDuplicate: true,
    });
  });
});

describe("DiscoverProjects — the disclosure header (issue #1893)", () => {
  // The header was a plain <div onClick>: a keyboard user could not reach
  // it at all, and a screen reader announced it as unlabelled text.
  const renderWithCandidate = async () => {
    const { api } = await import("./api/index.js");
    vi.mocked(api.discoverProjects).mockResolvedValueOnce([
      { name: "widgets", cwd: "/repos/widgets", isGitRepo: true, isRegistered: false },
    ]);
    const user = userEvent.setup();
    renderSidebar();
    const header = (await screen.findByText("Discover projects")).closest(
      ".discover-header-toggle",
    );
    return { user, header: header as HTMLElement };
  };

  it("exposes the disclosure pattern on its header", async () => {
    const { header } = await renderWithCandidate();

    expect(header).toHaveAttribute("role", "button");
    expect(header).toHaveAttribute("tabindex", "0");
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(header).toHaveAttribute("aria-controls", "discover-projects-body");
  });

  it("toggles on Enter and on Space", async () => {
    const { user, header } = await renderWithCandidate();
    header.focus();

    await user.keyboard("{Enter}");
    expect(header).toHaveAttribute("aria-expanded", "true");

    await user.keyboard(" ");
    expect(header).toHaveAttribute("aria-expanded", "false");
  });

  // Only Enter and Space activate a button — any other key must leave the
  // section alone.
  it("does not toggle on any other key", async () => {
    const { user, header } = await renderWithCandidate();
    header.focus();

    await user.keyboard("a");
    await user.keyboard("{Escape}");
    await user.keyboard("{ArrowDown}");
    expect(header).toHaveAttribute("aria-expanded", "false");
  });

  // The body renders only when the header is expanded, so `aria-controls`
  // names an id that is absent while the header is collapsed — the house
  // pattern the sibling disclosure sites also follow.
  it("names a body id that exists only while it is expanded", async () => {
    const { user, header } = await renderWithCandidate();
    const controlledId = header.getAttribute("aria-controls");
    expect(controlledId).toBe("discover-projects-body");

    expect(document.getElementById(controlledId!)).toBeNull();

    header.focus();
    await user.keyboard("{Enter}");
    expect(document.getElementById(controlledId!)).not.toBeNull();
  });

  it("does not toggle when the host picker is used", async () => {
    // The guard the sibling sites use: `e.target !== e.currentTarget`.
    //
    // The host picker is a SIBLING of the toggle, not a descendant of it:
    // `role="button"` makes its descendants presentational (ARIA 1.2), so a
    // `<select>` nested inside the button would lose its combobox role
    // and stop being exposed as a control at all. Keeping it outside means
    // the picker stays a combobox AND its key events never reach the
    // toggle's handler.
    store.hosts = [
      makeHost({
        id: "remote-1",
        name: "build-box",
        isLocal: false,
        health: "online",
      }),
    ];
    const { header } = await renderWithCandidate();
    const select = header.parentElement!.querySelector<HTMLElement>(".ui-dropdown-field")!;
    expect(select).not.toBeNull();

    // The picker is outside the button, so it is still a combobox.
    expect(select).toHaveAttribute("role", "combobox");
    expect(select.closest('[role="button"]')).toBeNull();

    fireEvent.keyDown(select, { key: "Enter" });
    expect(header).toHaveAttribute("aria-expanded", "false");

    fireEvent.keyDown(select, { key: " " });
    expect(header).toHaveAttribute("aria-expanded", "false");
  });
});

// Issue #1877 — the sidebar's project tree follows the Dock: the projects
// whose sessions are open in the active workspace, in that same order, plus
// any project pinned with the Dock's "+ Add project". A session that
// already has a terminal pane is marked, and activating it is still
// onOpenSession (which focuses that pane). null scope means "not knowable
// yet" (or the phone tier): the full list, never the empty-workspace copy.
describe("sidebar workspace scope (issue #1877)", () => {
  it("lists only the projects in the workspace, in the Dock's order", () => {
    store.projects = [
      makeProject({ id: 1, name: "alpha" }),
      makeProject({ id: 2, name: "beta" }),
      makeProject({ id: 3, name: "gamma" }),
    ];
    renderSidebar({ workspaceProjectIds: [3, 1] });

    const names = [...document.querySelectorAll(".project-row-name")].map((el) => el.textContent);
    expect(names).toEqual(["gamma", "alpha"]);
    expect(screen.queryByText("beta")).toBeNull();
  });

  it("lists every project in an empty workspace, with no empty state, and expands the Other projects section", () => {
    store.projects = [makeProject({ id: 1, name: "alpha" })];
    renderSidebar({ workspaceProjectIds: [] });

    expect(screen.queryByText("Nothing tiled in this workspace")).toBeNull();
    expect(screen.queryByText("Welcome to Mullion")).toBeNull();
    const toggle = screen.getByRole("button", { name: /Other projects/ });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("alpha")).toBeInTheDocument();
  });

  // App passes null until sessionsLoaded && the restored workspace match.
  // `sessions` is still [] in that window; an empty scope array would paint
  // the empty-workspace copy for a workspace that isn't empty, it just
  // hasn't loaded. null is unscoped.
  it("does not render the empty-workspace copy when sessions have not loaded and the scope is still null", () => {
    store.projects = [makeProject({ id: 1, name: "alpha" }), makeProject({ id: 2, name: "beta" })];
    store.sessions = [];
    renderSidebar({ workspaceProjectIds: null });

    expect(screen.queryByText("Nothing tiled in this workspace")).toBeNull();
    expect(screen.getByText("alpha")).toBeInTheDocument();
    expect(screen.getByText("beta")).toBeInTheDocument();
  });

  it("still shows Welcome when there are no projects at all, even if a workspace scope is passed", () => {
    store.projects = [];
    renderSidebar({ workspaceProjectIds: [] });
    expect(screen.getByText("Welcome to Mullion")).toBeInTheDocument();
    expect(screen.queryByText("Nothing tiled in this workspace")).toBeNull();
  });

  it("lists a project that is only pinned to the Dock, with nothing tiled", () => {
    store.projects = [makeProject({ id: 1, name: "alpha" }), makeProject({ id: 2, name: "beta" })];
    localStorage.setItem(STORAGE_KEYS.dockManualProjects, "[2]");
    renderSidebar({ workspaceProjectIds: [] });

    expect(screen.getByText("beta")).toBeInTheDocument();
    expect(screen.queryByText("alpha")).toBeNull();
    expect(screen.queryByText("Nothing tiled in this workspace")).toBeNull();
  });

  it("keeps a pinned project listed after the Dock writes the pin", () => {
    store.projects = [makeProject({ id: 1, name: "alpha" }), makeProject({ id: 2, name: "beta" })];
    renderSidebar({ workspaceProjectIds: [1] });
    expect(screen.queryByText("beta")).toBeNull();

    act(() => {
      writeDockManualProjectIds([2]);
    });

    const names = [...document.querySelectorAll(".project-row-name")].map((el) => el.textContent);
    expect(names).toEqual(["alpha", "beta"]);
  });

  describe("Other projects section (#2075)", () => {
    const toggle = () => screen.getByRole("button", { name: /Other projects/ });
    const rerenderScoped = (view: ReturnType<typeof renderSidebar>, ids: number[]) =>
      view.rerender(
        <div className="sidebar-wrapper">
          <Sidebar {...NOOP_PROPS} workspaceProjectIds={ids} />
        </div>,
      );
    beforeEach(() => {
      store.projects = [
        makeProject({ id: 1, name: "alpha" }),
        makeProject({ id: 2, name: "beta" }),
        makeProject({ id: 3, name: "gamma" }),
      ];
      store.sessions = [
        makeSession({ id: 10, projectId: 1, command: "claude code" }),
        makeSession({ id: 20, projectId: 2, command: "other ws session" }),
      ];
    });

    it("lists the tiled project first and the rest in a collapsed section with a count", () => {
      renderSidebar({ workspaceProjectIds: [1] });
      expect(toggle()).toHaveAttribute("aria-expanded", "false");
      expect(toggle().textContent).toBe("Other projects 2");
    });

    it("expands on click, keeps session lists scoped, and collapses again", async () => {
      const user = userEvent.setup();
      renderSidebar({ workspaceProjectIds: [1] });
      await user.click(toggle());

      expect(toggle()).toHaveAttribute("aria-expanded", "true");
      expect(screen.queryByText("other ws session")).toBeNull();
      // Plain content, not a button wrapped around the + and the menu.
      const header = screen.getByText("beta").closest(".project-row-header");
      expect(header?.getAttribute("role")).toBeNull();
      expect(header?.hasAttribute("aria-expanded")).toBe(false);

      await user.click(toggle());
      expect(screen.queryByText("beta")).toBeNull();
    });

    it("is keyboard operable and remembers the choice per workspace", async () => {
      const user = userEvent.setup();
      const first = renderSidebar({ workspaceProjectIds: [1] });
      toggle().focus();
      await user.keyboard("{Enter}");
      expect(screen.getByText("beta")).toBeInTheDocument();
      first.unmount();

      renderSidebar({ workspaceProjectIds: [1] });
      expect(screen.getByText("beta")).toBeInTheDocument();
    });

    it("opens the launcher for an other project from its +", async () => {
      const onOpenProjectLauncher = vi.fn();
      const user = userEvent.setup();
      renderSidebar({ workspaceProjectIds: [1], onOpenProjectLauncher });
      await user.click(toggle());

      const betaRow = screen.getByText("beta").closest(".project-row") as HTMLElement;
      await user.click(within(betaRow).getByTitle("New session in project"));
      expect(onOpenProjectLauncher).toHaveBeenCalledWith(2);
    });

    it("does not latch the default off a project list that has not loaded", () => {
      const all = store.projects;
      store.projectsLoaded = false;
      store.projects = [];
      const view = renderSidebar({ workspaceProjectIds: [1] });
      store.projectsLoaded = true;
      store.projects = all;
      rerenderScoped(view, [1]);
      expect(toggle()).toHaveAttribute("aria-expanded", "false");
    });

    it("does not collapse on its own when a project gets tiled", () => {
      const view = renderSidebar({ workspaceProjectIds: [] });
      expect(screen.getByText("beta")).toBeInTheDocument();
      rerenderScoped(view, [1]);
      expect(toggle()).toHaveAttribute("aria-expanded", "true");
    });
  });

  it("marks a session whose terminal pane is already open by a heavier title and in the accessible name", () => {
    store.sessions = [
      makeSession({ id: 7, projectId: 1, command: "claude code" }),
      makeSession({ id: 8, projectId: 1, command: "npm run build" }),
    ];
    renderSidebar({ workspaceProjectIds: [1], openSessionIds: [7] });

    const openRow = screen.getByRole("button", {
      name: /^Open session claude code, .*, already open in this workspace$/,
    }).parentElement!; // #3106 — the row's hidden open button carries the name
    // #3286 — the word "open" is gone; the title's weight carries it.
    expect(openRow.querySelector(".session-name")).toHaveClass("open");
    expect(openRow).not.toHaveTextContent(/\bopen\b/);
    const closedOpen = screen.getByRole("button", { name: /^Open session npm run build, / });
    expect(closedOpen.getAttribute("aria-label")).not.toMatch(/already open/);
    expect(closedOpen.parentElement!.querySelector(".session-name")).not.toHaveClass("open");
  });

  it("activates an already-open session through onOpenSession, the path that focuses the existing pane", async () => {
    // usePanelOpener's onOpenSession focuses `session-<id>` when that panel
    // is already in the layout. The sidebar must not grow a second opener
    // that would add another pane — the click is that same callback.
    store.sessions = [
      makeSession({ id: 7, projectId: 1, name: "already tiled", nameLocked: true }),
    ];
    const onOpenSession = vi.fn();
    const user = userEvent.setup();
    renderSidebar({ workspaceProjectIds: [1], openSessionIds: [7], onOpenSession });

    await user.click(
      screen.getByRole("button", {
        name: /^Open session already tiled, .*, already open in this workspace$/,
      }),
    );

    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession.mock.calls[0][0].id).toBe(7);
  });

  it("does not mark sessions when no open-session set is passed (phone)", () => {
    store.sessions = [makeSession({ id: 7, projectId: 1, command: "claude code" })];
    renderSidebar({ openSessionIds: null });
    expect(document.querySelector(".session-name.open")).toBeNull();
    const row = screen.getByRole("button", { name: /^Open session claude code, / });
    expect(row.getAttribute("aria-label")).not.toMatch(/already open/);
  });

  it("marks an already-open session on the virtualized path too", () => {
    stubVirtualizerLayout();
    store.sessions = Array.from({ length: 25 }, (_, i) =>
      makeSession({ id: 1000 + i, command: `session-${i}` }),
    );
    renderSidebar({ workspaceProjectIds: [1], openSessionIds: [1000] });

    const openRow = screen.getByRole("button", {
      name: /^Open session session-0, .*, already open in this workspace$/,
    }).parentElement!;
    expect(openRow.querySelector(".session-name")).toHaveClass("open");
  });
});

// Audit finding 14 — the sidebar's empty project list used to render the
// same "Welcome to Mullion" first-run state whether the list was still
// loading or the fetch had FAILED, so a user with a working dashboard and
// a flaky connection was told they had never added a project.
describe("project list load state (audit finding 14)", () => {
  it("shows the first-run state once the list has loaded and is empty", () => {
    store.projects = [];
    store.projectsLoaded = true;
    store.projectsError = null;
    renderSidebar();
    expect(screen.getByText("Welcome to Mullion")).toBeInTheDocument();
    expect(screen.queryByText(/Loading projects/)).toBeNull();
    expect(screen.queryByText(/Could not load your projects/)).toBeNull();
  });

  it("does not claim the dashboard is empty while the list is still loading", () => {
    store.projects = [];
    store.projectsLoaded = false;
    store.projectsError = null;
    renderSidebar();
    expect(screen.queryByText("Welcome to Mullion")).toBeNull();
    expect(screen.getByText(/Loading projects/)).toBeInTheDocument();
  });

  it("says the list could not be loaded when the fetch failed", () => {
    store.projects = [];
    store.projectsLoaded = true;
    store.projectsError = "the server said no";
    renderSidebar();
    expect(screen.getByText(/Could not load your projects/)).toBeInTheDocument();
    expect(screen.getByText("the server said no")).toBeInTheDocument();
    expect(screen.queryByText("Welcome to Mullion")).toBeNull();
  });

  it("re-fetches the project list when the failure's Retry is clicked", async () => {
    store.projects = [];
    store.projectsLoaded = true;
    store.projectsError = "the server said no";
    renderSidebar();
    await userEvent.click(screen.getByRole("button", { name: /Retry/ }));
    expect(refreshProjects).toHaveBeenCalled();
  });

  it("disables Retry while the project list is re-fetching", async () => {
    store.projects = [];
    store.projectsLoaded = true;
    store.projectsError = "the server said no";
    let release!: () => void;
    renderSidebar();
    // Mount effects may call refreshProjects too: arm the pending call after them.
    refreshProjects.mockClear();
    refreshProjects.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    await userEvent.click(screen.getByRole("button", { name: /Retry/ }));

    const pending = screen.getByRole("button", { name: /Retrying…/ });
    expect(pending).toBeDisabled();
    expect(pending).toHaveAttribute("aria-busy", "true");

    await act(async () => release());
    expect(screen.getByRole("button", { name: /^Retry/ })).toBeEnabled();
  });

  // The list on screen is the last-known-good one, which is the right
  // thing to keep — but the user has to be told it is stale.
  it("marks a stale list when a refresh failed but projects are known", () => {
    store.projects = [PROJECT];
    store.projectsLoaded = true;
    store.projectsError = "the server said no";
    renderSidebar();
    expect(screen.getByText(/Could not refresh projects/)).toBeInTheDocument();
  });

  it("does not mark a stale list when the refresh succeeded", () => {
    store.projects = [PROJECT];
    store.projectsLoaded = true;
    store.projectsError = null;
    renderSidebar();
    expect(screen.queryByText(/Could not refresh projects/)).toBeNull();
  });
});

// @vitest-environment jsdom
// The palette's "Project ›" drill-in and command search. Split out of
// CommandPalette.test.tsx (#3699).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ComponentProps } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CommandPalette } from "./CommandPalette.js";
import { useDashboardStore } from "./store/index.js";
import { api } from "./api/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { makeSession, makeWorkspace } from "./test/fixtures.js";
import { stubPxWidth } from "./test/appHarness.js";
import { PROJECT } from "./test/commandPaletteFixtures.js";

// The "Project ›" drill-in and searchable Integrations commands.
describe("CommandPalette -> Project drill-in and command search", () => {
  const openers = () => ({
    onOpenGitHub: vi.fn(),
    onOpenAgentRules: vi.fn(),
    onOpenFileEditor: vi.fn(),
    onOpenExternalFile: vi.fn(),
    onOpenProjectBriefing: vi.fn(),
    onOpenProjectSetup: vi.fn(),
    onOpenDockConfig: vi.fn(),
    onOpenSkills: vi.fn(),
    onOpenBrowser: vi.fn(),
    onOpenBlankBrowser: vi.fn(),
    onOpenSettingsSection: vi.fn(),
    onOpenTasks: vi.fn(),
    onOpenBrowserUrl: vi.fn(),
  });

  function renderPalette(
    o: ReturnType<typeof openers>,
    props: Partial<ComponentProps<typeof CommandPalette>> = {},
  ) {
    return render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={props.onClose ?? vi.fn()}
        onOpenSession={vi.fn()}
        {...o}
        {...props}
      />,
    );
  }

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(200, []))),
    );
    useDashboardStore.setState({ projects: [PROJECT], sessions: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("collapses the setup entries into one Project row on the empty-query list", async () => {
    renderPalette(openers());

    expect(await screen.findByText("Project: mullion")).toBeTruthy();
    expect(screen.queryByText("GitHub")).toBeNull();
    expect(screen.queryByText("Git", { exact: true })).toBeNull();
    expect(screen.queryByText("Open browser: preview…", { exact: true })).toBeNull();
    expect(screen.queryByText("GitHub settings")).toBeNull();
    for (const hidden of [
      "Agent Rules",
      "Mullion Briefing",
      "Scaffold Mullion",
      "Skills",
      "Dock",
    ]) {
      expect(screen.queryByText(hidden)).toBeNull();
    }
  });

  it("drills into the sub-list, switching the placeholder, and runs an item", async () => {
    const o = openers();
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderPalette(o, { onClose });

    await user.click(await screen.findByText("Project: mullion"));

    expect(screen.getByPlaceholderText("Project: mullion › filter…")).toBeTruthy();
    for (const item of [
      "Agent Rules",
      "Mullion Briefing",
      "Scaffold Mullion",
      "Dock",
      "Skills",
      "Edit project files",
    ]) {
      expect(screen.getByText(item)).toBeTruthy();
    }
    expect(screen.queryByText("GitHub")).toBeNull();

    await user.click(screen.getByText("Scaffold Mullion"));
    expect(o.onOpenProjectSetup).toHaveBeenCalledWith(PROJECT.id);
    expect(onClose).toHaveBeenCalled();
  });

  it("filters the sub-list by the query", async () => {
    const user = userEvent.setup();
    renderPalette(openers());
    await user.click(await screen.findByText("Project: mullion"));

    await user.type(screen.getByPlaceholderText("Project: mullion › filter…"), "skil");

    expect(screen.getByText("Skills")).toBeTruthy();
    expect(screen.queryByText("Dock")).toBeNull();
  });

  // Issue #1881 — the Dock is hidden by TWO rules: tablet.css's
  // `(pointer: coarse)` block and mobile.css's phone-tier block. The
  // palette's Dock command said nothing about either, so a user ran a
  // command that configures a panel they cannot see, and got no
  // explanation.
  describe("the Dock command's availability (issue #1881)", () => {
    const coarsePointer = () =>
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          matches: query === "(pointer: coarse)",
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      );

    // A phone-tier window with a FINE pointer — a narrow window, or
    // `settings.layoutMode: "phone"` — is hidden by mobile.css's own
    // phone-tier rule. A predicate that only asked about the pointer would
    // call the Dock available here.
    const phoneTier = () =>
      useDashboardStore.setState({
        settings: { ...useDashboardStore.getState().settings, layoutMode: "phone" },
      });

    afterEach(() => {
      useDashboardStore.setState({
        settings: { ...useDashboardStore.getState().settings, layoutMode: "auto" },
      });
    });

    it("says the Dock is hidden under a coarse pointer", async () => {
      coarsePointer();
      const user = userEvent.setup();
      renderPalette(openers());
      await user.click(await screen.findByText("Project: mullion"));

      const label = screen.getByText("Not shown here");
      expect(label).toHaveClass("cmd-row-availability", "unavailable");
      expect(label).toHaveAttribute(
        "title",
        "the Dock is hidden while touch is the primary pointer",
      );
      expect(
        screen.getByText(/the Dock is hidden while touch is the primary pointer/i),
      ).toBeInTheDocument();
    });

    it("says the Dock is hidden on the phone layout", async () => {
      phoneTier();
      const user = userEvent.setup();
      renderPalette(openers(), { layoutTier: "phone" });
      await user.click(await screen.findByText("Project: mullion"));

      expect(screen.getByText("Not shown here")).toHaveAttribute(
        "title",
        "the Dock is hidden on the phone layout",
      );
      expect(screen.getByText(/the Dock is hidden on the phone layout/i)).toBeInTheDocument();
    });

    // The reason rides in the row's own availability slot, not the
    // subtitle: the subtitle is ellipsized, and a reason does not survive
    // being cut off mid-word.
    it("keeps the subtitle short even when the Dock is unavailable", async () => {
      coarsePointer();
      const user = userEvent.setup();
      renderPalette(openers());
      await user.click(await screen.findByText("Project: mullion"));

      expect(screen.getByText("Edit this project's dock monitors")).toBeTruthy();
    });

    it("says nothing about the Dock where it can be shown", async () => {
      const user = userEvent.setup();
      renderPalette(openers());
      await user.click(await screen.findByText("Project: mullion"));

      expect(screen.getByText("Edit this project's dock monitors")).toBeTruthy();
      expect(screen.queryByText("Not shown here")).toBeNull();
      expect(
        screen.queryByText(/the Dock is hidden (on the phone layout|while touch)/i),
      ).toBeNull();
    });
  });

  it("navigates the sub-list with arrows and Enter", async () => {
    const o = openers();
    const user = userEvent.setup();
    renderPalette(o);
    await user.click(await screen.findByText("Project: mullion"));

    // Agent Rules (0) -> Dock (1) -> Edit project files (2) -> Briefing (3),
    // then back up to Edit project files (2). Title order, not insertion order.
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{ArrowUp}{Enter}");

    expect(o.onOpenFileEditor).toHaveBeenCalledWith(PROJECT.id);
    expect(o.onOpenProjectBriefing).not.toHaveBeenCalled();
  });

  it("Escape and Backspace-on-empty step back out instead of closing the palette", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderPalette(openers(), { onClose });

    await user.click(await screen.findByText("Project: mullion"));
    await user.keyboard("{Escape}");
    expect(screen.getByText("New workspace")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    await user.click(screen.getByText("Project: mullion"));
    await user.keyboard("{Backspace}");
    expect(screen.getByText("New workspace")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("finds a project sub-item from the top level and Enter runs it", async () => {
    const o = openers();
    const user = userEvent.setup();
    renderPalette(o);

    await user.type(await screen.findByPlaceholderText(/Run a command/), "skills");

    expect(screen.getByText("Project › Skills")).toBeTruthy();
    await user.keyboard("{Enter}");
    expect(o.onOpenSkills).toHaveBeenCalledWith(PROJECT.id);
  });

  it("does not offer the drill-in row itself as a search result", async () => {
    const user = userEvent.setup();
    renderPalette(openers());

    await user.type(await screen.findByPlaceholderText(/Run a command/), "project");

    expect(screen.queryByText("Project: mullion")).toBeNull();
  });

  it("runs Toggle right sidebar from the list and from a search, and omits it when unavailable", async () => {
    const onToggleRightSidebar = vi.fn();
    const user = userEvent.setup();
    const { unmount } = renderPalette(openers(), { onToggleRightSidebar });

    await user.type(await screen.findByPlaceholderText(/Run a command/), "toggle right sidebar");
    await user.click(await screen.findByText("Toggle right sidebar"));
    expect(onToggleRightSidebar).toHaveBeenCalledTimes(1);
    unmount();

    const again = vi.fn();
    renderPalette(openers(), { onToggleRightSidebar: again });
    await user.type(await screen.findByPlaceholderText(/Run a command/), "drawer");
    await user.keyboard("{Enter}");
    expect(again).toHaveBeenCalledTimes(1);
  });

  it("Prune merged branches and Go to PR deep-link into the right sidebar", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      prsByProject: {
        [PROJECT.id]: { prs: [{ number: 42, title: "Fix the thing" }], prSummary: {} },
      } as never,
    });
    const { unmount } = renderPalette(openers(), { onToggleRightSidebar: vi.fn() });
    await user.type(await screen.findByPlaceholderText(/Run a command/), "prune merged branches");
    await user.click(await screen.findByText("Prune merged branches"));
    expect(useDashboardStore.getState().rightSidebarPruneRequest?.projectId).toBe(PROJECT.id);
    unmount();

    renderPalette(openers(), { onToggleRightSidebar: vi.fn() });
    await user.type(await screen.findByPlaceholderText(/Run a command/), "pr 42");
    await user.keyboard("{Enter}");
    expect(useDashboardStore.getState().githubOpenPrByProject[PROJECT.id]).toBe(42);
    expect(useDashboardStore.getState().rightSidebarView).toBe("github");
  });

  it("queues a typed issue number from search and reports a failure", async () => {
    const user = userEvent.setup();
    const queue = vi
      .spyOn(api, "queueProjectIssue")
      .mockResolvedValue({ queued: true, label: "x" });
    const { unmount } = renderPalette(openers());
    await user.type(await screen.findByPlaceholderText(/Run a command/), "queue #7");
    await user.keyboard("{Enter}");
    expect(queue).toHaveBeenCalledWith(PROJECT.id, 7);
    unmount();

    queue.mockRejectedValueOnce(new Error("nope"));
    const reportError = vi.fn();
    useDashboardStore.setState({ reportError } as never);
    renderPalette(openers());
    await user.type(await screen.findByPlaceholderText(/Run a command/), "queue 8");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(reportError).toHaveBeenCalled());
  });

  it("omits Toggle right sidebar when the host provides no opener (phone)", async () => {
    renderPalette(openers());

    expect(await screen.findByText("New workspace")).toBeTruthy();
    expect(screen.queryByText("Toggle right sidebar")).toBeNull();
  });

  it("hides the project entries (but keeps the global ones) without a project", async () => {
    useDashboardStore.setState({ projects: [] });
    renderPalette(openers(), { scope: "global", projectId: undefined });

    expect(await screen.findByText("New workspace")).toBeTruthy();
    expect(screen.queryByText("Open browser: blank preview")).toBeNull();
    expect(screen.queryByText(/^Project:/)).toBeNull();
    expect(screen.queryByText(/^GitHub:/)).toBeNull();
  });

  it("labels the empty list Create and Go to, and has no New session or Navigate group", async () => {
    renderPalette(openers());

    expect(await screen.findByRole("button", { name: /New session…/ })).toBeTruthy();
    expect(screen.getByText("Create")).toBeTruthy();
    expect(screen.getByText("Go to")).toBeTruthy();
    expect(document.querySelectorAll(".cmd-palette-group-label")).toHaveLength(2);
    expect(screen.queryByText("New session")).toBeNull();
    expect(screen.queryByText("Navigate")).toBeNull();
    expect(screen.queryByText("Matching commands")).toBeNull();
    expect(screen.queryByText("Integrations")).toBeNull();
  });

  it.each(["phone", "tablet", "desktop"] as const)(
    "lists the same default rows, in the same two groups, on %s",
    async (layoutTier) => {
      renderPalette(openers(), { layoutTier, onOpenSettings: vi.fn() });

      await screen.findByRole("button", { name: /New session…/ });
      const rows = Array.from(
        document.querySelectorAll(".cmd-palette-group-label, .cmd-palette-list button"),
      ).map((el) =>
        el.classList.contains("cmd-palette-group-label")
          ? `# ${el.textContent}`
          : (
              el.querySelector(".cmd-palette-title, .cmd-palette-row-title")?.textContent ??
              el.textContent ??
              ""
            ).trim(),
      );
      const text = rows.join("|");
      expect(text).toMatch(
        /^# Create\|New session….*\|New workspace.*\|# Go to\|Task board.*\|Browser.*\|Project: mullion.*\|Settings/,
      );
    },
  );

  it("opens Devices, Hosts, and Settings through the same callbacks the rest of the UI uses", async () => {
    const onOpenDevices = vi.fn();
    const onOpenHosts = vi.fn();
    const onOpenSettings = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderPalette(openers(), { onOpenDevices, onOpenHosts, onOpenSettings, onClose });

    await user.clear(await screen.findByPlaceholderText(/Run a command/));
    await user.type(screen.getByPlaceholderText(/Run a command/), "devices");
    await user.click(await screen.findByText(/^Devices$/));
    expect(onOpenDevices).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.clear(await screen.findByPlaceholderText(/Run a command/));
    await user.type(screen.getByPlaceholderText(/Run a command/), "hosts");
    await user.click(screen.getByText(/^Hosts$/));
    expect(onOpenHosts).toHaveBeenCalledTimes(1);

    await user.clear(await screen.findByPlaceholderText(/Run a command/));
    await user.type(screen.getByPlaceholderText(/Run a command/), "settings");
    await user.click(screen.getByText(/^Settings$/));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("finds Devices from a query", async () => {
    const onOpenDevices = vi.fn();
    const user = userEvent.setup();
    renderPalette(openers(), { onOpenDevices });

    await user.type(await screen.findByPlaceholderText(/Run a command/), "devices");
    expect(screen.getByText(/^Devices$/)).toBeTruthy();
    await user.keyboard("{Enter}");
    expect(onOpenDevices).toHaveBeenCalledTimes(1);
  });

  it("offers the session timeline only for the active, non-killed session pane", async () => {
    const session = makeSession({ id: 7, projectId: PROJECT.id, name: "hotfix" });
    const killed = makeSession({ id: 8, projectId: PROJECT.id, name: "old", status: "killed" });
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [session, killed],
      activePanelId: null,
      workspaces: [],
    });
    const onOpenTimeline = vi.fn();
    const { unmount } = renderPalette(openers(), { onOpenTimeline });

    expect(await screen.findByText("New workspace")).toBeTruthy();
    expect(screen.queryByText("Session timeline")).toBeNull();
    unmount();

    useDashboardStore.setState({ activePanelId: "session-8" });
    const killedOnly = renderPalette(openers(), { onOpenTimeline });
    expect(await screen.findByText("New workspace")).toBeTruthy();
    expect(screen.queryByText("Session timeline")).toBeNull();
    killedOnly.unmount();

    useDashboardStore.setState({ activePanelId: "session-7" });
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderPalette(openers(), { onOpenTimeline, onClose });
    await user.type(await screen.findByPlaceholderText(/Run a command/), "session timeline");
    await user.click(await screen.findByText("Session timeline"));
    expect(onOpenTimeline).toHaveBeenCalledWith(expect.objectContaining({ id: 7, name: "hotfix" }));
    expect(onClose).toHaveBeenCalled();
  });

  // #3215: the pane menu's "Open browser", for the active session.
  describe("Open browser", () => {
    const session = makeSession({ id: 7, projectId: PROJECT.id, name: "hotfix", nameLocked: true });

    afterEach(() => {
      useDashboardStore.setState({
        settings: { ...useDashboardStore.getState().settings, layoutMode: "auto" },
      });
    });

    it("is absent without an active terminal session", async () => {
      useDashboardStore.setState({ sessions: [session], activePanelId: null, workspaces: [] });
      const user = userEvent.setup();
      renderPalette(openers(), { onOpenAgentBrowser: vi.fn() });
      await user.type(await screen.findByPlaceholderText(/Run a command/), "agent browser");
      expect(screen.queryByText(/agent's browser ·/)).toBeNull();
    });

    it("still finds the entry by its old words", async () => {
      useDashboardStore.setState({
        sessions: [session],
        activePanelId: `session-${session.id}`,
        workspaces: [],
      });
      const user = userEvent.setup();
      renderPalette(openers(), { onOpenAgentBrowser: vi.fn() });
      await user.type(await screen.findByPlaceholderText(/Run a command/), "agent browser");
      expect(await screen.findByText("Open browser: agent's browser · hotfix")).toBeInTheDocument();
    });

    it.each(["preview browser", "open preview browser", "new blank preview browser"])(
      "still finds the preview entries by the old words (%s)",
      async (query) => {
        useDashboardStore.setState({ sessions: [session], activePanelId: null, workspaces: [] });
        const user = userEvent.setup();
        renderPalette(openers());
        await user.type(await screen.findByPlaceholderText(/Run a command/), query);
        expect(
          await screen.findAllByText(/^Open browser: (preview…|blank preview)$/),
        ).not.toHaveLength(0);
      },
    );

    it("opens the active session's Agent Browser pane, naming the session", async () => {
      useDashboardStore.setState({
        sessions: [session],
        activePanelId: "session-7",
        workspaces: [],
      });
      const onOpenAgentBrowser = vi.fn();
      const onClose = vi.fn();
      const user = userEvent.setup();
      renderPalette(openers(), { onOpenAgentBrowser, onClose });
      await user.type(await screen.findByPlaceholderText(/Run a command/), "agent browser");
      await user.click(await screen.findByText("Open browser: agent's browser · hotfix"));
      expect(onOpenAgentBrowser).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }));
      expect(onClose).toHaveBeenCalled();
    });

    it("opens the right sidebar's Browser view in a rails band instead of adding a pane", async () => {
      useDashboardStore.setState({
        sessions: [session],
        activePanelId: "session-7",
        workspaces: [],
        rightSidebarView: "git",
        rightSidebarOpen: false,
        // The view was last in Preview (#3372): this entry asks for the agent's.
        railBrowser: { mode: "preview", preview: null, rev: 1 },
        // The "tablet" override resolves to the rails-halves band.
        settings: { ...useDashboardStore.getState().settings, layoutMode: "tablet" },
      });
      const onOpenAgentBrowser = vi.fn();
      const user = userEvent.setup();
      renderPalette(openers(), { onOpenAgentBrowser });
      await user.type(await screen.findByPlaceholderText(/Run a command/), "agent browser");
      await user.click(await screen.findByText("Open browser: agent's browser · hotfix"));
      expect(onOpenAgentBrowser).not.toHaveBeenCalled();
      const state = useDashboardStore.getState();
      expect(state.rightSidebarView).toBe("browser");
      expect(state.rightSidebarOpen).toBe(true);
      expect(state.rightSidebarProjectRequest?.projectId).toBe(PROJECT.id);
      expect(state.railBrowser.mode).toBe("agent");
    });
  });

  // #3370 — the palette and the pane menu share one band rule; rails-full
  // (a grid presentation, but the rail's Browser view) opens the view too.
  describe("Open browser by band (#3370)", () => {
    const session = makeSession({ id: 7, projectId: PROJECT.id, name: "hotfix", nameLocked: true });

    afterEach(() => vi.unstubAllGlobals());

    it.each([
      [750, "rails-full", true],
      [1200, "desktop-narrow", false],
    ])("at %ipx (%s) opens the rail view: %s", async (width, _band, railView) => {
      stubPxWidth(width);
      useDashboardStore.setState({
        sessions: [session],
        activePanelId: "session-7",
        workspaces: [],
        rightSidebarView: "git",
        rightSidebarOpen: false,
        settings: { ...useDashboardStore.getState().settings, layoutMode: "auto" },
      });
      const onOpenAgentBrowser = vi.fn();
      const user = userEvent.setup();
      renderPalette(openers(), { onOpenAgentBrowser });
      await user.type(await screen.findByPlaceholderText(/Run a command/), "agent browser");
      await user.click(await screen.findByText("Open browser: agent's browser · hotfix"));
      expect(onOpenAgentBrowser).toHaveBeenCalledTimes(railView ? 0 : 1);
      expect(useDashboardStore.getState().rightSidebarView).toBe(railView ? "browser" : "git");
    });
  });

  it("asks for a workspace name, then creates and switches, and backs out without closing", async () => {
    const workspace = makeWorkspace({ id: 4, name: "side" });
    const createWorkspace = vi.fn().mockResolvedValue(workspace);
    const reportError = vi.fn();
    const prior = useDashboardStore.getState();
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [],
      workspaces: [],
      createWorkspace,
      reportError,
    });
    const onShowWorkspace = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    try {
      renderPalette(openers(), { onShowWorkspace, onClose });

      await user.click(await screen.findByText("New workspace"));
      expect(screen.getByPlaceholderText("Workspace name…")).toBeTruthy();
      expect(screen.getByText("Name the workspace")).toBeTruthy();
      await user.keyboard("{Enter}");
      expect(createWorkspace).not.toHaveBeenCalled();

      await user.keyboard("{Escape}");
      expect(screen.getByText("New workspace")).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();

      await user.click(screen.getByText("New workspace"));
      await user.keyboard("{Backspace}");
      expect(screen.getByText("New workspace")).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();

      await user.click(screen.getByText("New workspace"));
      await user.type(screen.getByPlaceholderText("Workspace name…"), "side");
      expect(screen.getAllByText("Create side").length).toBeGreaterThan(0);
      await user.keyboard("{Enter}");
      await waitFor(() => {
        expect(createWorkspace).toHaveBeenCalledWith("side");
        expect(onShowWorkspace).toHaveBeenCalledWith(4);
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      useDashboardStore.setState({
        createWorkspace: prior.createWorkspace,
        reportError: prior.reportError,
        activePanelId: null,
      });
    }
  });

  it("keeps the name step open when creating a workspace fails", async () => {
    const createWorkspace = vi.fn().mockRejectedValue(new Error("taken"));
    const reportError = vi.fn();
    const prior = useDashboardStore.getState();
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [],
      workspaces: [],
      createWorkspace,
      reportError,
    });
    const onClose = vi.fn();
    const user = userEvent.setup();
    try {
      renderPalette(openers(), { onClose });
      await user.click(await screen.findByText("New workspace"));
      await user.type(screen.getByPlaceholderText("Workspace name…"), "again");
      await user.keyboard("{Enter}");
      await waitFor(() => {
        expect(reportError).toHaveBeenCalledWith("Could not create the workspace.", "taken");
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue("again")).toBeTruthy();
      // The pending flag clears on failure, so the name can be submitted again.
      await user.keyboard("{Enter}");
      await waitFor(() => expect(createWorkspace).toHaveBeenCalledTimes(2));
    } finally {
      useDashboardStore.setState({
        createWorkspace: prior.createWorkspace,
        reportError: prior.reportError,
      });
    }
  });

  it("ignores a second Enter while creating a workspace is still pending", async () => {
    const workspace = makeWorkspace({ id: 4, name: "side" });
    let resolveCreate: (value: typeof workspace) => void = () => {};
    const createWorkspace = vi.fn(
      () =>
        new Promise<typeof workspace>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const prior = useDashboardStore.getState();
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [],
      workspaces: [],
      createWorkspace,
    });
    const onShowWorkspace = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    try {
      renderPalette(openers(), { onShowWorkspace, onClose });
      await user.click(await screen.findByText("New workspace"));
      await user.type(screen.getByPlaceholderText("Workspace name…"), "side");
      await user.keyboard("{Enter}{Enter}");
      expect(createWorkspace).toHaveBeenCalledTimes(1);
      expect(createWorkspace).toHaveBeenCalledWith("side");
      resolveCreate(workspace);
      await waitFor(() => {
        expect(onShowWorkspace).toHaveBeenCalledWith(4);
        expect(onClose).toHaveBeenCalledTimes(1);
      });
    } finally {
      useDashboardStore.setState({ createWorkspace: prior.createWorkspace });
    }
  });

  it("arrow keys walk the Commands group on a blank query", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse(200, [{ id: "shell:bash", kind: "shell", title: "bash", command: "bash" }]),
        ),
      ),
    );
    const onOpenSettings = vi.fn();
    const o = openers();
    const user = userEvent.setup();
    renderPalette(o, { onOpenSettings, layoutTier: "phone" });

    // The default rows are the whole arrow list. ArrowDown stops on the
    // last row (Settings); one ArrowUp from there is Project, Enter on Settings runs it.
    await screen.findByRole("button", { name: /New session…/ });
    expect(screen.queryByRole("button", { name: /bash/ })).toBeNull();
    await user.click(screen.getByPlaceholderText(/Run a command/));
    await user.keyboard("{ArrowDown>12/}");
    expect(screen.getByRole("button", { name: /^Settings/ })).toHaveClass("selected");
    await user.keyboard("{Enter}");

    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(o.onOpenTasks).not.toHaveBeenCalled();
  });

  it("labels the footer for a highlighted command instead of Launch in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse(200, [{ id: "shell:bash", kind: "shell", title: "bash", command: "bash" }]),
        ),
      ),
    );
    const user = userEvent.setup();
    renderPalette(openers(), { onOpenSettings: vi.fn(), layoutTier: "phone" });

    // Same walk as the arrow-key test: down to the last row, Settings.
    await screen.findByRole("button", { name: /New session…/ });
    await user.click(screen.getByPlaceholderText(/Run a command/));
    await user.keyboard("{ArrowDown>12/}");

    const footer = screen.getByText("navigate").closest(".cmd-palette-footer");
    expect(footer).toBeTruthy();
    expect(footer?.textContent).toContain("Run Settings");
    expect(footer?.textContent).not.toMatch(/Launch in/);

    // A drill-in row is a command too, but Enter opens a sub-list, not a
    // run. Hover selects it the same way the arrow keys do.
    const project = screen.getByRole("button", { name: /Project:/ });
    await user.hover(project);
    expect(footer?.textContent).toMatch(/Open Project:/);
    expect(footer?.textContent).not.toMatch(/Run Project:/);
  });
});

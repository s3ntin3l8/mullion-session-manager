// @vitest-environment jsdom
// The palette's sections and entries: Integrations (#27), the launcher entries
// (#3054), the skip-permissions badge and the close affordance. Its sibling
// suites, split out of this file to stay under the file-size ceiling (#3699):
// CommandPalette.focus (P11), .search (U2), .drillIn (Project › and command
// search) and .target (the Launch-in picker and the default target).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ComponentProps } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CommandPalette } from "./CommandPalette.js";
import { useDashboardStore } from "./store/index.js";
import { DEFAULT_SETTINGS, api } from "./api/index.js";
import type { Launcher } from "./api/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { makeWorkspace } from "./test/fixtures.js";
import { PROJECT } from "./test/commandPaletteFixtures.js";

// Issue #27: the palette's "Integrations" section — a GitHub-panel shortcut
// for the current project plus a link into Settings -> Integrations.

describe("CommandPalette -> Integrations section", () => {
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

  it("finds GitHub by typing and opens the sidebar view for the current project", async () => {
    const onOpenGitHub = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={onOpenGitHub}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    // Not a default row any more: found by typing.
    expect(screen.queryByText(/^GitHub$/)).toBeNull();
    await user.type(await screen.findByPlaceholderText(/Run a command/), "github");
    await user.click(await screen.findByText(/^GitHub$/));
    expect(onOpenGitHub).toHaveBeenCalledWith(PROJECT.id);
    expect(screen.queryByText("Git", { exact: true })).toBeNull();
  });

  it("opens the agent-rules editor for the current project (issue #431)", async () => {
    const onOpenAgentRules = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={onOpenAgentRules}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    // These setup entries live under the "Project ›" drill-in now.
    await user.click(await screen.findByText(/Project: mullion/));
    await user.click(await screen.findByText("Agent Rules"));
    expect(onOpenAgentRules).toHaveBeenCalledWith(PROJECT.id);
  });

  it("opens the project file editor for the current project", async () => {
    const onOpenFileEditor = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={onOpenFileEditor}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    // These setup entries live under the "Project ›" drill-in now.
    await user.click(await screen.findByText(/Project: mullion/));
    await user.click(await screen.findByText("Edit project files"));
    expect(onOpenFileEditor).toHaveBeenCalledWith(PROJECT.id);
  });

  describe("workspace pin (#3537)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
      useDashboardStore.setState({ workspaces: [], activeWorkspaceId: null });
    });
    const renderScoped = (workspacePinScoped: boolean) =>
      render(
        <CommandPalette
          scope="project"
          projectId={PROJECT.id}
          onClose={vi.fn()}
          onOpenSession={vi.fn()}
          onOpenGitHub={vi.fn()}
          onOpenAgentRules={vi.fn()}
          onOpenFileEditor={vi.fn()}
          onOpenExternalFile={vi.fn()}
          onOpenProjectBriefing={vi.fn()}
          onOpenProjectSetup={vi.fn()}
          onOpenDockConfig={vi.fn()}
          onOpenSkills={vi.fn()}
          onOpenBrowser={vi.fn()}
          onOpenBlankBrowser={vi.fn()}
          onOpenSettingsSection={vi.fn()}
          onOpenTasks={vi.fn()}
          onOpenBrowserUrl={vi.fn()}
          workspacePinScoped={workspacePinScoped}
        />,
      );

    it("pins the palette's project to the active workspace", async () => {
      const patch = vi
        .spyOn(api, "setWorkspacePinnedProjects")
        .mockImplementation(async (id, ids) => makeWorkspace({ id, pinnedProjectIds: ids }));
      useDashboardStore.setState({
        workspaces: [makeWorkspace({ id: 4 })],
        activeWorkspaceId: 4,
      });
      const user = userEvent.setup();
      renderScoped(true);

      await user.click(await screen.findByText(/Project: mullion/));
      await user.click(await screen.findByText("Pin to this workspace"));
      await waitFor(() => expect(patch).toHaveBeenCalledWith(4, [PROJECT.id]));
    });

    it("reports a failed pin", async () => {
      vi.spyOn(api, "setWorkspacePinnedProjects").mockRejectedValue(new Error("gone"));
      const reportError = vi.spyOn(useDashboardStore.getState(), "reportError");
      useDashboardStore.setState({
        workspaces: [makeWorkspace({ id: 4, pinnedProjectIds: [PROJECT.id] })],
        activeWorkspaceId: 4,
        reportError,
      });
      const user = userEvent.setup();
      renderScoped(true);

      await user.click(await screen.findByText(/Project: mullion/));
      await user.click(await screen.findByText("Unpin from this workspace"));
      await waitFor(() =>
        expect(reportError).toHaveBeenCalledWith("Could not update the workspace pin", "gone"),
      );
    });

    it("offers no pin where the sidebar is not workspace-scoped", async () => {
      useDashboardStore.setState({
        workspaces: [makeWorkspace({ id: 4 })],
        activeWorkspaceId: 4,
      });
      const user = userEvent.setup();
      renderScoped(false);

      await user.click(await screen.findByText(/Project: mullion/));
      await screen.findByText("Edit project files");
      expect(screen.queryByText("Pin to this workspace")).toBeNull();
    });
  });

  it("opens the dock-config editor for the current project (U4)", async () => {
    const onOpenDockConfig = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={onOpenDockConfig}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    // These setup entries live under the "Project ›" drill-in now.
    await user.click(await screen.findByText(/Project: mullion/));
    await user.click(await screen.findByText("Dock"));
    expect(onOpenDockConfig).toHaveBeenCalledWith(PROJECT.id);
  });

  it("opens the skills panel for the current project (issue #432)", async () => {
    const onOpenSkills = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={onOpenSkills}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    // These setup entries live under the "Project ›" drill-in now.
    await user.click(await screen.findByText(/Project: mullion/));
    await user.click(await screen.findByText("Skills"));
    expect(onOpenSkills).toHaveBeenCalledWith(PROJECT.id);
  });

  it("opens the browser preview panel for the current project", async () => {
    const onOpenBrowser = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={onOpenBrowser}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    await user.type(await screen.findByPlaceholderText(/Run a command/), "preview");
    await user.click(await screen.findByText(/^Open browser: preview…$/));
    expect(onOpenBrowser).toHaveBeenCalledWith(PROJECT.id);
  });

  it("opens a blank browser tab, project-independent (issue #28's general-purpose browser tile)", async () => {
    const onOpenBlankBrowser = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="global"
        projectId={null}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={onOpenBlankBrowser}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    await user.type(await screen.findByPlaceholderText(/Run a command/), "new preview tab");
    await user.click(await screen.findByText("Open browser: blank preview"));
    expect(onOpenBlankBrowser).toHaveBeenCalled();
  });

  it("finds and opens GitHub settings through search", async () => {
    const onOpenSettingsSection = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={onOpenSettingsSection}
        onOpenBrowserUrl={vi.fn()}
        onOpenTasks={vi.fn()}
      />,
    );

    await user.type(await screen.findByPlaceholderText(/Run a command/), "github settings");
    await user.click(await screen.findByText("GitHub settings"));
    expect(onOpenSettingsSection).toHaveBeenCalledWith("github");
  });

  // Issue #1434 — the palette used to claim it had a Tasks entry (its own
  // and App.tsx's comments said so) without actually having one.
  it("opens the task board and closes the palette, regardless of project scope", async () => {
    const onOpenTasks = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="global"
        projectId={null}
        onClose={onClose}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
        onOpenTasks={onOpenTasks}
      />,
    );

    await user.click(await screen.findByText("Task board"));
    expect(onOpenTasks).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hides the Task board and Integrations rows while mid-search", async () => {
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    await screen.findByText("Task board");
    expect(screen.getByText("Task board")).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/Run a command/), "bash");
    expect(screen.queryByText("GitHub settings")).not.toBeInTheDocument();
    expect(screen.queryByText("Task board")).not.toBeInTheDocument();
  });
});

// #3054 — the palette starts no session itself. "New session…" opens the
// New session launcher on the palette's project; an agent, shell or script
// found by a typed query opens it with that entry preselected. The launcher
// starts the session (and owns a failed launch's inline error,
// SessionLauncher.test.tsx).
describe("CommandPalette -> entries open the launcher (#3054)", () => {
  const CLAUDE: Launcher = {
    id: "agent:claude",
    kind: "agent",
    title: "claude",
    command: "claude",
  };
  const BASH: Launcher = { id: "shell:bash", kind: "shell", title: "bash", command: "bash" };

  function renderPalette(overrides: Partial<ComponentProps<typeof CommandPalette>> = {}) {
    return render(
      <CommandPalette
        scope="global"
        projectId={null}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
        {...overrides}
      />,
    );
  }

  let posts = 0;
  beforeEach(() => {
    posts = 0;
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [],
      settings: DEFAULT_SETTINGS,
      launcherRequest: null,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/actions")) return Promise.resolve(jsonResponse(200, [CLAUDE, BASH]));
        if (url.includes("/urls")) return Promise.resolve(jsonResponse(200, []));
        if (url.endsWith("/api/sessions") && init?.method === "POST") posts += 1;
        return Promise.reject(new Error(`unhandled fetch in test: ${url}`));
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const SEARCH = "Run a command, or find a session or agent…";

  // #3069 — the blank view offers the one command and lists no agent, shell
  // or script.
  it("lists no agent, shell or script on a blank query, only New session… under Commands", async () => {
    const user = userEvent.setup();
    renderPalette();

    // Typing proves the launchers have loaded; clearing returns to the
    // blank view with them in hand.
    await user.type(await screen.findByPlaceholderText(SEARCH), "bash");
    await screen.findByRole("button", { name: /bash/ });
    await user.clear(screen.getByPlaceholderText(SEARCH));

    const row = screen.getByRole("button", { name: /New session…/ });
    expect(row).toHaveTextContent("Choose an agent, shell or script");
    expect(screen.getByText("Create")).toBeInTheDocument();
    expect(screen.queryByText("New session")).toBeNull();
    expect(screen.queryByRole("button", { name: /bash/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /claude/ })).toBeNull();
    expect(screen.queryByText("Loading agents, shells and scripts…")).toBeNull();
    expect(screen.queryByText("No matching agents, shells or scripts.")).toBeNull();
  });

  it("highlights New session… on open, so Enter opens the launcher on the project with no entry preselected", async () => {
    const onClose = vi.fn();
    const onOpenGitHub = vi.fn();
    const user = userEvent.setup();
    renderPalette({ onClose, onOpenGitHub });

    const row = await screen.findByRole("button", { name: /New session…/ });
    expect(row).toHaveClass("selected");
    expect(document.querySelector(".cmd-palette-footer")?.textContent).toContain(
      "Run New session…",
    );
    await user.keyboard("{Enter}");

    expect(useDashboardStore.getState().launcherRequest?.target).toEqual({
      projectId: PROJECT.id,
    });
    expect(onOpenGitHub).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(posts).toBe(0);
  });

  it("a clicked New session… opens the launcher on the project, and creates no session", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderPalette({ onClose });

    await user.click(await screen.findByRole("button", { name: /New session…/ }));

    expect(useDashboardStore.getState().launcherRequest?.target).toEqual({
      projectId: PROJECT.id,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(posts).toBe(0);
  });

  it("New session… opens the launcher with no target when there is no project", async () => {
    useDashboardStore.setState({ projects: [] });
    const user = userEvent.setup();
    renderPalette();

    await user.click(await screen.findByRole("button", { name: /New session…/ }));

    expect(useDashboardStore.getState().launcherRequest).toMatchObject({ target: null });
    expect(posts).toBe(0);
  });

  it("a typed shell, clicked, opens the launcher on it and the project, and creates no session", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderPalette({ onClose });

    await user.type(await screen.findByPlaceholderText(SEARCH), "bash");
    await user.click(await screen.findByRole("button", { name: /bash/ }));

    expect(useDashboardStore.getState().launcherRequest?.target).toEqual({
      projectId: PROJECT.id,
      launcherId: "shell:bash",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(posts).toBe(0);
  });

  it("a typed agent name lists the agent under New session, and Enter opens the launcher on that agent", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderPalette({ onClose });

    await user.type(await screen.findByPlaceholderText(SEARCH), "claude");

    const claude = await screen.findByRole("button", { name: /claude/ });
    expect(screen.getByText("New session")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /bash/ })).toBeNull();
    // The matching agent is the first result, so it is the selection.
    await waitFor(() => expect(claude).toHaveClass("selected"));
    expect(document.querySelector(".cmd-palette-footer")?.textContent).toMatch(
      /New session in mullion…/,
    );
    await user.keyboard("{Enter}");

    expect(useDashboardStore.getState().launcherRequest?.target).toEqual({
      projectId: PROJECT.id,
      launcherId: "agent:claude",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(posts).toBe(0);
  });

  function holdActions() {
    const held: { release: (() => void) | null } = { release: null };
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/actions")) {
          return new Promise<Response>((resolve) => {
            held.release = () => resolve(jsonResponse(200, [CLAUDE, BASH]));
          });
        }
        if (url.includes("/urls")) return Promise.resolve(jsonResponse(200, []));
        return Promise.reject(new Error(`unhandled fetch in test: ${url}`));
      }),
    );
    return held;
  }

  it("says, under a typed query only, that the list is loading until the project's agents, shells and scripts arrive", async () => {
    const held = holdActions();
    const user = userEvent.setup();
    renderPalette();

    // The blank view has nothing to wait for.
    await screen.findByRole("button", { name: /New session…/ });
    await waitFor(() => expect(held.release).not.toBeNull());
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText("New session")).toBeNull();

    await user.type(screen.getByPlaceholderText(SEARCH), "bash");
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Loading agents, shells and scripts…",
    );
    expect(screen.getByText("New session")).toBeInTheDocument();

    held.release!();
    await screen.findByRole("button", { name: /bash/ });
    expect(screen.queryByText("Loading agents, shells and scripts…")).toBeNull();
    expect(screen.getByText("New session")).toBeInTheDocument();
  });

  it("moves the selection back to the first result when the list arrives under a typed query", async () => {
    const held = holdActions();
    const user = userEvent.setup();
    renderPalette();

    await waitFor(() => expect(held.release).not.toBeNull());
    // "s" finds several commands while the launchers are still loading.
    await user.type(screen.getByPlaceholderText(SEARCH), "s");
    await user.keyboard("{ArrowDown}");
    const rows = () => Array.from(document.querySelectorAll<HTMLElement>(".cmd-row"));
    expect(rows().length).toBeGreaterThan(1);
    expect(rows()[1]).toHaveClass("selected");

    held.release!();
    // "s" matches bash, which leads the list once it arrives.
    const bash = await screen.findByRole("button", { name: /bash/ });
    await waitFor(() => expect(bash).toHaveClass("selected"));
    expect(rows()[0]).toBe(bash);
  });

  it("starts no session itself: no launch options, and a query nothing matches names what is missing", async () => {
    const user = userEvent.setup();
    renderPalette();

    await screen.findByRole("button", { name: /New session…/ });
    expect(screen.getByPlaceholderText(SEARCH)).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Model for this session" })).toBeNull();
    expect(screen.queryByText(/Skip permissions/)).toBeNull();
    expect(screen.queryByText(/Isolate in a new worktree/)).toBeNull();
    expect(screen.queryByText(/Launch in/)).toBeNull();
    await user.type(screen.getByPlaceholderText(SEARCH), "zzzz-nothing");
    expect(await screen.findByText("No matching agents, shells or scripts.")).toBeInTheDocument();
    expect(screen.queryByText("New session")).toBeNull();
  });
});

describe("CommandPalette -> skip-permissions badge", () => {
  const CLAUDE: Launcher = {
    id: "agent:claude",
    kind: "agent",
    title: "claude",
    command: "claude",
  };
  const CODEX: Launcher = {
    id: "agent:codex",
    kind: "agent",
    title: "codex",
    command: "codex",
    skipPermissions: true,
  };
  const OPENCODE_EXPLICIT_FALSE: Launcher = {
    id: "agent:opencode",
    kind: "agent",
    title: "opencode",
    command: "opencode",
    skipPermissions: false,
  };
  const BASH: Launcher = { id: "shell:bash", kind: "shell", title: "bash", command: "bash" };

  beforeEach(() => {
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [],
      settings: {
        ...DEFAULT_SETTINGS,
        launchers: {
          ...DEFAULT_SETTINGS.launchers,
          skipPermissionsAgents: ["claude"],
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mockFetch(opts: { onCreateSession?: (body: unknown) => void }) {
    return vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/actions"))
        return Promise.resolve(jsonResponse(200, [CLAUDE, CODEX, OPENCODE_EXPLICIT_FALSE, BASH]));
      if (url.includes("/urls")) return Promise.resolve(jsonResponse(200, []));
      if (url.endsWith("/api/sessions") && init?.method === "POST") {
        opts.onCreateSession?.(JSON.parse(String(init.body)));
        return Promise.resolve(
          jsonResponse(201, { id: 1, projectId: PROJECT.id, command: "bash", status: "active" }),
        );
      }
      if (url.startsWith("/api/sessions")) return Promise.resolve(jsonResponse(200, []));
      return Promise.reject(new Error(`unhandled fetch in test: ${url}`));
    });
  }

  it("shows skip-perms badges for agents in the global settings list and those with skipPermissions:true in launcher config", async () => {
    vi.stubGlobal("fetch", mockFetch({}));
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    // "c" matches claude, codex and opencode, so the count of 2 still leaves
    // opencode out.
    await userEvent.setup().type(await screen.findByPlaceholderText(/Run a command/), "c");
    await screen.findByRole("button", { name: /opencode/ });
    // claude (global settings list) + codex (launcher skipPermissions:true) = 2 badges
    expect(screen.getAllByText("⚠ skip perms")).toHaveLength(2);
  });

  it("does not show skip-perms badge for agents with skipPermissions: false even if in global list", async () => {
    vi.stubGlobal("fetch", mockFetch({}));
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    // opencode has skipPermissions: false in launcher config and is NOT in
    // the global settings list — no badge expected.
    await screen.findByText("New session…");
    await userEvent.setup().click(screen.getByPlaceholderText(/Run a command/));
    await userEvent.setup().clear(screen.getByPlaceholderText(/Run a command/));
    await userEvent.setup().type(screen.getByPlaceholderText(/Run a command/), "opencode");
    expect(screen.queryByText("⚠ skip perms")).not.toBeInTheDocument();
  });

  it("does not show skip-perms badge for shells", async () => {
    vi.stubGlobal("fetch", mockFetch({}));
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    await screen.findByText("New session…");
    await userEvent.setup().click(screen.getByPlaceholderText(/Run a command/));
    await userEvent.setup().clear(screen.getByPlaceholderText(/Run a command/));
    await userEvent.setup().type(screen.getByPlaceholderText(/Run a command/), "bash");
    expect(screen.queryByText("⚠ skip perms")).not.toBeInTheDocument();
  });
});

describe("CommandPalette -> close affordance (issue: mobile 'esc' chip did nothing)", () => {
  // The mobile-new-session '+' button (MobileSessionSwitcher) routes
  // through this palette. On a phone the palette is full-bleed, the
  // backdrop has zero tappable area, focus is anchored to modalRef
  // (not the search input, which is what would handle Escape), and
  // the soft keyboard has no Esc key — so the "esc" hint sitting in
  // the search row was a strictly cosmetic <span> that did nothing
  // on tap. The fix turns it into a real <button className="kbd
  // kbd-btn" onClick={onClose}>, and gives the footer's picker-Back
  // chip the same treatment.
  const LAUNCHER: Launcher = { id: "agent:bash", kind: "shell", title: "bash", command: "bash" };

  function renderPalette(overrides: Partial<ComponentProps<typeof CommandPalette>> = {}) {
    return render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
        {...overrides}
      />,
    );
  }

  it("renders a real 'Close command palette' button next to the search input", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/projects/") && url.endsWith("/urls")) {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url.includes("/actions")) return Promise.resolve(jsonResponse(200, [LAUNCHER]));
        if (url.startsWith("/api/sessions") && (url.includes("?") || url.endsWith("/sessions"))) {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url.endsWith("/api/sessions") || url.includes("/api/sessions?")) {
          return Promise.resolve(jsonResponse(200, []));
        }
        return Promise.resolve(jsonResponse(200, []));
      }),
    );
    renderPalette();
    const close = await screen.findByRole("button", { name: "Close command palette" });
    expect(close).toBeInTheDocument();
    // It carries the kbd keycap look — the literal "esc" text is only
    // rendered for fine pointers, so a jsdom default-pointer test sees
    // that fallback text. The button itself is always there regardless.
    expect(close).toHaveTextContent("esc");
  });

  it("clicking the close button fires onClose", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/projects/") && url.endsWith("/urls")) {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url.includes("/actions")) return Promise.resolve(jsonResponse(200, [LAUNCHER]));
        if (url.startsWith("/api/sessions")) return Promise.resolve(jsonResponse(200, []));
        return Promise.resolve(jsonResponse(200, []));
      }),
    );
    const onClose = vi.fn();
    renderPalette({ onClose });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Close command palette" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

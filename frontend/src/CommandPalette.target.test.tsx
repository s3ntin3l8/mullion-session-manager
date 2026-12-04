// @vitest-environment jsdom
// The palette's target project: the Launch-in picker and the default target
// that follows the active pane. Split out of CommandPalette.test.tsx (#3699).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CommandPalette } from "./CommandPalette.js";
import { useDashboardStore } from "./store/index.js";
import { DEFAULT_SETTINGS } from "./api/index.js";
import type { Project } from "./api/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { makeSession } from "./test/fixtures.js";
import { PROJECT } from "./test/commandPaletteFixtures.js";

describe("CommandPalette -> target project picker (Launch in dropdown)", () => {
  const PROJECT_A: Project = {
    ...PROJECT,
    id: 1,
    name: "alpha-project",
    cwd: "/home/x/alpha",
  };
  const PROJECT_B: Project = {
    ...PROJECT,
    id: 2,
    name: "beta-project",
    cwd: "/home/x/beta",
  };

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL | Request) => {
        const u = typeof url === "string" ? url : url.toString();
        if (u.includes("/api/projects/1/actions")) {
          return Promise.resolve(
            jsonResponse(200, [
              { id: "shell:bash-alpha", kind: "shell", title: "bash alpha", command: "bash" },
            ]),
          );
        }
        if (u.includes("/api/projects/2/actions")) {
          return Promise.resolve(
            jsonResponse(200, [
              { id: "shell:bash-beta", kind: "shell", title: "bash beta", command: "bash" },
            ]),
          );
        }
        return Promise.resolve(jsonResponse(200, []));
      }),
    );
    useDashboardStore.setState({
      projects: [PROJECT_A, PROJECT_B],
      sessions: [],
      workspaces: [],
      settings: DEFAULT_SETTINGS,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows 'N hosts' instead of the path for a project that spans hosts (#2238)", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      projects: [{ ...PROJECT_A, hostCwds: { "mac-mini": "/Users/x/alpha" } }, PROJECT_B],
    });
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
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /Target project:/ }));

    const options = screen.getAllByRole("option");
    const alpha = options.find((o) => o.textContent?.includes(PROJECT_A.name));
    const beta = options.find((o) => o.textContent?.includes(PROJECT_B.name));
    expect(alpha).toHaveTextContent("2 hosts");
    expect(alpha).toHaveAttribute("title", PROJECT_A.cwd);
    expect(beta).not.toHaveTextContent("hosts");
  });

  it("toggles the project picker open and closed when clicking the project chip", async () => {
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
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    await screen.findByRole("button", { name: /New session…/ });
    const targetButton = screen.getByRole("button", { name: /Target project:/ });
    expect(targetButton).toHaveAttribute("aria-expanded", "false");

    await user.click(targetButton);
    expect(targetButton).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Which project?")).toBeInTheDocument();
    expect(screen.getByText("beta-project")).toBeInTheDocument();

    await user.click(targetButton);
    expect(targetButton).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Which project?")).not.toBeInTheDocument();
  });

  it("styles the picker distinctly, marks the current project and shortens the home path", async () => {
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
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    await screen.findByRole("button", { name: /New session…/ });
    await user.click(screen.getByRole("button", { name: /Target project:/ }));

    expect(screen.getByRole("listbox")).toHaveClass("project-picker");
    expect(screen.getAllByLabelText("Current project")).toHaveLength(1);
    expect(screen.getByText("~/alpha")).toBeInTheDocument();
    expect(screen.queryByText("/home/x/alpha")).not.toBeInTheDocument();
  });

  it("filters the project list by query while picker is open", async () => {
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
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    await screen.findByRole("button", { name: /New session…/ });
    const targetButton = screen.getByRole("button", { name: /Target project:/ });
    await user.click(targetButton);

    const input = screen.getByPlaceholderText("Filter projects…");
    await user.type(input, "beta");

    const listbox = screen.getByRole("listbox");
    // alpha-project should be filtered out of the project list
    expect(within(listbox).queryByText("alpha-project")).not.toBeInTheDocument();
    expect(within(listbox).getByText("beta-project")).toBeInTheDocument();
  });

  it("selects a project on click and switches launchers to the new project", async () => {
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
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    // A typed query lists the target project's launchers, so the switch
    // shows as one project's shell replacing the other's.
    await screen.findByRole("button", { name: /New session…/ });
    await user.type(
      screen.getByPlaceholderText("Run a command, or find a session or agent…"),
      "bash",
    );
    await screen.findByText("bash alpha");
    const targetButton = screen.getByRole("button", { name: /Target project:/ });
    await user.click(targetButton);

    await user.click(screen.getByText("beta-project"));
    expect(screen.queryByText("Which project?")).not.toBeInTheDocument();
    await screen.findByText("bash beta");
    expect(screen.queryByText("bash alpha")).not.toBeInTheDocument();
  });

  it("navigates projects with ArrowDown/ArrowUp and selects with Enter without launching background commands", async () => {
    useDashboardStore.setState({ launcherRequest: null });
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
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    await screen.findByRole("button", { name: /New session…/ });
    await user.type(
      screen.getByPlaceholderText("Run a command, or find a session or agent…"),
      "bash",
    );
    await screen.findByText("bash alpha");
    const targetButton = screen.getByRole("button", { name: /Target project:/ });
    await user.click(targetButton);

    // Focus the search input so our onKeyDown intercepts ArrowDown/Enter
    const input = screen.getByPlaceholderText("Filter projects…");
    await user.click(input);
    await user.keyboard("{ArrowDown}{Enter}");

    expect(useDashboardStore.getState().launcherRequest).toBeNull();
    await screen.findByText("bash beta");
  });

  it("closes the project picker on Escape without closing the whole command palette", async () => {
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
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    await screen.findByRole("button", { name: /New session…/ });
    await user.type(
      screen.getByPlaceholderText("Run a command, or find a session or agent…"),
      "bash",
    );
    await screen.findByText("bash alpha");
    const targetButton = screen.getByRole("button", { name: /Target project:/ });
    await user.click(targetButton);
    expect(screen.getByText("Which project?")).toBeInTheDocument();

    // Focus the search input so our onKeyDown intercepts Escape
    const input = screen.getByPlaceholderText("Filter projects…");
    await user.click(input);
    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText("Which project?")).not.toBeInTheDocument();
    expect(screen.getByText("bash alpha")).toBeInTheDocument();
  });

  it("restores the pre-picker search query after selecting a project, instead of leaking the picker's filter text into it", async () => {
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
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    const searchInput = await screen.findByPlaceholderText(
      "Run a command, or find a session or agent…",
    );
    await user.type(searchInput, "bash");
    expect(await screen.findByText("bash alpha")).toBeInTheDocument();

    const targetButton = screen.getByRole("button", { name: /Target project:/ });
    await user.click(targetButton);
    const filterInput = screen.getByPlaceholderText("Filter projects…");
    await user.type(filterInput, "beta");
    await user.click(screen.getByText("beta-project"));

    // The main search box should show the pre-picker query ("bash"), not
    // the picker's own leftover filter text ("beta") — and the launcher
    // list should reflect that restored query rather than sitting empty.
    const restoredInput = screen.getByPlaceholderText("Run a command, or find a session or agent…");
    expect(restoredInput).toHaveValue("bash");
    await screen.findByText("bash beta");
    expect(screen.queryByText("No matching agents, shells or scripts.")).not.toBeInTheDocument();
  });

  it("restores the pre-picker search query after closing the picker with Escape", async () => {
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
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

    const searchInput = await screen.findByPlaceholderText(
      "Run a command, or find a session or agent…",
    );
    await user.type(searchInput, "bash");
    await screen.findByText("bash alpha");

    const targetButton = screen.getByRole("button", { name: /Target project:/ });
    await user.click(targetButton);
    const filterInput = screen.getByPlaceholderText("Filter projects…");
    await user.type(filterInput, "beta");
    await user.keyboard("{Escape}");

    const restoredInput = screen.getByPlaceholderText("Run a command, or find a session or agent…");
    expect(restoredInput).toHaveValue("bash");
    expect(screen.getByText("bash alpha")).toBeInTheDocument();
  });
});

describe("CommandPalette -> default target follows the active pane", () => {
  const A: Project = { ...PROJECT, id: 1, name: "alpha-project", cwd: "/home/x/alpha" };
  const B: Project = { ...PROJECT, id: 2, name: "beta-project", cwd: "/home/x/beta" };

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(200, []))),
    );
    localStorage.clear();
    // Last launch was in A.
    localStorage.setItem("crs.lastLaunchProjectId", "1");
    useDashboardStore.setState({
      projects: [A, B],
      sessions: [makeSession({ id: 9, projectId: 2, status: "active" })],
      workspaces: [],
      settings: DEFAULT_SETTINGS,
      activePanelId: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useDashboardStore.setState({ activePanelId: null });
  });

  const renderGlobal = (onOpenBrowser = vi.fn()) =>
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
        onOpenBrowser={onOpenBrowser}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
      />,
    );

  const target = () => screen.getByRole("button", { name: /Target project:/ });

  it("targets the active session's project over the last-launched one", async () => {
    useDashboardStore.setState({ activePanelId: "session-9" });
    renderGlobal();
    expect(target()).toHaveTextContent("beta-project");
  });

  it("falls back to the last-launched project with no active pane", async () => {
    renderGlobal();
    expect(target()).toHaveTextContent("alpha-project");
  });

  it("falls back to the last-launched project when the active session is killed", async () => {
    useDashboardStore.setState({
      sessions: [makeSession({ id: 9, projectId: 2, status: "killed" })],
      activePanelId: "session-9",
    });
    renderGlobal();
    expect(target()).toHaveTextContent("alpha-project");
  });

  it("targets a project-scoped panel's project (github-<id>)", async () => {
    useDashboardStore.setState({ activePanelId: "github-2" });
    renderGlobal();
    expect(target()).toHaveTextContent("beta-project");
  });

  it("runs the Preview command against the active session's project", async () => {
    const onOpenBrowser = vi.fn();
    const user = userEvent.setup();
    useDashboardStore.setState({ activePanelId: "session-9" });
    renderGlobal(onOpenBrowser);
    await user.type(await screen.findByPlaceholderText(/Run a command/), "preview");
    await user.click(await screen.findByText(/^Open browser: preview…$/));
    expect(onOpenBrowser).toHaveBeenCalledWith(2);
  });
});

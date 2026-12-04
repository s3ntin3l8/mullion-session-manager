// @vitest-environment jsdom
// The palette's Sessions/Workspaces search (U2). Split out of
// CommandPalette.test.tsx (#3699).
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CommandPalette } from "./CommandPalette.js";
import { useDashboardStore } from "./store/index.js";
import type { Launcher, Project, Session } from "./api/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { makeWorkspace } from "./test/fixtures.js";
import { PROJECT } from "./test/commandPaletteFixtures.js";

// U2 (audit finding: "⌘K is a launcher, not a switcher") — the Sessions and
// Workspaces result groups, plus the flattened keyboard nav across all three
// groups (Sessions -> Workspaces -> Launchers).
describe("CommandPalette -> Sessions/Workspaces search (U2)", () => {
  const LAUNCHER: Launcher = { id: "agent:bash", kind: "shell", title: "bash", command: "bash" };

  // Same full-shape fixture convention as SessionRow.test.tsx's own
  // makeSession — Session has no optional fields, so every test that wants a
  // session in the store needs the complete object, not just the few fields
  // the assertion cares about.
  function makeSession(overrides: Partial<Session> = {}): Session {
    return {
      id: 1,
      projectId: PROJECT.id,
      parentSessionId: null,
      name: null,
      nameLocked: false,
      command: "claude code",
      cwd: null,
      env: null,
      kind: "terminal",
      status: "active",
      // Issue #1727 — the session's host: the raw column (null = inherits
      // its project's) and the resolved one the host badge shows.
      hostId: null,
      resolvedHostId: "local",
      // Issue #1852 — the placement decision's own words; null when
      // nothing was decided here (a test session's default).
      placementReason: null,
      createdAt: "",
      lastAttachedAt: null,
      alive: true,
      subscriberCount: 0,
      activity: "idle",
      lastActivityAt: null,
      liveCwd: null,
      previewBranch: null,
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
      sessionStatusAttentionRequired: false,
      hookEmits: [],
      pendingDevServerPort: null,
      outstandingBackgroundTasks: [],
      ...overrides,
    };
  }

  function mockFetch(opts: { onCreateSession?: (body: unknown) => void } = {}) {
    return vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/actions")) return Promise.resolve(jsonResponse(200, [LAUNCHER]));
      if (url.includes("/urls")) return Promise.resolve(jsonResponse(200, []));
      if (url.endsWith("/api/sessions") && init?.method === "POST") {
        opts.onCreateSession?.(JSON.parse(String(init.body)));
        return Promise.resolve(
          jsonResponse(201, {
            id: 999,
            projectId: PROJECT.id,
            command: "bash",
            cwd: null,
            env: null,
            status: "active",
            // Issue #1727 — the session's host: the raw column (null = inherits
            // its project's) and the resolved one the host badge shows.
            hostId: null,
            resolvedHostId: "local",
            // Issue #1852 — the placement decision's own words; null when
            // nothing was decided here (a test session's default).
            placementReason: null,
          }),
        );
      }
      // createSession refreshes the session list afterward (store.ts).
      if (url.startsWith("/api/sessions")) return Promise.resolve(jsonResponse(200, []));
      return Promise.reject(new Error(`unhandled fetch in test: ${url}`));
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("surfaces a matching session and opens the existing pane on click, not a new one", async () => {
    const session = makeSession({ id: 42, name: "hotfix runner", liveBranch: "fix/thing" });
    useDashboardStore.setState({ projects: [PROJECT], sessions: [session], workspaces: [] });
    vi.stubGlobal("fetch", mockFetch());
    const onOpenSession = vi.fn();
    useDashboardStore.setState({ launcherRequest: null });
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={onOpenSession}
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
    await user.type(screen.getByPlaceholderText(/Run a command/), "hotfix");

    expect(await screen.findByText("Sessions")).toBeInTheDocument();
    // Matched on the session's own name plus its project and branch — same
    // precedence the CommandPalette.tsx matchingSessions comment documents.
    await user.click(screen.getByText("hotfix runner"));

    expect(onOpenSession).toHaveBeenCalledWith(session);
    // The whole point of this group: it opens the EXISTING pane, it never
    // goes through the create-a-new-session path.
    expect(useDashboardStore.getState().launcherRequest).toBeNull();
  });

  it("does not surface a killed or dock session", async () => {
    const killed = makeSession({ id: 2, name: "killed one", status: "killed" });
    const dock = makeSession({ id: 3, name: "dock monitor", kind: "dock" });
    const live = makeSession({ id: 4, name: "matchme live" });
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [killed, dock, live],
      workspaces: [],
    });
    vi.stubGlobal("fetch", mockFetch());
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

    await screen.findByText("New session…");
    await user.type(screen.getByPlaceholderText(/Run a command/), "match");

    await screen.findByText("matchme live");
    expect(screen.queryByText("killed one")).not.toBeInTheDocument();
    expect(screen.queryByText("dock monitor")).not.toBeInTheDocument();
  });

  it("in project scope, only surfaces sessions belonging to the current project (Hermes review, PR #581)", async () => {
    const OTHER_PROJECT: Project = { ...PROJECT, id: 6, name: "other-repo" };
    const here = makeSession({ id: 10, projectId: PROJECT.id, name: "matchme here" });
    const elsewhere = makeSession({
      id: 11,
      projectId: OTHER_PROJECT.id,
      name: "matchme elsewhere",
    });
    useDashboardStore.setState({
      projects: [PROJECT, OTHER_PROJECT],
      sessions: [here, elsewhere],
      workspaces: [],
    });
    vi.stubGlobal("fetch", mockFetch());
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

    await screen.findByText("New session…");
    await user.type(screen.getByPlaceholderText(/Run a command/), "match");

    // The target strip reads "Runs in mullion" for this scope, and the
    // launcher list itself is already fetched per-project — a session from
    // OTHER_PROJECT ranking above this project's own commands would
    // contradict that framing.
    await screen.findByText("matchme here");
    expect(screen.queryByText("matchme elsewhere")).not.toBeInTheDocument();
  });

  it("in global scope, surfaces sessions from any project", async () => {
    const OTHER_PROJECT: Project = { ...PROJECT, id: 6, name: "other-repo" };
    const elsewhere = makeSession({
      id: 12,
      projectId: OTHER_PROJECT.id,
      name: "matchme elsewhere",
    });
    useDashboardStore.setState({
      projects: [PROJECT, OTHER_PROJECT],
      sessions: [elsewhere],
      workspaces: [],
    });
    vi.stubGlobal("fetch", mockFetch());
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

    await screen.findByText("New session…");
    await user.type(screen.getByPlaceholderText(/Run a command/), "match");

    // Global scope's own project picker isn't bound to one project (unlike
    // "project" scope's "Runs in <project>" framing), so unlike the test
    // above, a session from a different project than whichever one the
    // target strip happens to default to should still surface — the
    // subtitle's project name is what disambiguates here.
    await screen.findByText("matchme elsewhere");
  });

  it("surfaces a matching workspace and switches to it on click, resetting viewMode out of Tasks", async () => {
    const workspace = makeWorkspace({ id: 9, name: "Release train" });
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [],
      workspaces: [workspace],
      activeWorkspaceId: null,
      // Issue: selecting a workspace from the palette while Tasks was open
      // used to leave this at "kanban" — the workspace really did switch,
      // just invisibly behind the Tasks board's own overlay.
      viewMode: "kanban",
    });
    vi.stubGlobal("fetch", mockFetch());
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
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

    await screen.findByText("New session…");
    await user.type(screen.getByPlaceholderText(/Run a command/), "release");

    expect(await screen.findByText("Workspaces")).toBeInTheDocument();
    await user.click(screen.getByText("Release train"));

    expect(useDashboardStore.getState().activeWorkspaceId).toBe(9);
    expect(useDashboardStore.getState().viewMode).toBe("list");
    expect(onClose).toHaveBeenCalled();
  });

  it("arrow-keys and Enter navigate Sessions -> Workspaces -> Launchers as one flattened list", async () => {
    const session = makeSession({ id: 5, name: "bashful session" });
    const workspace = makeWorkspace({ id: 3, name: "bashful workspace" });
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [session],
      workspaces: [workspace],
    });
    const onCreateSession = vi.fn();
    vi.stubGlobal("fetch", mockFetch({ onCreateSession }));
    const onOpenSession = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={onOpenSession}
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
    // Matches all three groups: the session/workspace names both contain
    // "bash", and "bash" is also the shell launcher's own title.
    await user.type(screen.getByPlaceholderText(/Run a command/), "bash");
    await screen.findByText("bashful session");
    await screen.findByText("bashful workspace");

    // Typing resets selection to index 0 -> the first Sessions row is
    // highlighted by default. Two ArrowDowns walk Sessions -> Workspaces ->
    // Launchers (one flattened index across all three groups), then
    // Enter should open the launcher on the bash command (#3054), not reopen
    // the session or switch the workspace.
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");

    expect(useDashboardStore.getState().launcherRequest?.target).toEqual({
      projectId: PROJECT.id,
      launcherId: "agent:bash",
    });
    expect(onCreateSession).not.toHaveBeenCalled();
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(useDashboardStore.getState().activeWorkspaceId).not.toBe(3);
  });

  it("Enter at the default (index 0) selection opens the session, not a launcher", async () => {
    // Same three-way match as the flattened-nav test above, but exercises
    // the "session" branch of the Enter switch directly (no arrow keys) —
    // that switch is the one place a wrong index/offset would silently pick
    // the wrong branch, and the flattened-nav test above only ever exercises
    // the "launcher" branch.
    const session = makeSession({ id: 5, name: "bashful session" });
    const workspace = makeWorkspace({ id: 3, name: "bashful workspace" });
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [session],
      workspaces: [workspace],
    });
    const onCreateSession = vi.fn();
    vi.stubGlobal("fetch", mockFetch({ onCreateSession }));
    const onOpenSession = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={onOpenSession}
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
    await user.type(screen.getByPlaceholderText(/Run a command/), "bash");
    await screen.findByText("bashful session");
    await screen.findByText("bashful workspace");

    await user.keyboard("{Enter}");

    expect(onOpenSession).toHaveBeenCalledWith(session);
    expect(onCreateSession).not.toHaveBeenCalled();
    expect(useDashboardStore.getState().activeWorkspaceId).not.toBe(3);
  });

  it("one ArrowDown then Enter switches to the workspace, not the session or a launcher", async () => {
    // Exercises the "workspace" branch of the same Enter switch — the
    // middle of the three flattened groups, so the one most likely to have
    // an off-by-one offset if matchingSessions.length were computed wrong.
    const session = makeSession({ id: 5, name: "bashful session" });
    const workspace = makeWorkspace({ id: 3, name: "bashful workspace" });
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [session],
      workspaces: [workspace],
      activeWorkspaceId: null,
      viewMode: "kanban",
    });
    const onCreateSession = vi.fn();
    vi.stubGlobal("fetch", mockFetch({ onCreateSession }));
    const onOpenSession = vi.fn();
    const user = userEvent.setup();
    render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={onOpenSession}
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
    await user.type(screen.getByPlaceholderText(/Run a command/), "bash");
    await screen.findByText("bashful session");
    await screen.findByText("bashful workspace");

    await user.keyboard("{ArrowDown}{Enter}");

    expect(useDashboardStore.getState().activeWorkspaceId).toBe(3);
    expect(useDashboardStore.getState().viewMode).toBe("list");
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(onCreateSession).not.toHaveBeenCalled();
  });

  it("does not show a Sessions or Workspaces group on an empty query", async () => {
    const session = makeSession({ id: 8, name: "idle session" });
    const workspace = makeWorkspace({ id: 6, name: "idle workspace" });
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [session],
      workspaces: [workspace],
    });
    vi.stubGlobal("fetch", mockFetch());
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

    expect(screen.queryByText("Sessions")).not.toBeInTheDocument();
    expect(screen.queryByText("Workspaces")).not.toBeInTheDocument();
    expect(screen.queryByText("idle session")).not.toBeInTheDocument();
    expect(screen.queryByText("idle workspace")).not.toBeInTheDocument();
  });

  // PR #810 — the palette's own two workspace-select sites (Enter and
  // click) used to call the store's `showWorkspace` directly, leaving a
  // phone/tablet sidebar overlay open behind the closing palette. Both must
  // route through `onShowWorkspace` when the caller (App.tsx) supplies one.
  it("calls onShowWorkspace, not just the store action, when selecting a workspace via Enter", async () => {
    const workspace = makeWorkspace({ id: 3, name: "bashful workspace" });
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [],
      workspaces: [workspace],
      activeWorkspaceId: null,
    });
    vi.stubGlobal("fetch", mockFetch());
    const onShowWorkspace = vi.fn();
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
        onShowWorkspace={onShowWorkspace}
      />,
    );

    await screen.findByText("New session…");
    await user.type(screen.getByPlaceholderText(/Run a command/), "bashful");
    await screen.findByText("bashful workspace");
    await user.keyboard("{Enter}");

    expect(onShowWorkspace).toHaveBeenCalledWith(3);
  });

  it("calls onShowWorkspace when clicking a workspace search result", async () => {
    const workspace = makeWorkspace({ id: 4, name: "clickable workspace" });
    useDashboardStore.setState({
      projects: [PROJECT],
      sessions: [],
      workspaces: [workspace],
      activeWorkspaceId: null,
    });
    vi.stubGlobal("fetch", mockFetch());
    const onShowWorkspace = vi.fn();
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
        onShowWorkspace={onShowWorkspace}
      />,
    );

    await screen.findByText("New session…");
    await user.type(screen.getByPlaceholderText(/Run a command/), "clickable");
    await user.click(await screen.findByText("clickable workspace"));

    expect(onShowWorkspace).toHaveBeenCalledWith(4);
  });
});

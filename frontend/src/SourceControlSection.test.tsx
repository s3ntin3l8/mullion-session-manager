// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SourceControlSection } from "./SourceControlSection.js";
import { useDashboardStore } from "./store/index.js";
import { api, LOCAL_HOST_ID } from "./api/index.js";
import type { GitStatus, Project, Session } from "./api/index.js";
import type * as ApiModule from "./api/index.js";
import { pickDropdownOption } from "./test/dropdown.js";
import { makeHost } from "./test/fixtures.js";

// Uses the real zustand store (seeded via setState), same pattern as
// SavedUrlModal.test.tsx — the component itself writes to the store
// directly (useDashboardStore.setState in handleFetch), so a selector-mock
// would diverge from what's actually being exercised.
vi.mock("./api/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      postProjectGitFetch: vi.fn().mockResolvedValue({ success: true }),
      postProjectGitPull: vi.fn().mockResolvedValue({ pulled: true }),
      getProjectGitStatus: vi.fn(),
      getProjectGitFileDiff: vi.fn(),
    },
  };
});

function makeProject(overrides: Partial<Project>): Project {
  return {
    id: 1,
    name: "demo",
    cwd: "/home/x/demo",
    hostId: LOCAL_HOST_ID,
    placement: "pinned",
    hostCwds: {},
    devServerUrl: null,
    detectedDevServerPort: null,
    currentBranch: null,
    autoFetch: null,
    ruleFiles: [],
    defaultAgent: null,
    defaultReviewAgent: null,
    mergeOnApprove: null,
    pushTaskBranchOnFailure: false,
    autoApprove: null,
    allowCrossProjectSpawn: null,
    maxAutoReturnRounds: null,
    autoClaim: null,
    maxConcurrentTasks: null,
    conventionalCommitTitles: null,
    autoTagRelease: null,
    injectAgentGuide: null,
    injectProjectBriefing: null,
    injectWorkflowConventions: null,
    suppressConventionsInjectionAfterScaffold: null,
    conventionsHash: null,
    conventionsDrifted: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function statusWith(overrides: Partial<GitStatus>): GitStatus {
  return {
    branch: "main",
    hash: "abc1234",
    ahead: 0,
    behind: 0,
    files: [],
    isClean: true,
    hasConflicts: false,
    ...overrides,
  };
}

const BASE_SESSION_FIELDS = {
  parentSessionId: null,
  command: "claude",
  name: null,
  nameLocked: false,
  cwd: null,
  env: null,
  liveCwd: null,
  previewBranch: null,
  kind: "terminal" as const,
  status: "active" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastAttachedAt: "2026-01-01T00:00:00.000Z",
  alive: true,
  subscriberCount: 1,
  activity: "working" as const,
  lastActivityAt: Date.now(),
  attention: false,
  attentionAt: null,
  lastTitle: null,
  gateState: "idle" as const,
  gates: [],
  gatePrompt: null,
  promoteState: "idle" as const,
  promoteSummary: null,
  promoteSuggestedBaseRef: null,
  permissionState: "idle" as const,
  planState: "idle" as const,
  errorState: "idle" as const,
  endedReason: null,
  liveBranch: null,
  exitCode: null,
  attentionKind: null,
  errorDetail: null,
  lastAssistantMessage: null,
  currentTodo: null,
  compactState: "idle" as const,
  subagentCount: 0,
  subagents: [],
  elicitationState: "idle" as const,
  elicitationServer: null,
  lastTurnEndedAt: null,
  stateRestored: true,
  staleHooks: false,
  restoredVersion: null,
  sessionStatus: "idle" as const,
  // Issue #1727 — the session's host: the raw column (null = inherits its
  // project's) and the resolved one the host badge shows.
  hostId: null,
  resolvedHostId: "local",
  // Issue #1852 — the placement decision's own words; null when
  // nothing was decided here (a test session's default).
  placementReason: null,
  sessionStatusSeverity: "dormant" as const,
  sessionStatusDetail: null,
  hookEmits: [],
  pendingDevServerPort: null,
  outstandingBackgroundTasks: [],
  sessionStatusAttentionRequired: false,
};

function makeSession(overrides: Partial<Session>): Session {
  return { id: 1, projectId: 1, ...BASE_SESSION_FIELDS, ...overrides };
}

const PROJECT_A = makeProject({ id: 1, name: "project-a" });
const PROJECT_B = makeProject({ id: 2, name: "project-b" });
const PROJECT_C = makeProject({ id: 3, name: "project-c" });
const SESSION_IN_A = makeSession({ id: 10, projectId: PROJECT_A.id });
const SESSION_IN_C = makeSession({ id: 30, projectId: PROJECT_C.id });

afterEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useDashboardStore.setState({
    projects: [],
    sessions: [],
    activePanelId: null,
    gitStatuses: {},
  });
});

describe("SourceControlSection — embedded / controlled (right sidebar)", () => {
  it("pulls an extra checkout even when the primary checkout has no status", async () => {
    const project = { ...PROJECT_A, hostCwds: { box: "/remote/checkout" } };
    useDashboardStore.setState({
      projects: [project],
      hosts: [makeHost({ id: "box", name: "Build box", health: "online" })],
      gitStatuses: { [project.id]: null },
    });
    render(<SourceControlSection embedded projectId={project.id} onOpenGit={vi.fn()} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Pull on Build box" }));
    expect(api.postProjectGitPull).toHaveBeenCalledWith(project.id, { hostId: "box" });
    expect(await screen.findByRole("status")).toHaveTextContent("Pulled successfully.");
  });

  function seed() {
    useDashboardStore.setState({
      projects: [PROJECT_A, PROJECT_B],
      sessions: [],
      activePanelId: null,
      gitStatuses: {
        [PROJECT_A.id]: statusWith({ branch: "branch-a" }),
        [PROJECT_B.id]: statusWith({ branch: "branch-b" }),
      },
    });
  }

  it("embedded renders expanded with no collapsible header and ignores the persisted collapse flag", () => {
    seed();
    localStorage.setItem("crs.sourceControlCollapsed", "true");
    render(<SourceControlSection embedded onOpenGit={vi.fn()} />);

    expect(screen.queryByText("Source Control")).toBeNull();
    expect(screen.getByText("Working tree clean")).toBeTruthy();
  });

  it("a controlled projectId wins over follow/pin and hides the project dropdown", () => {
    seed();
    render(<SourceControlSection embedded projectId={PROJECT_B.id} onOpenGit={vi.fn()} />);

    expect(screen.getByText("branch-b")).toBeTruthy();
    expect(screen.queryByText("branch-a")).toBeNull();
    expect(screen.queryByText("Follow active panel")).toBeNull();
  });

  it("without a controlled projectId, embedded still shows its own project dropdown", () => {
    seed();
    render(<SourceControlSection embedded onOpenGit={vi.fn()} />);

    expect(screen.getByText("Follow active panel")).toBeTruthy();
  });
});

describe("SourceControlSection (issue #433 scope B)", () => {
  it("is collapsed by default — header renders, body does not", () => {
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({}) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);

    expect(screen.getByText("Source Control")).toBeTruthy();
    expect(screen.queryByText("Working tree clean")).toBeNull();
  });

  // Issue #1893 — the header was a plain <div onClick>: a keyboard user
  // could not reach it at all, and a screen reader announced it as
  // unlabelled text. These pin the disclosure pattern the codebase had
  // already established.
  it("exposes the disclosure pattern on its header", () => {
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({}) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);

    const header = screen.getByText("Source Control").closest(".source-control-header");
    expect(header).toHaveAttribute("role", "button");
    expect(header).toHaveAttribute("tabindex", "0");
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(header).toHaveAttribute("aria-controls", "source-control-body");
  });

  it("toggles on Enter and on Space", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({}) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);

    const header = screen
      .getByText("Source Control")
      .closest(".source-control-header") as HTMLElement;
    header.focus();

    await user.keyboard("{Enter}");
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Working tree clean")).toBeTruthy();

    await user.keyboard(" ");
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Working tree clean")).toBeNull();
  });

  // Only Enter and Space activate a button — any other key must leave the
  // section alone, or a user typing in the search box elsewhere on the
  // page would collapse it.
  it("does not toggle on any other key", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({}) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);

    const header = screen
      .getByText("Source Control")
      .closest(".source-control-header") as HTMLElement;
    header.focus();

    await user.keyboard("a");
    await user.keyboard("{Escape}");
    await user.keyboard("{ArrowDown}");
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Working tree clean")).toBeNull();
  });

  // The body renders only when the header is expanded, so `aria-controls`
  // names an id that is absent while the header is collapsed — the house
  // pattern the sibling disclosure sites also follow. Pinning it means a
  // future change that always renders the body (or never does) has to
  // update this test on purpose.
  it("names a body id that exists only while it is expanded", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({}) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);

    const header = screen
      .getByText("Source Control")
      .closest(".source-control-header") as HTMLElement;
    const controlledId = header.getAttribute("aria-controls");
    expect(controlledId).toBe("source-control-body");

    // Collapsed: the id the header points at is not in the document.
    expect(document.getElementById(controlledId!)).toBeNull();

    header.focus();
    await user.keyboard("{Enter}");
    expect(document.getElementById(controlledId!)).not.toBeNull();
  });

  it("renders nothing when there are no projects", () => {
    useDashboardStore.setState({ projects: [], sessions: [], activePanelId: null });
    const { container } = render(<SourceControlSection onOpenGit={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it("shows 'Working tree clean' for a clean project, and the file list for a dirty one", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: {
        [PROJECT_A.id]: statusWith({
          isClean: false,
          files: [{ path: "src/foo.ts", status: "M" }],
        }),
      },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));

    expect(screen.getByText("src/foo.ts")).toBeTruthy();
    expect(screen.queryByText("Working tree clean")).toBeNull();
  });

  it("clicking a changed file expands its inline diff", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getProjectGitFileDiff).mockResolvedValue({
      patch: "@@ -1 +1 @@\n-old\n+new\n",
    });
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: {
        [PROJECT_A.id]: statusWith({
          isClean: false,
          files: [{ path: "src/foo.ts", status: "M" }],
        }),
      },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));
    await user.click(screen.getByText("src/foo.ts"));

    await waitFor(() =>
      expect(api.getProjectGitFileDiff).toHaveBeenCalledWith(1, "src/foo.ts", undefined),
    );
    await waitFor(() => expect(screen.getByText("+new")).toBeTruthy());
  });

  it("Fetch calls fetchProjectGit and the direct getProjectGitStatus, not the batch refresh", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getProjectGitStatus).mockResolvedValue(statusWith({ behind: 4 }));
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({}) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));
    await user.click(screen.getByText(/Fetch/));

    await waitFor(() =>
      expect(api.postProjectGitFetch).toHaveBeenCalledWith(PROJECT_A.id, undefined),
    );
    await waitFor(() =>
      expect(api.getProjectGitStatus).toHaveBeenCalledWith(PROJECT_A.id, { fresh: true }),
    );
    await waitFor(() =>
      expect(useDashboardStore.getState().gitStatuses[PROJECT_A.id]?.behind).toBe(4),
    );
  });

  it("Open Source Control calls onOpenGit with the current project id", async () => {
    const user = userEvent.setup();
    const onOpenGit = vi.fn();
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({}) },
    });
    render(<SourceControlSection onOpenGit={onOpenGit} />);
    await user.click(screen.getByText("Source Control"));
    await user.click(screen.getByText("Open Source Control"));

    expect(onOpenGit).toHaveBeenCalledWith(PROJECT_A.id);
  });

  it("sums ahead/behind across all projects for the sticky header total, skipping null entries", () => {
    useDashboardStore.setState({
      projects: [PROJECT_A, PROJECT_B, PROJECT_C],
      sessions: [],
      activePanelId: null,
      gitStatuses: {
        [PROJECT_A.id]: statusWith({ ahead: 1, behind: 2 }),
        [PROJECT_B.id]: statusWith({ ahead: 0, behind: 3 }),
        [PROJECT_C.id]: null,
      },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);

    expect(screen.getByText("↑1")).toBeTruthy();
    expect(screen.getByText("↓5")).toBeTruthy();
  });

  it("a pin survives the active panel moving to a different project, and 'Follow active panel' releases it", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      projects: [PROJECT_A, PROJECT_B, PROJECT_C],
      sessions: [SESSION_IN_A, SESSION_IN_C],
      activePanelId: `session-${SESSION_IN_A.id}`,
      gitStatuses: {
        [PROJECT_A.id]: statusWith({ branch: "branch-a" }),
        [PROJECT_B.id]: statusWith({ branch: "branch-b" }),
        [PROJECT_C.id]: statusWith({ branch: "branch-c" }),
      },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));

    expect(screen.getByText("branch-a")).toBeTruthy();

    const select = screen.getByRole("combobox");
    pickDropdownOption(select, String(PROJECT_B.id));
    expect(screen.getByText("branch-b")).toBeTruthy();

    act(() => {
      useDashboardStore.setState({ activePanelId: `session-${SESSION_IN_C.id}` });
    });
    expect(screen.getByText("branch-b")).toBeTruthy();

    pickDropdownOption(select, "__follow__");
    expect(screen.getByText("branch-c")).toBeTruthy();
  });

  it("shows a plain 'not a repo' label for a local project, but an honest ambiguous one for a remote-hosted project", async () => {
    const user = userEvent.setup();
    const remoteProject = makeProject({ id: 4, name: "remote-proj", hostId: "some-remote-host" });
    useDashboardStore.setState({
      projects: [remoteProject],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [remoteProject.id]: null },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));

    expect(screen.getByText("Not a git repository, or the host is unreachable.")).toBeTruthy();
    expect(screen.queryByText("Not a git repository.")).toBeNull();
  });

  it("shows the backend's reason when git status failed on a real repo (issue #1602)", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: null },
      gitProblems: {
        [PROJECT_A.id]: {
          reason: "bare-repo",
          message: "This checkout is configured as a bare repository (core.bare = true)",
        },
      },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));

    expect(screen.getByText(/configured as a bare repository/)).toBeTruthy();
    expect(screen.queryByText("Not a git repository.")).toBeNull();
    useDashboardStore.setState({ gitProblems: {} });
  });

  it("keeps the last known status but explains a new git failure (issue #1602)", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({ branch: "stale-branch" }) },
      gitProblems: { [PROJECT_A.id]: { reason: "timeout", message: "git status timed out" } },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));

    expect(screen.getByText("stale-branch")).toBeTruthy();
    expect(screen.getByText(/Showing the last known status\. git status timed out/)).toBeTruthy();
    useDashboardStore.setState({ gitProblems: {} });
  });

  it("releases a pinned project id when that project is deleted, falling through to another project", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      projects: [PROJECT_A, PROJECT_B],
      sessions: [],
      activePanelId: null,
      gitStatuses: {
        [PROJECT_A.id]: statusWith({ branch: "branch-a" }),
        [PROJECT_B.id]: statusWith({ branch: "branch-b" }),
      },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));

    const select = screen.getByRole("combobox");
    pickDropdownOption(select, String(PROJECT_B.id));
    expect(screen.getByText("branch-b")).toBeTruthy();

    // The pinned project disappears from the store — e.g. deleted.
    act(() => {
      useDashboardStore.setState({ projects: [PROJECT_A] });
    });

    expect(screen.getByText("branch-a")).toBeTruthy();
    expect(screen.queryByText("branch-b")).toBeNull();
  });

  it("disables the Pull button when behind is 0", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({ behind: 0 }) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));

    const pullButton = screen.getByRole("button", { name: /Pull/ });
    expect(pullButton).toBeDisabled();
  });

  it("enables the Pull button when behind > 0 and calls postProjectGitPull on click", async () => {
    const user = userEvent.setup();
    vi.mocked(api.postProjectGitPull).mockResolvedValue({ pulled: true });
    vi.mocked(api.getProjectGitStatus).mockResolvedValue(statusWith({ behind: 0 }));

    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({ behind: 3 }) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));

    const pullButton = screen.getByRole("button", { name: /Pull/ });
    expect(pullButton).not.toBeDisabled();

    await user.click(pullButton);
    await waitFor(() =>
      expect(api.postProjectGitPull).toHaveBeenCalledWith(PROJECT_A.id, undefined),
    );
    await waitFor(() =>
      expect(api.getProjectGitStatus).toHaveBeenCalledWith(PROJECT_A.id, { fresh: true }),
    );
  });

  it("renders pull error when pull returns a refusal reason", async () => {
    const user = userEvent.setup();
    vi.mocked(api.postProjectGitPull).mockResolvedValue({
      pulled: false,
      reason: "not-fast-forward",
      detail: "Branch has diverged from upstream",
    });

    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({ behind: 1 }) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));

    const pullButton = screen.getByRole("button", { name: /Pull/ });
    await user.click(pullButton);

    expect(
      await screen.findByText("Branch has diverged from upstream (cannot fast-forward)."),
    ).toBeTruthy();
  });

  // Issue #1136 — a cold load whose restored dockview layout's active panel
  // derives to a project id that `projects` doesn't (yet) contain. This is
  // reachable in production whenever `sessions` populates before
  // `projects` does (a WS-driven refreshSessions() racing the initial
  // refreshProjects(), or a 429 leaving `projects` at `[]` until a later
  // poll succeeds — see store/slices/projects.ts and events.ts). Before the
  // fix, this threw synchronously out of render(): the "adopt derived id"
  // and "release id no longer in projects" adjustments (lines ~141-158)
  // both fire on every render because their predicates aren't disjoint when
  // the derived id is absent from `projects`, and render-phase re-renders
  // are synchronous so `projects` never has a chance to change — React
  // eventually bails out with "Too many re-renders."
  it("does not loop when the active panel derives to a project id missing from `projects` (session panel)", () => {
    const orphanSession = makeSession({ id: 999, projectId: 12345 });
    useDashboardStore.setState({
      projects: [],
      sessions: [orphanSession],
      activePanelId: `session-${orphanSession.id}`,
      gitStatuses: {},
    });

    expect(() => render(<SourceControlSection onOpenGit={vi.fn()} />)).not.toThrow();
    // No projects at all yet — same empty render as the "no projects" case.
    expect(screen.queryByText("Source Control")).toBeNull();
  });

  it("does not loop when the active panel derives to a project id missing from `projects` (project panel)", () => {
    useDashboardStore.setState({
      projects: [],
      sessions: [],
      activePanelId: "git-12345",
      gitStatuses: {},
    });

    expect(() => render(<SourceControlSection onOpenGit={vi.fn()} />)).not.toThrow();
    expect(screen.queryByText("Source Control")).toBeNull();
  });

  it("adopts the derived project once it actually appears in `projects`", () => {
    const orphanSession = makeSession({ id: 999, projectId: PROJECT_A.id });
    useDashboardStore.setState({
      projects: [],
      sessions: [orphanSession],
      activePanelId: `session-${orphanSession.id}`,
      gitStatuses: { [PROJECT_A.id]: statusWith({ branch: "branch-a" }) },
    });
    const { rerender } = render(<SourceControlSection onOpenGit={vi.fn()} />);
    expect(screen.queryByText("Source Control")).toBeNull();

    act(() => {
      useDashboardStore.setState({ projects: [PROJECT_A] });
    });
    rerender(<SourceControlSection onOpenGit={vi.fn()} />);
    expect(screen.getByText("Source Control")).toBeTruthy();
  });
});

// Audit finding 29 — the fetch's failure was console-only, while its
// SIBLING right next to it — the pull — sets a visible error. So a failed
// fetch was invisible and a failed pull was not.
describe("failed fetch (audit finding 29)", () => {
  it("shows the failure instead of swallowing it", async () => {
    const user = userEvent.setup();
    vi.mocked(api.postProjectGitFetch).mockRejectedValue(new Error("the remote said no"));
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({}) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));
    await user.click(screen.getByText(/Fetch/));

    await waitFor(() => {
      expect(screen.getByText(/the remote said no/)).toBeInTheDocument();
    });
  });

  it("clears a previous failure when the next fetch succeeds", async () => {
    const user = userEvent.setup();
    vi.mocked(api.postProjectGitFetch).mockRejectedValueOnce(new Error("the remote said no"));
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({}) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));
    await user.click(screen.getByText(/Fetch/));
    await waitFor(() => {
      expect(screen.getByText(/the remote said no/)).toBeInTheDocument();
    });

    vi.mocked(api.postProjectGitFetch).mockResolvedValue({ success: true });
    await user.click(screen.getByText(/Fetch/));
    await waitFor(() => {
      expect(screen.queryByText(/the remote said no/)).not.toBeInTheDocument();
    });
  });

  // The failure must be ANNOUNCED, not just drawn. The same class of
  // failure goes through ErrorText (role="alert") everywhere else in the
  // app — a bare <div> is silent to a screen reader, so the user only
  // finds out if they happen to be looking at that panel.
  it("announces the failure to assistive technology", async () => {
    const user = userEvent.setup();
    vi.mocked(api.postProjectGitFetch).mockRejectedValue(new Error("the remote said no"));
    useDashboardStore.setState({
      projects: [PROJECT_A],
      sessions: [],
      activePanelId: null,
      gitStatuses: { [PROJECT_A.id]: statusWith({}) },
    });
    render(<SourceControlSection onOpenGit={vi.fn()} />);
    await user.click(screen.getByText("Source Control"));
    await user.click(screen.getByText(/Fetch/));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("the remote said no");
    });
  });
});

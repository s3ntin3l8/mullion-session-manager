// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DockviewApi, DockviewPanelApi } from "dockview";
import type { Project, Session } from "./api/index.js";
import { PaneActionsMenu } from "./PaneActionsMenu.js";
import { makeProject, makeSession } from "./test/fixtures.js";

const setSessionWatchPr = vi.fn().mockResolvedValue(undefined);
const reportError = vi.fn();

let session: Session;
let projects: Project[];
let sessionGitStatuses: Record<number, { branch?: string | null } | null>;
let prsByProject: Record<number, { prs: Array<{ number: number; headBranch: string }> }>;
let tasks: Array<{
  sessionId: number | null;
  reviewSessionId: number | null;
  prNumber: number | null;
}>;

vi.mock("./panelUtils.js", () => ({
  openTimelinePanel: vi.fn(),
  openBrowserPanePanel: vi.fn(),
  openOrFocusSessionPanel: vi.fn(),
  balanceSiblingsOf: vi.fn(),
  canBalanceSiblingsOf: vi.fn().mockReturnValue(false),
  otherTiledGroups: vi.fn().mockReturnValue([]),
}));

vi.mock("./api/index.js", () => ({
  api: {
    getProjectGitBranches: vi.fn(),
    listQueuedPrompts: vi.fn().mockResolvedValue({ messages: [] }),
  },
}));

function storeState() {
  return {
    sessions: [session],
    projects,
    deleteSession: vi.fn(),
    theme: "dark",
    settings: {
      sessions: { confirmBeforeKill: false },
      layoutMode: "desktop",
    },
    promoteSession: vi.fn(),
    declinePromote: vi.fn().mockResolvedValue(undefined),
    requestSplit: vi.fn(),
    mutedSessionIds: [],
    toggleSessionMute: vi.fn(),
    sessionGitStatuses,
    prsByProject,
    tasks,
    setSessionWatchPr,
    reportError,
  };
}

vi.mock("./store/index.js", () => {
  const useDashboardStore = (selector: (s: unknown) => unknown) => selector(storeState());
  useDashboardStore.getState = () => storeState();
  return { useDashboardStore };
});

const CONTAINER_API = { __marker: "containerApi" } as unknown as DockviewApi;

function makeApi(): DockviewPanelApi {
  return {
    id: "session-1",
    title: "claude code",
    close: vi.fn(),
  } as unknown as DockviewPanelApi;
}

describe("PaneActionsMenu — Watch pull request (#3983)", () => {
  const openMenu = async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );
    await user.click(screen.getByTitle("More…"));
    return { user, unmount };
  };

  beforeEach(() => {
    projects = [makeProject({ id: 1, name: "demo", cwd: "/repo", currentBranch: "feat/watch" })];
    sessionGitStatuses = {};
    prsByProject = {
      1: { prs: [{ number: 42, headBranch: "feat/watch" }] },
    };
    tasks = [];
    session = makeSession({ id: 1, projectId: 1, canQueuePrompts: true, liveBranch: "feat/watch" });
    setSessionWatchPr.mockReset();
    setSessionWatchPr.mockResolvedValue(undefined);
    reportError.mockClear();
  });

  it("hides the item for non-agent sessions, sessions without a matching PR, and Task Master sessions", async () => {
    session = makeSession({
      id: 1,
      projectId: 1,
      canQueuePrompts: false,
      liveBranch: "feat/watch",
    });
    let view = await openMenu();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Watch pull request" })).toBeNull();
    view.unmount();

    session = makeSession({
      id: 1,
      projectId: 1,
      canQueuePrompts: true,
      liveBranch: "other-branch",
    });
    projects = [makeProject({ id: 1, name: "demo", cwd: "/repo", currentBranch: "other-branch" })];
    view = await openMenu();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Watch pull request" })).toBeNull();
    view.unmount();

    projects = [makeProject({ id: 1, name: "demo", cwd: "/repo", currentBranch: "feat/watch" })];
    session = makeSession({
      id: 1,
      projectId: 1,
      canQueuePrompts: true,
      liveBranch: "feat/watch",
      taskId: 7,
    });
    view = await openMenu();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Watch pull request" })).toBeNull();
    view.unmount();

    session = makeSession({ id: 1, projectId: 1, canQueuePrompts: true, liveBranch: "feat/watch" });
    tasks = [{ sessionId: session.id, reviewSessionId: null, prNumber: 42 }];
    view = await openMenu();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Watch pull request" })).toBeNull();
    view.unmount();
  });

  it("renders a checkable menu item that toggles setSessionWatchPr", async () => {
    const view1 = await openMenu();
    const item = screen.getByRole("menuitemcheckbox", { name: "Watch pull request" });
    expect(item).toHaveAttribute("aria-checked", "false");
    await view1.user.click(item);
    expect(setSessionWatchPr).toHaveBeenCalledWith(session.id, true);
    view1.unmount();

    session = { ...session, watchPr: true };
    const view2 = await openMenu();
    const checked = screen.getByRole("menuitemcheckbox", { name: "Watch pull request" });
    expect(checked).toHaveAttribute("aria-checked", "true");
    await view2.user.click(checked);
    expect(setSessionWatchPr).toHaveBeenCalledWith(session.id, false);
    view2.unmount();
  });

  it("keeps the item available to stop watching when watchPr is true and no PR matches", async () => {
    projects = [makeProject({ id: 1, name: "demo", cwd: "/repo", currentBranch: "other-branch" })];
    session = makeSession({
      id: 1,
      projectId: 1,
      canQueuePrompts: true,
      liveBranch: "other-branch",
      watchPr: true,
    });
    const { user } = await openMenu();
    const item = screen.getByRole("menuitemcheckbox", { name: "Watch pull request" });
    expect(item).toHaveAttribute("aria-checked", "true");
    expect(item).toHaveAttribute("title", "Stop watching");
    await user.click(item);
    expect(setSessionWatchPr).toHaveBeenCalledWith(session.id, false);
  });

  it("reports an error when setSessionWatchPr rejects", async () => {
    setSessionWatchPr.mockRejectedValueOnce(new Error("boom"));
    const { user } = await openMenu();
    await user.click(screen.getByRole("menuitemcheckbox", { name: "Watch pull request" }));
    await waitFor(() =>
      expect(reportError).toHaveBeenCalledWith("Could not update pull request watch.", "boom"),
    );
  });
});

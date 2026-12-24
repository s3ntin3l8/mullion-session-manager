// @vitest-environment jsdom
// #4381 — back from a PR or an issue returns to the Tasks screen it was opened
// from: the board, the Tasks list, or a task's detail.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { RightSidebar } from "./RightSidebar.js";
import { TaskCard } from "../unified-board/TaskCard.js";
import { resetPhoneBackStackForTests } from "../hooks/usePhoneBackStack.js";
import { useDashboardStore } from "../store/index.js";
import type { LayoutTier } from "../lib/layoutTier.js";
import type { GitHubPRsStatus, Project } from "../api/index.js";
import { makeTask } from "../test/fixtures.js";

const PROJECTS = [
  { id: 1, name: "demo", cwd: "/x/demo", hostId: "local" },
  { id: 2, name: "other", cwd: "/x/other", hostId: "local" },
] as Project[];

// One task in the followed project (1) and one in another (2).
const HERE = makeTask({
  id: 7,
  projectId: 1,
  status: "in_progress",
  title: "Fix focus",
  issueNumber: 9,
  htmlUrl: "https://github.com/o/r/issues/9",
  prNumber: 5,
  prUrl: "https://github.com/o/r/pull/5",
});
const THERE = makeTask({
  id: 8,
  projectId: 2,
  status: "in_progress",
  title: "Elsewhere",
  issueNumber: 10,
  prNumber: 6,
});

const actions = {
  onOpenGit: vi.fn(),
  onOpenFileEditor: vi.fn(),
  onOpenFile: vi.fn(),
  onOpenAgentRules: vi.fn(),
  onOpenProjectBriefing: vi.fn(),
  onOpenProjectSetup: vi.fn(),
  onOpenDockConfig: vi.fn(),
  onOpenSkills: vi.fn(),
  onOpenTasks: vi.fn(),
  onOpenDevice: vi.fn(),
  onPopOutDevice: vi.fn(),
  onOpenRailBrowser: vi.fn(),
  onOpenSettings: vi.fn(),
};

const NO_PRS = { prs: [] } as unknown as GitHubPRsStatus;
const store = () => useDashboardStore.getState();
const popBack = () => act(() => void window.dispatchEvent(new PopStateEvent("popstate")));
function renderSidebar(tier: LayoutTier = "phone") {
  return render(<RightSidebar tier={tier} actions={actions} />);
}
function headerBack() {
  const slot = document.querySelector<HTMLElement>(".right-sidebar-detail-slot")!;
  act(() => void fireEvent.click(within(slot).getByRole("button", { name: "Back" })));
}
const click = (el: Element) => act(() => void fireEvent.click(el));

type Kind = "pr" | "issue";
const numberOf = (kind: Kind, task = HERE) => (kind === "pr" ? task.prNumber! : task.issueNumber!);
const openDetail = (kind: Kind, task = HERE, back?: { kind: "task"; taskId: number }) =>
  act(() =>
    kind === "pr"
      ? store().openRightSidebarPr(task.projectId, task.prNumber!, back)
      : store().openRightSidebarIssue(task.projectId, task.issueNumber!, back),
  );
const openTask = (id: number) => act(() => store().openRightSidebarTask(id));
// The Tasks view reached through the mode bar, then its own controls.
const openList = () => act(() => store().openRightSidebarView("tasks"));
const listChip = (kind: Kind) =>
  click(
    screen.getByRole("button", {
      name: kind === "pr" ? `PR #${HERE.prNumber}` : `Issue #${HERE.issueNumber}`,
    }),
  );
const listRow = () => click(screen.getByText(/Fix focus/));

function expectDetail(kind: Kind, task = HERE) {
  const map = kind === "pr" ? store().githubOpenPrByProject : store().githubOpenIssueByProject;
  expect(store().rightSidebarView).toBe("github");
  expect(map[task.projectId]).toBe(numberOf(kind, task));
}
function expectTask(task = HERE) {
  expect(store().rightSidebarOpen).toBe(true);
  expect(store().rightSidebarView).toBe("tasks");
  expect(store().selectedTaskId).toBe(task.id);
}
function expectList() {
  expect(store().rightSidebarOpen).toBe(true);
  expect(store().rightSidebarView).toBe("tasks");
  expect(store().selectedTaskId).toBeNull();
  expect(screen.getByRole("searchbox", { name: "Search tasks" })).toBeInTheDocument();
}
const expectClosed = () => expect(store().rightSidebarOpen).toBe(false);

beforeEach(() => {
  localStorage.clear();
  resetPhoneBackStackForTests();
  vi.spyOn(window.history, "pushState").mockImplementation(() => {});
  vi.spyOn(window.history, "back").mockImplementation(() => {});
  // The GitHub details stay loading: their header, Back included, is all these need.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => {})),
  );
  useDashboardStore.setState({
    projects: PROJECTS,
    sessions: [],
    activePanelId: null,
    viewMode: "kanban",
    crossLinkReturn: null,
    rightSidebarView: "git",
    rightSidebarOpen: false,
    rightSidebarProjectRequest: null,
    followedProjectId: null,
    sidebarProjectId: null,
    tasksListUi: null,
    selectedTaskId: null,
    sidebarHistory: [],
    githubOpenPrByProject: {},
    githubOpenIssueByProject: {},
    // Enough for the GitHub view to render its drill-in instead of "Loading…".
    prsByProject: { 1: NO_PRS, 2: NO_PRS },
    taskMasterEnabled: true,
    tasks: [HERE, THERE],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetPhoneBackStackForTests();
  useDashboardStore.setState({
    projects: [],
    tasks: [],
    rightSidebarOpen: false,
    selectedTaskId: null,
  });
});

describe.each([
  ["the back gesture", popBack],
  ["the header's arrow", headerBack],
])("back on the phone, by %s", (_name, back) => {
  describe.each(["pr", "issue"] as const)("%s", (kind) => {
    it.each([
      ["the followed project", HERE],
      ["another project", THERE],
    ])("board card → detail closes the view (%s)", (_p, task) => {
      renderSidebar();
      openDetail(kind, task);
      expectDetail(kind, task);
      back();
      expectClosed();
    });

    it("Tasks list → detail returns to the list", () => {
      renderSidebar();
      openList();
      listChip(kind);
      expectDetail(kind);
      back();
      expectList();
      popBack();
      expectClosed();
    });

    it("Tasks list → task → detail unwinds to the task, then the list", () => {
      renderSidebar();
      openList();
      listRow();
      openDetail(kind, HERE, { kind: "task", taskId: HERE.id });
      back();
      expectTask();
      back();
      expectList();
      popBack();
      expectClosed();
    });

    it.each([
      ["the followed project", HERE],
      ["another project", THERE],
    ])("board card → task → detail unwinds to the task, then the board (%s)", (_p, task) => {
      renderSidebar();
      openTask(task.id);
      openDetail(kind, task, { kind: "task", taskId: task.id });
      back();
      expectTask(task);
      back();
      expectClosed();
    });
  });

  it.each([
    ["the followed project", HERE],
    ["another project", THERE],
  ])("board card → task returns to the board (%s)", (_p, task) => {
    renderSidebar();
    openTask(task.id);
    back();
    expectClosed();
  });

  it.each([
    ["the followed project", HERE],
    ["another project", THERE],
  ])("unwinds board → task → PR → task → issue one step at a time (%s)", (_p, task) => {
    const second = { ...task, id: 11, issueNumber: 30 };
    useDashboardStore.setState({ tasks: [HERE, THERE, second] });
    renderSidebar();
    openTask(task.id);
    openDetail("pr", task, { kind: "task", taskId: task.id });
    act(() =>
      store().openRightSidebarTask(second.id, {
        kind: "pr",
        projectId: task.projectId,
        number: task.prNumber!,
      }),
    );
    openDetail("issue", second, { kind: "task", taskId: second.id });
    back();
    expectTask(second);
    back();
    expectDetail("pr", task);
    back();
    expectTask(task);
    back();
    expectClosed();
  });

  it("a PR opened from the GitHub view's own list goes back to that list", () => {
    renderSidebar();
    act(() => store().openRightSidebarView("github"));
    act(() => store().setGithubOpenPr(1, 5));
    back();
    expect(store().rightSidebarOpen).toBe(true);
    expect(store().rightSidebarView).toBe("github");
    expect(store().githubOpenPrByProject[1]).toBeNull();
  });

  it("board PR → task → back → back closes: the PR is still the entry point", () => {
    renderSidebar();
    openDetail("pr");
    act(() => store().openRightSidebarTask(HERE.id, { kind: "pr", projectId: 1, number: 5 }));
    back();
    expectDetail("pr");
    back();
    expectClosed();
  });
});

describe("opening on the phone", () => {
  it("never shows the GitHub view without its detail", () => {
    renderSidebar();
    openList();
    const bare: unknown[] = [];
    const stop = useDashboardStore.subscribe((s) => {
      if (s.rightSidebarView === "github" && s.githubOpenPrByProject[1] == null) bare.push(s);
    });
    openDetail("pr");
    stop();
    expect(bare).toEqual([]);
  });

  it.each(["pr", "issue"] as const)("through a board card's %s link", (kind) => {
    renderSidebar();
    const { container } = render(
      <TaskCard
        task={HERE}
        project={PROJECTS[0]}
        workerSession={null}
        reviewSession={null}
        theme="dark"
        taskMasterEnabled
        acceptsDrop={false}
        onOpen={() => {}}
        onOpenSession={() => {}}
        onReorder={() => {}}
        onDragBegin={() => {}}
        onDragFinish={() => {}}
      />,
    );
    const url = kind === "pr" ? HERE.prUrl : HERE.htmlUrl;
    click(container.querySelector(`a[href="${url}"]`)!);
    expectDetail(kind);
    popBack();
    expectClosed();
  });

  it("treats a task opened over another view's list, with no way back, as the entry point", () => {
    renderSidebar();
    act(() => store().openRightSidebarView("github"));
    openTask(HERE.id);
    popBack();
    expectClosed();
  });

  it("leaves a following picker following after Tasks list → task → back", () => {
    renderSidebar();
    openList();
    listRow();
    popBack();
    expectList();
    expect(store().rightSidebarProjectRequest).toBeNull();
  });
});

describe("back in a docked sidebar", () => {
  it("returns from a PR to the Tasks list with its chip and search text", () => {
    renderSidebar("desktop");
    openList();
    const chip = () => screen.getByRole("button", { name: /1 running/ });
    click(chip());
    act(
      () =>
        void fireEvent.change(screen.getByRole("searchbox", { name: "Search tasks" }), {
          target: { value: "focus" },
        }),
    );
    listChip("pr");
    headerBack();
    expectList();
    expect(screen.getByRole("searchbox", { name: "Search tasks" })).toHaveValue("focus");
    expect(chip()).toHaveAttribute("aria-pressed", "true");
  });

  it("returns to the list's own project after a PR of another project", () => {
    renderSidebar("desktop");
    openList();
    openDetail("pr", THERE);
    expect(store().sidebarProjectId).toBe(THERE.projectId);
    headerBack();
    expectList();
    expect(store().sidebarProjectId).toBe(HERE.projectId);
    expect(store().rightSidebarProjectRequest?.projectId).toBe(HERE.projectId);
    expect(screen.getByText(/Fix focus/)).toBeInTheDocument();
  });

  it("forgets the chip and search saved for a PR once the user moves on to another view", () => {
    renderSidebar("desktop");
    openList();
    act(
      () =>
        void fireEvent.change(screen.getByRole("searchbox", { name: "Search tasks" }), {
          target: { value: "focus" },
        }),
    );
    // Through the GitHub view, so the list has already saved them on its way out.
    act(() => store().openRightSidebarView("github"));
    act(() => store().openRightSidebarView("git"));
    openList();
    expect(screen.getByRole("searchbox", { name: "Search tasks" })).toHaveValue("");
  });

  it("forgets the chip and search once the user leaves for another view", () => {
    renderSidebar("desktop");
    openList();
    act(
      () =>
        void fireEvent.change(screen.getByRole("searchbox", { name: "Search tasks" }), {
          target: { value: "focus" },
        }),
    );
    act(() => store().openRightSidebarView("git"));
    openList();
    expect(screen.getByRole("searchbox", { name: "Search tasks" })).toHaveValue("");
  });

  it("stays open on the GitHub list after board card → PR → back", () => {
    renderSidebar("desktop");
    openDetail("pr");
    headerBack();
    expect(store().rightSidebarOpen).toBe(true);
    expect(store().rightSidebarView).toBe("github");
    expect(store().githubOpenPrByProject[1]).toBeNull();
  });
});

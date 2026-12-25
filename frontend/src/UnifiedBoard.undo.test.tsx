// @vitest-environment jsdom
// Issue #4490 — marking an epic, and Undo after a drop and after an action on
// several cards, through the board.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UnifiedBoard } from "./UnifiedBoard.js";
import { api } from "./api/index.js";
import type { Task } from "./api/index.js";
import { makeProject, makeTask } from "./test/fixtures.js";
import { boardStoreStubs, placeTask, pushUndo } from "./test/boardStoreStubs.js";
import { dropOnHalf } from "./test/dropLayout.js";

let tasks: Task[];
const refreshTasks = vi.fn(async () => {});
const refreshSessions = vi.fn(async () => {});
const pushToast = vi.fn();

function storeState() {
  return {
    ...boardStoreStubs,
    sessions: [],
    projects: [makeProject({ id: 1, name: "demo", priority: "high" })],
    tasks,
    tasksLoaded: true,
    tasksError: null,
    taskMasterEnabled: true,
    kanbanOrder: {},
    hideEndedSessions: false,
    selectedTaskId: null,
    theme: "dark",
    events: {},
    sessionGitStatuses: {},
    gitDiffStats: {},
    gitBranchesByProject: {},
    prsByProject: {},
    mutedSessionIds: [],
    settings: { sessions: { confirmBeforeKill: false } },
    refreshTasks,
    refreshSessions,
    pushToast,
  };
}

vi.mock("./store/index.js", () => {
  const useDashboardStore = (selector?: (s: unknown) => unknown) =>
    selector ? selector(storeState()) : storeState();
  useDashboardStore.getState = storeState;
  return { useDashboardStore };
});

const ready = (id: number, overrides: Partial<Task> = {}) =>
  makeTask({
    id,
    issueNumber: id,
    title: `task ${id}`,
    htmlUrl: `https://github.com/o/r/issues/${id}`,
    status: "ready",
    boardOrder: id,
    ...overrides,
  });
const inEpic: Partial<Task> = {
  parentIssueNumber: 100,
  parentIssueRepo: "o/r",
  parentIssueTitle: "Big epic",
};

const renderBoard = () => render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
const card = (title: string) => screen.getByText(title).closest<HTMLElement>(".task-card")!;
const drag = (id: number) => ({
  dataTransfer: {
    types: ["application/x-mullion-task"],
    getData: () => String(id),
    setData: vi.fn(),
  },
});

/** Takes the offered Undo and waits for the request. */
async function takeUndo(): Promise<void> {
  pushUndo.mock.lastCall![1]();
  await vi.waitFor(() => expect(api.undoTaskAction).toHaveBeenCalled());
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.spyOn(api, "undoTaskAction").mockResolvedValue({ restored: 1, skipped: 0, epicsSkipped: 0 });
});

describe("marking an epic on the board", () => {
  beforeEach(() => localStorage.setItem("crs.taskGroupBy", "epic"));

  it("marks it from the lane header and offers Undo", async () => {
    tasks = [ready(1, inEpic)];
    const mark = vi.spyOn(api, "markEpic").mockResolvedValue({ notice: null });
    renderBoard();
    await userEvent.setup().click(screen.getByRole("button", { name: "Do next" }));
    await vi.waitFor(() => expect(pushUndo).toHaveBeenCalled());
    const [repo, number, token] = mark.mock.calls[0]!;
    expect([repo, number]).toEqual(["o/r", 100]);
    await takeUndo();
    expect(api.undoTaskAction).toHaveBeenCalledWith(token);
  });

  it("shows the mark on the cards, what is left in Backlog, and removes it", async () => {
    tasks = [
      ready(1, { ...inEpic, epicDoNextAt: 5 }),
      ready(2, { ...inEpic, epicDoNextAt: 5, status: "backlog" }),
    ];
    const remove = vi.spyOn(api, "removeEpicMark").mockResolvedValue({ notice: null });
    renderBoard();
    expect(screen.getByText("1 left in Backlog")).toBeInTheDocument();
    expect(card("task 1")).toContainElement(screen.getByTitle("Epic #100 is marked Do next"));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Task actions: task 1" }));
    expect(screen.queryByRole("menuitem", { name: "Remove Do next" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Do next comes from epic #100" })).toBeVisible();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Remove Do next" }));
    expect(remove).toHaveBeenCalledWith("o/r", 100);
    expect(pushUndo).not.toHaveBeenCalled();
  });
});

describe("Undo on the board", () => {
  it("offers Undo after a drop, with the drop's own token, and says what stayed", async () => {
    tasks = [ready(1), ready(2)];
    vi.mocked(api.undoTaskAction).mockResolvedValue({ restored: 1, skipped: 2, epicsSkipped: 0 });
    renderBoard();
    fireEvent.dragStart(card("task 2"), drag(2));
    dropOnHalf(card("task 1"), drag(2).dataTransfer, "upper");
    await vi.waitFor(() => expect(pushUndo).toHaveBeenCalled());
    const token = (placeTask.mock.lastCall as unknown[])[2];
    await takeUndo();
    expect(api.undoTaskAction).toHaveBeenCalledWith(token);
    await vi.waitFor(() =>
      expect(pushToast).toHaveBeenCalledWith({
        kind: "info",
        message: "2 tasks could not be restored: changed since.",
      }),
    );
  });

  it("offers one Undo for an action on several cards", async () => {
    tasks = [ready(1), ready(2)];
    const move = vi.spyOn(api, "moveTasks").mockResolvedValue({ moved: [1, 2], skipped: [] });
    renderBoard();
    const user = userEvent.setup();
    fireEvent.click(card("task 1"), { ctrlKey: true });
    fireEvent.click(card("task 2"), { ctrlKey: true });
    await user.click(screen.getByRole("button", { name: /^Bottom of queue/ }));
    await vi.waitFor(() => expect(pushUndo).toHaveBeenCalledOnce());
    expect(pushUndo.mock.lastCall![0]).toBe("Moved 2 tasks to the bottom of the queue");
    await takeUndo();
    expect(api.undoTaskAction).toHaveBeenCalledWith(move.mock.calls[0]![1]);
  });

  it("lands a drop outside the group at the nearest place, with the reason", async () => {
    tasks = [ready(1, { projectPriority: "high" }), ready(2)];
    placeTask.mockResolvedValueOnce("Project priority normal stays below tasks");
    renderBoard();
    fireEvent.dragStart(card("task 2"), drag(2));
    dropOnHalf(card("task 1"), drag(2).dataTransfer, "upper");
    expect(await screen.findByText("Project priority normal stays below tasks")).toBeVisible();
  });

  it("shows a project's priority on its lane", () => {
    localStorage.setItem("crs.taskGroupBy", "project");
    tasks = [ready(1)];
    renderBoard();
    expect(screen.getByText("priority project", { exact: false })).toBeInTheDocument();
  });
});

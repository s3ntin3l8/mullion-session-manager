// @vitest-environment jsdom
// Issue #4217 — claiming a task by dragging it on the board.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { UnifiedBoard } from "./UnifiedBoard.js";
import { ApiError } from "./api/index.js";
import type { Task } from "./api/index.js";
import { makeProject, makeTask } from "./test/fixtures.js";
import { boardStoreStubs } from "./test/boardStoreStubs.js";

let tasks: Task[];
let taskMasterEnabled: boolean;
const claimTask = vi.fn(async () => makeTask({}));
const updateTask = vi.fn(async () => makeTask({}));
const refreshTasks = vi.fn(async () => {});

function storeState() {
  return {
    ...boardStoreStubs,
    sessions: [],
    projects: [makeProject({ id: 1, name: "demo" })],
    tasks,
    tasksLoaded: true,
    tasksError: null,
    taskMasterEnabled,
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
    claimTask,
    updateTask,
    refreshTasks,
  };
}

vi.mock("./store/index.js", () => {
  const useDashboardStore = (selector?: (s: unknown) => unknown) =>
    selector ? selector(storeState()) : storeState();
  useDashboardStore.getState = storeState;
  return { useDashboardStore };
});

const card = (title: string) => screen.getByText(title).closest<HTMLElement>(".task-card")!;
// The In progress column is a rail until a card that may land there is dragged.
const column = (status: string) =>
  document.querySelector<HTMLElement>(`.kanban-column[data-status="${status}"]`)!;
const drag = (id: number) => ({
  dataTransfer: {
    types: ["application/x-mullion-task"],
    getData: () => String(id),
    setData: vi.fn(),
  },
});

function renderBoard() {
  render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  taskMasterEnabled = true;
  tasks = [
    makeTask({ id: 1, status: "in_progress", title: "running" }),
    makeTask({ id: 4, status: "ready", title: "waiting", boardOrder: 0 }),
    makeTask({ id: 5, status: "ready", title: "later", boardOrder: 1 }),
  ];
});

describe("UnifiedBoard claim by drag", () => {
  it.each([
    ["a running card", () => card("running")],
    ["the column itself", () => column("in_progress")],
  ])("claims a Ready card dropped on %s, naming no place", (_where, target) => {
    renderBoard();
    fireEvent.dragStart(card("waiting"), drag(4));
    fireEvent.drop(target(), drag(4));
    expect(claimTask).toHaveBeenCalledExactlyOnceWith(4);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("claims when dropped on the stacked board's In progress header", () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 500, bottom: 0 } as DOMRect);
    renderBoard();
    const header = () =>
      document.querySelector<HTMLElement>(
        '.stacked-section[data-status="in_progress"] .stacked-section-header',
      )!;
    fireEvent.dragStart(card("waiting"), drag(4));
    expect(fireEvent.dragOver(header(), drag(4))).toBe(false);
    fireEvent.drop(header(), drag(4));
    expect(claimTask).toHaveBeenCalledExactlyOnceWith(4);
    // The header's margin is part of the section, not of the button.
    fireEvent.drop(header().parentElement!, drag(4));
    expect(claimTask).toHaveBeenLastCalledWith(4);
    expect(claimTask).toHaveBeenCalledTimes(2);
    rect.mockRestore();
  });

  it("shows the server's message when the claim is refused", async () => {
    claimTask.mockRejectedValueOnce(new ApiError("Task is archived", 409));
    renderBoard();
    fireEvent.dragStart(card("waiting"), drag(4));
    fireEvent.drop(column("in_progress"), drag(4));
    expect(await screen.findByText("Task is archived")).toBeInTheDocument();
    expect(refreshTasks).toHaveBeenCalled();
    expect(column("ready")).toHaveTextContent("waiting");
  });

  it("refuses the drop and says why while Task Master is off", () => {
    taskMasterEnabled = false;
    renderBoard();
    fireEvent.dragStart(card("waiting"), drag(4));
    const note = () => document.querySelector(".tasks-drag-note");
    expect(note()).toHaveTextContent("Claiming is disabled — Task Master is off");
    expect(column("in_progress")).not.toHaveClass("kanban-column-accepting");
    fireEvent.drop(column("in_progress"), drag(4));
    expect(claimTask).not.toHaveBeenCalled();
    fireEvent.dragEnd(card("waiting"), drag(4));
    expect(note()).toBeNull();
  });
});

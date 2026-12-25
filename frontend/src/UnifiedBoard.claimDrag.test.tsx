// @vitest-environment jsdom
// Issue #4217 — claiming and unclaiming a task by dragging it on the board.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, createEvent } from "@testing-library/react";
import { UnifiedBoard } from "./UnifiedBoard.js";
import { ApiError } from "./api/index.js";
import type { Task } from "./api/index.js";
import { makeProject, makeTask } from "./test/fixtures.js";
import { boardStoreStubs, placeTask } from "./test/boardStoreStubs.js";
import { dropOnHalf } from "./test/dropLayout.js";

let tasks: Task[];
let taskMasterEnabled: boolean;
const claimTask = vi.fn(async () => makeTask({}));
const unclaimTask = vi.fn(async () => makeTask({}));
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
    unclaimTask,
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
    makeTask({ id: 2, status: "claimed", title: "queued-a", boardOrder: 0 }),
    makeTask({ id: 3, status: "claimed", title: "queued-b", boardOrder: 1 }),
    makeTask({ id: 4, status: "ready", title: "waiting", boardOrder: 0 }),
    makeTask({ id: 5, status: "ready", title: "later", boardOrder: 1 }),
  ];
});

describe("UnifiedBoard claim by drag", () => {
  it.each([
    ["a queued card", () => card("queued-b"), 3],
    ["a running card", () => card("running"), 2],
    [
      "the Queued divider",
      () => screen.getByText("Queued (top runs next)").closest<HTMLElement>(".task-group-heading")!,
      2,
    ],
  ])("claims a Ready card dropped on %s", (_where, target, beforeTaskId) => {
    renderBoard();
    fireEvent.dragStart(card("waiting"), drag(4));
    dropOnHalf(target(), drag(4).dataTransfer, "upper");
    expect(claimTask).toHaveBeenCalledExactlyOnceWith(4, { beforeTaskId });
    expect(updateTask).not.toHaveBeenCalled();
  });

  // Stands in for layout: each row of the column body ends at this height.
  function layOut(bottoms: number[]) {
    const rows = column("in_progress").querySelectorAll(".task-group > *");
    bottoms.forEach((bottom, i) => {
      const top = i === 0 ? 0 : bottoms[i - 1];
      vi.spyOn(rows[i], "getBoundingClientRect").mockReturnValue({ top, bottom } as DOMRect);
    });
  }
  // jsdom has no DragEvent, so the pointer position is set on the event itself.
  function dropAt(target: HTMLElement, clientY: number) {
    const event = createEvent.drop(target, drag(4));
    Object.defineProperty(event, "clientY", { value: clientY });
    fireEvent(target, event);
  }

  it.each([
    ["the header or the gap above the running card", 10, 2],
    ["the gap above the Queued divider", 110, 2],
    ["the gap between queued cards", 210, 3],
    ["the space under the cards", 400, null],
  ])("places a drop on the column itself by the pointer: %s", (_where, y, beforeTaskId) => {
    renderBoard();
    fireEvent.dragStart(card("waiting"), drag(4));
    layOut([100, 130, 200, 300]);
    dropAt(column("in_progress"), y);
    expect(claimTask).toHaveBeenCalledExactlyOnceWith(4, { beforeTaskId });
  });

  it("claims at the front when dropped on the stacked board's In progress header", () => {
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
    expect(claimTask).toHaveBeenCalledExactlyOnceWith(4, { beforeTaskId: 2 });
    // The header's margin is part of the section, not of the button.
    fireEvent.drop(header().parentElement!, drag(4));
    expect(claimTask).toHaveBeenLastCalledWith(4, { beforeTaskId: 2 });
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

describe("UnifiedBoard unclaim by drag", () => {
  it("unclaims a queued card dropped on Ready and keeps the drop position", async () => {
    renderBoard();
    fireEvent.dragStart(card("queued-b"), drag(3));
    expect(column("ready")).toHaveClass("kanban-column-accepting");
    expect(column("backlog")).not.toHaveClass("kanban-column-accepting");
    dropOnHalf(card("later"), drag(3).dataTransfer, "upper");
    expect(unclaimTask).toHaveBeenCalledExactlyOnceWith(3, expect.any(String));
    await vi.waitFor(() =>
      expect(placeTask).toHaveBeenCalledExactlyOnceWith(3, { beforeTaskId: 5 }, expect.any(String)),
    );
  });

  it("writes no order when the unclaim is refused, and shows why", async () => {
    unclaimTask.mockRejectedValueOnce(new ApiError("This task has already started", 409));
    renderBoard();
    fireEvent.dragStart(card("queued-a"), drag(2));
    fireEvent.drop(column("ready"), drag(2));
    expect(await screen.findByText("This task has already started")).toBeInTheDocument();
    expect(placeTask).not.toHaveBeenCalled();
  });
});

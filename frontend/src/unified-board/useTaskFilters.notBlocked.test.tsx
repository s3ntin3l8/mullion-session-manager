// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UnifiedBoard } from "../UnifiedBoard.js";
import type { Task } from "../api/index.js";
import { makeProject, makeTask } from "../test/fixtures.js";
import { boardStoreStubs, resetNewTaskFormStub } from "../test/boardStoreStubs.js";

let tasks: Task[];
const updateTask = vi.fn(async () => makeTask({}));

function storeState() {
  return {
    followedProjectId: null,
    sessions: [],
    projects: [makeProject({ id: 1, name: "demo" })],
    tasks,
    tasksLoaded: true,
    ...boardStoreStubs,
    taskMasterEnabled: true,
    kanbanOrder: {},
    setKanbanColumnOrder: vi.fn(),
    deleteSession: vi.fn(async () => {}),
    setViewMode: vi.fn(),
    hideEndedSessions: false,
    refreshTasks: vi.fn(async () => {}),
    updateTask,
    createTask: vi.fn(async () => makeTask({})),
    clearDoneTasks: vi.fn(async () => ({
      deleted: [],
      failed: [],
      branches: [],
      remaining: 0,
    })),
    settings: { sessions: { confirmBeforeKill: false } },
    theme: "dark",
    events: {},
    sessionGitStatuses: {},
    gitDiffStats: {},
    gitBranchesByProject: {},
    prsByProject: {},
  };
}

vi.mock("../store/index.js", () => {
  const useDashboardStore = (selector?: (s: unknown) => unknown) => {
    const state = storeState();
    return selector ? selector(state) : state;
  };
  useDashboardStore.getState = storeState;
  return { useDashboardStore };
});

beforeEach(() => {
  resetNewTaskFormStub();
  tasks = [];
  updateTask.mockClear();
  localStorage.clear();
});

function createDataTransfer(data: Record<string, string> = {}): DataTransfer {
  const map = new Map<string, string>(Object.entries(data));
  return {
    setData(type, val) {
      map.set(type, val);
    },
    getData(type) {
      return map.get(type) ?? "";
    },
    dropEffect: "none" as DataTransfer["dropEffect"],
    effectAllowed: "all" as DataTransfer["effectAllowed"],
  } as DataTransfer;
}

function createDragEvent(type: string, dataTransfer: DataTransfer): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  return event;
}

const blocker = [{ owner: "acme", repo: "widgets", number: 12, title: "x", htmlUrl: null }];

describe("Not blocked quick view", () => {
  it("hides blocked cards, shows the rest, and survives a reload", async () => {
    tasks = [
      makeTask({ id: 1, status: "ready", title: "plain", blockedState: "clear" }),
      makeTask({ id: 2, status: "ready", title: "unres", blockedState: "unresolved" }),
      makeTask({
        id: 3,
        status: "ready",
        title: "stuck",
        blockedState: "blocked",
        blockers: blocker,
      }),
    ];
    const user = userEvent.setup();
    const first = render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    const views = screen.getByRole("group", { name: "Quick views" });

    await user.click(within(views).getByRole("button", { name: /^Not blocked/ }));
    expect(screen.queryByText("stuck")).toBeNull();
    expect(screen.getByText("plain")).toBeInTheDocument();
    expect(screen.getByText("unres")).toBeInTheDocument();
    expect(localStorage.getItem("crs.taskQuickView")).toBe("not-blocked");
    first.unmount();

    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.queryByText("stuck")).toBeNull();
    expect(screen.getByText("plain")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Not blocked/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("shows a distinct empty state when every task is blocked", async () => {
    tasks = [makeTask({ id: 1, status: "ready", blockedState: "blocked", blockers: blocker })];
    const user = userEvent.setup();
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: /^Not blocked/ }));
    expect(screen.getByText("No unblocked tasks.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show every task" }));
    expect(screen.queryByText("No unblocked tasks.")).toBeNull();
  });

  it("reorders cards while Not blocked is active without corrupting boardOrder", async () => {
    tasks = [
      makeTask({ id: 1, status: "ready", boardOrder: 0, title: "first", blockedState: "clear" }),
      makeTask({
        id: 3,
        status: "ready",
        boardOrder: 1,
        title: "hidden",
        blockedState: "blocked",
        blockers: blocker,
      }),
      makeTask({
        id: 2,
        status: "ready",
        boardOrder: 2,
        title: "second",
        blockedState: "unresolved",
      }),
    ];
    const user = userEvent.setup();
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: /^Not blocked/ }));

    const readyColumn = screen
      .getByText("Ready", { selector: ".kanban-column-title" })
      .closest(".kanban-column")!;
    const cards = readyColumn.querySelectorAll(".task-card");
    expect(cards).toHaveLength(2);

    const dataTransfer = createDataTransfer({ "application/x-mullion-task": "1" });
    await act(async () => {
      cards[0].dispatchEvent(createDragEvent("dragstart", dataTransfer));
      await new Promise((r) => setTimeout(r, 0));
    });
    cards[1].dispatchEvent(createDragEvent("drop", dataTransfer));

    expect(updateTask).toHaveBeenCalledWith(3, { boardOrder: 0 });
    expect(updateTask).toHaveBeenCalledWith(2, { boardOrder: 1 });
    expect(updateTask).toHaveBeenCalledWith(1, { boardOrder: 2 });
    expect(updateTask).toHaveBeenCalledTimes(3);
  });
});

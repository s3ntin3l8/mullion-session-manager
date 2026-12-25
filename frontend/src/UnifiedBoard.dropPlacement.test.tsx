// @vitest-environment jsdom
// Issue #4489 — a dragged card lands in the gap the line is drawn in.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import { UnifiedBoard } from "./UnifiedBoard.js";
import type { Task } from "./api/index.js";
import { makeProject, makeTask } from "./test/fixtures.js";
import { boardStoreStubs, placeTask } from "./test/boardStoreStubs.js";
import { dropOnHalf, fireDragAt, layOutColumns, pointerY } from "./test/dropLayout.js";
import type { Half } from "./test/dropLayout.js";

let tasks: Task[];
const claimTask = vi.fn(async () => makeTask({}));
const updateTask = vi.fn(async () => makeTask({}));

function storeState() {
  return {
    ...boardStoreStubs,
    sessions: [],
    projects: [makeProject({ id: 1, name: "demo" })],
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
    claimTask,
    updateTask,
    refreshTasks: async () => {},
  };
}

vi.mock("./store/index.js", () => {
  const useDashboardStore = (selector?: (s: unknown) => unknown) =>
    selector ? selector(storeState()) : storeState();
  useDashboardStore.getState = storeState;
  return { useDashboardStore };
});

const card = (title: string) => screen.getByText(title).closest<HTMLElement>(".task-card")!;
const column = (status: string) =>
  document.querySelector<HTMLElement>(`.kanban-column[data-status="${status}"]`)!;
const body = (status: string) => column(status).querySelector(".kanban-column-body")!;
const lines = () =>
  [...document.querySelectorAll<HTMLElement>(".task-drop-before, .task-drop-after")].map((el) => [
    el.querySelector(".task-card-title, .task-stack-summary, .task-group-title")?.textContent ??
      el.textContent,
    el.classList.contains("task-drop-before") ? "before" : "after",
  ]);

const drag = (id: number) => ({
  types: ["application/x-mullion-task"],
  getData: () => String(id),
  setData: () => {},
});

function renderBoard() {
  render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
}

function start(title: string, id: number) {
  act(() => void fireEvent.dragStart(card(title), { dataTransfer: drag(id) }));
  layOutColumns();
}

function over(target: Element, id: number, half: Half) {
  fireDragAt("dragOver", target, drag(id), pointerY(target, half));
}

const ready = (id: number, title: string, over: Partial<Task> = {}) =>
  makeTask({ id, title, status: "ready", boardOrder: id, ...over });

const blocked = (id: number, title: string, by = 7) =>
  ready(id, title, {
    blockedState: "blocked",
    blockers: [{ owner: "a", repo: "b", number: by, title: "x", htmlUrl: `http://x/${by}` }],
  });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  // Groups that start folded (#4495) are not what these tests are about.
  localStorage.setItem("crs.taskGroupFolds", JSON.stringify({ blocked: false, "on-hold": false }));
  tasks = [ready(1, "one"), ready(2, "two"), ready(3, "three"), ready(4, "four")];
});

describe("dropping between cards", () => {
  it.each([
    ["upper", "up", "four", 4, "two", { beforeTaskId: 2 }, ["two", "before"]],
    ["lower", "up", "four", 4, "two", { beforeTaskId: 3 }, ["three", "before"]],
    ["upper", "down", "one", 1, "three", { beforeTaskId: 3 }, ["three", "before"]],
    ["lower", "down", "one", 1, "three", { beforeTaskId: 4 }, ["four", "before"]],
    ["upper", "to first place", "three", 3, "one", { beforeTaskId: 1 }, ["one", "before"]],
    ["lower", "to last place", "two", 2, "four", { afterTaskId: 4 }, ["four", "after"]],
  ] as const)(
    "%s half, dragging %s: the card goes where the line is",
    (half, _way, title, id, onto, target, line) => {
      renderBoard();
      start(title, id);
      over(card(onto), id, half);
      expect(lines()).toEqual([line]);
      dropOnHalf(card(onto), drag(id), half);
      expect(placeTask).toHaveBeenCalledExactlyOnceWith(id, target, expect.any(String));
      expect(lines()).toEqual([]);
    },
  );

  it.each([
    ["two", "upper"],
    ["two", "lower"],
    ["one", "lower"],
    ["three", "upper"],
  ] as const)("shows no line and asks nothing on the %s card's %s half", (onto, half) => {
    renderBoard();
    start("two", 2);
    over(card(onto), 2, half);
    expect(lines()).toEqual([]);
    expect(body("ready")).not.toHaveClass("kanban-card-drop-target");
    dropOnHalf(card(onto), drag(2), half);
    expect(placeTask).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("keeps the line while the pointer moves between the column's own children", () => {
    renderBoard();
    start("four", 4);
    over(card("two"), 4, "upper");
    const leave = (from: Element, to: Element) => {
      const event = createEvent.dragLeave(from);
      Object.defineProperty(event, "relatedTarget", { value: to });
      fireEvent(from, event);
    };
    leave(card("two"), card("one"));
    expect(lines()).toEqual([["two", "before"]]);
    leave(column("ready"), document.body);
    expect(lines()).toEqual([]);
  });

  it("does not carry a line into the next drag", () => {
    renderBoard();
    start("four", 4);
    over(card("two"), 4, "upper");
    act(() => void fireEvent.dragEnd(card("four")));
    start("four", 4);
    expect(lines()).toEqual([]);
  });

  it("lands next to the visible neighbour when a filter hides cards", () => {
    tasks = [
      ready(1, "one"),
      ready(2, "hidden", { blockedState: "blocked" }),
      ready(3, "three"),
      ready(4, "also hidden", { blockedState: "blocked" }),
    ];
    localStorage.setItem("crs.taskFilters", JSON.stringify({ view: "not-blocked" }));
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: /^Not blocked/ }));
    expect(screen.queryByText("hidden")).toBeNull();
    start("one", 1);
    dropOnHalf(card("three"), drag(1), "lower");
    // Right after "three", not behind the hidden card below it.
    expect(placeTask).toHaveBeenCalledExactlyOnceWith(1, { afterTaskId: 3 }, expect.any(String));
  });

  it("counts a closed blocked stack as one item, and an open one per card", () => {
    tasks = [
      blocked(1, "one", 8),
      blocked(2, "b1"),
      blocked(3, "b2"),
      blocked(4, "b3"),
      blocked(5, "five", 9),
    ];
    renderBoard();
    const stack = () => column("ready").querySelector<HTMLElement>(".task-stack")!;
    start("five", 5);
    over(stack(), 5, "upper");
    expect(lines()).toEqual([["3 blocked by #7", "before"]]);
    over(stack(), 5, "lower");
    // Below the stack is above the dragged card itself.
    expect(lines()).toEqual([]);
    act(() => void fireEvent.dragEnd(card("five")));

    start("one", 1);
    over(stack(), 1, "lower");
    expect(lines()).toEqual([["five", "before"]]);
    act(() => void fireEvent.dragEnd(card("one")));

    fireEvent.click(within(stack()).getByRole("button", { name: /3 blocked by #7/ }));
    start("five", 5);
    over(card("b2"), 5, "upper");
    expect(lines()).toEqual([["b2", "before"]]);
    // A card from outside cannot show above the first member, only above the stack.
    over(card("b1"), 5, "upper");
    expect(lines()).toEqual([["3 blocked by #7", "before"]]);
    dropOnHalf(card("b2"), drag(5), "upper");
    expect(placeTask).toHaveBeenCalledExactlyOnceWith(5, { beforeTaskId: 3 }, expect.any(String));
  });

  it("draws the line on a member's own edge when it moves inside its stack", () => {
    tasks = [blocked(2, "b1"), blocked(3, "b2"), blocked(4, "b3")];
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: /3 blocked by #7/ }));
    start("b3", 4);
    over(card("b1"), 4, "upper");
    expect(lines()).toEqual([["b1", "before"]]);
  });

  it("puts a stack at the end of its column below it", () => {
    tasks = [blocked(1, "one", 8), blocked(2, "b1"), blocked(3, "b2"), blocked(4, "b3")];
    renderBoard();
    start("one", 1);
    over(column("ready").querySelector(".task-stack")!, 1, "lower");
    expect(lines()).toEqual([["3 blocked by #7", "after"]]);
  });

  it("keeps a backlog card out of the proposals", () => {
    const backlog = (id: number, title: string, over: Partial<Task> = {}) =>
      makeTask({ id, title, status: "backlog", boardOrder: id, ...over });
    tasks = [
      backlog(1, "proposal", { proposalState: "proposed" }),
      backlog(2, "first"),
      backlog(3, "second"),
    ];
    renderBoard();
    start("second", 3);
    over(card("proposal"), 3, "upper");
    expect(lines()).toEqual([]);
    dropOnHalf(card("proposal"), drag(3), "upper");
    expect(updateTask).not.toHaveBeenCalled();

    over(card("first"), 3, "upper");
    expect(lines()).toEqual([["first", "before"]]);
    dropOnHalf(card("first"), drag(3), "upper");
    expect(updateTask).toHaveBeenCalledWith(3, { boardOrder: 1 }, expect.any(String));
  });

  it("highlights the column and shows no line where the place does not count", () => {
    localStorage.setItem("crs.taskSort", JSON.stringify({ by: "issue", dir: "newest" }));
    tasks = [ready(1, "one"), makeTask({ id: 2, title: "later", status: "backlog" })];
    renderBoard();
    start("later", 2);
    over(card("one"), 2, "upper");
    expect(lines()).toEqual([]);
    expect(body("ready")).toHaveClass("kanban-card-drop-target");
  });

  it("shows neither for a reorder the sorted board refuses", () => {
    localStorage.setItem("crs.taskSort", JSON.stringify({ by: "issue", dir: "newest" }));
    renderBoard();
    start("one", 1);
    over(card("three"), 1, "upper");
    expect(lines()).toEqual([]);
    expect(body("ready")).not.toHaveClass("kanban-card-drop-target");
  });

  it("says nothing when a card is put back where it was on a sorted board", () => {
    localStorage.setItem("crs.taskSort", JSON.stringify({ by: "issue", dir: "newest" }));
    renderBoard();
    start("two", 2);
    dropOnHalf(card("two"), drag(2), "upper");
    expect(screen.queryByText(/Reordering is off/)).toBeNull();
    dropOnHalf(card("one"), drag(2), "upper");
    expect(screen.getByText(/Reordering is off/)).toBeInTheDocument();
  });

  describe("In progress", () => {
    beforeEach(() => {
      tasks = [
        makeTask({ id: 1, title: "running", status: "in_progress" }),
        makeTask({ id: 2, title: "queued-a", status: "claimed", boardOrder: 0 }),
        makeTask({ id: 3, title: "queued-b", status: "claimed", boardOrder: 1 }),
        ready(4, "waiting"),
      ];
    });

    it("draws the front of the queue at the divider, never among running cards", () => {
      renderBoard();
      start("waiting", 4);
      over(card("running"), 4, "upper");
      expect(lines()).toEqual([["Queued (top runs next)", "after"]]);
      over(card("queued-a"), 4, "lower");
      expect(lines()).toEqual([["queued-b", "before"]]);
      dropOnHalf(card("queued-b"), drag(4), "lower");
      expect(claimTask).toHaveBeenCalledExactlyOnceWith(4, { beforeTaskId: null });
    });

    it("asks nothing when the first queued card is dropped on the running one", () => {
      renderBoard();
      start("queued-a", 2);
      over(card("running"), 2, "lower");
      expect(lines()).toEqual([]);
      dropOnHalf(card("running"), drag(2), "lower");
      expect(placeTask).not.toHaveBeenCalled();
    });

    it("puts the line under the last running card when nothing is queued", () => {
      tasks = tasks.filter((t) => t.status !== "claimed");
      renderBoard();
      start("waiting", 4);
      over(card("running"), 4, "upper");
      expect(lines()).toEqual([["running", "after"]]);
    });
  });

  it("scrolls a list while a card is dragged near its edge", () => {
    renderBoard();
    start("one", 1);
    const list = column("ready").closest<HTMLElement>(".task-board-lanes")!;
    let scrollTop = 100;
    Object.defineProperties(list, {
      scrollHeight: { value: 1000 },
      clientHeight: { value: 400 },
      scrollTop: { get: () => scrollTop, set: (v: number) => (scrollTop = v) },
    });
    list.style.overflowY = "auto";
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 400 } as DOMRect);
    fireDragAt("dragOver", card("two"), drag(1), 200);
    expect(scrollTop).toBe(100);
    fireDragAt("dragOver", card("two"), drag(1), 395);
    expect(scrollTop).toBeGreaterThan(100);
    const down = scrollTop;
    fireDragAt("dragOver", card("two"), drag(1), 5);
    expect(scrollTop).toBeLessThan(down);
  });
});

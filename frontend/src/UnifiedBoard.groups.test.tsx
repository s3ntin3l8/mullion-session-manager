// @vitest-environment jsdom
// Issue #4495 — the groups inside the board's columns.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UnifiedBoard } from "./UnifiedBoard.js";
import type { Task } from "./api/index.js";
import { makeProject, makeTask } from "./test/fixtures.js";
import { boardStoreStubs, placeTask } from "./test/boardStoreStubs.js";
import { dropOnHalf, fireDragAt, layOutColumns, pointerY } from "./test/dropLayout.js";

let tasks: Task[];
let selectedTaskId: number | null;
let taskSelectionSeq: number;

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
    selectedTaskId,
    taskSelectionSeq,
    theme: "dark",
    events: {},
    sessionGitStatuses: {},
    gitDiffStats: {},
    gitBranchesByProject: {},
    prsByProject: {},
    mutedSessionIds: [],
    settings: { sessions: { confirmBeforeKill: false } },
    updateTask: vi.fn(async () => makeTask({})),
    refreshTasks: async () => {},
  };
}

vi.mock("./store/index.js", () => {
  const useDashboardStore = (selector?: (s: unknown) => unknown) =>
    selector ? selector(storeState()) : storeState();
  useDashboardStore.getState = storeState;
  return { useDashboardStore };
});

const ready = (id: number, title: string, over: Partial<Task> = {}) =>
  makeTask({ id, title, status: "ready", boardOrder: id, blockedState: "clear", ...over });
const blocked = (id: number, title: string) => ready(id, title, { blockedState: "blocked" });
const reviewing = (id: number, title: string, over: Partial<Task> = {}) =>
  makeTask({ id, title, status: "reviewing", boardOrder: id, ...over });

const board = () => <UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />;
const column = (status: string) =>
  document.querySelector<HTMLElement>(`.kanban-column[data-status="${status}"]`)!;
const headings = (status: string) =>
  [...column(status).querySelectorAll(".task-group-heading button")].map((b) =>
    b.textContent!.replace(/\s+/g, " "),
  );
const heading = (name: string) =>
  [...document.querySelectorAll<HTMLElement>(".task-group-heading button")].find((b) =>
    b.textContent!.startsWith(name),
  )!;
const shown = (status: string) =>
  [...column(status).querySelectorAll(".task-card-title")].map((el) => el.textContent);
const card = (title: string) => screen.getByText(title).closest<HTMLElement>(".task-card")!;
const drag = (id: number) => ({
  types: ["application/x-mullion-task"],
  getData: () => String(id),
  setData: () => {},
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  selectedTaskId = null;
  taskSelectionSeq = 0;
  tasks = [
    ready(1, "startable"),
    blocked(2, "stuck"),
    ready(3, "unchecked", { blockedState: "unresolved" }),
    ready(4, "another"),
  ];
});

describe("headings", () => {
  it("names and counts the groups in order, with the folded ones drawing no cards", () => {
    render(board());
    expect(headings("ready")).toEqual(["Can start 2", "On hold 1", "Blocked 1"]);
    expect(shown("ready")).toEqual(["startable", "another"]);
    expect(heading("Blocked")).toHaveAttribute("aria-expanded", "false");
    expect(heading("Can start")).toHaveAttribute("aria-expanded", "true");
  });

  it("counts after filters", () => {
    localStorage.setItem("crs.taskQuickView", "not-blocked");
    render(board());
    expect(headings("ready")).toEqual(["Can start 2", "On hold 1"]);
  });

  it("leaves a lone group's heading out and shows its cards, even a folded one", () => {
    tasks = [blocked(2, "stuck")];
    render(board());
    expect(headings("ready")).toEqual([]);
    expect(shown("ready")).toEqual(["stuck"]);
  });

  it("never folds Needs you", async () => {
    tasks = [reviewing(1, "wants a person", { approvalState: "awaiting-human" })];
    render(board());
    expect(heading("Needs you")).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(heading("Needs you"));
    expect(shown("reviewing")).toEqual(["wants a person"]);
  });
});

describe("folding", () => {
  it("folds and opens, and remembers it after a reload", async () => {
    render(board());
    await userEvent.click(heading("Blocked"));
    await userEvent.click(heading("Can start"));
    expect(shown("ready")).toEqual(["stuck"]);
    cleanup();
    render(board());
    expect(shown("ready")).toEqual(["stuck"]);
  });

  it.each([
    ["a search", () => userEvent.type(screen.getByRole("searchbox"), "stuck")],
    [
      "a quick view",
      () => userEvent.click(screen.getByRole("button", { name: /^Blocked/, pressed: false })),
    ],
  ])("opens a folded group during %s without saving that", async (_what, filter) => {
    render(board());
    await filter();
    expect(shown("ready")).toContain("stuck");
    expect(localStorage.getItem("crs.taskGroupFolds")).toBeNull();
  });

  it("opens for a task opened from elsewhere, again after being folded", async () => {
    const view = render(board());
    selectedTaskId = 2;
    taskSelectionSeq = 1;
    view.rerender(board());
    expect(shown("ready")).toContain("stuck");
    expect(localStorage.getItem("crs.taskGroupFolds")).toBeNull();

    await userEvent.click(heading("Blocked"));
    expect(shown("ready")).not.toContain("stuck");
    taskSelectionSeq = 2;
    view.rerender(board());
    expect(shown("ready")).toContain("stuck");
  });

  it("keeps the group of an opened task open when another group is folded", async () => {
    selectedTaskId = 2;
    taskSelectionSeq = 1;
    render(board());
    await userEvent.click(heading("Can start"));
    expect(shown("ready")).toEqual(["stuck"]);
    expect(heading("Blocked")).toHaveAttribute("aria-expanded", "true");
  });
});

describe("a task that changes group", () => {
  const move = (view: ReturnType<typeof render>, over: Partial<Task>) => {
    tasks = tasks.map((t) => (t.id === 1 ? { ...t, ...over } : t));
    view.rerender(board());
  };

  it("keeps the focus on its card when the new group is open", () => {
    tasks = [reviewing(1, "mover"), reviewing(2, "stays")];
    const view = render(board());
    const open = screen.getByRole("button", { name: "Open task: mover" });
    open.focus();
    move(view, { approvalState: "awaiting-human" });
    expect(headings("reviewing")).toEqual(["Needs you 1", "In review 1"]);
    expect(screen.getByRole("button", { name: "Open task: mover" })).toHaveFocus();
  });

  it("moves the focus to the heading of a folded group", () => {
    tasks = [reviewing(1, "mover"), reviewing(2, "stays")];
    const view = render(board());
    screen.getByRole("button", { name: "Open task: mover" }).focus();
    move(view, { approvalState: "auto-pending" });
    expect(screen.queryByText("mover")).toBeNull();
    expect(heading("Waiting for CI or merge")).toHaveFocus();
  });
});

describe("drag and selection", () => {
  it("reorders inside a group, ending at the group's last card", () => {
    render(board());
    act(() => void fireEvent.dragStart(card("startable"), { dataTransfer: drag(1) }));
    dropOnHalf(card("another"), drag(1), "lower");
    expect(placeTask).toHaveBeenCalledExactlyOnceWith(1, { afterTaskId: 4 }, expect.any(String));
  });

  it("draws no line and drops nothing in another group of the column", async () => {
    render(board());
    await userEvent.click(heading("Blocked"));
    act(() => void fireEvent.dragStart(card("startable"), { dataTransfer: drag(1) }));
    layOutColumns();
    const y = pointerY(card("stuck"), "upper");
    // Not preventDefault-ed: the browser shows it as no place to drop.
    expect(fireDragAt("dragOver", card("stuck"), drag(1), y)).toBe(true);
    expect(document.querySelector(".task-drop-before, .task-drop-after")).toBeNull();
    fireDragAt("drop", card("stuck"), drag(1), y);
    expect(placeTask).not.toHaveBeenCalled();
  });

  it("selects folded tasks with the column, and says how many are hidden", async () => {
    render(board());
    await userEvent.click(screen.getByRole("button", { name: "Select" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Select all in Ready" }));
    const bar = screen.getByRole("region", { name: "Actions for selected tasks" });
    expect(within(bar).getByText("4 selected, 2 hidden")).toBeInTheDocument();
    await userEvent.click(heading("Blocked"));
    expect(within(bar).getByText("4 selected, 1 hidden")).toBeInTheDocument();
  });

  it("takes only visible cards in a Shift range", async () => {
    render(board());
    await userEvent.click(screen.getByRole("button", { name: "Select" }));
    const box = (title: string) => screen.getByRole("checkbox", { name: `Select task: ${title}` });
    fireEvent.click(box("startable"));
    fireEvent.click(box("another"), { shiftKey: true });
    expect(screen.getByText("2 selected")).toBeInTheDocument();
  });
});

describe("Sort by", () => {
  it("sorts inside each group and keeps the groups", () => {
    localStorage.setItem("crs.taskSort", JSON.stringify({ by: "issue", dir: "newest" }));
    tasks = tasks.map((t) => ({ ...t, issueNumber: t.id }));
    render(board());
    expect(headings("ready")).toEqual(["Can start 2", "On hold 1", "Blocked 1"]);
    expect(shown("ready")).toEqual(["another", "startable"]);
  });
});

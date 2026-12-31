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
let autoClaimPaused = false;
const claimTask = vi.fn(async (_id: number) => makeTask({}));
const unclaimTask = vi.fn(async (_id: number, _undo?: string) => makeTask({}));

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
    settings: { sessions: { confirmBeforeKill: false }, taskMaster: { autoClaimPaused } },
    claimTask,
    unclaimTask,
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
  autoClaimPaused = false;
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
    expect(headings("ready")).toEqual(["Queue 2", "Not queued 0", "On hold 1", "Blocked 1"]);
    expect(shown("ready")).toEqual(["startable", "another"]);
    expect(heading("Blocked")).toHaveAttribute("aria-expanded", "false");
    expect(heading("Queue")).toHaveAttribute("aria-expanded", "true");
  });

  it("counts after filters", () => {
    localStorage.setItem("crs.taskQuickView", "not-blocked");
    render(board());
    expect(headings("ready")).toEqual(["Queue 2", "Not queued 0", "On hold 1"]);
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
    await userEvent.click(heading("Queue"));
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
    await userEvent.click(heading("Queue"));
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

describe("Queue and Not queued (#4919)", () => {
  const claimedAt = "2026-01-01T00:00:00.000Z";
  beforeEach(() => {
    tasks = [
      ready(1, "claimed", { queuedAt: claimedAt }),
      ready(2, "automatic"),
      ready(3, "waits for a person", { startQueue: false }),
    ];
  });
  const dragOnto = (from: string, id: number, onto: string) => {
    act(() => void fireEvent.dragStart(card(from), { dataTransfer: drag(id) }));
    dropOnHalf(card(onto), drag(id), "upper");
  };

  it("claims a card dropped into Queue, at the place it was dropped", async () => {
    render(board());
    dragOnto("waits for a person", 3, "automatic");
    await vi.waitFor(() => expect(claimTask).toHaveBeenCalledExactlyOnceWith(3));
    expect(placeTask).toHaveBeenCalledExactlyOnceWith(3, { beforeTaskId: 2 });
  });

  it("claims without a place when Queue is empty", async () => {
    tasks = [ready(3, "waits for a person", { startQueue: false })];
    render(board());
    act(() => void fireEvent.dragStart(card("waits for a person"), { dataTransfer: drag(3) }));
    layOutColumns();
    const empty = document.querySelector<HTMLElement>('[data-task-group="queue"]')!;
    fireDragAt("drop", empty, drag(3), pointerY(empty, "upper"));
    await vi.waitFor(() => expect(claimTask).toHaveBeenCalledExactlyOnceWith(3));
    expect(placeTask).not.toHaveBeenCalled();
  });

  it("unclaims a claimed card dropped on Not queued", () => {
    render(board());
    dragOnto("claimed", 1, "waits for a person");
    expect(unclaimTask).toHaveBeenCalledExactlyOnceWith(1, expect.any(String));
    expect(placeTask).not.toHaveBeenCalled();
  });

  it("refuses to take out a task auto-claim queued by itself", () => {
    render(board());
    dragOnto("automatic", 2, "waits for a person");
    expect(unclaimTask).not.toHaveBeenCalled();
    expect(placeTask).not.toHaveBeenCalled();
  });

  it("offers Claim and Unclaim in the card's menu", async () => {
    render(board());
    const menu = (title: string) => screen.getByRole("button", { name: `Task actions: ${title}` });
    await userEvent.click(menu("waits for a person"));
    await userEvent.click(screen.getByRole("menuitem", { name: "Claim" }));
    expect(claimTask).toHaveBeenCalledExactlyOnceWith(3);
    await userEvent.click(menu("claimed"));
    expect(screen.queryByRole("menuitem", { name: "Claim" })).toBeNull();
    await userEvent.click(screen.getByRole("menuitem", { name: "Unclaim" }));
    expect(unclaimTask).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("says Paused on the Queue heading while auto-claim is paused", () => {
    autoClaimPaused = true;
    render(board());
    expect(headings("ready")[0]).toBe("Queue 2 Paused");
  });

  it("badges continued work and marks a claimed task that cannot start yet", async () => {
    tasks = [
      ready(1, "again", { resumeQueued: true }),
      { ...blocked(2, "held"), queuedAt: claimedAt },
    ];
    render(board());
    expect(within(card("again")).getByText("Continues")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Task actions: again" }));
    expect(screen.queryByRole("menuitem", { name: "Claim" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    fireEvent.click(heading("Blocked"));
    expect(within(card("held")).getByText("Starts by itself once clear")).toBeInTheDocument();
  });

  it("says what a card waiting for a full host waits for", () => {
    tasks = [ready(1, "full", { failureReason: "Waiting for a free worker slot on desktop" })];
    render(board());
    expect(within(card("full")).getByText("Waiting for desktop")).toBeInTheDocument();
  });
});

describe("Sort by", () => {
  it("sorts inside each group and keeps the groups", () => {
    localStorage.setItem("crs.taskSort", JSON.stringify({ by: "issue", dir: "newest" }));
    tasks = tasks.map((t) => ({ ...t, issueNumber: t.id }));
    render(board());
    expect(headings("ready")).toEqual(["Queue 2", "Not queued 0", "On hold 1", "Blocked 1"]);
    expect(shown("ready")).toEqual(["another", "startable"]);
  });
});

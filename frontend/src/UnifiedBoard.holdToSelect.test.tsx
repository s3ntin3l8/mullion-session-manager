// @vitest-environment jsdom
// Issue #4489 — hold a card on a touch screen, let go, and selecting starts.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { UnifiedBoard } from "./UnifiedBoard.js";
import type { Task } from "./api/index.js";
import { makeProject, makeTask } from "./test/fixtures.js";
import { boardStoreStubs } from "./test/boardStoreStubs.js";

let tasks: Task[];
const openTask = vi.fn();
const vibrate = vi.fn();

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
    openRightSidebarTask: openTask,
    requestOpenTask: openTask,
    openRightSidebarIssue: openTask,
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
const checkbox = (title: string) =>
  screen.queryByRole<HTMLInputElement>("checkbox", { name: `Select task: ${title}` });

// jsdom has no PointerEvent or DragEvent.
function fire(
  target: Element | Document,
  type: string,
  { x = 50, y = 50, pointerType = "touch", pointerId = 1, isPrimary = true, button = 0 } = {},
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button,
  });
  Object.defineProperties(event, {
    pointerType: { value: pointerType },
    pointerId: { value: pointerId },
    isPrimary: { value: isPrimary },
    dataTransfer: {
      value: { types: ["application/x-mullion-task"], getData: () => "1", setData: () => {} },
    },
  });
  let notPrevented = true;
  act(() => {
    notPrevented = target.dispatchEvent(event);
  });
  return notPrevented;
}
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const hold = (title: string) => {
  fire(card(title), "pointerdown");
  wait(500);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
  tasks = [
    makeTask({ id: 1, status: "ready", title: "one", issueNumber: 11, htmlUrl: "http://x/11" }),
    makeTask({ id: 2, status: "ready", title: "two", boardOrder: 1 }),
    makeTask({ id: 3, status: "in_progress", title: "running" }),
    makeTask({ id: 4, status: "backlog", title: "proposal", proposalState: "proposed" }),
  ];
  render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
});

afterEach(() => vi.useRealTimers());

describe("hold a card to select it", () => {
  it.each(["one", "running", "proposal"])("selects %s on letting go", (title) => {
    hold(title);
    expect(card(title)).toHaveClass("task-card-held");
    expect(vibrate).toHaveBeenCalledOnce();
    expect(checkbox(title)).toBeNull();
    fire(card(title), "pointerup");
    expect(checkbox(title)!.checked).toBe(true);
    expect(card(title)).not.toHaveClass("task-card-held");
    // The click the release produces neither opens the task nor unticks it.
    fireEvent.click(card(title));
    expect(checkbox(title)!.checked).toBe(true);
    expect(openTask).not.toHaveBeenCalled();
    // Later taps add and remove, as before.
    wait(500);
    fireEvent.click(card("two"));
    expect(checkbox("two")!.checked).toBe(true);
    fireEvent.click(card("two"));
    expect(checkbox("two")!.checked).toBe(false);
  });

  it("works with a pen", () => {
    fire(card("one"), "pointerdown", { pointerType: "pen" });
    wait(500);
    fire(card("one"), "pointerup", { pointerType: "pen" });
    expect(checkbox("one")).not.toBeNull();
  });

  it("ignores a pen's barrel button and keeps its context menu", () => {
    fire(card("one"), "pointerdown", { pointerType: "pen", button: 2 });
    expect(fire(card("one"), "contextmenu")).toBe(true);
    wait(500);
    expect(card("one")).not.toHaveClass("task-card-held");
    fire(card("one"), "pointerup", { pointerType: "pen", button: 2 });
    expect(checkbox("one")).toBeNull();
  });

  it("leaves a mouse alone", () => {
    fire(card("one"), "pointerdown", { pointerType: "mouse" });
    wait(500);
    fire(card("one"), "pointerup", { pointerType: "mouse" });
    expect(checkbox("one")).toBeNull();
  });

  it("opens the task after a short tap", () => {
    fire(card("one"), "pointerdown");
    wait(100);
    fire(card("one"), "pointerup");
    fireEvent.click(card("one"));
    expect(openTask).toHaveBeenCalled();
    expect(checkbox("one")).toBeNull();
  });

  it.each([
    ["before", 100],
    ["after", 500],
  ])("moving more than 10 px %s the hold is recognised selects nothing", (_when, after) => {
    fire(card("one"), "pointerdown");
    wait(after);
    fire(card("one"), "pointermove", { x: 50, y: 62 });
    wait(500);
    fire(card("one"), "pointerup");
    expect(checkbox("one")).toBeNull();
    expect(card("one")).not.toHaveClass("task-card-held");
  });

  it("tolerates a small wobble", () => {
    hold("one");
    fire(card("one"), "pointermove", { x: 55, y: 55 });
    fire(card("one"), "pointerup", { x: 55, y: 55 });
    expect(checkbox("one")).not.toBeNull();
  });

  it.each([
    ["scrolling", () => fire(document, "scroll")],
    ["the browser taking the pointer", () => fire(card("one"), "pointercancel")],
    ["a second finger", () => fire(card("two"), "pointerdown", { pointerId: 2, isPrimary: false })],
  ])("%s cancels the hold", (_what, interrupt) => {
    fire(card("one"), "pointerdown");
    wait(200);
    interrupt();
    wait(500);
    fire(card("one"), "pointerup");
    expect(checkbox("one")).toBeNull();
  });

  it("selects on Android, where the drag starts during the hold and nothing moves", () => {
    fire(card("one"), "pointerdown");
    wait(400);
    fire(card("one"), "dragstart");
    fire(card("one"), "pointercancel");
    wait(100);
    fire(card("one"), "dragend");
    expect(checkbox("one")!.checked).toBe(true);
  });

  it("does not select after an Android drag that moved, even back to its place", () => {
    hold("one");
    fire(card("one"), "dragstart");
    fire(card("one"), "pointercancel");
    fire(card("one"), "dragover", { x: 50, y: 90 });
    fire(card("one"), "dragend");
    expect(checkbox("one")).toBeNull();
  });

  it("does not select when the drag ends far from where it started", () => {
    hold("one");
    fire(card("one"), "dragstart");
    fire(card("one"), "dragend", { x: 200, y: 50 });
    expect(checkbox("one")).toBeNull();
  });

  it("tells the board of a touch drag only once the finger has moved", () => {
    const backlog = () => screen.getByText("Backlog").closest(".kanban-column")!;
    fire(card("one"), "pointerdown");
    fire(card("one"), "dragstart");
    // Still: no column takes the card, so letting go cannot drop it anywhere.
    fire(card("one"), "dragover", { x: 52, y: 52 });
    expect(backlog()).not.toHaveClass("kanban-column-accepting");
    fire(card("one"), "dragover", { x: 50, y: 90 });
    expect(backlog()).toHaveClass("kanban-column-accepting");
  });

  it("keeps the hold when a list that does not hold the card scrolls", () => {
    const elsewhere = document.body.appendChild(document.createElement("div"));
    fire(card("one"), "pointerdown");
    fire(elsewhere, "scroll");
    wait(500);
    fire(card("one"), "pointerup");
    expect(checkbox("one")).not.toBeNull();
    elsewhere.remove();
  });

  it("does not select when a drag ends before the hold is recognised", () => {
    fire(card("one"), "pointerdown");
    wait(400);
    fire(card("one"), "dragstart");
    fire(card("one"), "dragend");
    wait(500);
    expect(checkbox("one")).toBeNull();
  });

  it("leaves a link in the card to itself", () => {
    const link = card("one").querySelector("a.task-card-issue")!;
    fire(link, "pointerdown");
    wait(500);
    expect(card("one")).not.toHaveClass("task-card-held");
    expect(fire(link, "contextmenu")).toBe(true);
    fire(link, "pointerup");
    expect(checkbox("one")).toBeNull();
  });

  it("shows no context menu during a hold", () => {
    fire(card("one"), "pointerdown");
    expect(fire(card("one"), "contextmenu")).toBe(false);
  });
});

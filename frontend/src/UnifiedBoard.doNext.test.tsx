// @vitest-environment jsdom
// Issue #4228 — the board's "Do next", its badges, and the order it shares with
// the server.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UnifiedBoard } from "./UnifiedBoard.js";
import { api } from "./api/index.js";
import type { Task } from "./api/index.js";
import shared from "../../test/fixtures/queue-order.json";
import { orderTasksForColumn, queuePositions, withQueuePlaces } from "./tasksBoard.js";
import { makeProject, makeTask } from "./test/fixtures.js";
import { boardStoreStubs, placeTask, setDoNext } from "./test/boardStoreStubs.js";
import { dropOnHalf } from "./test/dropLayout.js";

let tasks: Task[];
const refreshTasks = vi.fn(async () => {});
const refreshSessions = vi.fn(async () => {});
const pushToast = vi.fn();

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

const url = (n: number) => `https://github.com/o/r/issues/${n}`;
const linked = (id: number, overrides: Partial<Task> = {}) =>
  makeTask({ id, issueNumber: id, htmlUrl: url(id), status: "ready", ...overrides });
const blockedBy = (...numbers: number[]): Partial<Task> => ({
  dependencyCount: numbers.length,
  blockedState: "blocked",
  blockers: numbers.map((number) => ({
    owner: "o",
    repo: "r",
    number,
    title: "t",
    htmlUrl: null,
  })),
});

const card = (title: string) => screen.getByText(title).closest<HTMLElement>(".task-card")!;
const renderBoard = () => render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
const drag = (id: number) => ({
  dataTransfer: {
    types: ["application/x-mullion-task"],
    getData: () => String(id),
    setData: vi.fn(),
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

describe("the shared queue order", () => {
  const sharedTasks = () =>
    shared.tasks.map((t) =>
      linked(t.id, {
        status: t.status as Task["status"],
        boardOrder: t.boardOrder,
        body: t.body ?? null,
        placedByHand: t.placedByHand ?? false,
        doNextAt: t.doNextAt ?? null,
        resumeQueued: t.resumeQueued ?? false,
        dependencyCount: t.blockedBy?.length ?? 0,
        blockers: blockedBy(...(t.blockedBy ?? [])).blockers,
      }),
    );

  it("shows the Ready tasks in the server's order", () => {
    const all = sharedTasks();
    expect(orderTasksForColumn(all, "ready").map((t) => t.id)).toEqual(shared.ready);
  });

  it("keeps that order in a filtered column that hides the marked task", () => {
    const all = withQueuePlaces(sharedTasks());
    const visible = all.filter((t) => t.id !== 8);
    expect(orderTasksForColumn(visible, "ready")[0].id).toBe(7);
  });

  it("numbers a marked Ready task ahead of the queued ones", () => {
    const all = [
      linked(1, { queuedAt: "2026-01-01T00:00:00.000Z" }),
      linked(2, { doNextAt: "2026-01-01T00:00:00.000Z" }),
    ];
    expect([...queuePositions(all)]).toEqual([
      [2, 1],
      [1, 2],
    ]);
  });
});

describe("UnifiedBoard Do next", () => {
  it("marks from the card's menu without opening the task", async () => {
    tasks = [linked(1, { title: "plain" })];
    const user = userEvent.setup();
    renderBoard();
    await user.click(screen.getByRole("button", { name: "Task actions: plain" }));
    await user.click(screen.getByRole("menuitem", { name: "Do next" }));
    expect(setDoNext).toHaveBeenCalledExactlyOnceWith(1, true, expect.any(String));
  });

  it("removes it from the menu, and says when that fails", async () => {
    tasks = [linked(1, { title: "marked", doNextAt: "2026-01-01T00:00:00.000Z" })];
    setDoNext.mockRejectedValueOnce(new Error("nope"));
    const user = userEvent.setup();
    renderBoard();
    await user.click(screen.getByRole("button", { name: "Task actions: marked" }));
    await user.click(screen.getByRole("menuitem", { name: "Remove Do next" }));
    expect(setDoNext).toHaveBeenCalledExactlyOnceWith(1, false);
    await vi.waitFor(() => expect(pushToast).toHaveBeenCalled());
  });

  it("marks a selection one at a time, in the order shown", async () => {
    const mark = vi.spyOn(api, "markDoNext").mockResolvedValue({ notice: null });
    tasks = [linked(1, { boardOrder: 2 }), linked(2, { boardOrder: 1, body: "Priority: high" })];
    const user = userEvent.setup();
    renderBoard();
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: /^Select all/ }));
    await user.click(screen.getByRole("button", { name: "Do next 2 of 2" }));
    await vi.waitFor(() => expect(mark.mock.calls.map((c) => c[0])).toEqual([2, 1]));
  });

  it("badges the mark, what is needed for it, its Backlog wait and the priority", () => {
    tasks = [
      linked(1, { title: "base", status: "backlog" }),
      linked(2, { title: "middle", ...blockedBy(1) }),
      linked(3, {
        title: "goal",
        body: "Priority: high",
        doNextAt: "2026-01-01T00:00:00.000Z",
        ...blockedBy(2),
      }),
    ];
    renderBoard();
    const goal = within(card("goal"));
    expect(goal.getByText("Do next", { selector: ".task-card-donext" })).toBeInTheDocument();
    expect(goal.getByText("Waits for #1 in Backlog")).toBeInTheDocument();
    expect(card("goal").querySelector(".task-card-priority")).toHaveTextContent("High priority");
    expect(within(card("middle")).getByText("Needed for #3")).toHaveAttribute(
      "title",
      "Needed for: goal",
    );
  });

  it("shows why a dropped card did not land there", async () => {
    tasks = [
      linked(1, { title: "urgent", body: "Priority: high" }),
      linked(2, { title: "idle", body: "Priority: low" }),
    ];
    placeTask.mockResolvedValueOnce("Priority: low stays below high tasks");
    renderBoard();
    fireEvent.dragStart(card("idle"), drag(2));
    dropOnHalf(card("urgent"), drag(2).dataTransfer, "upper");
    expect(placeTask).toHaveBeenCalledExactlyOnceWith(2, { beforeTaskId: 1 }, expect.any(String));
    expect(await screen.findByText("Priority: low stays below high tasks")).toBeInTheDocument();
  });
});

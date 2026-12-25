// @vitest-environment jsdom
// Issue #4387 — "Sort by": what the board shows changes, the stored order never does.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UnifiedBoard } from "./UnifiedBoard.js";
import { useDashboardStore } from "./store/index.js";
import { makeProject, makeTask } from "./test/fixtures.js";

const updateTask = vi.fn(async () => makeTask({}));
const claimTask = vi.fn(async () => makeTask({}));
const unclaimTask = vi.fn(async () => makeTask({}));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useDashboardStore.setState({
    projects: [makeProject({ id: 1 })],
    projectsLoaded: true,
    hosts: [],
    hostsLoaded: true,
    taskMasterEnabled: true,
    tasks: [
      makeTask({ id: 1, status: "ready", boardOrder: 0, issueNumber: 10, title: "ten" }),
      makeTask({ id: 2, status: "ready", boardOrder: 1, issueNumber: 30, title: "thirty" }),
      makeTask({ id: 3, status: "ready", boardOrder: 2, issueNumber: 20, title: "twenty" }),
      makeTask({ id: 4, status: "backlog", issueNumber: 5, title: "five" }),
    ],
    tasksLoaded: true,
    refreshTasks: vi.fn(async () => {}),
    updateTask,
    claimTask,
    unclaimTask,
  });
});
afterEach(() => vi.restoreAllMocks());

const board = (phone = false) =>
  render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} phone={phone} />);
const ready = () =>
  [
    ...document.querySelectorAll(
      '.kanban-column[data-status="ready"] .task-card-title, ' +
        '.stacked-section[data-status="ready"] .task-card-title',
    ),
  ].map((el) => el.textContent);
const card = (title: string) => screen.getByText(title).closest<HTMLElement>(".task-card")!;
const column = (status: string) =>
  document.querySelector<HTMLElement>(`.kanban-column[data-status="${status}"]`)!;
const drag = (id: number) => ({
  dataTransfer: {
    types: ["application/x-mullion-task"],
    getData: () => String(id),
    setData: vi.fn(),
  },
});
const sortByIssue = () =>
  localStorage.setItem("crs.taskSort", JSON.stringify({ by: "issue", dir: "newest" }));

async function chooseSort(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("button", { name: "Display" }));
  await user.click(screen.getByRole("radio", { name }));
}

// #4385 — a narrow card leaves the project name out only when the filter holds one project.
describe("UnifiedBoard one-project filter", () => {
  it.each([
    [[], 0],
    [[1], 4],
    [[1, 2], 0],
  ])("marks the cards for project filter %j", (projectIds, count) => {
    useDashboardStore.setState({ projects: [makeProject({ id: 1 }), makeProject({ id: 2 })] });
    localStorage.setItem("crs.taskProjectFilter", JSON.stringify(projectIds));
    board();
    expect(document.querySelectorAll(".task-card-one-project")).toHaveLength(count);
  });
});

describe("UnifiedBoard Sort by", () => {
  it("reorders the lanes, shows a token that removes the sort, and writes nothing", async () => {
    const user = userEvent.setup();
    board();
    expect(ready()).toEqual(["ten", "thirty", "twenty"]);
    await chooseSort(user, "Issue number");
    expect(ready()).toEqual(["thirty", "twenty", "ten"]);
    await user.click(screen.getByRole("radio", { name: "Oldest first" }));
    expect(ready()).toEqual(["ten", "twenty", "thirty"]);
    expect(screen.getByText("Sorted: issue number, oldest first")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear all" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Remove sort" }));
    expect(ready()).toEqual(["ten", "thirty", "twenty"]);
    expect(screen.queryByRole("radio", { name: "Oldest first" })).not.toBeInTheDocument();
    expect(updateTask).not.toHaveBeenCalled();
    expect(claimTask).not.toHaveBeenCalled();
  });

  it("keeps each card's queue number, and survives a reload", async () => {
    const user = userEvent.setup();
    board();
    await chooseSort(user, "Issue number");
    expect(card("thirty")).toHaveTextContent("Queue #2");
    cleanup();
    board();
    expect(ready()).toEqual(["thirty", "twenty", "ten"]);
  });

  it("reads an unknown stored value as queue order", () => {
    localStorage.setItem("crs.taskSort", JSON.stringify({ by: "title" }));
    board();
    expect(ready()).toEqual(["ten", "thirty", "twenty"]);
    expect(screen.queryByText(/^Sorted:/)).not.toBeInTheDocument();
  });

  it("reorders the stacked board", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 500,
    } as DOMRect);
    sortByIssue();
    board();
    expect(document.querySelector('[data-board-layout="stacked"]')).not.toBeNull();
    expect(ready()).toEqual(["thirty", "twenty", "ten"]);
  });

  it("reorders the phone's list, from the sheet and without a token", async () => {
    const user = userEvent.setup();
    board(true);
    await user.click(screen.getByRole("button", { name: "Filter" }));
    await user.click(screen.getByRole("radio", { name: "Issue number" }));
    await user.click(screen.getByRole("button", { name: "Close filters" }));
    expect(ready()).toEqual(["thirty", "twenty", "ten"]);
    expect(screen.queryByText(/^Sorted:/)).not.toBeInTheDocument();
  });

  it("refuses a reorder inside a column and says why", () => {
    sortByIssue();
    board();
    fireEvent.dragStart(card("ten"), drag(1));
    fireEvent.drop(card("thirty"), drag(1));
    expect(screen.getByText("Reordering is off while the board is sorted.")).toBeInTheDocument();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("moves a card to another status and appends it there", () => {
    sortByIssue();
    board();
    fireEvent.dragStart(card("five"), drag(4));
    fireEvent.drop(card("thirty"), drag(4));
    expect(updateTask).toHaveBeenCalledWith(
      4,
      { status: "ready", boardOrder: 3 },
      expect.any(String),
    );
    expect(updateTask).toHaveBeenCalledTimes(1);
  });

  it("claims to the back of the queue wherever a queued card is, with no divider", () => {
    useDashboardStore.setState({
      tasks: [
        makeTask({ id: 1, status: "ready", issueNumber: 1, title: "waiting" }),
        makeTask({ id: 2, status: "in_progress", issueNumber: 2, title: "running" }),
        makeTask({ id: 3, status: "claimed", issueNumber: 3, title: "queued" }),
      ],
    });
    sortByIssue();
    board();
    expect(screen.queryByText("Queued (top runs next)")).not.toBeInTheDocument();
    fireEvent.dragStart(card("waiting"), drag(1));
    fireEvent.drop(card("queued"), drag(1));
    expect(claimTask).toHaveBeenCalledExactlyOnceWith(1, { beforeTaskId: null });
    expect(column("in_progress")).toHaveTextContent("queued");
  });

  it("replaces the Unblocks others order while a sort is chosen", async () => {
    const blockedBy = (number: number) => ({
      blockedState: "blocked" as const,
      blockers: [{ owner: "a", repo: "b", number, title: "blocker", htmlUrl: null }],
    });
    const url = (n: number) => `https://github.com/a/b/issues/${n}`;
    useDashboardStore.setState({
      tasks: [
        makeTask({
          id: 1,
          status: "ready",
          boardOrder: 0,
          issueNumber: 30,
          title: "thirty",
          htmlUrl: url(30),
        }),
        makeTask({
          id: 2,
          status: "ready",
          boardOrder: 1,
          issueNumber: 10,
          title: "ten",
          htmlUrl: url(10),
        }),
        makeTask({ id: 3, status: "backlog", issueNumber: 40, title: "a", ...blockedBy(10) }),
        makeTask({ id: 4, status: "backlog", issueNumber: 41, title: "b", ...blockedBy(10) }),
        makeTask({ id: 5, status: "backlog", issueNumber: 42, title: "c", ...blockedBy(30) }),
      ],
    });
    localStorage.setItem("crs.taskUnblocking", "1");
    const user = userEvent.setup();
    board();
    expect(ready()).toEqual(["ten", "thirty"]);
    await chooseSort(user, "Issue number");
    expect(ready()).toEqual(["thirty", "ten"]);
  });

  it("sorts inside each epic lane", () => {
    const child = (id: number, issueNumber: number, parent: number) =>
      makeTask({
        id,
        status: "ready",
        boardOrder: id,
        issueNumber,
        title: `issue ${issueNumber}`,
        parentIssueNumber: parent,
        parentIssueRepo: "a/b",
        parentIssueTitle: `epic ${parent}`,
      });
    useDashboardStore.setState({
      tasks: [child(1, 1, 100), child(2, 2, 100), child(3, 3, 200), child(4, 4, 200)],
    });
    localStorage.setItem("crs.taskGroupBy", "epic");
    sortByIssue();
    board();
    const lanes = [...document.querySelectorAll(".task-lane")].map((lane) =>
      [...lane.querySelectorAll(".task-card-title")].map((el) => el.textContent),
    );
    expect(lanes).toHaveLength(2);
    expect(lanes).toContainEqual(["issue 2", "issue 1"]);
    expect(lanes).toContainEqual(["issue 4", "issue 3"]);
  });
});

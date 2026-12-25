// @vitest-environment jsdom
// #4224 — the triage filters on the board: menu groups, tokens and Clear, the
// "Unblocks others" order and its refused reorder.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UnifiedBoard } from "../UnifiedBoard.js";
import type { Project, Task } from "../api/index.js";
import { makeProject, makeTask } from "../test/fixtures.js";
import { boardStoreStubs } from "../test/boardStoreStubs.js";
import { dropOnHalf } from "../test/dropLayout.js";

let projects: Project[];
let tasks: Task[];
const updateTask = vi.fn(async () => makeTask({}));
const claimTask = vi.fn(async () => makeTask({}));

function storeState() {
  return {
    ...boardStoreStubs,
    followedProjectId: null,
    sessions: [],
    projects,
    tasks,
    tasksLoaded: true,
    taskMasterEnabled: true,
    kanbanOrder: {},
    hideEndedSessions: false,
    settings: { sessions: { confirmBeforeKill: false } },
    events: {},
    sessionGitStatuses: {},
    gitDiffStats: {},
    gitBranchesByProject: {},
    prsByProject: {},
    refreshTasks: vi.fn(async () => {}),
    updateTask,
    claimTask,
  };
}

vi.mock("../store/index.js", () => ({
  useDashboardStore: Object.assign(
    (selector?: (s: ReturnType<typeof storeState>) => unknown) =>
      selector ? selector(storeState()) : storeState(),
    { getState: () => storeState() },
  ),
}));

const renderBoard = () => render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);

const blockedBy = (number: number) => ({
  blockedState: "blocked" as const,
  blockers: [{ owner: "acme", repo: "widgets", number, title: "x", htmlUrl: null }],
});
const issue = (n: number) => ({
  issueNumber: n,
  htmlUrl: `https://github.com/acme/widgets/issues/${n}`,
});

const board = () => [
  makeTask({ id: 1, status: "ready", boardOrder: 0, title: "feat(tasks): one", ...issue(1) }),
  makeTask({ id: 2, status: "ready", boardOrder: 1, title: "fix(uiux): two", ...issue(2) }),
  makeTask({ id: 3, status: "ready", boardOrder: 2, title: "three", ...issue(3) }),
  makeTask({ id: 4, status: "backlog", title: "dep a", waitKind: null, ...blockedBy(2) }),
  makeTask({ id: 5, status: "backlog", title: "dep b", ...blockedBy(2) }),
  makeTask({ id: 6, status: "claimed", title: "dep c", waitKind: "blocker", ...blockedBy(1) }),
];

const column = (status: string) =>
  document.querySelector<HTMLElement>(`.kanban-column[data-status="${status}"]`) ??
  screen
    .getByText(status === "ready" ? "Ready" : "Backlog", { selector: ".kanban-column-title" })
    .closest<HTMLElement>(".kanban-column")!;
const titles = (status: string) =>
  [...column(status).querySelectorAll(".task-card-title")].map((el) => el.textContent);
const card = (title: string) => screen.getByText(title).closest<HTMLElement>(".task-card")!;
const tokens = () => screen.queryByRole("group", { name: "Active filters" });

function drag(source: HTMLElement, target: HTMLElement) {
  const data = new Map<string, string>();
  const dataTransfer = {
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? "",
    get types() {
      return [...data.keys()];
    },
  };
  act(() => void fireEvent.dragStart(source, { dataTransfer }));
  act(() => dropOnHalf(target, dataTransfer, "upper"));
}

const epic = (parentIssueNumber: number, parentIssueTitle: string) => ({
  parentIssueNumber,
  parentIssueRepo: "acme/widgets",
  parentIssueTitle,
});
/** Opens one of the bar's menus unless it is already open. */
async function openMenu(user: ReturnType<typeof userEvent.setup>, name: string) {
  if (screen.queryByRole("group", { name })) return;
  await user.click(screen.getByRole("button", { name: new RegExp(`^${name}\\b`) }));
}
/** Opens one section of the Filter menu (#4289), closing whichever was open. */
async function openSection(user: ReturnType<typeof userEvent.setup>, name: string) {
  const closed = { name: new RegExp(`^${name}\\b`), expanded: false };
  await user.click(screen.getByRole("button", closed));
}

beforeEach(() => {
  localStorage.clear();
  updateTask.mockClear();
  claimTask.mockClear();
  projects = [makeProject({ id: 1 })];
  tasks = board();
});

describe("triage filter groups", () => {
  it.each([
    [
      "Waiting for",
      "checkbox",
      /^Blocker \d/,
      "Waiting for: Blocker",
      "crs.taskWaitFilter",
      ["dep c"],
    ],
    ["Type", "button", /^feat \d/, "Type: feat", "crs.taskTypeFilter", ["feat(tasks): one"]],
    ["Area", "checkbox", /^uiux \d/, "Area: uiux", "crs.taskAreaFilter", ["fix(uiux): two"]],
    [
      null,
      "checkbox",
      /^Unblocks others/,
      "Unblocks others",
      "crs.taskUnblocking",
      ["feat(tasks): one", "fix(uiux): two"],
    ],
  ])(
    "%s %s %s shows a token, is saved, and Clear removes it",
    async (section, role, name, token, key, shown) => {
      const user = userEvent.setup();
      renderBoard();
      await user.click(screen.getByRole("button", { name: /^Filter/ }));
      if (section) {
        await user.click(screen.getByRole("button", { name: new RegExp(`^${section}`) }));
      }
      await user.click(screen.getByRole(role, { name }));

      expect(within(tokens()!).getByText(token)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Filter 1 active" })).toBeInTheDocument();
      const visible = [...document.querySelectorAll(".task-card-title")].map(
        (el) => el.textContent,
      );
      expect(visible.sort()).toEqual([...shown].sort());
      expect(localStorage.getItem(key)).not.toBeNull();

      await user.click(within(tokens()!).getByRole("button", { name: "Clear all" }));
      expect(tokens()).toBeNull();
      expect(document.querySelectorAll(".task-card-title")).toHaveLength(tasks.length);
    },
  );

  it("restores a saved choice and removes it from its token", async () => {
    localStorage.setItem("crs.taskWaitFilter", JSON.stringify(["blocker", "nonsense"]));
    const user = userEvent.setup();
    renderBoard();
    expect(screen.queryByText("three")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Remove waiting filter Blocker" }));
    expect(screen.getByText("three")).toBeInTheDocument();
  });

  it("offers Can start now with its count", () => {
    renderBoard();
    expect(screen.getByRole("button", { name: /^Can start now/ })).toHaveTextContent("3");
  });
});

describe("unblocks others", () => {
  it("chips the blockers, and orders them by count while on", async () => {
    const user = userEvent.setup();
    renderBoard();
    expect(card("fix(uiux): two")).toHaveTextContent("Unblocks 2");
    expect(card("feat(tasks): one")).toHaveTextContent("Unblocks 1");
    expect(card("three")).not.toHaveTextContent("Unblocks");
    expect(titles("ready")).toEqual(["fix(uiux): two", "feat(tasks): one", "three"]);

    await user.click(screen.getByRole("button", { name: /^Filter/ }));
    await user.click(screen.getByRole("checkbox", { name: /^Unblocks others/ }));
    expect(titles("ready")).toEqual(["fix(uiux): two", "feat(tasks): one"]);
  });

  it("refuses a reorder inside a column and says why", () => {
    localStorage.setItem("crs.taskUnblocking", "1");
    renderBoard();
    drag(card("feat(tasks): one"), card("fix(uiux): two"));
    expect(updateTask).not.toHaveBeenCalled();
    expect(screen.getByText(/Reordering is off/)).toBeInTheDocument();
  });

  it("drops the queue divider, since the shown order is not the queue", async () => {
    tasks = [
      ...board(),
      makeTask({ id: 7, status: "in_progress", title: "running", ...issue(7) }),
      makeTask({ id: 8, status: "claimed", title: "queued", ...issue(8) }),
      makeTask({ id: 9, status: "backlog", title: "dep d", ...blockedBy(8) }),
    ];
    const user = userEvent.setup();
    renderBoard();
    expect(screen.getByText("Queued (top runs next)")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Filter/ }));
    await user.click(screen.getByRole("checkbox", { name: /^Unblocks others/ }));
    expect(screen.getByText("queued")).toBeInTheDocument();
    expect(screen.queryByText("Queued (top runs next)")).not.toBeInTheDocument();
  });

  it("claims to the back of the queue, not before the card it was dropped on", () => {
    localStorage.setItem("crs.taskUnblocking", "1");
    tasks.push(
      makeTask({ id: 7, status: "claimed", title: "queued blocker", ...issue(7) }),
      makeTask({ id: 8, status: "backlog", title: "dep d", ...blockedBy(7) }),
    );
    renderBoard();
    drag(card("fix(uiux): two"), card("queued blocker"));
    expect(claimTask).toHaveBeenCalledWith(2, { beforeTaskId: null });
  });

  it("claims to the front of the queue when dropped on a running card", () => {
    localStorage.setItem("crs.taskUnblocking", "1");
    tasks.push(
      makeTask({ id: 8, status: "in_progress", title: "running blocker", ...issue(8) }),
      makeTask({ id: 9, status: "backlog", title: "dep d", ...blockedBy(8) }),
    );
    renderBoard();
    drag(card("fix(uiux): two"), card("running blocker"));
    expect(claimTask).toHaveBeenCalledWith(2, { beforeTaskId: 6 });
  });

  it("still moves a card to another column, to the end of it", () => {
    localStorage.setItem("crs.taskUnblocking", "1");
    renderBoard();
    drag(card("fix(uiux): two"), column("backlog"));
    expect(updateTask).toHaveBeenCalledWith(
      2,
      expect.objectContaining({ status: "backlog" }),
      expect.any(String),
    );
    expect(updateTask).toHaveBeenCalledWith(
      2,
      { status: "backlog", boardOrder: 2 },
      expect.any(String),
    );
  });
});

describe("narrowed filter options (#4288)", () => {
  it("choosing a project shortens the Epic and Area lists and keeps another project's epic", async () => {
    projects = [makeProject({ id: 1, name: "demo" }), makeProject({ id: 2, name: "other" })];
    tasks = [
      makeTask({
        id: 1,
        projectId: 1,
        status: "ready",
        title: "feat(api): a",
        ...epic(10, "Parent A"),
      }),
      makeTask({
        id: 2,
        projectId: 2,
        status: "ready",
        title: "feat(web): b",
        ...epic(20, "Parent B"),
      }),
    ];
    const user = userEvent.setup();
    renderBoard();
    await openMenu(user, "Filter");
    await openSection(user, "Area");
    expect(screen.getByRole("checkbox", { name: "api 1" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "web 1" })).toBeInTheDocument();
    await openSection(user, "Epic");
    await user.click(screen.getByRole("checkbox", { name: "#20 Parent B 1" }));

    await openMenu(user, "Projects");
    await user.click(screen.getByRole("checkbox", { name: /^demo\b/ }));
    await openMenu(user, "Filter");
    // The selected epic of project "other" leaves no task of "demo" to narrow Area to.
    expect(screen.queryByRole("button", { name: /^Area\b/ })).toBeNull();
    await openSection(user, "Epic");
    expect(screen.getByRole("checkbox", { name: "#20 Parent B 0" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^#10 Parent A/ })).toBeInTheDocument();
    expect(screen.getByText(/Epic: #20 Parent B/)).toBeInTheDocument();

    await user.click(screen.getByRole("checkbox", { name: "#20 Parent B 0" }));
    expect(screen.queryByRole("checkbox", { name: /Parent B/ })).toBeNull();
    await openSection(user, "Area");
    expect(screen.getByRole("checkbox", { name: "api 1" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /^web\b/ })).toBeNull();
  });
});

// @vitest-environment jsdom
// The compact toolbar of a board under 900px (#4384). Mounts the full
// <UnifiedBoard> with a ResizeObserver the test drives, since which toolbar
// shows is decided by the board's own measured width.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UnifiedBoard } from "../UnifiedBoard.js";
import type { Project, Task } from "../api/index.js";
import {
  makeAppSettings,
  makeProject,
  makeTask,
  makeTaskMaster,
  makeTaskMasterEnv,
} from "../test/fixtures.js";
import { expectNameHasVisibleText } from "../test/a11y.js";
import { boardStoreStubs } from "../test/boardStoreStubs.js";
import { STORAGE_KEYS } from "../lib/persistedState.js";

let tasks: Task[];
let projects: Project[];

function storeState() {
  return {
    ...boardStoreStubs,
    sessions: [],
    projects,
    tasks,
    tasksLoaded: true,
    taskMasterEnabled: true,
    kanbanOrder: {},
    hideEndedSessions: false,
    refreshTasks: vi.fn(async () => {}),
    taskMasterEnv: makeTaskMasterEnv({ maxConcurrent: 9 }),
    settings: {
      ...makeAppSettings({ taskMaster: makeTaskMaster() }),
      sessions: { confirmBeforeKill: false },
    },
    theme: "dark",
    events: {},
    sessionGitStatuses: {},
    gitDiffStats: {},
    gitBranchesByProject: {},
    prsByProject: {},
    mutedSessionIds: [] as number[],
  };
}

vi.mock("../store/index.js", () => {
  const useDashboardStore = (selector?: (s: unknown) => unknown) =>
    selector ? selector(storeState()) : storeState();
  useDashboardStore.getState = storeState;
  return { useDashboardStore };
});

let boardWidth = 0;
const observers = new Set<() => void>();
class FakeResizeObserver {
  constructor(private cb: () => void) {
    observers.add(cb);
  }
  observe() {}
  disconnect() {
    observers.delete(this.cb);
  }
}
function resizeBoard(width: number) {
  boardWidth = width;
  act(() => observers.forEach((cb) => cb()));
}
const originalRect = Element.prototype.getBoundingClientRect;

beforeEach(() => {
  projects = [makeProject({ id: 1, name: "demo" }), makeProject({ id: 2, name: "other" })];
  tasks = [
    makeTask({ id: 1, projectId: 1, status: "ready", title: "Next up" }),
    makeTask({ id: 2, projectId: 2, status: "in_progress", title: "Being built" }),
    makeTask({
      id: 3,
      projectId: 1,
      status: "reviewing",
      title: "Waiting on you",
      approvalState: "awaiting-human",
    }),
  ];
  boardWidth = 0;
  observers.clear();
  localStorage.clear();
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (!this.classList.contains("kanban-unified")) return originalRect.call(this);
    return { ...originalRect.call(this), width: boardWidth };
  };
});

afterEach(() => {
  Element.prototype.getBoundingClientRect = originalRect;
  vi.unstubAllGlobals();
});

function renderBoard(width: number, props: { phone?: boolean; railStatusList?: boolean } = {}) {
  boardWidth = width;
  return render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} {...props} />);
}
const toolbar = () => document.querySelector<HTMLElement>(".task-filter-bar")!;
const inBar = () => within(toolbar());
const viewButton = () => inBar().getByRole("button", { name: /, quick view/ });
const search = () => screen.getByRole("searchbox", { name: "Search tasks" });
const cards = () => [...document.querySelectorAll(".task-card-title")].map((e) => e.textContent);
const openSheet = async () => {
  await userEvent.click(inBar().getByRole("button", { name: /^Filter/ }));
  return within(screen.getByRole("dialog", { name: "Task filters" }));
};
// The order the toolbar's controls sit in the DOM, which is their order on screen.
const controlNames = () =>
  [...document.querySelectorAll(".task-compact-row :is(button, input)")].map((el) =>
    (el.getAttribute("aria-label") ?? "").replace(/,.*$/, ""),
  );

describe.each([
  ["stacked", 400],
  ["lanes", 765],
] as const)("compact toolbar, %s", (layout, width) => {
  it("replaces the menu buttons with one Filter button", () => {
    renderBoard(width);
    for (const name of ["Facets panel", "Views", "Display"]) {
      expect(inBar().queryByRole("button", { name })).toBeNull();
    }
    expect(inBar().queryByRole("button", { name: /^Projects/ })).toBeNull();
    expect(inBar().queryByRole("group", { name: "Quick views" })).toBeNull();
    for (const name of ["Filter", "Select", "New task"]) {
      expect(inBar().getByRole("button", { name })).toBeInTheDocument();
    }
    expect(search()).toBeInTheDocument();
  });

  it("orders the controls the way the layout shows them", () => {
    renderBoard(width);
    const names = controlNames().slice(1);
    expect(names).toEqual(
      layout === "stacked"
        ? ["1/9 slots", "New task", "Search tasks", "Filter", "Select"]
        : ["Search tasks", "Filter", "Select", "1/9 slots", "New task"],
    );
  });

  it("holds every setting in the sheet, without a second search box or quick views", async () => {
    renderBoard(width);
    const sheet = await openSheet();
    expect(sheet.getByText("Saved views")).toBeInTheDocument();
    expect(sheet.getByRole("checkbox", { name: /demo/ })).toBeInTheDocument();
    expect(sheet.getByRole("checkbox", { name: "Unblocks others" })).toBeInTheDocument();
    expect(sheet.getByRole("checkbox", { name: /Hide Done/ })).toBeInTheDocument();
    expect(sheet.getByRole("checkbox", { name: "Show archived" })).toBeInTheDocument();
    expect(sheet.getByRole("button", { name: "Clear done" })).toBeInTheDocument();
    expect(sheet.queryByRole("searchbox", { name: "Search tasks" })).toBeNull();
    expect(sheet.queryByRole("group", { name: "Quick views" })).toBeNull();
    const facets = sheet.queryByRole("radiogroup", { name: "Facets panel" });
    // Only lanes are grouped.
    expect(sheet.queryByRole("radiogroup", { name: "Group by" }) !== null).toBe(layout === "lanes");
    if (layout === "stacked") {
      expect(facets).toBeNull();
      return;
    }
    await userEvent.click(within(facets!).getByRole("radio", { name: "On" }));
    expect(document.querySelector(".task-board-body--facets")).not.toBeNull();
  });
});

describe("compact toolbar quick view menu", () => {
  it("shows the current view and count, and choosing one narrows the board and closes", async () => {
    renderBoard(400);
    expect(viewButton()).toHaveTextContent("All 3");
    expectNameHasVisibleText(viewButton());
    await userEvent.click(viewButton());
    const menu = within(screen.getByRole("group", { name: "Quick views" }));
    expect(menu.getAllByRole("button")).toHaveLength(7);
    expect(menu.getByRole("button", { name: "All 3" })).toHaveAttribute("aria-current", "true");
    await userEvent.click(menu.getByRole("button", { name: "Needs me 1" }));
    expect(screen.queryByRole("group", { name: "Quick views" })).toBeNull();
    expect(cards()).toEqual(["Waiting on you"]);
    expect(viewButton()).toHaveTextContent("Needs me 1");
    expectNameHasVisibleText(viewButton());
  });

  it("dots the button while another view hides tasks that need you", async () => {
    renderBoard(400);
    expect(viewButton()).toHaveAccessibleName("All 3, quick view, 1 task needs you");
    expect(document.querySelector(".task-quick-menu-dot")).not.toBeNull();
    await userEvent.click(viewButton());
    await userEvent.click(screen.getByRole("button", { name: "Needs me 1" }));
    expect(viewButton()).toHaveAccessibleName("Needs me 1, quick view");
    expect(document.querySelector(".task-quick-menu-dot")).toBeNull();
  });

  it("works from the keyboard, and Escape closes it back onto the button", async () => {
    renderBoard(400);
    viewButton().focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "All 3" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "Quick views" })).toBeNull();
    expect(viewButton()).toHaveFocus();
  });
});

describe("compact toolbar filters and selection", () => {
  it("counts active filters without the search text or the quick view", async () => {
    localStorage.setItem(STORAGE_KEYS.taskProjectFilter, "[1]");
    renderBoard(400);
    await userEvent.type(search(), "wait");
    await userEvent.click(viewButton());
    await userEvent.click(screen.getByRole("button", { name: /^Needs me/ }));
    expect(inBar().getByRole("button", { name: "Filter, 1 active" })).toHaveTextContent("1");
  });

  it("shows active filters, the project included, as removable tokens", async () => {
    localStorage.setItem(STORAGE_KEYS.taskProjectFilter, "[1]");
    renderBoard(400);
    const tokens = () => screen.queryByRole("group", { name: "Active filters" });
    expect(within(tokens()!).getByText("Project: demo")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove project filter demo" }));
    expect(tokens()).toBeNull();
    expect(cards()).toHaveLength(3);
  });

  it("swaps the search box, Filter and Select for Done and Select all while selecting", async () => {
    renderBoard(400);
    await userEvent.click(inBar().getByRole("button", { name: "Select" }));
    expect(screen.queryByRole("searchbox", { name: "Search tasks" })).toBeNull();
    expect(inBar().queryByRole("button", { name: /^Filter/ })).toBeNull();
    expect(inBar().getByRole("button", { name: "Select all" })).toBeInTheDocument();
    await userEvent.click(inBar().getByRole("button", { name: "Done" }));
    expect(search()).toBeInTheDocument();
  });
});

describe("compact toolbar and the board's width", () => {
  it("keeps the search box, its text, focus and cursor across both limits", async () => {
    renderBoard(1200);
    const box = search() as HTMLInputElement;
    await userEvent.type(box, "Next");
    box.setSelectionRange(2, 2);
    for (const width of [765, 400, 765, 1200, 400, 1200]) {
      resizeBoard(width);
      expect(search()).toBe(box);
      expect(box).toHaveFocus();
      expect(box).toHaveValue("Next");
      expect(box.selectionStart).toBe(2);
    }
  });

  it("keeps the full toolbar from 900px, and unmeasured", () => {
    renderBoard(900);
    expect(inBar().getByRole("button", { name: "Display" })).toBeInTheDocument();
    resizeBoard(899);
    expect(inBar().queryByRole("button", { name: "Display" })).toBeNull();
    resizeBoard(0);
    expect(inBar().getByRole("button", { name: "Display" })).toBeInTheDocument();
  });

  it("closes the sheet for good when the board widens past the limit", async () => {
    renderBoard(400);
    await openSheet();
    resizeBoard(1200);
    expect(screen.queryByRole("dialog", { name: "Task filters" })).toBeNull();
    resizeBoard(400);
    expect(screen.queryByRole("dialog", { name: "Task filters" })).toBeNull();
  });

  it("leaves the phone's toolbar as it was", () => {
    renderBoard(390, { phone: true });
    expect(document.querySelector(".task-compact-row")).toBeNull();
    expect(screen.getByRole("button", { name: /^Needs you/, pressed: false })).toBeInTheDocument();
  });

  it("drops the status strip only while the rail lists the statuses", () => {
    const view = renderBoard(400, { railStatusList: true });
    expect(screen.queryByRole("navigation", { name: "Jump to status" })).toBeNull();
    view.unmount();
    renderBoard(400);
    expect(screen.getByRole("navigation", { name: "Jump to status" })).toBeInTheDocument();
  });
});

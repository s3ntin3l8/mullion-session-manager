// @vitest-environment jsdom
// UnifiedBoard's status columns — split out of the former monolithic
// UnifiedBoard.test.tsx (PR 28, Wave 5 of
// .claude/plans/can-we-do-a-warm-cocke.md), owns every test that exercises
// TaskColumn.tsx's own region (column counts, the board-level empty state,
// and the tasksLoaded mount gating that decides whether it shows). Card
// content itself is TaskCard.test.tsx's concern — see that file's own
// header comment. Still mounts the full `<UnifiedBoard>` (same reasoning as
// session-row/Header.test.tsx's own header comment).
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UnifiedBoard } from "../UnifiedBoard.js";
import type {
  GitBranchesResult,
  GitDiffStats,
  GitHubPRsStatus,
  GitStatus,
  NotificationEvent,
  Project,
  Session,
  Task,
} from "../api/index.js";
import { makeProject, makeTask } from "../test/fixtures.js";
import { boardStoreStubs } from "../test/boardStoreStubs.js";

let sessions: Session[];
let projects: Project[];
let tasks: Task[];
let tasksLoaded: boolean;
let taskMasterEnabled: boolean;
let kanbanOrder: Record<string, number[]>;
let events: Record<number, NotificationEvent[]>;
let sessionGitStatuses: Record<number, GitStatus | null>;
let gitDiffStats: Record<number, GitDiffStats | null>;
let gitBranchesByProject: Record<number, GitBranchesResult | undefined>;
let prsByProject: Record<number, GitHubPRsStatus | undefined>;
let hideEndedSessions: boolean;

const setKanbanColumnOrder = vi.fn((columnId: string, order: number[]) => {
  kanbanOrder = { ...kanbanOrder, [columnId]: order };
});
const setViewMode = vi.fn();
const deleteSession = vi.fn(async () => {});
const refreshTasks = vi.fn(async () => {});
const updateTask = vi.fn(async () => makeTask({}));
const createTask = vi.fn(async () => makeTask({}));
const approveProposal = vi.fn(async () => makeTask({}));
const dismissProposal = vi.fn(async () => makeTask({}));

function storeState() {
  return {
    sessions,
    projects,
    tasks,
    tasksLoaded,
    ...boardStoreStubs,
    taskMasterEnabled,
    kanbanOrder,
    setKanbanColumnOrder,
    deleteSession,
    setViewMode,
    hideEndedSessions,
    refreshTasks,
    updateTask,
    createTask,
    approveProposal,
    dismissProposal,
    settings: { sessions: { confirmBeforeKill: false } },
    theme: "dark",
    events,
    sessionGitStatuses,
    gitDiffStats,
    gitBranchesByProject,
    prsByProject,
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
  sessions = [];
  projects = [makeProject({ id: 1, name: "demo" }), makeProject({ id: 2, name: "other" })];
  tasks = [];
  // Defaults to "loaded" — this file's own concern is the board's rendered
  // content. The pre-load skeleton is the test further down; the flag's own
  // semantics live in store.tasksLoaded.test.ts. Individual tests override
  // this to false where the pre-load state matters.
  tasksLoaded = true;
  taskMasterEnabled = true;
  kanbanOrder = {};
  events = {};
  sessionGitStatuses = {};
  gitDiffStats = {};
  gitBranchesByProject = {};
  prsByProject = {};
  hideEndedSessions = false;
  setKanbanColumnOrder.mockClear();
  setViewMode.mockClear();
  deleteSession.mockClear();
  refreshTasks.mockClear();
  updateTask.mockClear();
  createTask.mockClear();
  approveProposal.mockClear();
  dismissProposal.mockClear();
  localStorage.clear();
});

describe("UnifiedBoard task columns", () => {
  it("renders one column per board status (Claimed is folded into In progress) with correct counts", () => {
    tasks = [
      makeTask({ id: 1, status: "backlog" }),
      makeTask({ id: 2, status: "ready" }),
      makeTask({ id: 3, status: "ready" }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);

    const columns = screen.getAllByText(
      /^Backlog$|^Ready$|^In Progress$|^Reviewing$|^Done$|^Failed$/,
      { selector: ".kanban-column-title" },
    );
    expect(columns).toHaveLength(6);

    const readyColumn = screen
      .getByText("Ready", { selector: ".kanban-column-title" })
      .closest(".kanban-column")!;
    expect(readyColumn.querySelector(".kanban-column-count")?.textContent).toBe("2");
  });

  it("shows 'No tasks yet.' with the mullion-task hint when there are no tasks", () => {
    tasks = [];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByText("No tasks yet.")).toBeInTheDocument();
    expect(screen.getByText(/mullion-task/)).toBeInTheDocument();
  });

  // store.tasksLoaded.test.ts covers the flag's own semantics; this is the
  // consumer side — without gating on it, this message flashed on every
  // single board open (tasks always starts as [] until the mount effect's
  // own refreshTasks() lands), not just on a genuinely empty board.
  it("does not show 'No tasks yet.' before the first refreshTasks() attempt has landed", () => {
    tasks = [];
    tasksLoaded = false;
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.queryByText("No tasks yet.")).toBeNull();
  });

  it("still renders the six columns while tasksLoaded is false", () => {
    tasks = [];
    tasksLoaded = false;
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(
      screen.getAllByText(/^Backlog$|^Ready$|^In Progress$|^Reviewing$|^Done$|^Failed$/, {
        selector: ".kanban-column-title",
      }),
    ).toHaveLength(6);
  });

  // Issue #1885 — before the first fetch lands the columns used to read as
  // empty ("No tasks"), which is the same premature answer as "No tasks
  // yet." Card-shaped bones keep the board's shape, and the word
  // "Loading…" is not what stands in for them.
  it("renders a skeleton instead of the word Loading… before the first task fetch lands", () => {
    tasks = [];
    tasksLoaded = false;
    const { container } = render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    expect(screen.queryByText("No tasks")).not.toBeInTheDocument();
    const bones = container.querySelectorAll(".ui-skeleton");
    // One column, two bones — seven columns on the desktop board.
    expect(bones.length).toBe(12);
    for (const bone of bones) {
      expect(bone).toHaveAttribute("aria-hidden", "true");
    }
    expect(container.querySelector(".kanban-unified-tasks")).toHaveAttribute("aria-busy", "true");
    const status = screen.getByRole("status");
    expect(status).toHaveClass("visually-hidden");
    expect(status).toHaveTextContent("Loading tasks");
    // The status is a sibling of the busy region, not a descendant. aria-busy
    // would otherwise defer the announcement.
    expect(status.closest("[aria-busy='true']")).toBeNull();
    // Pending columns have no count node. An empty span would still paint
    // the pill (background and padding).
    expect(container.querySelector(".kanban-column-count")).toBeNull();
  });

  it("calls refreshTasks on mount", () => {
    tasks = [makeTask({ id: 1 })];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(refreshTasks).toHaveBeenCalled();
  });

  it("issue: shows a blocked-count chip on a column with a blocked task", () => {
    tasks = [
      makeTask({ id: 1, status: "ready", blockedState: "clear" }),
      makeTask({
        id: 2,
        status: "ready",
        blockedState: "blocked",
        blockers: [{ owner: "acme", repo: "widgets", number: 12, title: "x", htmlUrl: null }],
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);

    const readyColumn = screen
      .getByText("Ready", { selector: ".kanban-column-title" })
      .closest(".kanban-column")!;
    const chip = readyColumn.querySelector(".kanban-column-blocked-count");
    expect(chip).toBeInTheDocument();
    expect(chip).toHaveTextContent("1");

    const backlogColumn = screen
      .getByText("Backlog", { selector: ".kanban-column-title" })
      .closest(".kanban-column")!;
    expect(backlogColumn.querySelector(".kanban-column-blocked-count")).toBeNull();
  });

  it("shows no blocked-count chip on a column with only unresolved/clear tasks", () => {
    tasks = [
      makeTask({ id: 1, status: "ready", blockedState: "clear" }),
      makeTask({ id: 2, status: "ready", blockedState: "unresolved", blockers: [] }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);

    const readyColumn = screen
      .getByText("Ready", { selector: ".kanban-column-title" })
      .closest(".kanban-column")!;
    expect(readyColumn.querySelector(".kanban-column-blocked-count")).toBeNull();
  });

  describe("proposals (issues Mullion's own bot filed)", () => {
    it("lists them first under their own heading, with Approve and Dismiss", async () => {
      tasks = [
        makeTask({ id: 1, status: "backlog", title: "plain one" }),
        makeTask({ id: 2, status: "backlog", title: "proposed one", proposalState: "proposed" }),
      ];
      render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);

      expect(screen.getByRole("button", { name: "Proposed by Mullion 1" })).toBeInTheDocument();
      const titles = [...document.querySelectorAll(".task-card-title")].map((n) => n.textContent);
      expect(titles.indexOf("proposed one")).toBeLessThan(titles.indexOf("plain one"));

      await userEvent.click(screen.getByRole("button", { name: "Approve" }));
      expect(approveProposal).toHaveBeenCalledWith(2, { title: "proposed one", body: null });
      await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(dismissProposal).toHaveBeenCalledWith(2);
    });

    it("shows the server's reason when Approve is refused", async () => {
      approveProposal.mockRejectedValueOnce(new Error("Task is not a proposal awaiting approval"));
      tasks = [makeTask({ id: 2, status: "backlog", proposalState: "proposed" })];
      render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
      await userEvent.click(screen.getByRole("button", { name: "Approve" }));
      expect(await screen.findByText("Task is not a proposal awaiting approval")).toBeVisible();
    });

    it("adds no heading or buttons when nothing is proposed", () => {
      tasks = [makeTask({ id: 1, status: "backlog" })];
      render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
      expect(screen.queryByText(/Proposed by Mullion/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    });
  });
});

describe("follow-up approval on a card (issue #4170)", () => {
  it("lists a proposal's lint findings, and names an auto-approved follow-up's origin", () => {
    tasks = [
      makeTask({
        id: 1,
        status: "backlog",
        proposalState: "proposed",
        proposalLintFindings: JSON.stringify(["No such model."]),
      }),
      makeTask({
        id: 2,
        status: "ready",
        proposalState: "approved",
        approvedVia: "auto-approved-follow-up",
        originTaskId: 41,
      }),
      makeTask({ id: 3, status: "backlog", proposalState: "proposed", proposalLintFindings: "{" }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);

    expect(screen.getByText("No such model.")).toBeTruthy();
    expect(screen.getByText("auto-approved follow-up of task 41")).toBeTruthy();
  });
});

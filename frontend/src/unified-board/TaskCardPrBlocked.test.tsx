// @vitest-environment jsdom
// #4637 — a task whose PR is blocked says so on its card. Mounts the full
// `<UnifiedBoard>` the same way TaskCardSuperseded.test.tsx does.
import type * as layoutTierModule from "../lib/layoutTier.js";
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { UnifiedBoard } from "../UnifiedBoard.js";
import type { Task } from "../api/index.js";
import { makeProject, makeTask } from "../test/fixtures.js";

let tasks: Task[];

function storeState() {
  return {
    sessions: [],
    hosts: [],
    projects: [makeProject({ id: 1, name: "demo" })],
    tasks,
    tasksLoaded: true,
    taskMasterEnabled: true,
    kanbanOrder: {},
    setKanbanColumnOrder: vi.fn(),
    deleteSession: vi.fn(async () => {}),
    setViewMode: vi.fn(),
    hideEndedSessions: false,
    refreshTaskViews: vi.fn(async () => {}),
    refreshTasks: vi.fn(async () => {}),
    updateTask: vi.fn(async () => makeTask({})),
    createTask: vi.fn(async () => makeTask({})),
    requestOpenTask: vi.fn(),
    openRightSidebarTask: vi.fn(),
    openRightSidebarPr: vi.fn(),
    openRightSidebarIssue: vi.fn(),
    settings: { sessions: { confirmBeforeKill: false } },
    theme: "dark",
    setBoardStatuses: () => {},
    events: {},
    sessionGitStatuses: {},
    gitDiffStats: {},
    gitBranchesByProject: {},
    prsByProject: {},
  };
}

vi.mock("../lib/layoutTier.js", async (importOriginal) => ({
  ...(await importOriginal<typeof layoutTierModule>()),
  useLayoutContext: () => ({ tier: "desktop" as const, tabletPaneCap: 2 }),
}));

vi.mock("../store/index.js", () => {
  const useDashboardStore = (selector?: (s: unknown) => unknown) => {
    const state = storeState();
    return selector ? selector(state) : state;
  };
  useDashboardStore.getState = storeState;
  return { useDashboardStore };
});

const NOTE = "CodeQL: 1 new alert";

function renderCard(overrides: Partial<Task>) {
  tasks = [
    makeTask({
      id: 1,
      status: "done",
      prNumber: 9,
      prUrl: "https://github.com/o/r/pull/9",
      mergedAt: null,
      prBlockedNote: NOTE,
      prBlockedKind: "checks",
      ...overrides,
    }),
  ];
  return render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
}

describe("a task with a blocked PR (#4637)", () => {
  it.each(["done", "reviewing"] as const)("says so on a %s card, the note on hover", (status) => {
    renderCard({ status });
    expect(screen.getByText("PR blocked")).toHaveAttribute("title", NOTE);
    expect(screen.queryByText("PR open — needs merge")).toBeNull();
  });

  it("puts a recorded merge error in place of the note", () => {
    renderCard({ mergeError: "required check failing on main" });
    expect(screen.getByText("PR blocked")).toHaveAttribute(
      "title",
      "required check failing on main",
    );
  });

  it("keeps the needs-merge chip without a note", () => {
    renderCard({ prBlockedNote: null, prBlockedKind: null });
    expect(screen.getByText("PR open — needs merge")).toBeTruthy();
    expect(screen.queryByText("PR blocked")).toBeNull();
  });

  it.each([
    { mergedAt: "2026-01-01T00:00:00.000Z" },
    { endedSupersededAt: "2026-01-01T00:00:00.000Z" },
  ])("never says it for a merged or superseded task %o", (overrides) => {
    renderCard(overrides);
    expect(screen.queryByText("PR blocked")).toBeNull();
  });
});

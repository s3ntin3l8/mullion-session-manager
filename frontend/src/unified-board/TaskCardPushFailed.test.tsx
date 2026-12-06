// @vitest-environment jsdom
// #3847 — a task whose branch push failed names the push error, not a review
// that will never start. Split from TaskCard.test.tsx (at its size ceiling).
import type * as layoutTierModule from "../lib/layoutTier.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { UnifiedBoard } from "../UnifiedBoard.js";
import type { Task } from "../api/index.js";
import { boardStoreStubs } from "../test/boardStoreStubs.js";
import { makeProject, makeTask } from "../test/fixtures.js";

let tasks: Task[];

function storeState() {
  return {
    ...boardStoreStubs,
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

beforeEach(() => {
  tasks = [];
});

describe("TaskCard push-failed phase (#3847)", () => {
  it("names the push failure, not 'Waiting for the review to start', for a task with no PR", () => {
    tasks = [
      makeTask({
        id: 1,
        status: "reviewing",
        reviewPhase: "push-failed",
        prNumber: null,
        githubSyncError: "GitHub refused the push over workflow permission",
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    const status = screen
      .getAllByRole("status")
      .map((e) => e.textContent ?? "")
      .join(" ");
    expect(status).toMatch(/no pull request yet/);
    expect(status).not.toMatch(/Waiting for the review to start/);
    expect(screen.getAllByText(/refused the push over workflow permission/).length).toBeGreaterThan(
      0,
    );
  });
});

// @vitest-environment jsdom
// #4337 — a superseded task says so instead of "needs merge". Mounts the full
// `<UnifiedBoard>` the same way TaskCardRateLimit.test.tsx does.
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

describe("a superseded task (#4337)", () => {
  it("says superseded, with a PR link, instead of needs merge", () => {
    const prUrl = "https://github.com/o/r/pull/9";
    tasks = [
      makeTask({
        id: 1,
        status: "done",
        prNumber: 9,
        prUrl,
        mergedAt: null,
        endedSupersededAt: "2026-01-01T00:00:00.000Z",
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.queryByText("PR open — needs merge")).toBeNull();
    expect(
      screen.getByRole("link", { name: "Superseded — PR closed, nothing to merge" }),
    ).toHaveAttribute("href", prUrl);
  });
});

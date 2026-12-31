// @vitest-environment jsdom
// #4158 — a ready card says which task holds which file. Mounts the full
// `<UnifiedBoard>` the same way TaskCardRateLimit.test.tsx does.
import type * as layoutTierModule from "../lib/layoutTier.js";
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { UnifiedBoard } from "../UnifiedBoard.js";
import { queuePositions } from "../tasksBoard.js";
import { taskNextStep } from "../taskStatusModel.js";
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

const REASON = "Held for file overlap: task #12 (issue #34) is changing src/a.ts";

describe("a file-overlap hold (#4158)", () => {
  const held = makeTask({ id: 1, status: "ready", failureReason: REASON });

  it("shows the holder and the file on the ready card", () => {
    tasks = [held];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByText(REASON)).toBeInTheDocument();
  });

  it("is the next-step sentence and costs the task its queue number", () => {
    expect(taskNextStep(held).lead).toBe(`${REASON}.`);
    expect(queuePositions([held]).size).toBe(0);
  });

  it("shows a queued task's hold as a wait, not as a failed start", () => {
    const queued = makeTask({
      id: 1,
      status: "ready",
      queuedAt: "2026-01-01T00:00:00.000Z",
      failureReason: REASON,
    });
    tasks = [queued];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByText(REASON)).toBeInTheDocument();
    expect(screen.queryByText(/Not dispatched yet/)).not.toBeInTheDocument();
    // The detail's sentence.
    expect(taskNextStep(queued).lead).toBe(`${REASON}.`);
  });
});

describe("a hold before the push", () => {
  const NOTE = "Waiting for #9 to merge first (both change match.go)";
  const held = makeTask({ id: 1, status: "reviewing", aheadHoldNote: NOTE });

  it("shows on the reviewing card and is the next-step sentence", () => {
    tasks = [held];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    expect(taskNextStep(held).lead).toBe(`${NOTE}.`);
  });
});

// @vitest-environment jsdom
// The board card's line for why auto-approve is holding an approved task.
// Split from TaskCard.test.tsx, which is at its size ceiling; it mounts the
// full `<UnifiedBoard>` the same way.
import type * as layoutTierModule from "../lib/layoutTier.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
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
    refreshTasks: vi.fn(async () => {}),
    refreshTaskViews: vi.fn(async () => {}),
    updateTask: vi.fn(async () => makeTask({})),
    createTask: vi.fn(async () => makeTask({})),
    requestOpenTask: vi.fn(),
    openRightSidebarTask: vi.fn(),
    openRightSidebarPr: vi.fn(),
    openRightSidebarIssue: vi.fn(),
    settings: { sessions: { confirmBeforeKill: false } },
    theme: "dark",
    // The board publishes its status counts for the left rail.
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

describe("an approved task auto-approve is holding", () => {
  const held = {
    status: "reviewing" as const,
    reviewSessionId: 9,
    reviewFindingsIngestedSessionId: 9,
    lastReviewVerdict: "approved" as const,
    approvalState: "auto-pending" as const,
  };

  it("waiting on CI: says it auto-approves once CI is green", () => {
    tasks = [makeTask({ id: 1, ...held, autoReturnRounds: 1, autoApproveHold: "ci-pending" })];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      /^Round 2 · approved, auto-approving once CI is green$/,
    );
  });

  it("held for a person: names the reason and offers approving by hand", () => {
    tasks = [makeTask({ id: 1, ...held, autoApproveHold: "check-runs-unreadable" })];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      /^Approved, can't read the PR's checks; you can approve by hand$/,
    );
  });

  it("not attempted yet: does not claim CI is what holds it", () => {
    tasks = [makeTask({ id: 1, ...held })];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^Approved, waiting for auto-approve$/);
  });
});

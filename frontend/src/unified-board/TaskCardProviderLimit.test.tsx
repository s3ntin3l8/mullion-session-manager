// @vitest-environment jsdom
// #4096 — the board card for a review the provider's rate limit cut short.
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

describe("a review held by the provider rate limit", () => {
  it("shows the provider rate limit with its reset time, instead of a review in flight", () => {
    const resetAt = new Date(2030, 0, 2, 1, 0).toISOString();
    tasks = [
      makeTask({
        id: 1,
        status: "reviewing",
        reviewSessionId: null,
        reviewRunId: "run_1",
        reviewProviderLimit: { resetAt },
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByText(/Review provider rate-limited, resets .*0?1:00/)).toBeInTheDocument();
    expect(screen.getByTestId("task-card-hermes-review")).toHaveTextContent("rate-limited");
    expect(screen.queryByText(/Review in progress/)).toBeNull();
  });

  it("shows the provider rate limit without a time when its message named none", () => {
    tasks = [
      makeTask({
        id: 1,
        status: "reviewing",
        reviewRunId: "run_1",
        reviewProviderLimit: { resetAt: null },
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByText("Review provider rate-limited")).toBeInTheDocument();
  });

  it("names the session reviewer and when its review resumes (#4610)", () => {
    const resetAt = new Date(2030, 0, 2, 14, 42).toISOString();
    tasks = [
      makeTask({
        id: 1,
        status: "reviewing",
        reviewSessionId: 7,
        reviewProviderLimit: { resetAt, reviewer: "Codex" },
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(
      screen.getByText(/^Codex at its usage limit, review resumes .*(14|0?2):42/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Review in progress/)).toBeNull();
  });

  it("asks for a human when the reset is too far out to wait for (#4610)", () => {
    tasks = [
      makeTask({
        id: 1,
        status: "reviewing",
        reviewSessionId: 7,
        needsHumanReason: "rate-limited",
        reviewProviderLimit: { resetAt: null, reviewer: "Codex" },
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByText("provider quota exhausted, needs a human")).toBeInTheDocument();
  });

  it("shows no round badge beside the quota badge", () => {
    tasks = [
      makeTask({
        id: 1,
        status: "reviewing",
        reviewSessionId: 7,
        autoReturnRounds: 2,
        needsHumanReason: "rate-limited",
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.queryByText(/Round \d/)).toBeNull();
  });
});

describe("a run on another provider (#4952)", () => {
  it("says which one and why", () => {
    const change = { from: "opencode", to: "codex", cause: "tier", until: null, tier: "high" };
    tasks = [
      makeTask({
        id: 1,
        status: "in_progress",
        providerSwitch: JSON.stringify({ change, outs: {} }),
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByText("Codex, because opencode has no High model")).toBeInTheDocument();
  });
});

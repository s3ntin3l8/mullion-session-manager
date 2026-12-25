// @vitest-environment jsdom
// The board card for a task whose review ended without a verdict after its
// automatic re-arm (`review-inconclusive`). Split from TaskCard.test.tsx, which
// is at its size ceiling; it mounts the full `<UnifiedBoard>` the same way.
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

describe("a review that is still inconclusive after its re-arm", () => {
  it.each([0, 2])("shows one needs-a-human line at autoReturnRounds %i", (rounds) => {
    tasks = [
      makeTask({
        id: 1,
        status: "reviewing",
        autoReturnCapAnnouncedAt: "2026-01-01T00:00:00.000Z",
        reviewSessionId: 9,
        reviewFindingsIngestedSessionId: 9,
        lastReviewVerdict: "inconclusive",
        autoReturnRounds: rounds,
        needsHumanReason: "review-inconclusive",
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getAllByTestId("review-inconclusive-needs-human")).toHaveLength(1);
    expect(screen.queryByText(/Round \d/)).toBeNull();
  });

  it("shows the line from the reason alone, even without the stop stamp", () => {
    tasks = [
      makeTask({
        id: 1,
        status: "reviewing",
        autoReturnCapAnnouncedAt: null,
        autoReturnRounds: 2,
        reviewSessionId: 9,
        lastReviewVerdict: "inconclusive",
        needsHumanReason: "review-inconclusive",
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getAllByTestId("review-inconclusive-needs-human")).toHaveLength(1);
  });
});

it("shows the diverged head hold on the reviewing card", () => {
  tasks = [
    makeTask({
      id: 1,
      status: "reviewing",
      reviewPhase: "head-diverged",
      needsHumanReason: "head-diverged",
    }),
  ];
  render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
  expect(screen.getByRole("status")).toHaveTextContent(
    "Needs a human: the worktree and pull request heads have diverged",
  );
  expect(screen.queryByText("Waiting for the review to start")).toBeNull();
});

it("counts base-branch commits apart from the task's own on a diverged card (#4261)", () => {
  tasks = [
    makeTask({
      id: 1,
      status: "reviewing",
      reviewPhase: "head-diverged",
      needsHumanReason: "head-diverged",
      headDivergence: JSON.stringify({
        prHeadSha: "a".repeat(40),
        localTip: "b".repeat(40),
        dirty: false,
        detachedOrBusy: false,
        localOnlyCommits: [{ sha: "abc1234000000000", subject: "feat: unpushed" }],
        baseCommits: { branch: "main", count: 10 },
        matchedCount: 1,
        unknown: false,
        canAdopt: false,
      }),
    }),
  ];
  render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
  expect(screen.getByRole("status")).toHaveTextContent("Local-only: abc1234 feat: unpushed");
  expect(screen.getByRole("status")).toHaveTextContent("Also local: 10 commits from main");
});

describe("automatic retry notice for a first inconclusive review", () => {
  it("renders 'retrying automatically at' for a future inconclusiveRetryAt", () => {
    const future = new Date(Date.now() + 30 * 60_000).toISOString();
    tasks = [
      makeTask({
        id: 1,
        status: "reviewing",
        lastReviewVerdict: "inconclusive",
        inconclusiveRetryAt: future,
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    const notice = screen.getByTestId("inconclusive-retry-notice");
    expect(notice).toHaveTextContent(/No verdict — retrying automatically at \d{2}:\d{2}/);
    expect(notice).not.toHaveClass("task-card-review-round-capped");
  });

  it("renders 'shortly' for a past inconclusiveRetryAt", () => {
    const past = new Date(Date.now() - 5 * 60_000).toISOString();
    tasks = [
      makeTask({
        id: 1,
        status: "reviewing",
        lastReviewVerdict: "inconclusive",
        inconclusiveRetryAt: past,
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.getByTestId("inconclusive-retry-notice")).toHaveTextContent(
      "No verdict — retrying automatically shortly",
    );
  });

  it("renders neither when inconclusiveRetryAt is null", () => {
    tasks = [
      makeTask({
        id: 1,
        status: "reviewing",
        lastReviewVerdict: "inconclusive",
        inconclusiveRetryAt: null,
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.queryByTestId("inconclusive-retry-notice")).toBeNull();
  });
});

// #4523
it("shows the short off-branch reason on the card, with the note as its tooltip", () => {
  tasks = [
    makeTask({
      id: 1,
      status: "reviewing",
      autoReturnRounds: 2,
      needsHumanReason: "off-branch",
      ciHoldNote: "The worktree is on a detached HEAD at abc1234.",
    }),
  ];
  render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
  const line = screen.getByTestId("off-branch-needs-human");
  expect(line).toHaveTextContent("the worktree is not on the task's branch, needs a human");
  expect(line).toHaveAttribute("title", "The worktree is on a detached HEAD at abc1234.");
  expect(screen.queryByText(/Round \d/)).toBeNull();
});

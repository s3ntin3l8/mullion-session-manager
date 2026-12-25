// @vitest-environment jsdom
// The board card for a changes-requested review whose worker restart failed.
import type * as layoutTierModule from "../lib/layoutTier.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { UnifiedBoard } from "../UnifiedBoard.js";
import { taskBucket, taskNeedsYou } from "../github/taskMasterSummary.js";
import { taskNextStep } from "../taskStatusModel.js";
import type { Session, Task } from "../api/index.js";
import { boardStoreStubs } from "../test/boardStoreStubs.js";
import { makeHost, makeProject, makeSession, makeTask } from "../test/fixtures.js";

let tasks: Task[];
let sessions: Session[];

function storeState() {
  return {
    ...boardStoreStubs,
    sessions,
    hosts: [makeHost({ id: "h1", name: "Mac" })],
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
  sessions = [];
});

describe("a review return whose restart failed (#4327)", () => {
  const base = {
    id: 1,
    status: "reviewing" as const,
    sessionId: 5,
    reviewSessionId: 9,
    reviewFindingsIngestedSessionId: 9,
    lastReviewVerdict: "changes-requested" as const,
    autoReturnRounds: 1,
  };
  const since = "2026-01-01T00:00:00.000Z";

  function renderCard(overrides: Partial<Task>) {
    sessions = [makeSession({ id: 5, sessionStatus: "exited", sessionStatusSeverity: "gone" })];
    tasks = [makeTask({ ...base, ...overrides })];
    const { container } = render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    return container.querySelector(".task-card")!;
  }

  it.each([
    [
      "the host is unreachable",
      { pendingReviewReturn: { since, hostId: "h1", hostUnreachable: true } },
      "Changes requested, waiting for Mac to send them to the worker",
    ],
    [
      "the host answers",
      { pendingReviewReturn: { since, hostId: "h1", hostUnreachable: false } },
      "Changes requested, retrying the worker",
    ],
    [
      "the retries are used up",
      { needsHumanReason: "review-return-failed" as const },
      "Changes requested, could not restart the worker, needs a human",
    ],
    [
      "the retries are used up and the host is known",
      { needsHumanReason: "review-return-failed" as const, returnFailedHostId: "h1" },
      "needs a human on Mac. Send back tries again.",
    ],
    [
      "the retries of another trigger are used up",
      { needsHumanReason: "review-return-failed" as const, lastReviewVerdict: "clean" as const },
      "Could not restart the worker, needs a human. Send back tries again.",
    ],
    [
      "another trigger stopped on a task whose review asked for changes",
      { needsHumanReason: "review-return-failed" as const, returnFailedReason: "ci" as const },
      "Could not restart the worker, needs a human. Send back tries again.",
    ],
    [
      "another trigger waits for the host",
      {
        pendingReviewReturn: {
          since,
          hostId: "h1",
          hostUnreachable: true,
          reason: "ci" as const,
        },
      },
      "Waiting for Mac to restart the worker",
    ],
    [
      "another trigger is retrying",
      {
        pendingReviewReturn: {
          since,
          hostId: "h1",
          hostUnreachable: false,
          reason: "pr-comment" as const,
        },
      },
      "Retrying the worker",
    ],
  ])("says so and is not faded when %s", (_name, overrides, text) => {
    const card = renderCard(overrides);
    expect(screen.getByTestId("review-return")).toHaveTextContent(text);
    expect(card).not.toHaveClass("status-exited");
    expect(screen.queryByText(/returned to worker/)).not.toBeInTheDocument();
  });

  it("fades an exited worker's card when nothing is pending", () => {
    expect(renderCard({})).toHaveClass("status-exited");
    expect(screen.queryByTestId("review-return")).not.toBeInTheDocument();
  });
});

describe("how a pending return is counted (#4327)", () => {
  const pending = { since: "2026-01-01T00:00:00.000Z", hostId: "h1", hostUnreachable: true };

  it("is waiting, and a given-up one needs a human", () => {
    const waiting = makeTask({ status: "reviewing", pendingReviewReturn: pending });
    expect(taskBucket(waiting)).toBe("waiting");
    expect(taskNeedsYou(waiting)).toBeNull();
    const failed = makeTask({ status: "reviewing", needsHumanReason: "review-return-failed" });
    expect(taskNeedsYou(failed)).toEqual({
      reason: "could not restart the worker",
      kind: "stopped",
    });
    expect(taskNextStep(waiting).lead).toContain("once it can be restarted");
    expect(taskNextStep(failed).lead).toContain("A human decides");
    const other = makeTask({
      status: "reviewing",
      pendingReviewReturn: { ...pending, reason: "ci" },
    });
    expect(taskNextStep(other).lead).toContain("gets the feedback");
  });
});

// @vitest-environment jsdom
// #3810 — a rate-limit park stays on the card after the reset. Split from
// TaskCard.test.tsx, which is at its size ceiling; mounts the full
// `<UnifiedBoard>` the same way. The countdown case stays in TaskCard.test.tsx.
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

const PROVIDER_QUOTA_TEXT =
  "generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached.";

describe("a rate-limit park after the reset (#3810)", () => {
  it("still says the reset passed, not a plain ready card", () => {
    tasks = [
      makeTask({
        id: 1,
        status: "ready",
        failureReason: "rate limited; held until the provider reset",
        rateLimitUntil: new Date(Date.now() - 60_000).toISOString(),
        rateLimitMessage: PROVIDER_QUOTA_TEXT,
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    const note = document.querySelector(".task-card-dispatch-reason");
    expect(note?.textContent).toBe("Rate limited · reset passed, waiting to resume");
    expect(note?.getAttribute("title")).toBe(PROVIDER_QUOTA_TEXT);
  });

  it("shows no park strip for a stale reset whose reason is no longer the park", () => {
    tasks = [
      makeTask({
        id: 1,
        status: "ready",
        failureReason: "could not resolve the base ref on host mac: ECONNREFUSED",
        rateLimitUntil: new Date(Date.now() - 60_000).toISOString(),
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    expect(screen.queryByText(/Rate limited/)).toBeNull();
    expect(document.querySelector(".task-card-dispatch-reason")).toHaveTextContent("ECONNREFUSED");
  });
});

describe("claim pacing", () => {
  it("says a paced task is slowed, and keeps a real slot wait", () => {
    tasks = [
      makeTask({ id: 1, status: "ready", claimPacingReason: "host load 1.3 per core" }),
      makeTask({
        id: 2,
        status: "ready",
        boardOrder: 1,
        failureReason: "Waiting for a free task slot in this project",
      }),
    ];
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />);
    const notes = [...document.querySelectorAll(".task-card-dispatch-reason")];
    expect(notes.map((n) => n.textContent)).toEqual([
      "Claiming slowed: host load 1.3 per core",
      "Waiting for a free task slot in this project",
    ]);
  });
});

// @vitest-environment jsdom
// Issue #4484 — the factory stats page over the board, and its entry points.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UnifiedBoard } from "../UnifiedBoard.js";
import { PhoneMoreSheet } from "../PhoneModeBar.js";
import { api, DEFAULT_SETTINGS } from "../api/index.js";
import { resetPhoneBackStackForTests } from "../hooks/usePhoneBackStack.js";
import { useDashboardStore } from "../store/index.js";
import { makeProject, makeTask } from "../test/fixtures.js";
import type { TaskStats, TaskStatsPeriod } from "../../../src/shared/types.js";

const HOUR = 3_600_000;

function period(over: Partial<TaskStatsPeriod> = {}, tokens = {}): TaskStatsPeriod {
  return {
    merged: 97,
    days: Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${19 + i}`, merged: i })),
    waiting: { count: 90, median: 5 * 60_000, p90: HOUR },
    working: { count: 95, median: 2 * HOUR, p90: 3 * HOUR },
    reviewToMerge: { count: 80, median: 17 * 60_000, p90: HOUR },
    noFixRound: { count: 97, share: 0.53 },
    suggestionsRound: { count: 60, share: 0.57 },
    tokens: {
      count: 49,
      medianNewInput: 200_000,
      medianCacheRead: 1_500_000,
      medianOutput: 40_000,
      medianNewInputAndOutput: 240_000,
      byRound: [
        {
          roundReason: "claim",
          role: "worker",
          newInput: 900,
          cacheRead: 5000,
          output: 100,
          taskCount: 49,
          share: 0.8,
        },
        {
          roundReason: "review",
          role: "reviewer",
          newInput: 200,
          cacheRead: 0,
          output: 50,
          taskCount: 1,
          share: 0.2,
        },
      ],
      byAgent: [
        { agent: "claude", newInput: 1100, cacheRead: 5000, output: 150, taskCount: 49, share: 1 },
      ],
      ...tokens,
    },
    ...over,
  };
}

const answer = (current = period(), previous = period()): TaskStats => ({
  days: 7,
  timeZone: "UTC",
  current,
  previous,
});

const getTaskStats = vi.spyOn(api, "getTaskStats");

beforeEach(() => {
  localStorage.clear();
  resetPhoneBackStackForTests();
  getTaskStats.mockReset().mockResolvedValue(answer());
  useDashboardStore.setState({
    projects: [makeProject({ id: 1, name: "alpha" }), makeProject({ id: 2, name: "beta" })],
    projectsLoaded: true,
    hosts: [],
    hostsLoaded: true,
    taskMasterEnabled: false,
    viewMode: "kanban",
    taskStatsOpen: false,
    tasks: [makeTask({ id: 1, projectId: 1, status: "ready", title: "ten" })],
    tasksLoaded: true,
    refreshTasks: vi.fn(async () => {}),
  });
});
afterEach(cleanup);

const board = (phone = false) =>
  render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} phone={phone} />);
const open = () => act(() => useDashboardStore.getState().setTaskStatsOpen(true));
const region = (name: string) => screen.findByRole("region", { name });

describe("factory stats page", () => {
  it("opens from the toolbar and returns to the board with its filters", async () => {
    const user = userEvent.setup();
    board();
    await user.type(screen.getByRole("searchbox", { name: "Search tasks" }), "ten");
    const button = screen.getByRole("button", { name: "Stats" });
    await user.click(button);
    expect(await region("Merged per day")).toHaveTextContent("13.9");
    expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
    expect(document.querySelector(".kanban-unified")).toHaveAttribute("data-stats");

    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Search tasks" })).toHaveValue("ten");
    expect(button).toHaveFocus();
  });

  it("shows each number with what it rests on", async () => {
    board();
    open();
    const tokens = await region("Tokens per merged task (median)");
    expect(tokens).toHaveTextContent("240K");
    expect(tokens).toHaveTextContent("Based on 49 tasks");
    expect(tokens).toHaveTextContent("Cache reads 1.5M");
    expect(tokens).toHaveTextContent("No change from the previous 7 days");
    expect(screen.getByText(/Tokens: 49 of 97 tasks/)).toHaveTextContent("claude and codex only");
    expect(screen.getByText("21 Dec: 2 merged")).toBeInTheDocument();
    const rounds = await region("Tokens by round type");
    expect(within(rounds).getByText("Implementation")).toBeInTheDocument();
    expect(within(rounds).getByText("Review")).toBeInTheDocument();
    expect(await region("First attempt")).toHaveTextContent("53%");
  });

  it("words the change from the period before", async () => {
    getTaskStats.mockResolvedValue(
      answer(
        period(),
        period(
          { merged: 90, waiting: { count: 50, median: 10 * 60_000, p90: HOUR } },
          { medianNewInputAndOutput: 200_000 },
        ),
      ),
    );
    board();
    open();
    expect(await region("Merged per day")).toHaveTextContent(
      "Up 1.0 from the previous 7 days (90 tasks)",
    );
    expect(await region("Waiting time (median)")).toHaveTextContent("5m 0s shorter");
    expect(await region("Tokens per merged task (median)")).toHaveTextContent("20% more");
  });

  it("shows counts for few tasks and no comparison without earlier data", async () => {
    getTaskStats.mockResolvedValue(
      answer(
        period(
          {
            merged: 3,
            waiting: { count: 3, median: HOUR, p90: HOUR },
            working: { count: 0, median: null, p90: null },
            suggestionsRound: { count: 0, share: null },
          },
          { count: 0, medianNewInputAndOutput: null, byRound: [], byAgent: [] },
        ),
        period(
          { merged: 0, waiting: { count: 0, median: null, p90: null } },
          { count: 0, medianNewInputAndOutput: null },
        ),
      ),
    );
    board();
    open();
    const waiting = await region("Waiting time (median)");
    expect(waiting).toHaveTextContent("3 tasks");
    expect(waiting).toHaveTextContent("Too few for a median");
    expect(waiting).not.toHaveTextContent("previous");
    expect(await region("Merged per day")).not.toHaveTextContent("previous");
    expect(await region("Tokens per merged task (median)")).toHaveTextContent("No data");
    expect(await region("Working time")).toHaveTextContent("No data");
    expect(screen.queryByRole("region", { name: "Tokens by agent" })).not.toBeInTheDocument();
  });

  it("starts with the filtered project and loads again on each choice", async () => {
    const user = userEvent.setup();
    board();
    await user.click(screen.getByRole("button", { name: /^Projects:/ }));
    await user.click(screen.getByRole("checkbox", { name: /beta/ }));
    open();
    expect(await region("Merged per day")).toBeInTheDocument();
    expect(getTaskStats).toHaveBeenLastCalledWith(
      expect.objectContaining({ days: 7, projectId: 2 }),
    );
    await user.click(screen.getByRole("radio", { name: "30 days" }));
    expect(getTaskStats).toHaveBeenLastCalledWith(expect.objectContaining({ days: 30 }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Project" }), "All projects");
    expect(getTaskStats).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: undefined }),
    );
    expect(getTaskStats).toHaveBeenCalledTimes(3);
  });

  it("says when it is loading, empty and failed, and retries", async () => {
    const user = userEvent.setup();
    getTaskStats.mockRejectedValueOnce(new Error("boom"));
    board();
    open();
    expect(screen.getByRole("status", { name: "" })).toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
    getTaskStats.mockResolvedValue(answer(period({ merged: 0 })));
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No tasks were merged in the last 7 days.")).toBeInTheDocument();
  });

  it("opens from the phone's More sheet and returns by Android back", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      viewMode: "list",
      followedProjectId: null,
      settings: { ...DEFAULT_SETTINGS, layoutMode: "phone" },
    });
    const close = vi.fn();
    render(<PhoneMoreSheet open onClose={close} onOpenSettings={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Stats" }));
    expect(close).toHaveBeenCalled();
    expect(useDashboardStore.getState()).toMatchObject({
      viewMode: "kanban",
      taskStatsOpen: true,
    });
    cleanup();

    board(true);
    expect(await region("Merged per day")).toBeInTheDocument();
    act(() => void window.dispatchEvent(new PopStateEvent("popstate", { state: null })));
    expect(useDashboardStore.getState().taskStatsOpen).toBe(false);
  });

  it("opens at its top over a scrolled board and restores the position", async () => {
    const user = userEvent.setup();
    const scroller = document.createElement("div");
    scroller.className = "kanban-board-overlay";
    document.body.append(scroller);
    render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} phone />, {
      container: scroller,
    });
    scroller.scrollTop = 2000;
    act(() => useDashboardStore.getState().setTaskStatsOpen(true));
    expect(scroller.scrollTop).toBe(0);
    // The covered row is inert, so its host status stops refreshing.
    expect(scroller.querySelector(".tasks-panel-toolbar--phone")).toHaveAttribute("inert");
    await user.click(await screen.findByRole("button", { name: "Back" }));
    expect(scroller.scrollTop).toBe(2000);
    scroller.remove();
  });

  it("closes when the board is asked for something else", () => {
    const store = useDashboardStore.getState();
    for (const leave of [
      () => store.setViewMode("list"),
      () => store.setViewMode("kanban"),
      () => store.setNewTaskFormOpen(true),
    ]) {
      store.setViewMode("kanban");
      store.setTaskStatsOpen(true);
      leave();
      expect(useDashboardStore.getState().taskStatsOpen).toBe(false);
    }
  });

  it("puts the entry in the worker slots panel on a narrow board", async () => {
    const user = userEvent.setup();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 500,
    } as DOMRect);
    useDashboardStore.setState({
      taskMasterEnabled: true,
      settings: { ...DEFAULT_SETTINGS, taskMaster: { ...DEFAULT_SETTINGS.taskMaster } },
      taskMasterEnv: {
        enabled: true,
        autoClaimPaused: false,
        maxConcurrent: 2,
        maxAutoReturnRounds: 10,
      } as never,
      refreshHosts: vi.fn(async () => {}),
    });
    board();
    expect(screen.queryByRole("button", { name: "Stats" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /slots/ }));
    await user.click(screen.getByRole("button", { name: "Stats" }));
    expect(useDashboardStore.getState().taskStatsOpen).toBe(true);
    vi.restoreAllMocks();
  });
});

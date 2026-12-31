// @vitest-environment jsdom
// The board's multi-select and batch actions, through the whole board.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ClaimPrerequisitesDialog } from "../ClaimPrerequisitesDialog.js";
import { UnifiedBoard } from "../UnifiedBoard.js";
import { ApiError, RateLimitedError, api } from "../api/index.js";
import type { Task, TaskPrerequisite } from "../api/index.js";
import { useDashboardStore } from "../store/index.js";
import { makeProject, makeTask } from "../test/fixtures.js";
import { claimSequence } from "./taskBatch.js";

const claim = vi.spyOn(api, "claimTask");
const update = vi.spyOn(api, "updateTask");
const archive = vi.spyOn(api, "archiveTask");
const moveTasks = vi.spyOn(api, "moveTasks");
const prerequisites = vi.spyOn(api, "getTasksPrerequisites");

const ready = (id: number, over: Partial<Task> = {}) =>
  makeTask({ id, title: `task ${id}`, boardOrder: id, ...over });

function seed(tasks: Task[]) {
  useDashboardStore.setState({
    tasks,
    projects: [makeProject({ id: 1 })],
    tasksLoaded: true,
    taskMasterEnabled: true,
    claimPrompt: null,
    refreshTasks: vi.fn(async () => {}),
    refreshSessions: vi.fn(async () => {}),
  });
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("crs.taskGroupFolds", JSON.stringify({ blocked: false, "on-hold": false }));
  claim.mockReset().mockResolvedValue(makeTask({}));
  update.mockReset().mockResolvedValue(makeTask({}));
  archive.mockReset().mockResolvedValue(makeTask({}));
  moveTasks.mockReset().mockResolvedValue({ moved: [], skipped: [] });
  prerequisites.mockReset();
  seed([ready(1), ready(2), ready(3, { status: "backlog" }), ready(4, { status: "done" })]);
});

afterEach(() => {
  useDashboardStore.setState({ tasks: [], claimPrompt: null });
});

function renderBoard() {
  render(
    <>
      <UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />
      <ClaimPrerequisitesDialog />
    </>,
  );
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const box = (n: number) => screen.getByRole("checkbox", { name: `Select task: task ${n}` });
const card = (n: number) => screen.getByText(`task ${n}`).closest<HTMLElement>(".task-card")!;
const bar = () => screen.getByRole("region", { name: "Actions for selected tasks" });

async function selectAll() {
  const user = userEvent.setup();
  await user.click(button("Select"));
  await user.click(button("Select all"));
  return user;
}

describe("selection", () => {
  it("toggles by click, announces the count and ends on Escape", async () => {
    renderBoard();
    const user = userEvent.setup();
    await user.click(button("Select"));
    await user.click(card(1));
    expect(box(1)).toBeChecked();
    expect(screen.getByText("1 task selected")).toBeInTheDocument();
    expect(card(1)).toHaveAttribute("draggable", "false");
    box(2).focus();
    await user.keyboard(" ");
    expect(screen.getByText("2 tasks selected")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("checkbox", { name: /Select task/ })).not.toBeInTheDocument();
    expect(card(1)).toHaveAttribute("draggable", "true");
  });

  it("starts with Ctrl-click and takes a range with Shift-click", () => {
    seed([ready(1), ready(2), ready(3)]);
    renderBoard();
    fireEvent.click(card(1), { ctrlKey: true });
    expect(box(1)).toBeChecked();
    fireEvent.click(card(3), { shiftKey: true });
    expect(box(2)).toBeChecked();
    expect(box(3)).toBeChecked();
  });

  it("selects a whole column from its header", async () => {
    renderBoard();
    const user = userEvent.setup();
    await user.click(button("Select"));
    await user.click(screen.getByRole("checkbox", { name: "Select all in Ready" }));
    expect(screen.getByText("2 tasks selected")).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Select all in Ready" }));
    expect(screen.getByText("0 tasks selected")).toBeInTheDocument();
  });

  it("drops tasks that a filter hides or that leave the board", async () => {
    renderBoard();
    const user = await selectAll();
    expect(screen.getByText("4 tasks selected")).toBeInTheDocument();
    await user.type(screen.getByRole("searchbox", { name: "Search tasks" }), "task 1");
    expect(screen.getByText("1 task selected")).toBeInTheDocument();
    await user.clear(screen.getByRole("searchbox", { name: "Search tasks" }));
    expect(screen.getByText("1 task selected")).toBeInTheDocument();
    act(() => useDashboardStore.setState({ tasks: [ready(2)] }));
    expect(screen.getByText("0 tasks selected")).toBeInTheDocument();
  });
});

describe("batch actions", () => {
  it("counts what each action applies to and disables those at 0", async () => {
    renderBoard();
    await selectAll();
    const counts: Record<string, number> = {
      Claim: 2,
      "Back to Ready": 0,
      "Move to Backlog": 2,
      "Move to Ready": 1,
      "Do next": 3,
      "Remove Do next": 0,
      "Bottom of queue": 3,
      "Set worker": 3,
      "Set reviewer": 3,
      "Set model": 3,
      "Set host": 0,
      Retry: 0,
      Archive: 1,
    };
    for (const [label, count] of Object.entries(counts)) {
      const action = within(bar()).getByRole("button", { name: `${label} ${count} of 4` });
      expect(action).toHaveProperty("disabled", count === 0);
    }
  });

  it("goes on after a failure, sums up, and keeps the failed one selected", async () => {
    claim.mockImplementation(async (id) => {
      if (id === 1) throw new ApiError("Task is not ready", 409);
      return makeTask({});
    });
    renderBoard();
    const user = await selectAll();
    await user.click(button("Claim 2 of 4"));
    expect(await screen.findByText("1 done, 0 skipped, 1 failed")).toBeInTheDocument();
    expect(claim.mock.calls.map((c) => c[0])).toEqual([1, 2]);
    expect(within(bar()).getByText(/Task is not ready/)).toBeInTheDocument();
    expect(screen.getByText("1 task selected")).toBeInTheDocument();
    expect(box(1)).toBeChecked();
    await user.click(button("Dismiss"));
    expect(screen.queryByText(/done, 0 skipped/)).not.toBeInTheDocument();
  });

  it("stops after the current requests", async () => {
    let release = () => {};
    claim.mockImplementation(
      () => new Promise((resolve) => (release = () => resolve(makeTask({})))),
    );
    renderBoard();
    const user = await selectAll();
    await user.click(button("Claim 2 of 4"));
    expect(screen.getByText("Claim: 0 of 2")).toBeInTheDocument();
    expect(button("Done")).toBeDisabled();
    await user.click(button("Stop"));
    await act(async () => release());
    expect(await screen.findByText("1 done, 1 skipped, 0 failed")).toBeInTheDocument();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(box(2)).toBeChecked();
  });

  it("waits out a rate limit and sends the request again", async () => {
    claim.mockRejectedValueOnce(new RateLimitedError(429, 10));
    renderBoard();
    const user = await selectAll();
    await user.click(button("Claim 2 of 4"));
    expect(await screen.findByText("2 done, 0 skipped, 0 failed")).toBeInTheDocument();
    expect(claim.mock.calls.map((c) => c[0])).toEqual([1, 1, 2]);
  });

  it("asks before archiving", async () => {
    renderBoard();
    const user = await selectAll();
    await user.click(button("Archive 1 of 4"));
    const dialog = screen.getByRole("dialog", { name: "Archive: 1 task?" });
    expect(archive).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Archive 1" }));
    await waitFor(() => expect(archive).toHaveBeenCalledWith(4));
  });

  it("moves backlog tasks to the end of Ready", async () => {
    renderBoard();
    const user = await selectAll();
    await user.click(button("Move to Ready 1 of 4"));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        3,
        { status: "ready", boardOrder: 3 },
        expect.any(String),
      ),
    );
  });

  it("asks before acting on more than 20 tasks", async () => {
    seed(Array.from({ length: 21 }, (_, i) => ready(i + 1)));
    renderBoard();
    const user = await selectAll();
    await user.click(button("Claim 21 of 21"));
    const dialog = screen.getByRole("dialog", { name: "Claim: 21 tasks?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(claim).not.toHaveBeenCalled();
  });

  it("sends every selected task to the move route and reports its skips", async () => {
    moveTasks.mockResolvedValue({
      moved: [1, 2, 3],
      skipped: [{ taskId: 4, reason: "no queue place" }],
    });
    renderBoard();
    const user = await selectAll();
    await user.click(button("Bottom of queue 3 of 4"));
    expect(await screen.findByText("3 done, 1 skipped, 0 failed")).toBeInTheDocument();
    expect(moveTasks).toHaveBeenCalledWith([1, 2, 3, 4], expect.any(String));
  });

  it("sets the worker on every editable task", async () => {
    vi.spyOn(api, "listProjectActions").mockResolvedValue([
      { id: "codex", title: "Codex", kind: "agent" } as never,
    ]);
    renderBoard();
    const user = await selectAll();
    await user.click(button("Set worker 3 of 4"));
    await waitFor(() => expect(api.listProjectActions).toHaveBeenCalled());
    await user.click(await screen.findByRole("combobox", { name: "Worker agent" }));
    await user.click(await screen.findByRole("option", { name: "Codex" }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(3));
    expect(update).toHaveBeenCalledWith(1, { agent: "codex" });
  });
});

const prerequisite = (number: number, over: Partial<TaskPrerequisite> = {}): TaskPrerequisite => ({
  key: `o/r#${number}`,
  issueNumber: number,
  title: `issue ${number}`,
  htmlUrl: null,
  projectId: 1,
  projectName: "demo",
  taskId: number * 10,
  waitsFor: [],
  state: "queueable",
  reason: null,
  blockersUnknown: false,
  ...over,
});

const blockedBy = (n: number) => [{ owner: "o", repo: "r", number: n, title: "b", htmlUrl: null }];
const issue = (id: number, over: Partial<Task> = {}) =>
  ready(id, {
    issueNumber: id,
    htmlUrl: `https://github.com/o/r/issues/${id}`,
    ...over,
  });

describe("batch claim with prerequisites", () => {
  beforeEach(() => {
    seed([
      issue(1, { blockedState: "blocked", blockers: blockedBy(7) }),
      issue(2, { blockedState: "blocked", blockers: blockedBy(7) }),
      issue(3),
    ]);
    prerequisites.mockResolvedValue({
      prerequisites: [prerequisite(7, { state: "backlog" })],
      truncated: false,
      blockersUnknown: false,
    });
  });

  const start = async () => {
    renderBoard();
    const user = await selectAll();
    await user.click(button("Claim 3 of 3"));
    return {
      user,
      dialog: await screen.findByRole("dialog", {
        name: "The selected tasks are waiting for 1 other task",
      }),
    };
  };

  it("asks once and queues the ticked ones first", async () => {
    const { user, dialog } = await start();
    await user.click(within(dialog).getByRole("checkbox"));
    await user.click(within(dialog).getByRole("button", { name: "Queue all 4" }));
    await waitFor(() => expect(claim).toHaveBeenCalledTimes(4));
    expect(claim.mock.calls.map((c) => c[0])).toEqual([70, 1, 2, 3]);
    expect(update).toHaveBeenCalledWith(70, { status: "ready", boardOrder: 4 });
    expect(prerequisites).toHaveBeenCalledTimes(1);
  });

  it("claims only the selected ones, or nothing on Cancel", async () => {
    const { user, dialog } = await start();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(claim).not.toHaveBeenCalled();
    await user.click(button("Claim 3 of 3"));
    await user.click(await screen.findByRole("button", { name: "Only the 3 selected" }));
    await waitFor(() => expect(claim).toHaveBeenCalledTimes(3));
    expect(update).not.toHaveBeenCalled();
  });

  it("goes on when someone else already queued the prerequisite", async () => {
    claim.mockImplementation(async (id) => {
      if (id === 70) throw new ApiError("not ready", 409);
      return makeTask({});
    });
    useDashboardStore.setState({
      refreshTasks: vi.fn(async () => {
        const { tasks } = useDashboardStore.getState();
        if (claim.mock.calls.length > 0 && !tasks.some((t) => t.id === 70)) {
          useDashboardStore.setState({ tasks: [...tasks, ready(70, { status: "in_progress" })] });
        }
      }),
    });
    const { user, dialog } = await start();
    await user.click(within(dialog).getByRole("checkbox"));
    await user.click(within(dialog).getByRole("button", { name: "Queue all 4" }));
    expect(await screen.findByText("4 done, 0 skipped, 0 failed")).toBeInTheDocument();
  });

  it("does not claim a task whose ticked prerequisite failed", async () => {
    claim.mockImplementation(async (id) => {
      if (id === 70) throw new ApiError("nope", 409);
      return makeTask({});
    });
    const { user, dialog } = await start();
    await user.click(within(dialog).getByRole("checkbox"));
    await user.click(within(dialog).getByRole("button", { name: "Queue all 4" }));
    expect(await screen.findByText("1 done, 2 skipped, 1 failed")).toBeInTheDocument();
    expect(claim.mock.calls.map((c) => c[0])).toEqual([70, 3]);
    // The skipped dependents stay selected for another try.
    expect(box(1)).toBeChecked();
    expect(box(2)).toBeChecked();
    expect(screen.getByText("2 tasks selected")).toBeInTheDocument();
  });
});

describe("claimSequence", () => {
  it("puts prerequisites before what needs them, then keeps queue order", () => {
    const a = issue(1, { blockers: blockedBy(2) });
    const b = issue(2);
    const c = issue(3, { boardOrder: 0 });
    expect(claimSequence([a, b, c], [], []).map((n) => n.taskId)).toEqual([2, 3, 1]);
  });

  it("claims a selected task before the prerequisite that waits for it", () => {
    const waiting = prerequisite(7, { waitsFor: [{ key: "o/r#2", issueNumber: 2 }] });
    const a = issue(1, { blockers: blockedBy(7) });
    const b = issue(2);
    expect(claimSequence([a, b], [waiting], [waiting]).map((n) => n.taskId)).toEqual([2, 70, 1]);
  });
});

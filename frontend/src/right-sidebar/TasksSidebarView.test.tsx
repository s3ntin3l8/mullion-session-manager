// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Task } from "../api/types.js";
import { useDashboardStore } from "../store/index.js";
import { TasksSidebarView } from "./TasksSidebarView.js";
import type { RightSidebarActions } from "./views.js";

const task = (o: Partial<Task>): Task =>
  ({
    id: 1,
    projectId: 4,
    issueNumber: null,
    prNumber: null,
    title: "A task",
    status: "ready",
    approvalState: null,
    archivedAt: null,
    failureReason: null,
    blockedState: "clear",
    blockers: [],
    parentIssueNumber: null,
    parentIssueRepo: null,
    ...o,
  }) as Task;

const actions = { onOpenTasks: vi.fn() } as unknown as RightSidebarActions;

// A window of the fold's 851px, by matchMedia (the tablet tier, the rails band).
function stubTablet() {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches:
        (!/min-width: ([\d.]+)px/.exec(query) ||
          851 >= Number(/min-width: ([\d.]+)px/.exec(query)![1])) &&
        (!/max-width: ([\d.]+)px/.exec(query) ||
          851 <= Number(/max-width: ([\d.]+)px/.exec(query)![1])) &&
        query.includes("width"),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

const renderView = () => render(<TasksSidebarView projectId={4} actions={actions} />);

beforeEach(() => {
  useDashboardStore.setState({
    selectedTaskId: null,
    taskMasterEnabled: true,
    refreshTasks: vi.fn().mockResolvedValue(undefined),
    tasks: [
      task({ id: 1, title: "Fresh work", status: "ready", issueNumber: 11 }),
      task({
        id: 2,
        title: "Broken job",
        status: "failed",
        failureReason: "budget exceeded",
        prNumber: 22,
      }),
      task({
        id: 3,
        title: "Old failure",
        status: "failed",
        failureReason: "stale",
        archivedAt: "2026-10-01T00:00:00Z",
      }),
      task({ id: 4, title: "Finished", status: "done" }),
      task({ id: 5, title: "Other project", status: "failed", projectId: 9 }),
    ],
  });
});
afterEach(() => vi.restoreAllMocks());

describe("TasksSidebarView", () => {
  it("lists this project's active tasks only: no archived, done or other-project tasks", () => {
    renderView();
    expect(screen.getByText(/Fresh work/)).toBeTruthy();
    expect(screen.getByText(/Broken job/)).toBeTruthy();
    expect(screen.queryByText(/Old failure/)).toBeNull();
    expect(screen.queryByText(/Finished/)).toBeNull();
    expect(screen.queryByText(/Other project/)).toBeNull();
  });

  // #2559 — the leading number means one thing only. A task linked to an
  // issue wears its issue number (the number the board's task card badges,
  // TaskCard.tsx), a task without one wears its own id spelled "Task #N" —
  // never the bare "#N" form that would read as an issue number. So a task
  // for issue #10 and a different task whose id is 10 no longer both read
  // "#10".
  it("labels a task with an issue number by the issue, and one without by its task id", () => {
    useDashboardStore.setState({
      tasks: [
        task({ id: 3, title: "Linked to issue ten", status: "ready", issueNumber: 10 }),
        task({ id: 10, title: "No issue at all", status: "ready" }),
      ],
    });
    renderView();
    expect(screen.getByText("#10 Linked to issue ten")).toBeTruthy();
    expect(screen.getByText("Task #10 No issue at all")).toBeTruthy();
    // The two rows read differently — no two rows can collide any more.
    expect(screen.queryByText("#10 No issue at all")).toBeNull();
  });

  it("puts tasks that need you first, with the reason", () => {
    renderView();
    const titles = screen.getAllByText(/Fresh work|Broken job/).map((e) => e.textContent);
    expect(titles[0]).toContain("Broken job");
    expect(screen.getByText("budget exceeded")).toBeTruthy();
    expect(document.querySelector(".sb-strip")).toHaveTextContent("1 needs you");
  });

  it("filters by status chip and toggles back", async () => {
    const user = userEvent.setup();
    renderView();
    await user.click(screen.getByRole("button", { name: "1 ready" }));
    expect(screen.queryByText(/Broken job/)).toBeNull();
    expect(screen.getByText(/Fresh work/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "1 ready" }));
    expect(screen.getByText(/Broken job/)).toBeTruthy();
  });

  it("opens a task's detail from its row, with the task panel's own actions", async () => {
    const user = userEvent.setup();
    renderView();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /Broken job/ }));
    expect(useDashboardStore.getState().selectedTaskId).toBe(2);
    expect(screen.getByTestId("task-detail-view")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.getByText("FAILED")).toBeTruthy();
  });

  it("goes back to the list with the status filter it had", async () => {
    const user = userEvent.setup();
    renderView();
    await user.click(screen.getByRole("button", { name: "1 failed" }));
    await user.click(screen.getByRole("button", { name: /Broken job/ }));
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(useDashboardStore.getState().selectedTaskId).toBeNull();
    expect(screen.getByRole("button", { name: "1 failed" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.queryByText(/Fresh work/)).toBeNull();
  });

  it("opens a done, archived or other-project task without touching the list's scope", async () => {
    const user = userEvent.setup();
    renderView();
    for (const [id, title] of [
      [4, "Finished"],
      [3, "Old failure"],
      [5, "Other project"],
    ] as const) {
      act(() => useDashboardStore.getState().selectTask(id));
      expect(screen.getByTestId("task-detail-view").textContent).toContain(title);
      await user.click(screen.getByRole("button", { name: "Back" }));
      // The list is exactly what it was: this project's active tasks.
      expect(screen.getByText(/Fresh work/)).toBeTruthy();
      expect(screen.queryByText(/Other project/)).toBeNull();
    }
  });

  it("puts the list back at the scroll position it had before the detail opened", async () => {
    const user = userEvent.setup();
    // jsdom has no layout: give the wrapper a scroll box the view can find.
    let top = 0;
    const box = document.createElement("div");
    box.style.overflowY = "auto";
    Object.defineProperty(box, "scrollHeight", { value: 1000 });
    Object.defineProperty(box, "clientHeight", { value: 100 });
    Object.defineProperty(box, "scrollTop", { get: () => top, set: (v: number) => (top = v) });
    document.body.appendChild(box);
    render(<TasksSidebarView projectId={4} actions={actions} />, { container: box });
    top = 250;
    await user.click(screen.getByRole("button", { name: /Broken job/ }));
    top = 0; // the detail is shorter: the browser clamps the scroll
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(top).toBe(250);
    box.remove();
  });

  it("leaves the scroll alone when the list is too short to scroll", async () => {
    const user = userEvent.setup();
    let top = 0;
    const box = document.createElement("div");
    box.style.overflowY = "auto";
    Object.defineProperty(box, "scrollHeight", { value: 100 });
    Object.defineProperty(box, "clientHeight", { value: 100 });
    Object.defineProperty(box, "scrollTop", { get: () => top, set: (v: number) => (top = v) });
    document.body.appendChild(box);
    render(<TasksSidebarView projectId={4} actions={actions} />, { container: box });
    await user.click(screen.getByRole("button", { name: /Broken job/ }));
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(top).toBe(0);
    box.remove();
  });

  it("says so, with a way back, when the selected task is gone", async () => {
    const user = userEvent.setup();
    renderView();
    act(() => useDashboardStore.getState().selectTask(999));
    expect(screen.getByText("This task no longer exists.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText(/Fresh work/)).toBeTruthy();
  });

  it("opens the linked PR and issue in the GitHub view", async () => {
    const user = userEvent.setup();
    const openPr = vi.fn();
    const openIssue = vi.fn();
    useDashboardStore.setState({ openRightSidebarPr: openPr, openRightSidebarIssue: openIssue });
    renderView();
    await user.click(screen.getByRole("button", { name: "PR #22" }));
    expect(openPr).toHaveBeenCalledWith(4, 22);
    await user.click(screen.getByRole("button", { name: "Issue #11" }));
    expect(openIssue).toHaveBeenCalledWith(4, 11);
  });

  it("opens a task and the board from the row action and the ⋯ menu", async () => {
    const user = userEvent.setup();
    const requestOpenTask = vi.fn();
    useDashboardStore.setState({ requestOpenTask });
    renderView();
    await user.click(screen.getAllByRole("button", { name: "Pop out to a docked panel" })[0]);
    expect(requestOpenTask).toHaveBeenCalledWith(2);
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Open task board" }));
    expect(actions.onOpenTasks).toHaveBeenCalled();
  });

  // #3011 — on the tablet tier the sidebar's detail is the one task detail:
  // there is no docked panel to pop a task out to.
  it("offers no pop-out on the tablet tier", () => {
    stubTablet();
    try {
      renderView();
      expect(screen.queryByRole("button", { name: "Pop out to a docked panel" })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refreshes tasks from the header", async () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    useDashboardStore.setState({ refreshTasks: refresh });
    renderView();
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(refresh).toHaveBeenCalled();
  });

  it("shows the header Refresh as busy until refreshTasks settles", async () => {
    let release!: () => void;
    const refresh = vi.fn(() => new Promise<void>((r) => (release = r)));
    useDashboardStore.setState({ refreshTasks: refresh });
    renderView();
    const btn = screen.getByRole("button", { name: "Refresh" });
    await userEvent.click(btn);
    expect(btn).toHaveAttribute("aria-busy", "true");
    await userEvent.click(btn);
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () => release());
    expect(btn).not.toHaveAttribute("aria-busy");
    await userEvent.click(btn);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("explains an empty list and a disabled Task Master", () => {
    useDashboardStore.setState({ tasks: [] });
    const { unmount } = renderView();
    expect(screen.getByText("No active tasks.")).toBeTruthy();
    unmount();
    useDashboardStore.setState({ taskMasterEnabled: false });
    renderView();
    expect(
      screen.getByText(/Task Master is off/, { selector: ".ui-empty-state-note" }),
    ).toBeTruthy();
  });

  it("lists a finished task whose merge failed, so the rail badge and the list agree", () => {
    useDashboardStore.setState({
      tasks: [task({ id: 8, title: "Merge stuck", status: "done", mergeError: "conflict" })],
    });
    renderView();
    expect(screen.getByText(/Merge stuck/)).toBeTruthy();
    expect(screen.getByText("merge failed: conflict")).toBeTruthy();
    expect(screen.getByRole("button", { name: "1 needs attention" })).toBeTruthy();
  });

  it("marks the selected status chip as pressed, not expanded", async () => {
    const user = userEvent.setup();
    renderView();
    const all = screen.getByRole("button", { name: "All 2" });
    const ready = screen.getByRole("button", { name: "1 ready" });
    expect(all.getAttribute("aria-pressed")).toBe("true");
    expect(ready.getAttribute("aria-pressed")).toBe("false");
    await user.click(ready);
    expect(ready.getAttribute("aria-pressed")).toBe("true");
    expect(ready.getAttribute("aria-expanded")).toBeNull();
    expect(ready.className).toContain("sb-chip--open");
    expect(all.getAttribute("aria-pressed")).toBe("false");
  });

  it("falls back to All when the filtered status empties, instead of a blank list", async () => {
    const user = userEvent.setup();
    renderView();
    await user.click(screen.getByRole("button", { name: "1 failed" }));
    expect(screen.queryByText(/Fresh work/)).toBeNull();
    // The failed task is retried and leaves the bucket.
    useDashboardStore.setState({
      tasks: [
        task({ id: 1, title: "Fresh work", status: "ready", issueNumber: 11 }),
        task({ id: 2, title: "Broken job", status: "in_progress", prNumber: 22 }),
      ],
    });
    expect(await screen.findByText(/Fresh work/)).toBeTruthy();
    expect(screen.getByText(/Broken job/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "All 2" }).getAttribute("aria-pressed")).toBe("true");

    // A new failed task must not silently resurrect the filter the user left.
    useDashboardStore.setState({
      tasks: [
        task({ id: 1, title: "Fresh work", status: "ready", issueNumber: 11 }),
        task({ id: 3, title: "Fresh failure", status: "failed", failureReason: "x" }),
      ],
    });
    expect(await screen.findByText(/Fresh failure/)).toBeTruthy();
    expect(screen.getByText(/Fresh work/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "All 2" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("matches the dot to the chip tone: red for a failed task, amber for one awaiting approval", () => {
    useDashboardStore.setState({
      tasks: [
        task({ id: 1, title: "Broken", status: "failed", failureReason: "x" }),
        task({ id: 2, title: "Needs OK", status: "reviewing", approvalState: "awaiting-human" }),
        task({ id: 3, title: "Going", status: "in_progress" }),
      ],
    });
    renderView();
    const dot = (title: string) =>
      screen.getByText(new RegExp(title)).closest(".sb-row")?.querySelector(".sb-dot")?.className;
    expect(dot("Broken")).toContain("sb-dot--danger");
    expect(dot("Needs OK")).toContain("sb-dot--warn");
    expect(dot("Going")).toContain("sb-dot--info");
  });
});

describe("TasksSidebarView search", () => {
  const box = () => screen.getByRole("searchbox", { name: "Search tasks" });
  const chip = (name: string) => screen.getByRole("button", { name });
  const header = () => document.querySelector(".sb-strip");

  it("narrows the list and the chip counts, but not the header count", async () => {
    const user = userEvent.setup();
    renderView();
    await user.type(box(), "work fresh");
    expect(screen.getByText(/Fresh work/)).toBeTruthy();
    expect(screen.queryByText(/Broken job/)).toBeNull();
    expect(chip("All 1")).toBeTruthy();
    expect(chip("1 ready")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "1 failed" })).toBeNull();
    expect(header()).toHaveTextContent("1 needs you");
  });

  it("applies together with the chip, keeping a selected chip that drops to 0", async () => {
    const user = userEvent.setup();
    renderView();
    await user.click(chip("1 failed"));
    await user.type(box(), "job");
    expect(screen.getByText(/Broken job/)).toBeTruthy();
    await user.clear(box());
    await user.type(box(), "fresh");
    expect(chip("0 failed")).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(/Fresh work/)).toBeNull();
    // "fresh" does match a task, just not under the selected chip.
    expect(screen.getByText('No tasks under "failed" match your search.')).toBeTruthy();
    await user.clear(box());
    expect(chip("1 failed")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/Broken job/)).toBeTruthy();
  });

  it("says when nothing matches and keeps the box and chips; Escape clears", async () => {
    const user = userEvent.setup();
    renderView();
    await user.type(box(), "zzz");
    expect(screen.getByText("No tasks match your search.")).toBeTruthy();
    expect(chip("All 0")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(box()).toHaveValue("");
    expect(screen.getByText(/Fresh work/)).toBeTruthy();
  });

  it("keeps the text across a task's detail and clears it on a project change", async () => {
    const user = userEvent.setup();
    const view = renderView();
    await user.type(box(), "fresh");
    act(() => useDashboardStore.setState({ selectedTaskId: 1 }));
    act(() => useDashboardStore.setState({ selectedTaskId: null }));
    expect(box()).toHaveValue("fresh");

    view.rerender(<TasksSidebarView projectId={9} actions={actions} />);
    expect(box()).toHaveValue("");
    view.rerender(<TasksSidebarView projectId={4} actions={actions} />);
    expect(box()).toHaveValue("");
  });
});

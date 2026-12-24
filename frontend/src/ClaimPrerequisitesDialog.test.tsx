// @vitest-environment jsdom
// #4218 — claiming a blocked task asks about its prerequisites, from every
// entry point, through the store's one claim path.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ClaimPrerequisitesDialog } from "./ClaimPrerequisitesDialog.js";
import { initialTicks, toggleTick } from "./claimPrerequisites.js";
import { TaskActions } from "./TaskActions.js";
import { UnifiedBoard } from "./UnifiedBoard.js";
import { IssueDetailView, IssuesSection } from "./github/IssuesView.js";
import { TaskRowActions } from "./github/TaskRowActions.js";
import { useDashboardStore } from "./store/index.js";
import { ApiError, api } from "./api/index.js";
import type { TaskPrerequisite, TaskPrerequisiteList } from "./api/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { makeProject, makeTask } from "./test/fixtures.js";

function prerequisite(number: number, over: Partial<TaskPrerequisite> = {}): TaskPrerequisite {
  return {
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
  };
}

const waitsFor = (...numbers: number[]) =>
  numbers.map((n) => ({ key: `o/r#${n}`, issueNumber: n }));

const LIST: TaskPrerequisiteList = {
  prerequisites: [
    prerequisite(1),
    prerequisite(2, { state: "backlog", waitsFor: waitsFor(1) }),
    prerequisite(3, { waitsFor: waitsFor(2) }),
    prerequisite(4, { state: "underway" }),
    prerequisite(5, { state: "unavailable", reason: "The task failed" }),
  ],
  truncated: false,
  blockersUnknown: false,
};

const blocked = makeTask({
  id: 4,
  projectId: 1,
  issueNumber: 7,
  title: "waiting",
  status: "ready",
  blockedState: "blocked",
});

const claim = vi.spyOn(api, "claimTask");
const load = vi.spyOn(api, "getTaskPrerequisites");

beforeEach(() => {
  claim.mockReset().mockResolvedValue(makeTask({ id: 4, status: "claimed" }));
  load.mockReset().mockResolvedValue(LIST);
  useDashboardStore.setState({
    tasks: [blocked],
    projects: [makeProject({ id: 1 })],
    taskMasterEnabled: true,
    claimPrompt: null,
    refreshTasks: vi.fn(async () => {}),
    refreshSessions: vi.fn(async () => {}),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  useDashboardStore.setState({ tasks: [], claimPrompt: null });
});

const dialog = () => screen.findByRole("dialog", { name: "#7 is waiting for 5 other tasks" });

const boxes = (box: HTMLElement) =>
  within(box)
    .getAllByRole("checkbox")
    .map((c) => (c as HTMLInputElement).checked);

async function renderTaskActions() {
  render(
    <>
      <TaskActions task={blocked} />
      <ClaimPrerequisitesDialog />
    </>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Claim" }));
}

describe("claim entry points", () => {
  it("asks from the task actions", async () => {
    await renderTaskActions();
    await dialog();
    expect(claim).not.toHaveBeenCalled();
  });

  it("asks from the sidebar row", async () => {
    render(
      <>
        <TaskRowActions taskId={4} onError={vi.fn()} />
        <ClaimPrerequisitesDialog />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Claim task" }));
    await dialog();
  });

  it("asks from the issue list and the issue detail, and reports nothing on Cancel", async () => {
    const issue = {
      number: 7,
      title: "Crash on start",
      htmlUrl: "https://github.com/a/b/issues/7",
      author: "x",
      labels: [],
      assignees: [],
      commentCount: 0,
      milestone: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
    };
    const list = { issues: [issue], page: 1, hasMore: false, labels: [], taskMasterEnabled: true };
    const detail = {
      ...issue,
      state: "open",
      bodyHtml: "",
      subIssues: [],
      subIssuesSummary: null,
      parent: null,
      comments: [],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(jsonResponse(200, url.includes("/github/issues/7") ? detail : list)),
      ),
    );
    const row = render(
      <>
        <IssuesSection projectId={1} openIssues={1} issuesHidden={false} onOpenIssue={vi.fn()} />
        <ClaimPrerequisitesDialog />
      </>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Claim task" }));
    await userEvent.click(within(await dialog()).getByRole("button", { name: "Cancel" }));
    row.unmount();

    render(
      <>
        <IssueDetailView
          projectId={1}
          number={7}
          onBack={vi.fn()}
          taskMaster={{ enabled: true, label: "mullion-task" }}
        />
        <ClaimPrerequisitesDialog />
      </>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Claim" }));
    await userEvent.click(within(await dialog()).getByRole("button", { name: "Cancel" }));
    expect(claim).not.toHaveBeenCalled();
    expect(screen.queryByText("Task #4 claimed")).toBeNull();
  });

  it("asks when a card is dropped on In progress", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, [])));
    render(
      <>
        <UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} />
        <ClaimPrerequisitesDialog />
      </>,
    );
    const drag = {
      dataTransfer: {
        types: ["application/x-mullion-task"],
        getData: () => "4",
        setData: vi.fn(),
      },
    };
    const card = screen.getByText("waiting").closest<HTMLElement>(".task-card")!;
    fireEvent.dragStart(card, drag);
    const column = document.querySelector<HTMLElement>(
      '.kanban-column[data-status="in_progress"]',
    )!;
    fireEvent.drop(column, drag);
    await userEvent.click(within(await dialog()).getByRole("button", { name: "Only #7" }));
    await waitFor(() => expect(claim).toHaveBeenCalledWith(4, { beforeTaskId: null }));
  });
});

describe("the dialog", () => {
  it("lists prerequisites in run order, ticks the ready ones, and queues the ticked ones", async () => {
    await renderTaskActions();
    const box = await dialog();
    const rows = within(box).getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      "#1 issue 1Ready · demo",
      "#2 issue 2In Backlog · demo · waits for #1",
      "#3 issue 3Ready · demo · waits for #2",
      "#4 issue 4Under way · demo",
      "#5 issue 5The task failed · demo",
    ]);
    // #2 is in Backlog, but the ticked #3 needs it.
    expect(boxes(box)).toEqual([true, true, true]);
    expect(within(box).getByText("#7 will wait until it is closed.")).toBeInTheDocument();
    await userEvent.click(within(box).getByRole("button", { name: "Queue all 4" }));
    expect(claim).toHaveBeenCalledWith(4, { prerequisiteTaskIds: [10, 20, 30] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("ticks an entry's own prerequisites, and unticks what needs an unticked one", async () => {
    await renderTaskActions();
    const box = await dialog();
    const [, second, third] = within(box).getAllByRole("checkbox");
    await userEvent.click(second);
    expect(boxes(box)).toEqual([true, false, false]);
    await userEvent.click(third);
    expect(boxes(box)).toEqual([true, true, true]);
    await userEvent.click(within(box).getAllByRole("checkbox")[0]);
    expect(boxes(box)).toEqual([false, false, false]);
    expect(within(box).queryByRole("button", { name: /Queue all/ })).toBeNull();
    await userEvent.click(within(box).getByRole("button", { name: "Only #7" }));
    expect(claim).toHaveBeenCalledWith(4, undefined);
  });

  it("offers only the task when the list cannot be loaded", async () => {
    load.mockRejectedValue(new ApiError("GitHub is down", 502));
    await renderTaskActions();
    const box = await screen.findByRole("dialog", { name: "#7 is waiting for other tasks" });
    expect(within(box).getByRole("alert")).toHaveTextContent("GitHub is down");
    expect(within(box).queryByRole("button", { name: /Queue all/ })).toBeNull();
    await userEvent.click(within(box).getByRole("button", { name: "Only #7" }));
    expect(claim).toHaveBeenCalledWith(4, undefined);
  });

  it("says that the list was cut and that blockers are unchecked", async () => {
    load.mockResolvedValue({ ...LIST, truncated: true, blockersUnknown: true });
    await renderTaskActions();
    const box = await dialog();
    expect(box).toHaveTextContent("The list was cut");
    expect(box).toHaveTextContent("could not all be checked");
  });

  it("shows the server's message when queueing fails", async () => {
    claim.mockRejectedValue(new ApiError("Could not queue #3", 409));
    await renderTaskActions();
    await userEvent.click(within(await dialog()).getByRole("button", { name: "Queue all 4" }));
    expect(await screen.findByText("Could not queue #3")).toBeInTheDocument();
    expect(useDashboardStore.getState().refreshTasks).toHaveBeenCalled();
  });

  it("is skipped when every prerequisite is under way or automatic", async () => {
    load.mockResolvedValue({
      ...LIST,
      prerequisites: [
        prerequisite(1, { state: "underway" }),
        prerequisite(2, { state: "automatic" }),
      ],
    });
    await renderTaskActions();
    await waitFor(() => expect(claim).toHaveBeenCalledWith(4, undefined));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is skipped, without a request, for a task with no open blockers", async () => {
    useDashboardStore.setState({ tasks: [{ ...blocked, blockedState: "clear" }] });
    await useDashboardStore.getState().claimTask(4);
    expect(load).not.toHaveBeenCalled();
    expect(claim).toHaveBeenCalledWith(4, undefined);
  });

  it("cancels the earlier question when a second claim asks", async () => {
    const first = useDashboardStore.getState().claimTask(4);
    await waitFor(() => expect(useDashboardStore.getState().claimPrompt).not.toBeNull());
    const second = useDashboardStore.getState().claimTask(4);
    expect(await first).toBeNull();
    useDashboardStore.getState().claimPrompt!.decide(null);
    expect(await second).toBeNull();
  });
});

describe("ticking", () => {
  it("starts without a tick for a Backlog entry that nothing ticked needs", () => {
    const list = [prerequisite(1, { state: "backlog" }), prerequisite(2)];
    expect([...initialTicks(list)]).toEqual(["o/r#2"]);
  });

  it("follows the chain through an entry without a checkbox", () => {
    const list = [
      prerequisite(1, { state: "backlog" }),
      prerequisite(2, { state: "underway", waitsFor: waitsFor(1) }),
      prerequisite(3, { state: "backlog", waitsFor: waitsFor(2) }),
    ];
    const ticked = toggleTick(list, initialTicks(list), "o/r#3");
    expect([...ticked].sort()).toEqual(["o/r#1", "o/r#3"]);
    expect([...toggleTick(list, ticked, "o/r#1")]).toEqual([]);
  });
});

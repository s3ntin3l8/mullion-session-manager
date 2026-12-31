// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "../api/index.js";
import type { Session, Task } from "../api/types.js";
import { useDashboardStore } from "../store/index.js";
import { SidebarDetailSlotContext } from "../ui/sidebar/detailSlot.js";
import { RightSidebar } from "./RightSidebar.js";
import { TaskDetailView } from "./TaskDetailView.js";
import kitCss from "../styles/sidebar-kit.css?raw";

vi.mock("../SessionTimeline.js", () => ({ SessionTimeline: () => <div data-testid="timeline" /> }));

const ref = (n: number) => ({
  owner: "o",
  repo: "r",
  number: n,
  title: `blocker ${n}`,
  htmlUrl: null,
});
let seq = 100;
const task = (o: Partial<Task>): Task => {
  seq += 1;
  return {
    id: seq,
    projectId: 4,
    projectName: "proj",
    issueNumber: seq,
    htmlUrl: `https://github.com/o/r/issues/${seq}`,
    prNumber: null,
    prTitle: null,
    title: `Task ${seq}`,
    body: null,
    status: "ready",
    approvalState: null,
    archivedAt: null,
    failureReason: null,
    blockedState: "clear",
    blockers: [],
    parentIssueNumber: null,
    parentIssueRepo: null,
    parentIssueTitle: null,
    subIssueTotal: null,
    subIssueCompleted: null,
    sessionId: null,
    reviewSessionId: null,
    reviewRunId: null,
    reviewFindings: null,
    reviewPhase: null,
    reReviewAt: null,
    autoReturnRounds: 0,
    autoReturnCapped: false,
    lastReviewVerdict: null,
    branchName: null,
    agent: null,
    agentCommand: null,
    seedDelivered: true,
    queuedAt: null,
    claimedAt: null,
    startedAt: null,
    reviewingAt: null,
    completedAt: null,
    mergedAt: null,
    mergeError: null,
    mergeWaiting: false,
    releaseError: null,
    ...o,
  } as unknown as Task;
};

const setTasks = (tasks: Task[], extra: Record<string, unknown> = {}) =>
  useDashboardStore.setState({
    selectedTaskId: null,
    taskMasterEnabled: true,
    tasks,
    sessions: [],
    projects: [{ id: 4, name: "proj" }] as never,
    prsByProject: {},
    refreshTasks: vi.fn().mockResolvedValue(undefined),
    ...extra,
  });

const renderDetail = (id: number, onBack = vi.fn()) =>
  render(<TaskDetailView taskId={id} onBack={onBack} />);

beforeEach(() => vi.restoreAllMocks());

describe("TaskDetailView layout", () => {
  it("shows the startup warning for a worker that never started", () => {
    const t = task({ status: "in_progress", needsHumanReason: "worker-not-started" });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByText(/Needs a human: worker has not started a turn/)).toBeInTheDocument();
  });
  it("says why a run is on another provider", () => {
    const change = { from: "opencode", to: "codex", cause: "tier", until: null, tier: "high" };
    const t = task({
      status: "in_progress",
      providerSwitch: JSON.stringify({ change, outs: {} }),
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(
      screen.getByText("Runs on Codex, because opencode has no High model."),
    ).toBeInTheDocument();
  });
  it("shows how to resume review after the task branch diverges", () => {
    const t = task({
      status: "reviewing",
      needsHumanReason: "head-diverged",
      reviewPhase: "head-diverged",
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(
      screen.getByText("Reconcile the worktree branch with the pull request to resume review."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Waiting for the review to start")).toBeNull();
  });
  it("loads an archived task's review text, which the list leaves out", async () => {
    const t = task({ status: "done", archivedAt: "2026-01-01T00:00:00.000Z" });
    const getTask = vi
      .spyOn(api, "getTask")
      .mockResolvedValue({ ...t, reviewFindings: "The old findings" });
    setTasks([t]);
    render(<TaskDetailView taskId={t.id} onBack={vi.fn()} />);
    expect(await screen.findByText("The old findings")).toBeTruthy();
    expect(getTask).toHaveBeenCalledWith(t.id);
  });

  it("shares the detail inset and boxes the state sections as cards", () => {
    const t = task({ status: "reviewing" });
    setTasks([t]);
    renderDetail(t.id);
    const root = screen.getByTestId("task-detail-view");
    expect(root).toHaveClass("sb-detail");
    const cards = Array.from(root.querySelectorAll("section.sb-sec--card")).map(
      (el) => el.querySelector(".sb-sec-name")?.textContent,
    );
    expect(cards).toEqual(expect.arrayContaining(["Review", "Details"]));
    const timeline = Array.from(root.querySelectorAll("section.sb-sec")).find(
      (el) => el.querySelector(".sb-sec-name")?.textContent === "Timeline",
    );
    expect(timeline).not.toHaveClass("sb-sec--card");
  });
});

describe("TaskDetailView keyboard access", () => {
  it("focuses Back when a task's detail appears, so Enter on a board card does not land nowhere", () => {
    const t = task({ title: "Reach me" });
    setTasks([t]);
    renderDetail(t.id);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Back" }));
  });

  it("moves focus again when another task replaces the one shown, and names it as a region", () => {
    const a = task({ title: "First one" });
    const b = task({ title: "Second one" });
    setTasks([a, b]);
    const { rerender } = renderDetail(a.id);
    expect(screen.getByRole("region", { name: /First one/ })).toBeTruthy();
    (document.activeElement as HTMLElement).blur();
    rerender(<TaskDetailView taskId={b.id} onBack={vi.fn()} />);
    expect(screen.getByRole("region", { name: /Second one/ })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Back" }));
  });

  it("does not steal focus on an unrelated re-render of the same task", () => {
    const t = task({ title: "Stay put" });
    setTasks([t]);
    const { rerender } = renderDetail(t.id);
    const other = document.createElement("button");
    document.body.appendChild(other);
    other.focus();
    rerender(<TaskDetailView taskId={t.id} onBack={vi.fn()} />);
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it("focuses Back on the not-found state too", () => {
    setTasks([]);
    renderDetail(999);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Back" }));
  });
});

describe("TaskDetailView keyboard access in the real right sidebar", () => {
  // DetailHeader portals the header (Back included) into the drawer's detail
  // slot, a sibling of the view body, so a lookup inside the view's own root
  // finds nothing there. These tests use the DOM shape the app really has.
  const actions = {
    onOpenGit: vi.fn(),
    onOpenFileEditor: vi.fn(),
    onOpenFile: vi.fn(),
    onOpenAgentRules: vi.fn(),
    onOpenProjectBriefing: vi.fn(),
    onOpenProjectSetup: vi.fn(),
    onOpenDockConfig: vi.fn(),
    onOpenSkills: vi.fn(),
    onOpenTasks: vi.fn(),
    onOpenDevice: vi.fn(),
    onPopOutDevice: vi.fn(),
    onOpenRailBrowser: vi.fn(),
  };

  it("focuses the portalled Back button when a card selects a task, so Enter does not land on <body>", () => {
    const t = task({ title: "Reach me from the board" });
    localStorage.clear();
    setTasks([t], {
      projects: [{ id: 4, name: "proj", cwd: "/x/proj", hostId: "local" }] as never,
      gitStatuses: {},
      sessions: [],
      rightSidebarView: "tasks",
      rightSidebarOpen: true,
      rightSidebarWidth: 340,
      rightSidebarProjectRequest: null,
      followedProjectId: null,
      selectedTaskId: t.id,
    });
    render(<RightSidebar tier="desktop" actions={actions as never} />);
    const slot = document.querySelector(".right-sidebar-detail-slot") as HTMLElement;
    expect(slot).toBeTruthy();
    const back = within(slot).getByRole("button", { name: "Back" });
    // Back lives outside the view root, in the slot...
    expect(screen.getByTestId("task-detail-view").contains(back)).toBe(false);
    // ...and still has focus.
    expect(document.activeElement).toBe(back);
  });

  it("finds Back in an injected detail slot, and still focuses it after the slot arrives late", () => {
    const t = task({ title: "Slot task" });
    setTasks([t]);
    const slot = document.createElement("div");
    document.body.appendChild(slot);
    const ui = (s: HTMLElement | null) => (
      <SidebarDetailSlotContext.Provider value={s}>
        <TaskDetailView taskId={t.id} onBack={vi.fn()} />
      </SidebarDetailSlotContext.Provider>
    );
    const { rerender } = render(ui(null));
    rerender(ui(slot));
    expect(document.activeElement).toBe(within(slot).getByRole("button", { name: "Back" }));
    slot.remove();
  });
});

describe("TaskDetailView review reviewer", () => {
  const sessionsRow = (view: HTMLElement) => within(view).getByText("Sessions").nextElementSibling!;
  it("shows the Hermes run instead of 'reviewer: none'", () => {
    const t = task({ status: "reviewing", reviewRunId: "r1", reviewRunIngestedId: null } as never);
    setTasks([t]);
    renderDetail(t.id);
    const row = sessionsRow(screen.getByTestId("task-detail-view"));
    expect(row.textContent).toContain("Hermes · running");
    expect(row.textContent).not.toContain("reviewer: none");
  });
  it("says why the review stopped when the provider is rate-limited", () => {
    const t = task({
      status: "reviewing",
      reviewRunId: "r1",
      reviewRunIngestedId: null,
      reviewProviderLimit: { resetAt: null },
    } as never);
    setTasks([t]);
    renderDetail(t.id);
    const row = sessionsRow(screen.getByTestId("task-detail-view"));
    expect(row.textContent).toContain("Hermes · Review provider rate-limited");
    expect(row.textContent).not.toContain("Hermes · running");
  });
  it("names a session reviewer at its usage limit (#4610)", () => {
    const t = task({
      status: "reviewing",
      reviewSessionId: 7,
      reviewProviderLimit: { resetAt: null, reviewer: "Codex" },
    } as never);
    setTasks([t]);
    renderDetail(t.id);
    const view = screen.getByTestId("task-detail-view");
    expect(within(view).getByText("Codex at its usage limit")).toBeTruthy();
  });
  it("says finished and not sent for the other run states", () => {
    const fin = task({ status: "reviewing", reviewRunId: "r", reviewRunIngestedId: "r" } as never);
    setTasks([fin]);
    const { unmount } = renderDetail(fin.id);
    expect(sessionsRow(screen.getByTestId("task-detail-view")).textContent).toContain("finished");
    unmount();
    const unsent = task({ status: "reviewing", reviewRunId: "r", reviewRunUnsent: true } as never);
    setTasks([unsent]);
    renderDetail(unsent.id);
    expect(sessionsRow(screen.getByTestId("task-detail-view")).textContent).toContain("not sent");
  });
  it("opens the PR in the GitHub tab when the task has one", async () => {
    const open = vi.fn();
    const t = task({
      status: "reviewing",
      reviewRunId: "r",
      reviewRunIngestedId: "r",
      prNumber: 7,
    } as never);
    setTasks([t], { openRightSidebarPr: open });
    renderDetail(t.id);
    await userEvent.click(screen.getByRole("button", { name: /Hermes · finished/ }));
    expect(open).toHaveBeenCalledWith(4, 7, { kind: "task", taskId: t.id });
  });
  it("keeps the reviewer session, and shows no Hermes chip, when both a session and a run exist", () => {
    const t = task({
      status: "reviewing",
      reviewSessionId: 55,
      reviewRunId: "r",
      reviewRunIngestedId: null,
    } as never);
    setTasks([t], {
      sessions: [{ id: 55, sessionStatus: "idle", sessionStatusDetail: null }] as never,
    });
    renderDetail(t.id);
    const row = sessionsRow(screen.getByTestId("task-detail-view"));
    expect(within(row as HTMLElement).getByRole("button", { name: /^reviewer · / })).toBeTruthy();
    expect(row.textContent).not.toContain("Hermes");
    expect(row.textContent).not.toContain("reviewer: none");
  });
  it("does not claim Hermes reviewed when the reviewer session is no longer in the store", () => {
    const t = task({
      status: "reviewing",
      reviewSessionId: 55,
      reviewRunId: "r",
      reviewRunIngestedId: "r",
    } as never);
    setTasks([t], { sessions: [] });
    renderDetail(t.id);
    const row = sessionsRow(screen.getByTestId("task-detail-view"));
    expect(row.textContent).toContain("reviewer: ended");
    expect(row.textContent).not.toContain("Hermes");
  });
  it("reads 'worker: ended' when the worker session is no longer in the store", () => {
    const t = task({ status: "reviewing", sessionId: 41 } as never);
    setTasks([t], { sessions: [] });
    renderDetail(t.id);
    const row = sessionsRow(screen.getByTestId("task-detail-view"));
    expect(row.textContent).toContain("worker: ended");
    expect(row.textContent).not.toContain("worker: none");
  });
  it("keeps 'reviewer: none' with neither a session nor a run", () => {
    const t = task({ status: "reviewing" });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByText("reviewer: none")).toBeTruthy();
  });
});

describe("TaskDetailView", () => {
  it("leads with the status block, then actions, details and the timeline", () => {
    const t = task({ status: "backlog", title: "Parked thing" });
    setTasks([t]);
    renderDetail(t.id);
    const view = screen.getByTestId("task-detail-view");
    expect(within(view).getByText("BACKLOG")).toBeTruthy();
    expect(within(view).getByText(/Parked\./)).toBeTruthy();
    expect(within(view).getByRole("button", { name: "Move to Ready" })).toBeTruthy();
    expect(within(view).getByText("Details")).toBeTruthy();
    expect(within(view).getByTestId("timeline")).toBeTruthy();
    // Section order: status block before details before timeline.
    const html = view.innerHTML;
    expect(html.indexOf("task-status-block")).toBeLessThan(html.indexOf("Details"));
    expect(html.indexOf("Details")).toBeLessThan(html.indexOf("timeline"));
  });

  it("shows a blocked task's blocker as a link that selects that task, with its siblings", async () => {
    const user = userEvent.setup();
    const blocker = task({
      status: "reviewing",
      issueNumber: 500,
      htmlUrl: "https://github.com/o/r/issues/500",
      title: "The blocker",
    });
    const a = task({ blockedState: "blocked", blockers: [ref(500)], title: "Blocked A" });
    const b = task({ blockedState: "blocked", blockers: [ref(500)], title: "Blocked B" });
    setTasks([blocker, a, b]);
    renderDetail(a.id);
    const view = screen.getByTestId("task-detail-view");
    expect(within(view).getByText("BLOCKED")).toBeTruthy();
    expect(within(view).getByText(/Starts automatically when/)).toBeTruthy();
    expect(within(view).getByText("Blocked by")).toBeTruthy();
    expect(within(view).getByText("Blocked B")).toBeTruthy();
    // The blocker reference selects the blocking task.
    await user.click(within(view).getAllByRole("button", { name: "#500" })[0]);
    expect(useDashboardStore.getState().selectedTaskId).toBe(blocker.id);
  });

  it("lists what a blocker blocks, three at first and the rest on demand", async () => {
    const user = userEvent.setup();
    const blocker = task({
      status: "reviewing",
      issueNumber: 500,
      htmlUrl: "https://github.com/o/r/issues/500",
    });
    const blocked = [1, 2, 3, 4, 5].map((n) =>
      task({ blockedState: "blocked", blockers: [ref(500)], title: `Waiting ${n}` }),
    );
    setTasks([blocker, ...blocked]);
    renderDetail(blocker.id);
    expect(screen.getByText("Blocks 5")).toBeTruthy();
    expect(screen.queryByText("Waiting 4")).toBeNull();
    await user.click(screen.getByRole("button", { name: "+ 2 more" }));
    expect(screen.getByText("Waiting 5")).toBeTruthy();
    const group = screen.getByText("Blocks 5").closest(".sb-hier-group") as HTMLElement;
    await user.click(within(group).getAllByRole("button", { name: /^#\d+$/ })[0]);
    expect(useDashboardStore.getState().selectedTaskId).toBe(blocked[0].id);
  });

  it("links the epic to its task when one tracks it, else to GitHub", () => {
    const epic = task({
      issueNumber: 900,
      htmlUrl: "https://github.com/o/r/issues/900",
      title: "Epic task",
    });
    const child = task({
      parentIssueNumber: 900,
      parentIssueRepo: "o/r",
      parentIssueTitle: "Epic title",
      subIssueTotal: null,
    });
    const orphan = task({
      parentIssueNumber: 77,
      parentIssueRepo: "elsewhere/repo",
      parentIssueTitle: "Elsewhere epic",
    });
    setTasks([epic, child, orphan]);
    const { unmount } = renderDetail(child.id);
    expect(screen.getByRole("button", { name: "#900" })).toBeTruthy();
    unmount();
    renderDetail(orphan.id);
    const link = screen.getByRole("link", { name: /#77/ });
    expect(link.getAttribute("href")).toBe("https://github.com/elsewhere/repo/issues/77");
    expect(screen.getByText("Elsewhere epic")).toBeTruthy();
  });

  it("opens an epic issue of a tracked repo in the GitHub tab, with Back returning to the task", async () => {
    const user = userEvent.setup();
    const openRightSidebarIssue = vi.fn();
    const child = task({
      parentIssueNumber: 77,
      parentIssueRepo: "o/r",
      parentIssueTitle: "Epic title",
    });
    setTasks([child], { openRightSidebarIssue });
    renderDetail(child.id);
    await user.click(screen.getByRole("link", { name: /#77/ }));
    expect(openRightSidebarIssue).toHaveBeenCalledWith(child.projectId, 77, {
      kind: "task",
      taskId: child.id,
    });
  });

  it.each<[string, "done" | "backlog", boolean]>([
    ["shows", "done", true],
    ["leaves to the Parts card, while planned,", "backlog", false],
  ])("%s an epic's sub-issue progress and child tasks", (_, status, shown) => {
    const epic = task({
      status,
      issueNumber: 900,
      htmlUrl: "https://github.com/o/r/issues/900",
      subIssueTotal: 9,
      subIssueCompleted: 3,
    });
    const child = task({ parentIssueNumber: 900, parentIssueRepo: "o/r", title: "Child one" });
    setTasks([epic, child]);
    renderDetail(epic.id);
    expect(screen.queryByText("3 of 9 complete") !== null).toBe(shown);
    expect(screen.queryByText("Child one") !== null).toBe(shown);
  });

  it("shows the review state and opens the worker and reviewer sessions", async () => {
    const user = userEvent.setup();
    const openSessionInWorkspace = vi.fn();
    const t = task({
      status: "reviewing",
      approvalState: "awaiting-human",
      sessionId: 7,
      reviewSessionId: 8,
      autoReturnRounds: 2,
      autoReturnCapped: true,
      lastReviewVerdict: "REQUEST_CHANGES",
    });
    const sessions = [7, 8].map(
      (id) => ({ id, sessionStatus: "idle", sessionStatusDetail: null }) as unknown as Session,
    );
    setTasks([t], { sessions, openSessionInWorkspace });
    renderDetail(t.id);
    expect(screen.getByText("REVIEWING")).toBeTruthy();
    expect(screen.getByText(/Approve to merge/)).toBeTruthy();
    expect(screen.getByText("waiting for a human")).toBeTruthy();
    expect(screen.getByText(/2 auto-returns \(limit reached\)/)).toBeTruthy();
    expect(screen.getByText("REQUEST_CHANGES")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^worker/ }));
    expect(openSessionInWorkspace).toHaveBeenCalledWith(7);
    await user.click(screen.getByRole("button", { name: /^reviewer/ }));
    expect(openSessionInWorkspace).toHaveBeenCalledWith(8);
  });

  it("returns to the pull request it was reached from, otherwise to the list", async () => {
    const user = userEvent.setup();
    const t = task({ status: "reviewing", prNumber: 33, prTitle: "Fix it" });
    const onBack = vi.fn();
    const openRightSidebarPr = vi.fn();
    setTasks([t], { openRightSidebarPr });
    useDashboardStore.setState({
      sidebarHistory: [
        { to: { kind: "task", taskId: t.id }, back: { kind: "pr", projectId: 4, number: 33 } },
      ],
    });
    renderDetail(t.id, onBack);
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(openRightSidebarPr).toHaveBeenCalledWith(4, 33, null);
    expect(onBack).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("opens the pull request and the issue in the GitHub view", async () => {
    const user = userEvent.setup();
    const openRightSidebarPr = vi.fn();
    const openRightSidebarIssue = vi.fn();
    const t = task({ status: "reviewing", prNumber: 33, prTitle: "Fix it", issueNumber: 12 });
    setTasks([t], { openRightSidebarPr, openRightSidebarIssue });
    renderDetail(t.id);
    await user.click(screen.getByRole("button", { name: "PR #33" }));
    expect(openRightSidebarPr).toHaveBeenCalledWith(4, 33, { kind: "task", taskId: t.id });
    await user.click(screen.getByRole("button", { name: "#12" }));
    expect(openRightSidebarIssue).toHaveBeenCalledWith(4, 12, { kind: "task", taskId: t.id });
  });

  it("pops out to the docked panel and goes back", async () => {
    const user = userEvent.setup();
    const requestOpenTask = vi.fn();
    const onBack = vi.fn();
    const t = task({});
    setTasks([t], { requestOpenTask });
    renderDetail(t.id, onBack);
    await user.click(screen.getByRole("button", { name: "Pop out to a docked panel" }));
    expect(requestOpenTask).toHaveBeenCalledWith(t.id);
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(onBack).toHaveBeenCalled();
  });

  it("collapses a long body behind Show more", async () => {
    const user = userEvent.setup();
    const t = task({ body: `start ${"word ".repeat(120)}END` });
    setTasks([t]);
    renderDetail(t.id);
    const text = screen.getByText(/END/).closest("[id^='task-body-']") as HTMLElement;
    expect(text.className).toContain("sb-body-text--clamped");
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(text.className).not.toContain("sb-body-text--clamped");
    await user.click(screen.getByRole("button", { name: "Show less" }));
    expect(text.className).toContain("sb-body-text--clamped");
  });

  it("says a done task's merge failed instead of 'nothing left to do'", () => {
    const t = task({ status: "done", prNumber: 5, mergeError: "required check failing on main" });
    setTasks([t]);
    renderDetail(t.id);
    expect(
      screen.getByText(/Approved, but the merge failed: required check failing on main/),
    ).toBeTruthy();
    expect(screen.queryByText(/Nothing left to do/)).toBeNull();
  });

  it("hides the step tracker for a failed task and shows why it failed", () => {
    const t = task({ status: "failed", failureReason: "budget exceeded" });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.queryByRole("list", { name: "Progress" })).toBeNull();
    expect(screen.getAllByText("budget exceeded").length).toBeGreaterThan(0);
  });

  it("marks the current step", () => {
    const t = task({ status: "in_progress", sessionId: 3 });
    setTasks([t]);
    renderDetail(t.id);
    const steps = screen.getByRole("list", { name: "Progress" });
    expect(within(steps).getAllByRole("listitem")).toHaveLength(5);
    expect(within(steps).getByText("In progress").closest("li")?.getAttribute("aria-current")).toBe(
      "step",
    );
    expect(screen.getByText("IN PROGRESS")).toBeTruthy();
  });
});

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

describe("TaskDetailView in the right sidebar from 700px (#3011)", () => {
  it("puts Approve behind a confirm step: the first press arms, the second approves", async () => {
    const user = userEvent.setup();
    const approveTask = vi.fn().mockResolvedValue({});
    const t = task({ status: "reviewing" });
    setTasks([t], { approveTask });
    render(<TaskDetailView taskId={t.id} onBack={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Approve task" }));
    expect(approveTask).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Confirm approve/ }));
    expect(approveTask).toHaveBeenCalledWith(t.id);
  });

  it("offers the docked-panel pop-out from 1100px only", () => {
    const t = task({ status: "ready" });
    setTasks([t]);
    const { unmount } = render(<TaskDetailView taskId={t.id} onBack={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Pop out to a docked panel" })).toBeInTheDocument();
    unmount();
    stubTablet();
    try {
      render(<TaskDetailView taskId={t.id} onBack={vi.fn()} />);
      expect(screen.queryByRole("button", { name: "Pop out to a docked panel" })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("TaskDetailView workflow-change approval", () => {
  const SHA = "f4f7354f4c66b4cd2da3a3bb02564f909f509da4"; // pragma: allowlist secret
  const held = JSON.stringify({ sha: SHA, files: [".github/workflows/ci-cd.yml"] });

  it("shows the held files and approves that exact sha", async () => {
    const user = userEvent.setup();
    const approveWorkflowChange = vi.fn().mockResolvedValue(undefined);
    const t = task({ status: "reviewing", workflowChange: held } as Partial<Task>);
    setTasks([t], { approveWorkflowChange });
    renderDetail(t.id);
    const group = screen.getByRole("group", { name: "Workflow change" });
    expect(within(group).getByText(".github/workflows/ci-cd.yml")).toBeTruthy();
    await user.click(within(group).getByRole("button", { name: "Approve workflow change" }));
    expect(approveWorkflowChange).toHaveBeenCalledWith(t.id, SHA);
  });

  it("renders nothing when no workflow change is held", () => {
    const t = task({ status: "reviewing", workflowChange: null } as Partial<Task>);
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.queryByRole("group", { name: "Workflow change" })).toBeNull();
  });
});

describe("TaskDetailView workflow-change inset", () => {
  it("insets the shared panel like the sibling blocks (it is edge-to-edge in the docked view)", () => {
    expect(kitCss).toMatch(
      /\.sb-detail \.task-detail-workflow-change\s*\{[^}]*margin:\s*0 var\(--sb-inset\)/,
    );
  });
});

describe("TaskDetailView archive action", () => {
  it("shows Archive beside Retry on a failed task and archives it", async () => {
    const user = userEvent.setup();
    const archiveTask = vi.fn().mockResolvedValue(undefined);
    const t = task({ status: "failed", archivedAt: null } as Partial<Task>);
    setTasks([t], { archiveTask });
    renderDetail(t.id);
    const view = screen.getByTestId("task-detail-view");
    expect(within(view).getByRole("button", { name: "Retry" })).toBeTruthy();
    await user.click(within(view).getByRole("button", { name: "Archive" }));
    expect(archiveTask).toHaveBeenCalledWith(t.id);
  });

  it("offers Unarchive for an archived task and hides Archive while it is still running", async () => {
    const user = userEvent.setup();
    const unarchiveTask = vi.fn().mockResolvedValue(undefined);
    const done = task({
      status: "failed",
      archivedAt: "2026-11-16T10:00:00.000Z",
    } as Partial<Task>);
    setTasks([done], { unarchiveTask });
    const first = renderDetail(done.id);
    await user.click(screen.getByRole("button", { name: "Unarchive" }));
    expect(unarchiveTask).toHaveBeenCalledWith(done.id);
    first.unmount();

    const running = task({ status: "reviewing", archivedAt: null } as Partial<Task>);
    setTasks([running]);
    renderDetail(running.id);
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
  });
});

describe("TaskDetailView delete / abandon", () => {
  const local = (o: Partial<Task> = {}) =>
    task({ issueNumber: null, htmlUrl: null, status: "backlog", ...o });

  it("offers Delete task for a local backlog task and closes the detail once deleted", async () => {
    const t = local();
    const deleteTask = vi.fn().mockResolvedValue(undefined);
    setTasks([t], { deleteTask });
    const onBack = vi.fn();
    renderDetail(t.id, onBack);
    await userEvent.click(screen.getByRole("button", { name: "Delete task" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    expect(deleteTask).toHaveBeenCalledWith(t.id);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it.each([null, 42])(
    "explains origin branch cleanup for a done task with issue %s",
    async (issueNumber) => {
      const t = task({ status: "done", issueNumber, branchName: "mullion/task-x" });
      setTasks([t]);
      renderDetail(t.id);
      await userEvent.click(screen.getByRole("button", { name: "Delete task" }));
      expect(screen.getByText(/delete the branch on origin if it has no open PR/)).toBeTruthy();
    },
  );

  it("omits the origin cleanup hint for a done task on a non-task branch", async () => {
    const t = task({ status: "done", branchName: "feat/x" });
    setTasks([t]);
    renderDetail(t.id);
    await userEvent.click(screen.getByRole("button", { name: "Delete task" }));
    expect(screen.getByRole("button", { name: "Confirm delete" })).toBeVisible();
    expect(screen.queryByText(/delete the branch on origin/)).toBeNull();
  });

  it("re-prompts with Abandon on a 409 and force-deletes", async () => {
    const { ApiError } = await import("../api/index.js");
    const t = local({ status: "failed", branchName: "mullion/task-x" });
    const deleteTask = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("nope", 409))
      .mockResolvedValueOnce(undefined);
    setTasks([t], { deleteTask });
    const onBack = vi.fn();
    renderDetail(t.id, onBack);
    await userEvent.click(screen.getByRole("button", { name: "Delete task" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    expect(onBack).not.toHaveBeenCalled();
    expect(screen.getByText(/local branch \(mullion\/task-x\)/)).toBeTruthy();
    expect(screen.getByText(/delete the branch on origin if it has no open PR/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Abandon task" }));
    expect(deleteTask).toHaveBeenLastCalledWith(t.id, { force: true });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("does not offer delete for a GitHub-linked ready task or an in-progress one", () => {
    const linked = task({ status: "ready" });
    setTasks([linked]);
    const { unmount } = renderDetail(linked.id);
    expect(screen.queryByRole("button", { name: "Delete task" })).toBeNull();
    unmount();
    const running = local({ status: "in_progress" });
    setTasks([running]);
    renderDetail(running.id);
    expect(screen.queryByRole("button", { name: "Delete task" })).toBeNull();
  });
});

// Issue #3229 — the branch a "Start fresh" abandoned stays on its host, with
// the worker's commits: the sidebar has to name it, or the operator cannot
// find the work they just abandoned.
describe("TaskDetailView's abandoned branch (#3229)", () => {
  it("names the branch and the host it was left on", () => {
    const t = task({
      status: "ready",
      abandonedBranches: JSON.stringify([
        { hostId: "macbook", branch: "mullion/task-1-start-fresh" },
      ]),
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByText("mullion/task-1-start-fresh on macbook")).toBeInTheDocument();
  });

  it("says nothing about an abandoned branch when there is none", () => {
    const t = task({ status: "ready" });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.queryByText(/Abandoned branch/)).toBeNull();
  });
});

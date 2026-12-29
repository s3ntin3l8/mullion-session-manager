// @vitest-environment jsdom
// #4623 — starting, following and answering a feature build.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, api } from "./api/index.js";
import type { Task } from "./api/index.js";
import { featureProgress, featureWaitingText, type FeaturePart } from "./featureBuild.js";
import { taskNeedsYou } from "./github/taskMasterSummary.js";
import { FeatureParts, FeatureStopReply } from "./right-sidebar/FeatureBuildSections.js";
import { useDashboardStore } from "./store/index.js";
import { canClaim, canDoNext, canRetry } from "./taskActionRules.js";
import { canStartNow } from "./tasksBoard.js";
import { taskNextStep } from "./taskStatusModel.js";
import { makeSession, makeTask } from "./test/fixtures.js";
import { EpicDoNext } from "./unified-board/EpicDoNext.js";
import { FeatureBuildCardLines } from "./unified-board/FeatureBuildCardLines.js";

const start = vi.spyOn(api, "startFeatureBuild");
const stop = vi.spyOn(api, "stopFeatureBuild");
const reply = vi.spyOn(api, "replyToFeatureStop");
const refreshTasks = vi.fn(async () => {});

const issue = (n: number) => `https://github.com/o/r/issues/${n}`;
const child = (id: number, over: Partial<Task> = {}) =>
  makeTask({
    id,
    issueNumber: id,
    htmlUrl: issue(id),
    parentIssueNumber: 7,
    parentIssueRepo: "o/r",
    parentSubIssueTotal: 3,
    parentSubIssueCompleted: 1,
    ...over,
  });
const part = (key: string, state: FeaturePart["state"], over: Partial<FeaturePart> = {}) => ({
  key,
  title: `Part ${key}`,
  state,
  issueNumber: null,
  sessionId: null,
  prNumber: null,
  prUrl: null,
  ...over,
});
const build = (over: Partial<Task> = {}) =>
  makeTask({
    id: 70,
    issueNumber: 7,
    htmlUrl: issue(7),
    status: "in_progress",
    featureMode: true,
    featureParts: [part("a", "merged"), part("b", "working"), part("c", "dropped")],
    ...over,
  });

function seed(tasks: Task[]) {
  useDashboardStore.setState({ tasks, taskMasterEnabled: true, refreshTasks, sessions: [] });
}

beforeEach(() => {
  start.mockReset().mockResolvedValue({ taskId: 70 });
  stop.mockReset().mockResolvedValue({ taskId: 70 });
  reply.mockReset().mockResolvedValue({ ok: true });
  refreshTasks.mockClear();
});

describe("Build as one feature", () => {
  it("confirms with the number of sub-issues before it starts", async () => {
    seed([child(8)]);
    render(<EpicDoNext repo="o/r" number={7} />);
    await userEvent.click(screen.getByRole("button", { name: "Build as one feature" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("2 open sub-issues are included.");
    expect(dialog.textContent).toContain("no longer claimed one by one");
    expect(dialog.textContent).toContain("before you approve the whole feature");
    expect(start).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Build as one feature" }));
    expect(start).toHaveBeenCalledWith("o/r", 7);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(refreshTasks).toHaveBeenCalled();
  });

  it("shows why the server refused, and Cancel closes", async () => {
    seed([child(8)]);
    start.mockRejectedValue(new ApiError("#7 is closed", 409));
    render(<EpicDoNext repo="o/r" number={7} />);
    await userEvent.click(screen.getByRole("button", { name: "Build as one feature" }));
    const dialog = screen.getByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Build as one feature" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("#7 is closed");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("is offered on an issue with open sub-issues that have no task", () => {
    seed([]);
    render(<EpicDoNext repo="o/r" number={7} openSubIssues={4} />);
    expect(screen.getByRole("button", { name: "Build as one feature" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Do next" })).toBeNull();
  });

  it("gives way to Stop while the build does not run, and offers no Do next", async () => {
    seed([build({ status: "failed" }), child(8, { featureBuildOf: 7, status: "backlog" })]);
    render(<EpicDoNext repo="o/r" number={7} />);
    expect(screen.queryByRole("button", { name: "Do next" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Build as one feature" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Stop feature build" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("claimed one by one again");
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop feature build" }));
    expect(stop).toHaveBeenCalledWith("o/r", 7);
  });

  it("keeps Do next once a finished build has released its sub-issues", () => {
    seed([build({ status: "cancelled" }), child(8, { status: "backlog" })]);
    render(<EpicDoNext repo="o/r" number={7} />);
    expect(screen.getByRole("button", { name: "Do next" })).toBeTruthy();
  });

  it("is not offered while a sub-issue is being worked on", () => {
    seed([child(8, { status: "in_progress" })]);
    render(<EpicDoNext repo="o/r" number={7} />);
    expect(screen.queryByRole("button", { name: "Build as one feature" })).toBeNull();
  });

  it("offers neither while the build runs", () => {
    seed([build(), child(8, { featureBuildOf: 7 })]);
    const { container } = render(<EpicDoNext repo="o/r" number={7} />);
    expect(container.textContent).toBe("");
  });
});

describe("a feature build's card", () => {
  it.each([
    [{ featureStopKind: "plan" as const }, "Plan ready"],
    [{ featureStopKind: "preview" as const }, "Preview ready"],
    [{ featureStopKind: "question" as const }, "Question for you"],
    [{ featureWorkerIdle: true }, "Waiting for parts"],
  ])("says what it waits for: %o", (over, text) => {
    render(<FeatureBuildCardLines task={build(over)} onOpenEpic={() => {}} />);
    expect(screen.getByTestId("feature-waiting").textContent).toBe(text);
    expect(screen.getByText("Feature build")).toBeTruthy();
    expect(screen.getByText("1 of 2 parts")).toBeTruthy();
  });

  it("says nothing while the orchestrator works, or with nothing to wait for", () => {
    expect(featureWaitingText(build())).toBeNull();
    expect(featureWaitingText(build({ featureWorkerIdle: true, featureParts: [] }))).toBeNull();
    expect(featureProgress([])).toBeNull();
    expect(featureProgress([part("a", "merged")])).toBe("1 of 1 part");
  });

  it("counts a stop as needing a person, but not waiting for parts", () => {
    expect(taskNeedsYou(build({ featureStopKind: "preview" }))).toEqual({
      reason: "Preview ready",
      kind: "stopped",
    });
    expect(taskNeedsYou(build({ featureWorkerIdle: true }))).toBeNull();
  });

  it("links a held sub-issue to the build, and offers no claim", () => {
    const held = child(8, { featureBuildOf: 7, blockedState: "clear" });
    render(<FeatureBuildCardLines task={held} onOpenEpic={() => {}} />);
    const link = screen.getByRole("link", { name: "Part of the feature build of #7" });
    expect(link.getAttribute("href")).toBe(issue(7));
    expect(canClaim(held, true)).toBe(false);
    expect(canDoNext(held)).toBe(false);
    expect(canStartNow(held)).toBe(false);
    expect(canRetry({ ...held, status: "failed" }, true)).toBe(false);
    expect(taskNextStep(held).lead).toContain("Part of the feature build of #7");
  });
});

describe("a stop in the task detail", () => {
  const stopped = build({ featureStopKind: "plan", featureStopNote: "Two parts, API first." });

  it("shows the note and continues without text", async () => {
    seed([stopped]);
    render(<FeatureStopReply task={stopped} />);
    expect(screen.getByText("Two parts, API first.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(reply).toHaveBeenCalledWith(70, "");
    expect(refreshTasks).toHaveBeenCalled();
  });

  it("sends the feedback, from the keyboard", async () => {
    seed([stopped]);
    render(<FeatureStopReply task={stopped} />);
    await userEvent.type(screen.getByLabelText("Feedback (optional)"), "Do the UI first");
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    expect(reply).toHaveBeenCalledWith(70, "Do the UI first");
  });

  it("keeps the text and says why when it could not be sent", async () => {
    seed([stopped]);
    reply.mockRejectedValue(new ApiError("The orchestrator's host does not answer.", 409));
    render(<FeatureStopReply task={stopped} />);
    const field = screen.getByLabelText<HTMLTextAreaElement>("Feedback (optional)");
    await userEvent.type(field, "again");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect((await screen.findByRole("alert")).textContent).toContain("does not answer");
    expect(field.value).toBe("again");
  });
});

describe("a preview stop", () => {
  const atPreview = (over: Partial<Task> = {}) =>
    build({
      featureStopKind: "preview",
      projectId: 3,
      branchName: "mullion/task-70",
      prNumber: 12,
      ...over,
    });
  const preview = { slug: "s" } as Awaited<ReturnType<typeof api.createPrPreview>>;
  const prPreview = vi.spyOn(api, "createPrPreview");
  const branchPreview = vi.spyOn(api, "createBranchPreview");
  const openPreview = vi.fn();
  const openSettings = vi.fn();

  beforeEach(() => {
    prPreview.mockReset().mockResolvedValue(preview);
    branchPreview.mockReset().mockResolvedValue(preview);
    openPreview.mockClear();
    seed([]);
    useDashboardStore.setState({
      requestOpenPreview: openPreview,
      openProjectSettings: openSettings,
      refreshPreviews: vi.fn(async () => {}),
      reportError: vi.fn(),
    });
  });

  const click = () => userEvent.click(screen.getByRole("button", { name: "Open preview" }));

  it("opens the preview of the feature pull request", async () => {
    render(<FeatureStopReply task={atPreview()} />);
    await click();
    expect(prPreview).toHaveBeenCalledWith(3, 12);
    expect(openPreview).toHaveBeenCalledWith({
      projectId: 3,
      slug: "s",
      branch: "mullion/task-70",
    });
  });

  it("uses the task's branch while there is no pull request", async () => {
    render(<FeatureStopReply task={atPreview({ prNumber: null })} />);
    await click();
    expect(branchPreview).toHaveBeenCalledWith(3, "mullion/task-70");
    expect(prPreview).not.toHaveBeenCalled();
  });

  it.each(["plan", "question"] as const)("has no button at a %s stop", (featureStopKind) => {
    render(<FeatureStopReply task={atPreview({ featureStopKind })} />);
    expect(screen.queryByRole("button", { name: "Open preview" })).toBeNull();
  });

  it("links to the Dock settings without a preview control", async () => {
    prPreview.mockRejectedValue(new ApiError("none", 409, "no_preview_control"));
    render(<FeatureStopReply task={atPreview()} />);
    await click();
    expect((await screen.findByRole("alert")).textContent).toContain("no dock control");
    await userEvent.click(screen.getByRole("button", { name: "Dock settings" }));
    expect(openSettings).toHaveBeenCalledWith(3, "dock");
  });

  it("renders the note as markdown, with HTML as text", () => {
    const note = "**New**\n\n- one <img src=x>";
    const { container } = render(<FeatureStopReply task={atPreview({ featureStopNote: note })} />);
    expect(container.querySelector(".feature-stop-note strong")?.textContent).toBe("New");
    expect(screen.getByRole("listitem").textContent).toBe("one <img src=x>");
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("the parts in the task detail", () => {
  it("lists title, state, sub-issue, pull request and child session", async () => {
    const open = vi.fn();
    const task = build({
      featureParts: [
        part("a", "review", {
          issueNumber: 8,
          sessionId: 5,
          prNumber: 12,
          prUrl: "https://github.com/o/r/pull/12",
        }),
        part("b", "working", { sessionId: 6 }),
      ],
    });
    seed([task]);
    useDashboardStore.setState({
      sessions: [makeSession({ id: 5 })],
      openSessionInWorkspace: open,
    });
    render(<FeatureParts task={task} />);
    expect(screen.getByText("Part a")).toBeTruthy();
    expect(screen.getByText("in review")).toBeTruthy();
    expect(screen.getByRole("link", { name: "#8" }).getAttribute("href")).toBe(issue(8));
    expect(screen.getByRole("link", { name: "PR #12" })).toBeTruthy();
    expect(screen.getByText("session ended")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "child session" }));
    expect(open).toHaveBeenCalledWith(5);
  });
});

// @vitest-environment jsdom
// #4623 — starting, following and answering a feature build.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError, api } from "./api/index.js";
import type { GitHubIssueDetail, Task } from "./api/index.js";
import {
  featureRunningText,
  featureProgress,
  featureWaitingText,
  type FeaturePart,
  featureControlState,
} from "./featureBuild.js";
import { taskNeedsYou } from "./github/taskMasterSummary.js";
import { FeatureParts, FeatureStopReply } from "./right-sidebar/FeatureBuildSections.js";
import { TaskDetailView } from "./right-sidebar/TaskDetailView.js";
import { useDashboardStore } from "./store/index.js";
import { canClaim, canDoNext, canRetry } from "./taskActionRules.js";
import { canStartNow } from "./tasksBoard.js";
import { taskNextStep } from "./taskStatusModel.js";
import { makeSession, makeTask } from "./test/fixtures.js";
import { EpicDoNext } from "./unified-board/EpicDoNext.js";
import { TaskActions } from "./TaskActions.js";
import { FeatureBuildCardLines } from "./unified-board/FeatureBuildCardLines.js";
import { TaskCard } from "./unified-board/TaskCard.js";

const start = vi.spyOn(api, "startFeatureBuild");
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
  model: null,
  sessionId: null,
  prNumber: null,
  prUrl: null,
  ...over,
});
const running = (key: string) => ({
  sessionId: key.charCodeAt(0),
  key,
  title: `Part ${key}`,
  hostId: "local",
});
const build = (over: Partial<Task> = {}) =>
  makeTask({
    id: 70,
    issueNumber: 7,
    htmlUrl: issue(7),
    status: "in_progress",
    featureMode: true,
    featureParts: [
      part("a", "merged"),
      part("b", "working", { model: "high" }),
      part("c", "dropped"),
    ],
    ...over,
  });

function seed(tasks: Task[]) {
  useDashboardStore.setState({
    tasks,
    taskMasterEnabled: true,
    refreshTasks,
    sessions: [],
    githubCache: {},
  });
}

beforeEach(() => {
  start.mockReset().mockResolvedValue({ taskId: 70 });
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

  it("offers nothing on a failed build but no Do next either", () => {
    seed([build({ status: "failed" }), child(8, { featureBuildOf: 7, status: "backlog" })]);
    const { container } = render(<EpicDoNext repo="o/r" number={7} />);
    expect(container.textContent).toBe("");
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
  it("says nothing while the orchestrator works, or with nothing to wait for", () => {
    expect(featureWaitingText(build())).toBeNull();
    expect(featureWaitingText(build({ featureWorkerIdle: true, featureParts: [] }))).toBeNull();
    expect(featureProgress([])).toBeNull();
    expect(featureProgress([part("a", "merged")])).toBe("1 of 1 part");
  });

  it.each<[string, Partial<Task>, string, boolean]>([
    ["works", {}, "Working", false],
    ["waits for parts", { featureWorkerIdle: true }, "Waiting for parts", false],
    ["stops for a preview", { featureStopKind: "preview" }, "Waiting for you", true],
    [
      "is in its final review",
      { status: "reviewing", prNumber: 12, parentIssueNumber: 3, parentIssueRepo: "o/r" },
      "",
      false,
    ],
  ])("has one count and one orchestrator line while it %s", (_, over, line, warn) => {
    const task = build({
      sessionId: 5,
      subIssueTotal: 9,
      subIssueCompleted: 0,
      workingParts: [running("b")],
      ...over,
    });
    seed([task]);
    const session = makeSession({ id: 5, sessionStatus: "finished" });
    useDashboardStore.setState({ sessions: [session] });
    const card = render(
      <TaskCard
        task={task}
        project={undefined}
        workerSession={session}
        reviewSession={null}
        theme="dark"
        taskMasterEnabled
        onOpen={() => {}}
        onOpenSession={() => {}}
        onDragBegin={() => {}}
        onDragFinish={() => {}}
      />,
    ).container;
    const strip = screen.getByTestId("feature-strip");
    expect(strip.textContent).toBe("Feature build1 of 2 parts");
    expect(strip.classList.contains("is-waiting")).toBe(warn);
    expect(card.querySelector(".task-card-session-strip-label")?.textContent).toBe(
      line ? `Orchestrator · ${line}` : "Orchestrator",
    );
    expect(card.querySelector(".task-card-feature-running")?.textContent).toBe("Part b · High");
    expect(screen.queryByTestId("feature-waiting")?.textContent).toBe(
      over.featureStopKind ? "Preview ready" : undefined,
    );
    expect(card.textContent).not.toMatch(/Finished|0\/9/);

    const detail = render(<TaskDetailView taskId={70} onBack={() => {}} />).container;
    expect(detail.textContent).not.toMatch(/Finished|0 of 9/);
    const chips = [...detail.querySelectorAll(".sb-chip--info")].map((c) => c.textContent);
    expect(chips).toContain("High");
    const titles = [...detail.querySelectorAll(".sb-sec-name")].map((s) => s.textContent);
    expect(titles).toEqual(
      over.status
        ? ["Parts", "Pull request", "Review", "Rounds", "Details", "Hierarchy", "Timeline"]
        : ["Parts", "Rounds", "Details", "Timeline"],
    );
  });

  it("names the running part, or counts several", () => {
    const text = (workingParts: Task["workingParts"], featureParts?: Task["featureParts"]) =>
      featureRunningText({ workingParts, featureParts }, "medium");
    expect(text([running("a"), running("b")])).toBe("2 parts running");
    expect(text([])).toBeNull();
    expect(text(undefined)).toBeNull();
    // A part's tier or model shows only when it differs from the Tasks step.
    const planned = (model: string | null) => [{ key: "a", model }] as Task["featureParts"];
    const tiers = [null, "medium", "high", "gpt-5"];
    const shown = tiers.map((model) => text([running("a")], planned(model)));
    const title = running("a").title;
    expect(shown).toEqual([title, title, `${title} · High`, `${title} · gpt-5`]);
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
    const link = screen.getByRole("link", { name: "Waits for the feature build of #7" });
    expect(link.getAttribute("href")).toBe(issue(7));
    expect(canClaim(held, true)).toBe(false);
    expect(canDoNext(held)).toBe(false);
    expect(canStartNow(held)).toBe(false);
    expect(canRetry({ ...held, status: "failed" }, true)).toBe(false);
    expect(taskNextStep(held).lead).toContain("Waits for the feature build of #7");
  });
});

describe("a planned feature build", () => {
  const planned = build({
    status: "backlog",
    featureMode: false,
    featureParts: [],
    subIssueTotal: 3,
    subIssueCompleted: 1,
  });

  it("offers the build on its card, without opening the card", async () => {
    seed([planned]);
    const open = vi.fn();
    render(
      <div onClick={open}>
        <FeatureBuildCardLines task={planned} onOpenEpic={() => {}} />
      </div>,
    );
    expect(screen.getByText("Planned feature build · 2 open sub-issues")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Build as one feature" }));
    await userEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Build as one feature" }),
    );
    expect(start).toHaveBeenCalledWith("o/r", 7);
    expect(open).not.toHaveBeenCalled();
  });

  it("is never claimed or retried as one task", () => {
    const ready = { ...planned, status: "ready" as const };
    expect(canClaim(ready, true)).toBe(false);
    expect(canDoNext(ready)).toBe(false);
    expect(canRetry({ ...planned, status: "failed" }, true)).toBe(false);
    expect(taskNextStep(ready).lead).toContain("Build as one feature");
  });

  it.each(["cancelled", "failed"] as const)("offers a %s build again on its card", (status) => {
    const task = { ...planned, status, branchName: null };
    seed([task]);
    render(<FeatureBuildCardLines task={task} onOpenEpic={() => {}} />);
    expect(screen.getByRole("button", { name: "Build as one feature" })).toBeTruthy();
    expect(screen.queryByText(/Planned feature build/)).toBeNull();
  });

  it("leaves a queued resume to the queue", () => {
    const task = { ...planned, status: "ready" as const, branchName: "b", resumeQueued: true };
    seed([task]);
    const { container } = render(<FeatureParts task={task} />);
    expect(container.innerHTML).toBe("");
    expect(canClaim(task, true)).toBe(false);
    expect(featureControlState([task], "o/r", 7).canStart).toBe(false);
  });

  it("lists the epic's sub-issues in the detail's Parts card", async () => {
    vi.spyOn(api, "getProjectIssue").mockResolvedValue({
      subIssues: [
        { number: 8, title: "First", state: "open" },
        { number: 9, title: "Second", state: "closed" },
        { number: 3, title: "Elsewhere", state: "open", repo: "o/other" },
      ],
    } as GitHubIssueDetail);
    seed([planned]);
    render(<FeatureParts task={planned} />);
    expect(screen.getByText("Planned feature build · 2 open sub-issues")).toBeTruthy();
    const rows = await screen.findAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      "Firstnot started#8",
      "Seconddone#9",
      "Elsewherenot startedo/other#3",
    ]);
    expect(screen.getByRole("link", { name: "#8" }).getAttribute("href")).toBe(issue(8));
    expect(screen.getByRole("link", { name: "o/other#3" }).getAttribute("href")).toBe(
      "https://github.com/o/other/issues/3",
    );
  });

  it("shows the heading alone when the sub-issues cannot be loaded", async () => {
    const get = vi.spyOn(api, "getProjectIssue").mockRejectedValue(new Error("offline"));
    seed([planned]);
    render(<FeatureParts task={planned} />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.getByText("Planned feature build · 2 open sub-issues")).toBeTruthy();
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it.each<[string, Partial<Task>, boolean]>([
    ["in Backlog", {}, true],
    ["in Ready", { status: "ready" }, true],
    ["queued without a session", { status: "ready", queuedAt: "2026-01-01T00:00:00.000Z" }, true],
    ["queued and waiting for a host", { status: "ready", retryHostId: "h" }, true],
    ["cancelled without a branch", { status: "cancelled", branchName: null }, true],
    ["cancelled with a branch", { status: "cancelled", branchName: "b" }, false],
    ["failed without a branch", { status: "failed", branchName: null }, true],
    ["failed with a branch", { status: "failed", branchName: "b" }, false],
  ])("starts from the task's actions, %s", (_, over, button) => {
    const task = { ...planned, ...over };
    seed([task]);
    render(<TaskActions task={task} />);
    const first = screen.queryAllByRole("button")[0];
    expect(first?.textContent === "Build as one feature").toBe(button);
    if (button) expect(first!.className).toBe("notif-gate-btn notif-gate-approve");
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

  it("says the preview is installing its dependencies", async () => {
    let finish!: (p: typeof preview) => void;
    prPreview.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const setups = vi.spyOn(api, "listDockSetups").mockResolvedValue([
      {
        projectId: 3,
        hostId: "local",
        dockControlId: null,
        branch: "mullion/task-70",
        startedAt: 1,
      },
    ]);
    render(<FeatureStopReply task={atPreview()} />);
    await click();
    await screen.findByRole("button", { name: "Installing dependencies…" }, { timeout: 4000 });
    finish(preview);
    await screen.findByRole("button", { name: "Open preview" });
    expect(openPreview).toHaveBeenCalled();
    setups.mockRestore();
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
  it("groups them, with the merged ones collapsed under their count", () => {
    seed([]);
    const { container } = render(
      <FeatureParts
        task={build({
          featureParts: [part("a", "merged"), part("b", "planned"), part("c", "working")],
        })}
      />,
    );
    const groups = [...container.querySelectorAll(".feature-part-group")];
    expect(groups.map((g) => g.firstChild?.textContent)).toEqual([
      "Being built",
      "Planned",
      "Merged (1)",
    ]);
    expect((groups[2] as HTMLDetailsElement).open).toBe(false);
    expect(screen.getByTitle("Part c").textContent).toBe("Part c");
  });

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
        part("c", "working"),
      ],
      workingParts: [running("a"), running("b")],
    });
    seed([task]);
    useDashboardStore.setState({
      sessions: [makeSession({ id: 5, sessionStatus: "idle" })],
      openSessionInWorkspace: open,
    });
    const { container } = render(<FeatureParts task={task} />);
    const dotted = [...container.querySelectorAll(".feature-part")]
      .filter((li) => li.querySelector(".session-dot-wrap")?.textContent === "running")
      .map((li) => li.querySelector(".feature-part-title")?.textContent);
    expect(dotted).toEqual(["Part b", "Part a"]);
    // The tone is the part's own session's; working when it has none.
    const painted = [...container.querySelectorAll('.feature-part [class^="session-dot-"]')]
      .filter((el) => el.className !== "session-dot-wrap")
      .map((el) => el.className);
    expect(painted).toEqual(["session-dot-working", "session-dot-idle"]);
    expect(screen.getByText("Part a")).toBeTruthy();
    expect(screen.getByText("in review")).toBeTruthy();
    expect(screen.getByRole("link", { name: "#8" }).getAttribute("href")).toBe(issue(8));
    expect(screen.getByRole("link", { name: "PR #12" })).toBeTruthy();
    expect(screen.getByText("session ended")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "child session" }));
    expect(open).toHaveBeenCalledWith(5);
  });
});

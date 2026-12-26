// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Task } from "../api/types.js";
import { useDashboardStore } from "../store/index.js";
import { TaskDetailView } from "./TaskDetailView.js";

vi.mock("../SessionTimeline.js", () => ({
  SessionTimeline: ({ params }: { params: { sessionIds: number[] } }) => (
    <div data-testid="timeline">{params.sessionIds.join(",")}</div>
  ),
}));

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

const renderDetail = (id: number, props: { docked?: boolean; onBack?: () => void } = {}) =>
  render(<TaskDetailView taskId={id} onBack={props.onBack ?? vi.fn()} docked={props.docked} />);

beforeEach(() => vi.restoreAllMocks());

const parked = {
  status: "reviewing" as const,
  autoReturnCapAnnouncedAt: "2026-01-01T00:00:00.000Z",
  approvalState: "awaiting-human" as const,
  reviewSessionId: 9,
};

describe("TaskDetailView needs a human", () => {
  it("names a parked CI check and what a human can do, even while the task is approved", () => {
    const t = task({
      ...parked,
      needsHumanReason: "ci-unfixable",
      ciHoldNote: "dependency-audit — upstream advisory, no patched release",
    });
    setTasks([t]);
    renderDetail(t.id);
    const line = screen.getByTestId("ci-hold-needs-human");
    expect(line).toHaveTextContent(
      "Needs a human: a CI check can't be fixed from this PR: dependency-audit — upstream advisory, no patched release",
    );
    expect(line).toHaveTextContent('use "Merge anyway"');
  });

  it("shows the log's cause and a Re-run failed jobs button for a timed-out check", async () => {
    const rerun = vi.fn().mockResolvedValue(undefined);
    const t = task({
      ...parked,
      needsHumanReason: "ci-still-red",
      ciHoldNote: "test-backend",
      ciFailureKind: "timeout",
      ciFailureCause: "CI timed out in internal/httpapi, likely a flake",
      ciRerun: "offered",
    });
    setTasks([t], { rerunFailedJobsTask: rerun });
    renderDetail(t.id);
    expect(screen.getByTestId("ci-hold-needs-human")).toHaveTextContent(
      "Needs a human: CI timed out in internal/httpapi, likely a flake",
    );
    await userEvent.click(screen.getByRole("button", { name: "Re-run failed jobs" }));
    expect(rerun).toHaveBeenCalledWith(t.id);
  });

  it("disables the button once the re-run was requested, and offers none for a real failure", () => {
    const requested = task({
      ...parked,
      needsHumanReason: "ci-still-red",
      ciFailureKind: "timeout",
      ciFailureCause: "CI timed out, likely a flake",
      ciRerun: "requested",
    });
    setTasks([requested]);
    const { unmount } = renderDetail(requested.id);
    expect(screen.getByRole("button", { name: "Re-run requested" })).toBeDisabled();
    unmount();

    const real = task({ ...parked, needsHumanReason: "ci-still-red", ciHoldNote: "lint" });
    setTasks([real]);
    renderDetail(real.id);
    expect(screen.queryByTestId("rerun-failed-jobs")).toBeNull();
  });

  it("shows a refused re-run's message", async () => {
    const { ApiError } = await import("../api/index.js");
    const rerun = vi.fn().mockRejectedValue(new ApiError("already re-run for this commit", 409));
    const t = task({
      ...parked,
      needsHumanReason: "ci-still-red",
      ciFailureKind: "infrastructure",
      ciFailureCause: "CI hit an infrastructure problem, likely a flake",
      ciRerun: "offered",
    });
    setTasks([t], { rerunFailedJobsTask: rerun });
    renderDetail(t.id);
    await userEvent.click(screen.getByRole("button", { name: "Re-run failed jobs" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("already re-run for this commit");
  });

  it("names a cancelled check holding an approved task's merge and offers the re-run", async () => {
    const rerun = vi.fn().mockResolvedValue(undefined);
    const mergeError = "Mobile CI was cancelled on GitHub and GitHub refused to re-run it";
    const t = task({
      status: "done",
      prNumber: 7,
      needsHumanReason: "merge-check-cancelled",
      mergeError,
      ciRerun: "offered",
    });
    setTasks([t], { rerunFailedJobsTask: rerun });
    renderDetail(t.id);
    expect(screen.getByTestId("task-detail-view")).toHaveTextContent(`Approved. ${mergeError}.`);
    expect(screen.getByTestId("merge-needs-human")).toHaveTextContent("cancelled on GitHub");
    await userEvent.click(screen.getByRole("button", { name: "Re-run failed jobs" }));
    expect(rerun).toHaveBeenCalledWith(t.id);
  });

  it("uses the cancelled-check hint for ci-cancelled", () => {
    const t = task({
      ...parked,
      needsHumanReason: "ci-cancelled",
      ciHoldNote: "lint",
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByTestId("ci-hold-needs-human")).toHaveTextContent(
      "Re-run the cancelled check on GitHub",
    );
  });

  it("hides the CI hold once the stop stamp is gone", () => {
    const t = task({
      ...parked,
      autoReturnCapAnnouncedAt: null,
      needsHumanReason: "ci-still-red",
      ciHoldNote: "codecov/patch",
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.queryByTestId("ci-hold-needs-human")).toBeNull();
  });

  it("links a code-scanning park to the PR's open alerts", () => {
    const t = task({
      ...parked,
      needsHumanReason: "code-scanning-alerts",
      prUrl: "https://github.com/o/r/pull/7",
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByRole("link", { name: "Open this PR's alerts" })).toHaveAttribute(
      "href",
      "https://github.com/o/r/security/code-scanning?query=pr%3A7+is%3Aopen",
    );
  });

  it.each([
    ["rebase-exhausted", /Needs a human: auto-rebase gave up, the PR still conflicts with main/],
    ["blocked-threads", /Needs a human: merge blocked on unresolved review conversations/],
    ["pr-closed", /Needs a human: the PR was closed without merging/],
    ["ci-status-stalled", /Needs a human: a CI status stayed pending after green CI/],
    ["review-comments-incomplete", /Needs a human: too many review comments/],
    ["workflow-merge", /Needs a human: .*merge it on GitHub/],
  ] as const)("labels a merge hold of %s", (reason, expected) => {
    const t = task({ status: "done", needsHumanReason: reason });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByTestId("merge-needs-human")).toHaveTextContent(expected);
  });

  it("lists the threads blocking a merge", () => {
    const t = task({
      status: "done",
      needsHumanReason: "blocked-threads",
      mergeBlockedThreads: JSON.stringify({
        total: 1,
        threads: [
          {
            author: "github-advanced-security",
            location: "src/x.ts:52",
            excerpt: "Path injection",
            url: "https://github.com/o/r/pull/1#discussion_r1",
            alert: null,
          },
        ],
      }),
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByTestId("merge-blocked-threads")).toHaveTextContent(
      "github-advanced-security at src/x.ts:52: Path injection",
    );
  });

  it("hides a merge hold once the task has merged", () => {
    const t = task({
      status: "done",
      needsHumanReason: "blocked-threads",
      mergedAt: "2026-09-04T09:34:44.000Z",
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.queryByTestId("merge-needs-human")).toBeNull();
  });

  it("shows a failed review post with the sync error, and not once the task is merged", () => {
    const open = task({
      status: "done",
      needsHumanReason: "review-post-failed",
      githubSyncError: "Not Found",
      reviewFindings: "## Round 1\n\nAll good.",
    });
    setTasks([open]);
    const first = renderDetail(open.id);
    expect(
      screen.getByText(/approving review could not be posted to GitHub, needs a human — Not Found/),
    ).toBeInTheDocument();
    first.unmount();

    const merged = task({
      status: "done",
      needsHumanReason: "review-post-failed",
      githubSyncError: "Not Found",
      reviewFindings: "## Round 1\n\nAll good.",
      mergedAt: "2026-09-04T09:34:44.000Z",
    });
    setTasks([merged]);
    renderDetail(merged.id);
    expect(screen.queryByText(/could not be posted to GitHub/)).toBeNull();
  });

  it("shows the review-post failure from the terminal marker alone", () => {
    const t = task({
      status: "reviewing",
      needsHumanReason: "cap",
      reviewPostFailed: true,
      githubSyncError: "Not Found",
      reviewSessionId: 3,
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(
      screen.getByText(/approving review could not be posted to GitHub, needs a human — Not Found/),
    ).toBeInTheDocument();
  });

  it("shows the review-inconclusive banner", () => {
    const t = task({
      status: "reviewing",
      needsHumanReason: "review-inconclusive",
      autoReturnRounds: 0,
      reviewSessionId: 7,
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByTestId("review-inconclusive-needs-human")).toHaveTextContent(
      /the review ended without a verdict twice/,
    );
  });

  it("shows the automatic retry notice with the Re-review hint", () => {
    const future = new Date(Date.now() + 30 * 60_000).toISOString();
    const t = task({
      status: "reviewing",
      lastReviewVerdict: "inconclusive",
      inconclusiveRetryAt: future,
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByTestId("inconclusive-retry-notice")).toHaveTextContent(
      /No verdict — retrying automatically at \d{2}:\d{2} or press Re-review to retry now/,
    );
  });
});

describe("TaskDetailView review findings", () => {
  it("shows the latest round and keeps earlier rounds behind a disclosure", () => {
    const t = task({
      status: "reviewing",
      reviewSessionId: 4,
      reviewFindings: [
        "## Round 1",
        "First pass found a leak.",
        "",
        "## Round 2",
        "**Verdict:** REQUEST_CHANGES",
        "",
        "Latest finding stays.",
      ].join("\n"),
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByText("Latest finding stays.")).toBeInTheDocument();
    expect(screen.getByText("Earlier rounds (1)")).toBeInTheDocument();
    expect(screen.getByText("First pass found a leak.")).toBeInTheDocument();
  });

  it("renders findings that have no round heading as one block", () => {
    const t = task({
      status: "done",
      reviewFindings: "plain note with no round heading",
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByText("plain note with no round heading")).toBeInTheDocument();
    expect(screen.queryByText(/Earlier rounds/)).toBeNull();
  });
});

describe("TaskDetailView failure and sync", () => {
  it("offers Retry on a failed task and Give up while it is reviewing", () => {
    const failed = task({ status: "failed", failureDiagnostics: "no commits on the branch" });
    setTasks([failed]);
    const first = renderDetail(failed.id);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByText("Failure diagnostics")).toBeInTheDocument();
    expect(screen.getByText("no commits on the branch")).toBeInTheDocument();
    first.unmount();

    const reviewing = task({ status: "reviewing", reviewSessionId: 2 });
    setTasks([reviewing]);
    renderDetail(reviewing.id);
    expect(screen.getByRole("button", { name: "Give up" })).toBeInTheDocument();
  });

  it("shows a GitHub sync error, unless a workflow hold already explains that rejection", () => {
    const broken = task({ status: "in_progress", githubSyncError: "token expired" });
    setTasks([broken]);
    const first = renderDetail(broken.id);
    expect(screen.getByText("GitHub sync: token expired")).toBeInTheDocument();
    first.unmount();

    const held = task({
      status: "in_progress",
      workflowChange: JSON.stringify({ sha: "abc", files: [".github/workflows/ci.yml"] }),
      githubSyncError:
        "refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission",
    });
    setTasks([held]);
    renderDetail(held.id);
    expect(screen.queryByText(/GitHub sync:/)).toBeNull();
  });
});

describe("TaskDetailView worker history", () => {
  it("keeps the parked worker sessions once the live session id is cleared", () => {
    const t = task({
      status: "in_progress",
      sessionId: null,
      workerSessionIds: [11, 12],
      needsHumanReason: "worker-not-started",
    });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByTestId("timeline")).toHaveTextContent("11,12");
  });

  it("shows the live session instead of the parked history", () => {
    const t = task({ sessionId: 4, workerSessionIds: [11, 12] });
    setTasks([t]);
    renderDetail(t.id);
    expect(screen.getByTestId("timeline")).toHaveTextContent("4");
  });
});

describe("TaskDetailView docked pop-out", () => {
  it("closes the panel on Back instead of walking sidebar history, and hides pop-out", async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    const openRightSidebarPr = vi.fn();
    const t = task({ title: "Docked" });
    setTasks([t], {
      openRightSidebarPr,
      selectedTaskId: t.id,
      sidebarHistory: [
        { to: { kind: "task", taskId: t.id }, back: { kind: "pr", projectId: 4, number: 9 } },
      ],
    });
    renderDetail(t.id, { docked: true, onBack });
    expect(screen.getByTestId("task-detail-view")).toHaveClass("task-popout-view");
    expect(screen.queryByRole("button", { name: "Pop out to a docked panel" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(openRightSidebarPr).not.toHaveBeenCalled();
    expect(useDashboardStore.getState().selectedTaskId).toBe(t.id);
  });
});

// #4523
describe("an off-branch worktree", () => {
  it("says where the worktree is and what to do", () => {
    const row = task({
      status: "reviewing",
      needsHumanReason: "off-branch",
      ciHoldNote: "The worktree is on a detached HEAD at abc1234. Then use Send back.",
    });
    setTasks([row]);
    renderDetail(row.id);
    expect(screen.getByTestId("off-branch-needs-human")).toHaveTextContent(
      "Needs a human: The worktree is on a detached HEAD at abc1234. Then use Send back.",
    );
  });
});

describe("TaskDetailView parked without a commit", () => {
  const unchanged = {
    status: "reviewing" as const,
    autoReturnCapAnnouncedAt: "2026-01-01T00:00:00.000Z",
    needsHumanReason: "no-progress" as const,
  };

  it("shows the worker's last message as text, markup included", () => {
    const t = task({ ...unchanged, workerLastMessage: "failed: <b>signing</b> **key**" });
    setTasks([t]);
    renderDetail(t.id);
    const callout = screen.getByTestId("unchanged-round-needs-human");
    expect(callout).toHaveTextContent("the worker came back without a commit");
    expect(callout).toHaveTextContent("The worker's last message");
    expect(screen.getByText("failed: <b>signing</b> **key**")).toBeInTheDocument();
    expect(callout.querySelector("b")).toBeNull();
  });

  it("shows no message heading when the CLI reported none", () => {
    const t = task({ ...unchanged, needsHumanReason: "dirty-worktree", workerLastMessage: null });
    setTasks([t]);
    renderDetail(t.id);
    const callout = screen.getByTestId("unchanged-round-needs-human");
    expect(callout).toHaveTextContent("changes are not committed");
    expect(callout).not.toHaveTextContent("last message");
  });
});

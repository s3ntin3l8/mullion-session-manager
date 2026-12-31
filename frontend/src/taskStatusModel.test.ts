import { describe, expect, it } from "vitest";
import { RATE_LIMIT_PARK_REASON } from "../../src/shared/constants.js";
import type { Task } from "./api/types.js";
import { describeEvent } from "./eventDescriptions.js";
import {
  TASK_STEPS,
  isQuotaExhausted,
  isRateLimitParked,
  providerChangeNote,
  quotaExhaustedText,
  rateLimitParkPhase,
  rateLimitParkStripText,
  rateLimitResumeText,
  reviewRunState,
  blockerIsTask,
  findTaskForIssue,
  statusSince,
  taskNextStep,
  taskRelations,
  taskRepoSlug,
  taskRowLabel,
  taskStatusBadge,
  taskStepIndex,
} from "./taskStatusModel.js";

let seq = 0;
function task(over: Partial<Task> = {}): Task {
  seq += 1;
  return {
    id: seq,
    projectId: 1,
    status: "ready",
    issueNumber: 100 + seq,
    htmlUrl: `https://github.com/o/r/issues/${100 + seq}`,
    title: `t${seq}`,
    blockedState: "clear",
    blockers: [],
    failureReason: null,
    mergeError: null,
    mergeWaiting: false,
    releaseError: null,
    sessionId: null,
    mergedAt: null,
    prNumber: null,
    parentIssueNumber: null,
    parentIssueRepo: null,
    reviewPhase: null,
    reReviewAt: null,
    reviewFindings: null,
    approvalState: null,
    autoReturnCapped: false,
    queuedAt: null,
    claimedAt: "c",
    startedAt: "s",
    reviewingAt: "r",
    completedAt: "d",
    ...over,
  } as unknown as Task;
}

describe("taskStepIndex", () => {
  it("maps each status to its step and hides the tracker for failed", () => {
    expect(TASK_STEPS).toEqual(["Backlog", "Ready", "In progress", "Reviewing", "Done"]);
    expect(taskStepIndex({ status: "backlog" })).toBe(0);
    expect(taskStepIndex({ status: "in_progress" })).toBe(2);
    expect(taskStepIndex({ status: "reviewing" })).toBe(3);
    expect(taskStepIndex({ status: "done" })).toBe(4);
    expect(taskStepIndex({ status: "failed" })).toBeNull();
  });
});

describe("taskStatusBadge", () => {
  it("labels a cancelled task Cancelled, not Failed", () => {
    expect(taskStatusBadge(task({ status: "cancelled" }))).toEqual({
      label: "CANCELLED",
      tone: "neutral",
    });
  });
  it("reads blocked, queued, waiting and merged states", () => {
    expect(taskStatusBadge(task({ blockedState: "blocked" })).label).toBe("BLOCKED");
    expect(taskStatusBadge(task()).label).toBe("READY");
    expect(taskStatusBadge(task({ status: "ready", queuedAt: "q" })).label).toBe("QUEUED");
    expect(taskStatusBadge(task({ waitKind: "slot" })).label).toBe("QUEUED");
    expect(taskStatusBadge(task({ status: "ready", failureReason: "host offline" })).label).toBe(
      "WAITING",
    );
    expect(taskStatusBadge(task({ status: "done", mergedAt: "x" })).label).toBe("MERGED");
    expect(taskStatusBadge(task({ status: "done", endedSupersededAt: "x" }))).toEqual({
      label: "SUPERSEDED",
      tone: "neutral",
    });
    expect(taskStatusBadge(task({ status: "failed" })).tone).toBe("danger");
  });
});

describe("statusSince", () => {
  it("picks the timestamp of the current status", () => {
    expect(statusSince(task({ status: "reviewing" }))).toBe("r");
    expect(statusSince(task({ status: "ready", queuedAt: "q" }))).toBe("q");
    expect(statusSince(task({ status: "backlog" }))).toBeNull();
  });
});

describe("taskNextStep", () => {
  it("names the blocker for a blocked task", () => {
    const blocker = { owner: "o", repo: "r", number: 7, title: "b", htmlUrl: null };
    const step = taskNextStep(task({ blockedState: "blocked", blockers: [blocker] }));
    expect(step.blocker).toBe(blocker);
    expect(step.tail).toBe("is done.");
    const two = taskNextStep(task({ blockedState: "blocked", blockers: [blocker, blocker] }));
    expect(two.tail).toContain("+1 more");
  });
  it("tells the human what to do when a review awaits approval", () => {
    expect(
      taskNextStep(task({ status: "reviewing", approvalState: "awaiting-human" })).lead,
    ).toMatch(/Approve to merge/);
  });
  it("reports the review phase before the approval state", () => {
    expect(taskNextStep(task({ status: "reviewing", reviewPhase: "awaiting-review" })).lead).toBe(
      "Waiting for the review to start.",
    );
  });
  it("covers the remaining statuses", () => {
    expect(taskNextStep(task({ status: "backlog" })).lead).toMatch(/Parked/);
    expect(taskNextStep(task()).lead).toMatch(/Queued/);
    expect(taskNextStep(task({ blockedState: "unresolved" })).lead).toMatch(/Checking/);
    const paced = task({ claimPacingReason: "host load 1.3 per core" });
    expect(taskNextStep(paced).lead).toBe("Claiming slowed: host load 1.3 per core.");
    expect(taskNextStep(paced, { autoClaimPaused: true }).lead).toMatch(/paused/);
    expect(taskNextStep(paced, { projectAutoClaimOff: true }).lead).toMatch(/off for this project/);
    expect(taskNextStep(task({ status: "ready", failureReason: "host offline" })).lead).toBe(
      "Waiting: host offline",
    );
    expect(taskNextStep(task({ status: "ready", queuedAt: "q" })).lead).toMatch(/free slot/);
    expect(taskNextStep(task({ status: "in_progress" })).lead).toMatch(/working/);
    expect(taskNextStep(task({ status: "reviewing", autoReturnCapped: true })).lead).toMatch(
      /limit/,
    );
    expect(taskNextStep(task({ status: "reviewing" })).lead).toMatch(/automatic/);
    expect(taskNextStep(task({ status: "done", mergedAt: "x" })).lead).toMatch(/Merged/);
    expect(
      taskNextStep(task({ status: "done", prNumber: 4, mergeError: "required check failing" }))
        .lead,
    ).toBe(
      "Approved, but the merge failed: required check failing. Fix it on GitHub or merge by hand.",
    );
    expect(
      taskNextStep(task({ status: "done", mergedAt: "x", releaseError: "tag exists" })).lead,
    ).toBe("Merged, but the release failed: tag exists.");
    expect(taskNextStep(task({ status: "done", prNumber: 4 })).lead).toMatch(/waiting for a merge/);
    expect(taskNextStep(task({ status: "done" })).lead).toMatch(/Nothing left/);
    const waiting = task({
      status: "done",
      prNumber: 4,
      mergeError: "Waiting for 1 check: e2e",
      mergeWaiting: true,
      mergeRequestedAt: null,
    });
    expect(taskNextStep(waiting).lead).toBe("Approved. Waiting for 1 check: e2e.");
    const merges = "Approved. Waiting for 1 check: e2e. It merges by itself when they pass.";
    expect(taskNextStep(waiting, { projectMergesOnApprove: true }).lead).toBe(merges);
    expect(taskNextStep({ ...waiting, mergeRequestedAt: "x" }).lead).toBe(merges);
    const lead = (mergeError: string) =>
      taskNextStep({ ...waiting, mergeError }, { projectMergesOnApprove: true }).lead;
    expect(lead("Branch was behind main — an auto-rebase attempt is in progress")).toMatch(
      /once the rebase is done\.$/,
    );
    // The note of a refreshed branch waits on its checks, whatever its files are named.
    expect(lead("main changed 1 file (rebase.ts): updated the branch, waiting for checks")).toMatch(
      /when they pass\.$/,
    );
    expect(taskNextStep(task({ status: "failed", failureReason: "boom" })).lead).toBe("boom");
  });
});

describe("labels and repo helpers", () => {
  it("labels by issue number, else by task id", () => {
    expect(taskRowLabel({ issueNumber: 42, id: 1 })).toBe("#42");
    expect(taskRowLabel({ issueNumber: null, id: 9 })).toBe("Task #9");
  });
  it("parses the repo slug from the issue url", () => {
    expect(taskRepoSlug({ htmlUrl: "https://github.com/o/r/issues/3" })).toBe("o/r");
    expect(taskRepoSlug({ htmlUrl: null })).toBeNull();
  });
});

describe("relations", () => {
  const blockerTask = task({ issueNumber: 500, htmlUrl: "https://github.com/o/r/issues/500" });
  const ref = { owner: "o", repo: "r", number: 500, title: "b", htmlUrl: null };
  const a = task({ blockedState: "blocked", blockers: [ref] });
  const b = task({ blockedState: "blocked", blockers: [ref] });
  const epic = task({ issueNumber: 900, htmlUrl: "https://github.com/o/r/issues/900" });
  const child = task({ parentIssueNumber: 900, parentIssueRepo: "o/r" });
  const all = [blockerTask, a, b, epic, child];

  it("finds the task behind a blocker reference and ignores a same-number other repo", () => {
    expect(findTaskForIssue(all, ref)?.id).toBe(blockerTask.id);
    expect(findTaskForIssue(all, { ...ref, repo: "other" })).toBeUndefined();
    expect(blockerIsTask(ref, blockerTask)).toBe(true);
    expect(blockerIsTask({ ...ref, owner: "x" }, blockerTask)).toBe(false);
  });
  it("lists what a blocker blocks, and the blocked task's blockers and siblings", () => {
    expect(taskRelations(blockerTask, all).blocks.map((t) => t.id)).toEqual([a.id, b.id]);
    const rel = taskRelations(a, all);
    expect(rel.blockedBy[0].task?.id).toBe(blockerTask.id);
    expect(rel.siblings.map((t) => t.id)).toEqual([b.id]);
  });
  it("links an epic to its parent and children, only within the same repo", () => {
    expect(taskRelations(child, all).parent?.id).toBe(epic.id);
    expect(taskRelations(epic, all).children.map((t) => t.id)).toEqual([child.id]);
    const other = task({ parentIssueNumber: 900, parentIssueRepo: "elsewhere/r" });
    expect(taskRelations(epic, [...all, other]).children.map((t) => t.id)).toEqual([child.id]);
  });
});

describe("reviewRunState", () => {
  const run = (o: Record<string, unknown>) =>
    reviewRunState({
      reviewRunId: null,
      reviewRunIngestedId: null,
      reviewRunUnsent: false,
      ...o,
    } as never);
  it("is null without a run", () => expect(run({})).toBeNull());
  it("is running until the verdict is ingested", () =>
    expect(run({ reviewRunId: "a" })).toBe("running"));
  it("is finished once ingested", () =>
    expect(run({ reviewRunId: "a", reviewRunIngestedId: "a" })).toBe("finished"));
  it("is unsent when dispatch gave up, even if ids differ", () =>
    expect(run({ reviewRunId: "a", reviewRunUnsent: true })).toBe("unsent"));
});

describe("provider change copy (#4952)", () => {
  const until = new Date(2030, 0, 2, 18, 0).toISOString();
  const change = { from: "claude", to: "codex", cause: "limit", until, tier: "high" };
  const tierChange = { ...change, from: "opencode", cause: "tier", until: null };
  const note = (providerSwitch: string | null, status: Task["status"] = "in_progress") =>
    providerChangeNote(task({ status, providerSwitch }));

  it.each([
    ["limit", change, /^Codex, because Claude is out until .*(18|0?6):00/],
    ["unknown reset", { ...change, until: null }, /^Codex, because Claude is out$/],
    ["tier", tierChange, /^Codex, because opencode has no High model$/],
  ])("words a %s change on the card and the timeline", (_name, c, text) => {
    const stored = JSON.stringify({ change: c, outs: {} });
    expect(note(stored)).toMatch(text);
    expect(note(stored, "reviewing")).toMatch(text);
    expect(describeEvent({ kind: "provider_switch", payload: c } as never)?.text).toMatch(text);
  });

  it("says nothing without a running change", () => {
    const stored = JSON.stringify({ change, outs: {} });
    expect(note(stored, "ready")).toBeNull();
    expect(note(null)).toBeNull();
    expect(note("{not json")).toBeNull();
  });
});

describe("rate-limit park (#2940, #3810)", () => {
  const soon = () => new Date(Date.now() + 90 * 60_000).toISOString();
  const past = () => new Date(Date.now() - 1000).toISOString();
  const parked = (over: Partial<Task> = {}) =>
    task({
      status: "ready",
      failureReason: RATE_LIMIT_PARK_REASON,
      rateLimitUntil: soon(),
      ...over,
    });

  it("counts down while the reset is ahead", () => {
    const t = parked();
    expect(rateLimitParkPhase(t)).toBe("waiting");
    expect(isRateLimitParked(t)).toBe(true);
    expect(rateLimitParkStripText(t)).toMatch(/^Rate limited · resumes in \d+(m|h)$/);
    expect(taskStatusBadge(t)).toEqual({ label: "RATE LIMITED", tone: "warn" });
    expect(taskNextStep(t).lead).toMatch(/usage limit\. Resumes automatically in /);
  });

  it("stays parked after the reset, not an ordinary READY task", () => {
    const t = parked({ rateLimitUntil: past() });
    expect(rateLimitParkPhase(t)).toBe("reset-passed");
    expect(isRateLimitParked(t)).toBe(true);
    expect(rateLimitParkStripText(t)).toBe("Rate limited · reset passed, waiting to resume");
    expect(taskStatusBadge(t)).toEqual({ label: "RATE LIMITED", tone: "warn" });
    expect(taskNextStep(t).lead).toBe(
      "Hit the provider's usage limit. The reset has passed; waiting for a free slot to resume.",
    );
    expect(taskNextStep(t).lead).not.toMatch(/^Queued\./);
  });

  it("drops the park once the task was claimed and resumed", () => {
    const claimed = parked({ queuedAt: "q", rateLimitUntil: past(), failureReason: null });
    expect(isRateLimitParked(claimed)).toBe(false);
    expect(rateLimitParkStripText(claimed)).toBeNull();
    expect(taskStatusBadge(claimed).label).toBe("QUEUED");
    // A lingering park reason on a non-ready row is still not a park.
    expect(isRateLimitParked(parked({ status: "in_progress" }))).toBe(false);
  });

  it("does not call a stale reset a park when the reason is no longer the park", () => {
    // A prior park that was claimed and failed again: the reset may linger,
    // the reason does not. Waiting for a slot is not "parked".
    const waiting = parked({
      failureReason: "could not resolve the base ref on host mac: ECONNREFUSED",
      rateLimitUntil: past(),
    });
    expect(isRateLimitParked(waiting)).toBe(false);
    expect(rateLimitParkStripText(waiting)).toBeNull();
    expect(taskStatusBadge(waiting).label).toBe("WAITING");
    expect(taskNextStep(waiting).lead).toMatch(/^Waiting: /);
    expect(isRateLimitParked(parked({ failureReason: null }))).toBe(false);
    expect(isRateLimitParked(parked({ rateLimitUntil: null }))).toBe(false);
    expect(isRateLimitParked(parked({ status: "failed" }))).toBe(false);
    expect(isRateLimitParked(parked({ rateLimitUntil: "not-a-date" }))).toBe(false);
  });

  it("does not promise a start auto-claim will not make", () => {
    const paused = { autoClaimPaused: true };
    expect(taskNextStep(task(), paused).lead).toBe(
      "Queued. Auto-claim is paused, so it will not start by itself.",
    );
    const blocker = { owner: "o", repo: "r", number: 7, title: "b", htmlUrl: null };
    const blocked = taskNextStep(task({ blockedState: "blocked", blockers: [blocker] }), paused);
    expect(blocked.lead).toBe("Blocked until");
    expect(blocked.tail).toMatch(/will not start by itself/);
    expect(blocked.tail).not.toMatch(/Starts automatically/);
    // Already claimed: pause does not stop dispatch, so the copy stays.
    expect(taskNextStep(task({ status: "ready", queuedAt: "q" }), paused).lead).toMatch(
      /free slot/,
    );
  });

  it("still promises a parked task's resume while auto-claim is paused (#4184)", () => {
    const paused = { autoClaimPaused: true };
    expect(taskNextStep(parked(), paused).lead).toMatch(/usage limit\. Resumes automatically in /);
    expect(taskNextStep(parked({ rateLimitUntil: past() }), paused).lead).toBe(
      "Hit the provider's usage limit. The reset has passed; waiting for a free slot to resume.",
    );
  });

  it("words the resume time relative to now", () => {
    expect(rateLimitResumeText(new Date(Date.now() + 125 * 60_000).toISOString())).toBe("in 2h");
    expect(rateLimitResumeText(new Date(Date.now() - 1000).toISOString())).toBe("any moment");
  });
});

describe("#3234 quota exhausted", () => {
  const failed = {
    status: "failed",
    needsHumanReason: "rate-limited",
    rateLimitUntil: new Date(Date.now() + 100 * 3600_000).toISOString(),
    rateLimitMessage: "Individual quota reached.",
  } as Pick<Task, "status" | "needsHumanReason" | "rateLimitUntil" | "rateLimitMessage">;

  it("is a failed task with the rate-limited reason and a reset", () => {
    expect(isQuotaExhausted(failed)).toBe(true);
    expect(isQuotaExhausted({ ...failed, status: "ready" })).toBe(false);
    expect(isQuotaExhausted({ ...failed, needsHumanReason: "cap" })).toBe(false);
    expect(isQuotaExhausted({ ...failed, rateLimitUntil: null })).toBe(false);
  });

  it("says when the quota resets", () => {
    expect(quotaExhaustedText(failed)).toBe("Quota exhausted · resets in 4d");
    expect(quotaExhaustedText({ ...failed, rateLimitUntil: null })).toBe("Quota exhausted");
  });
});

describe("taskNextStep with a project's auto-claim off (#4215)", () => {
  const off = { projectAutoClaimOff: true };
  const text = "Auto-claim is off for this project. Start it yourself.";
  const blocker = { owner: "o", repo: "r", number: 7, title: "b", htmlUrl: null };

  it("tells the reader to start a ready task, without promising a start", () => {
    expect(taskNextStep(task(), off).lead).toBe(text);
    const blocked = taskNextStep(task({ blockedState: "blocked", blockers: [blocker] }), off);
    expect(blocked.lead).toBe("Blocked until");
    expect(blocked.tail).toBe(`is done. ${text}`);
  });

  it("does not promise a rate-limit resume, paused or not", () => {
    const parked = task({
      failureReason: RATE_LIMIT_PARK_REASON,
      rateLimitUntil: new Date(Date.now() + 3_600_000).toISOString(),
    });
    for (const opts of [off, { ...off, autoClaimPaused: true }]) {
      const lead = taskNextStep(parked, opts).lead;
      expect(lead).toBe(`Hit the provider's usage limit. ${text}`);
    }
  });

  it("keeps the paused text while auto-claim is paused globally", () => {
    expect(taskNextStep(task(), { ...off, autoClaimPaused: true }).lead).toBe(
      "Queued. Auto-claim is paused, so it will not start by itself.",
    );
  });
});

describe("rateLimitParkStripText with a project's auto-claim off (#4215)", () => {
  it("does not say the task resumes", () => {
    const parked = task({
      failureReason: RATE_LIMIT_PARK_REASON,
      rateLimitUntil: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(rateLimitParkStripText(parked, Date.now(), true)).toBe(
      "Rate limited · auto-claim is off for this project",
    );
  });
});

// #4523
describe("taskNextStep for an off-branch worktree", () => {
  it("asks a human to put the worktree back, then send back", () => {
    const task = {
      status: "reviewing",
      needsHumanReason: "off-branch",
      reviewPhase: null,
      reviewFindings: null,
    } as unknown as Task;
    expect(taskNextStep(task).lead).toContain("Send back");
  });
});

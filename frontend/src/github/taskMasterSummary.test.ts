import { describe, it, expect } from "vitest";
import type { Task } from "../api/types.js";
import { needsYouReason, needsYouTasks, taskBucket, taskNeedsYou } from "./taskMasterSummary.js";

const t = (o: Partial<Task>): Task =>
  ({ id: 1, projectId: 1, status: "ready", archivedAt: null, ...o }) as Task;

describe("taskBucket", () => {
  it("files active work under one status, and everything else under none", () => {
    expect(taskBucket(t({ status: "ready" }))).toBe("ready");
    expect(taskBucket(t({ status: "in_progress" }))).toBe("running");
    expect(taskBucket(t({ status: "claimed" }))).toBe("running");
    expect(
      taskBucket(t({ status: "ready", resumeQueued: true, failureReason: "host offline" })),
    ).toBe("waiting");
    expect(taskBucket(t({ status: "reviewing" }))).toBe("reviewing");
    expect(taskBucket(t({ status: "reviewing", approvalState: "awaiting-human" }))).toBe(
      "awaitingApproval",
    );
    expect(taskBucket(t({ status: "failed" }))).toBe("failed");
    expect(taskBucket(t({ status: "backlog" }))).toBeNull();
    expect(taskBucket(t({ status: "done" }))).toBeNull();
  });

  it("never lists an archived task, whatever its status", () => {
    const archived = { archivedAt: "2026-10-01T00:00:00Z" };
    expect(taskBucket(t({ status: "failed", ...archived }))).toBeNull();
    expect(needsYouReason(t({ status: "failed", failureReason: "boom", ...archived }))).toBeNull();
  });
});

describe("needsYouTasks", () => {
  const tasks = [
    t({ id: 1, status: "failed", failureReason: "budget exceeded" }),
    t({ id: 2, status: "failed", failureReason: "old", archivedAt: "2026-10-01T00:00:00Z" }),
    t({ id: 3, status: "ready" }),
    t({ id: 4, status: "done" }),
    t({ id: 5, status: "done", mergeError: "conflict" }),
  ];

  it("lists only unarchived tasks that need a human, with the reason", () => {
    expect(needsYouTasks(tasks).map((x) => [x.task.id, x.reason])).toEqual([
      [1, "budget exceeded"],
      [5, "merge failed: conflict"],
    ]);
  });

  it("lists a finished task with a merge error, so the badge and the list agree", () => {
    expect(taskBucket(tasks[4])).toBe("attention");
    expect(taskBucket(tasks[3])).toBeNull();
  });
});

describe("needsYouReason: a parked red CI check", () => {
  const parked = {
    status: "reviewing" as const,
    autoReturnCapAnnouncedAt: "2026-01-01T00:00:00.000Z",
    ciHoldNote: "dependency-audit — no patched release",
  };

  it("names the check even while an approval is held, before the approval line", () => {
    expect(
      needsYouReason(
        t({ ...parked, needsHumanReason: "ci-unfixable", approvalState: "awaiting-human" }),
      ),
    ).toBe("a CI check can't be fixed from this PR: dependency-audit — no patched release");
  });

  it("names it when no round was spent either (so the round cap is not what parked it)", () => {
    expect(
      needsYouReason(t({ ...parked, needsHumanReason: "ci-still-red", autoReturnCapped: false })),
    ).toBe("CI still red after the worker, with no rerun: dependency-audit — no patched release");
  });

  it("says nothing once the stop stamp is gone (the task was re-armed)", () => {
    expect(
      needsYouReason(
        t({ ...parked, autoReturnCapAnnouncedAt: null, needsHumanReason: "ci-unfixable" }),
      ),
    ).toBeNull();
  });
});

it("includes an unstarted worker in needs-you tasks only while in progress", () => {
  const task = t({ status: "in_progress", needsHumanReason: "worker-not-started" });
  expect(needsYouTasks([task])).toHaveLength(1);
  expect(needsYouReason(task)).toMatch(/worker has not started a turn/);
  expect(needsYouReason({ ...task, status: "done" })).toBeNull();
});

const kindOf = (task: Task) => taskNeedsYou(task)?.kind ?? null;

describe("taskNeedsYou's kind (#3459)", () => {
  it("names the kind of every needs-you reason, and nothing else", () => {
    expect(kindOf(t({ status: "failed", failureReason: "x" }))).toBe("failed");
    expect(kindOf(t({ status: "reviewing", approvalState: "awaiting-human" }))).toBe("review");
    expect(kindOf(t({ status: "reviewing", autoReturnCapped: true }))).toBe("stopped");
    expect(kindOf(t({ status: "reviewing", needsHumanReason: "rebase-exhausted" }))).toBe(
      "stopped",
    );
    expect(kindOf(t({ status: "done", mergeError: "conflict" }))).toBe("failed");
    expect(kindOf(t({ status: "done", releaseError: "denied" }))).toBe("failed");
    expect(kindOf(t({ status: "in_progress" }))).toBeNull();
    // The branches the kind used to re-derive on its own, and got wrong: a
    // worker that never started, and a parked red check under an approval.
    expect(kindOf(t({ status: "in_progress", needsHumanReason: "worker-not-started" }))).toBe(
      "stopped",
    );
    expect(
      kindOf(
        t({
          status: "reviewing",
          approvalState: "awaiting-human",
          needsHumanReason: "ci-still-red",
          autoReturnCapAnnouncedAt: "2026-01-01T00:00:00Z",
        }),
      ),
    ).toBe("stopped");
    expect(kindOf(t({ status: "failed", archivedAt: "2026-01-01T00:00:00Z" }))).toBeNull();
  });
});

describe("taskNeedsYou (#3459)", () => {
  it("is the one source of a task's reason and kind: null exactly when needsYouReason is", () => {
    const tasks = [
      t({ status: "failed", failureReason: "boom" }),
      t({ status: "reviewing", approvalState: "awaiting-human" }),
      t({ status: "done", mergeError: "x" }),
      t({ status: "in_progress" }),
      t({ status: "ready" }),
    ];
    for (const task of tasks) {
      const needs = taskNeedsYou(task);
      expect(needs?.reason ?? null).toBe(needsYouReason(task));
      expect(needs?.kind ?? null).toBe(kindOf(task));
    }
    expect(needsYouTasks(tasks).map((e) => e.kind)).toEqual(["failed", "review", "failed"]);
  });
});

describe("an auto-approve hold", () => {
  const held = { status: "reviewing", approvalState: "auto-pending" } as const;

  it("lists a hold only a person can clear, with the by-hand sentence", () => {
    expect(taskNeedsYou(t({ ...held, autoApproveHold: "review-comments-unreadable" }))).toEqual({
      reason: "Approved, can't read the PR's review comments; you can approve by hand",
      kind: "review",
    });
  });

  it("leaves a hold that waiting clears off the list", () => {
    expect(taskNeedsYou(t({ ...held, autoApproveHold: "ci-pending" }))).toBeNull();
  });
});

// #4523
describe("an off-branch worktree", () => {
  it("is a needs-you task with the short reason", () => {
    expect(
      taskNeedsYou(t({ status: "reviewing", needsHumanReason: "off-branch", ciHoldNote: "long" })),
    ).toEqual({ reason: "the worktree is not on the task's branch", kind: "stopped" });
  });
});

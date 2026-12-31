import { describe, expect, it } from "vitest";
import { AUTO_APPROVE_HOLD_REASONS } from "../../../src/shared/types.js";
import type { Task } from "../api/index.js";
import { makeTask } from "../test/fixtures.js";
import { columnGroups, hasHeading, taskGroup } from "./taskGroups.js";
import { matchesQuickView } from "./taskFilters.js";

const reviewing = (over: Partial<Task> = {}) => makeTask({ status: "reviewing", ...over });
const ready = (over: Partial<Task> = {}) =>
  makeTask({ status: "ready", blockedState: "clear", ...over });
const notQueued = (over: Partial<Task> = {}) => ready({ startQueue: false, ...over });
const done = (over: Partial<Task> = {}) => makeTask({ status: "done", ...over });
const approved = { approvalState: "auto-pending" as const };

describe("taskGroup", () => {
  it.each([
    ["needs-you", reviewing({ approvalState: "awaiting-human" })],
    ["changes", reviewing({ lastReviewVerdict: "changes-requested" })],
    [
      "changes",
      reviewing({ pendingReviewReturn: { since: "", hostId: "local", hostUnreachable: false } }),
    ],
    ["waiting-ci", reviewing(approved)],
    ["in-review", reviewing()],
    ["queue", ready()],
    ["not-queued", notQueued()],
    ["queue", ready({ resumeQueued: true, blockedState: "blocked" })],
    ["blocked", ready({ blockedState: "blocked" })],
    ["on-hold", ready({ blockedState: "unresolved" })],
    ["on-hold", ready({ rateLimitUntil: "2999-01-01T00:00:00Z" })],
    ["merge-failed", done({ prNumber: 1, mergeError: "conflict" })],
    ["waiting-merge", done({ prNumber: 1 })],
    ["done", done({ prNumber: 1, mergedAt: "2026-01-01T00:00:00Z" })],
    ["done", done()],
    ["proposed", makeTask({ status: "backlog", proposalState: "proposed" })],
    ["backlog", makeTask({ status: "backlog" })],
    ["running", makeTask({ status: "in_progress" })],
    [null, makeTask({ status: "failed" })],
    [null, makeTask({ status: "cancelled" })],
  ])("puts a task in %s", (group, task) => {
    expect(taskGroup(task)).toBe(group);
  });

  it("takes the first matching group", () => {
    const needsYou = reviewing({
      approvalState: "awaiting-human",
      lastReviewVerdict: "changes-requested",
    });
    expect(taskGroup(needsYou)).toBe("needs-you");
    expect(taskGroup(reviewing({ ...approved, autoApproveHold: "ci-failing" }))).toBe("changes");
    // A merge error that is also a reason to step in.
    expect(taskGroup(done({ prNumber: 1, mergeError: "nope" }))).toBe("merge-failed");
  });

  const forWorker = ["ci-failing", "merge-conflict", "rebase-needed", "pr-comments"];
  it.each(AUTO_APPROVE_HOLD_REASONS)("hold %s", (autoApproveHold) => {
    const task = reviewing({ ...approved, autoApproveHold });
    const needsPerson = matchesQuickView(task, "needs-me");
    expect(taskGroup(task)).toBe(
      needsPerson ? "needs-you" : forWorker.includes(autoApproveHold) ? "changes" : "waiting-ci",
    );
  });

  it.each([
    ["rebasing", "changes"],
    ["rebase-rate-limited", "changes"],
    ["awaiting-review", "in-review"],
    ["no-reviewer", "in-review"],
    ["head-diverged", "in-review"],
    ["push-failed", "in-review"],
  ] as const)("review phase %s is %s", (reviewPhase, group) => {
    expect(taskGroup(reviewing({ reviewPhase }))).toBe(group);
  });

  it("keeps a task with a value it does not know", () => {
    const unknown = reviewing({ reviewPhase: "later" as never, autoApproveHold: "new" as never });
    expect(taskGroup(unknown)).toBe("in-review");
    expect(taskGroup({ ...unknown, approvalState: "auto-pending" })).toBe("waiting-ci");
  });
});

describe("a merge hold that only waits (#4565)", () => {
  const hold = { prNumber: 1, mergeError: "Waiting for 1 check: e2e" };

  it("waits for its merge instead of needing you", () => {
    const task = done({ ...hold, mergeWaiting: true });
    expect(taskGroup(task)).toBe("waiting-merge");
    expect(matchesQuickView(task, "needs-me")).toBe(false);
  });

  it("is a failed merge when it is not waiting", () => {
    const task = done(hold);
    expect(taskGroup(task)).toBe("merge-failed");
    expect(matchesQuickView(task, "needs-me")).toBe(true);
  });
});

describe("columnGroups", () => {
  it("puts every task in exactly one group, in board order, keeping the list's order", () => {
    const tasks = [
      reviewing({ id: 1, ...approved }),
      reviewing({ id: 2, lastReviewVerdict: "changes-requested" }),
      reviewing({ id: 3 }),
      reviewing({ id: 4, approvalState: "awaiting-human" }),
      reviewing({ id: 5 }),
    ];
    const groups = columnGroups("reviewing", tasks)!;
    expect(groups.map((g) => [g.def.id, g.tasks.map((t) => t.id)])).toEqual([
      ["needs-you", [4]],
      ["in-review", [3, 5]],
      ["changes", [2]],
      ["waiting-ci", [1]],
    ]);
  });

  it("orders Ready as Queue, Not queued, On hold, Blocked", () => {
    const tasks = [ready({ blockedState: "blocked" }), ready({ blockedState: "unresolved" })];
    const ids = columnGroups("ready", [...tasks, ready()])!.map((g) => g.def.id);
    expect(ids).toEqual(["queue", "not-queued", "on-hold", "blocked"]);
  });

  it("keeps an empty Queue or Not queued only beside the other one", () => {
    const counts = (tasks: Task[]) =>
      columnGroups("ready", tasks)!.map((g) => [g.def.id, g.tasks.length]);
    expect(counts([notQueued()])).toEqual([
      ["queue", 0],
      ["not-queued", 1],
    ]);
    expect(counts([ready({ blockedState: "blocked" })])).toEqual([["blocked", 1]]);
  });

  it("gives Failed and Cancelled no groups", () => {
    expect(columnGroups("failed", [makeTask({ status: "failed" })])).toBeNull();
    expect(columnGroups("cancelled", [])).toBeNull();
  });

  it("counts the same as the quick views", () => {
    const tasks = [
      ready(),
      ready({ blockedState: "blocked" }),
      done({ prNumber: 1 }),
      done({ prNumber: 2, mergedAt: "2026-01-01T00:00:00Z" }),
    ];
    const count = (...groups: string[]) =>
      tasks.filter((t) => groups.includes(taskGroup(t)!)).length;
    expect(count("queue", "not-queued")).toBe(
      tasks.filter((t) => matchesQuickView(t, "startable")).length,
    );
    expect(count("waiting-merge")).toBe(
      tasks.filter((t) => matchesQuickView(t, "awaiting-merge")).length,
    );
  });

  it("leaves a lone group's heading out, except for the ones that name a problem", () => {
    const heading = (status: "ready" | "reviewing", task: Task) =>
      hasHeading(columnGroups(status, [task])![0]!.def, 1);
    expect(heading("ready", ready({ blockedState: "blocked" }))).toBe(false);
    expect(heading("reviewing", reviewing({ approvalState: "awaiting-human" }))).toBe(true);
  });
});

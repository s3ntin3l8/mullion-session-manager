// #4224 — "Can start now", "Waiting for", Type, Area and "Unblocks others".
import { describe, it, expect } from "vitest";
import { makeTask } from "../test/fixtures.js";
import { queuePositions } from "../tasksBoard.js";
import {
  NO_FILTERS,
  NO_VALUE,
  activeFilterCount,
  areaKeyOf,
  matchesQuickView,
  quickViewCounts,
  scopeTasks,
  titleOptions,
  typeKeyOf,
  unblockCounts,
  waitKindCounts,
} from "./taskFilters.js";

const issue = (n: number, repo = "widgets") => ({
  issueNumber: n,
  htmlUrl: `https://github.com/acme/${repo}/issues/${n}`,
});
const blockedBy = (...numbers: number[]) => ({
  blockedState: "blocked" as const,
  blockers: numbers.map((number) => ({
    owner: "acme",
    repo: "widgets",
    number,
    title: "x",
    htmlUrl: null,
  })),
});
const ids = (list: Array<{ id: number }>) => list.map((t) => t.id);

describe("Can start now", () => {
  const tasks = [
    makeTask({ id: 1, status: "ready" }),
    makeTask({ id: 2, status: "ready", blockedState: "unresolved" }),
    makeTask({ id: 3, status: "ready", ...blockedBy(9) }),
    makeTask({ id: 4, status: "ready", archivedAt: "2026-01-01T00:00:00Z" }),
    makeTask({ id: 5, status: "ready", proposalState: "proposed" }),
    makeTask({ id: 6, status: "ready", rateLimitUntil: "2999-01-01T00:00:00Z" }),
    makeTask({ id: 7, status: "ready", rateLimitUntil: "2000-01-01T00:00:00Z" }),
    makeTask({ id: 8, status: "in_progress" }),
  ];

  it("is exactly the ready tasks that carry a queue number", () => {
    const listed = tasks.filter((t) => matchesQuickView(t, "startable"));
    expect(ids(listed)).toEqual([1, 7]);
    expect([...queuePositions(tasks).keys()]).toEqual([1, 7]);
    expect(quickViewCounts(tasks).startable).toBe(2);
  });
});

describe("waiting, type and area filters", () => {
  const tasks = [
    makeTask({ id: 1, projectId: 1, title: "feat(tasks): a", waitKind: "slot" }),
    makeTask({ id: 2, projectId: 1, title: "fix(tasks): b", waitKind: "limit" }),
    makeTask({ id: 3, projectId: 2, title: "feat(uiux): c", waitKind: "slot" }),
    makeTask({ id: 4, projectId: 1, title: "no prefix", waitKind: null }),
    makeTask({ id: 5, projectId: 1, title: "feat: d" }),
  ];
  const scoped = (patch: Partial<typeof NO_FILTERS>) =>
    ids(scopeTasks(tasks, { ...NO_FILTERS, ...patch }));

  it("changes nothing while no new filter is chosen", () => {
    expect(scoped({})).toEqual([1, 2, 3, 4, 5]);
  });

  it("is OR inside a group and AND between groups, with the older filters too", () => {
    expect(scoped({ waitKinds: ["slot", "limit"] })).toEqual([1, 2, 3]);
    expect(scoped({ waitKinds: ["slot", "limit"], types: ["feat"] })).toEqual([1, 3]);
    expect(scoped({ types: ["feat"], areas: ["tasks", NO_VALUE] })).toEqual([1, 5]);
    expect(scoped({ types: [NO_VALUE] })).toEqual([4]);
    expect(scoped({ types: ["feat"], projectIds: [2] })).toEqual([3]);
    expect(scoped({ areas: ["tasks"], text: "b" })).toEqual([2]);
  });

  it("counts each as one active filter", () => {
    const f = {
      ...NO_FILTERS,
      waitKinds: ["slot" as const, "limit" as const],
      types: ["feat"],
      areas: ["tasks"],
      unblocking: true,
    };
    expect(activeFilterCount(f, false)).toBe(4);
  });

  it("counts waiting kinds, and lists types and areas most used first with None last", () => {
    expect(waitKindCounts(tasks)).toEqual({
      blocker: 0,
      "blocker-check": 0,
      slot: 2,
      limit: 1,
      other: 0,
    });
    expect(titleOptions(tasks, typeKeyOf).map((o) => [o.label, o.count])).toEqual([
      ["feat", 3],
      ["fix", 1],
      ["None", 1],
    ]);
    expect(titleOptions(tasks, areaKeyOf).map((o) => [o.label, o.count])).toEqual([
      ["tasks", 2],
      ["uiux", 1],
      ["None", 2],
    ]);
  });
});

describe("unblocks others", () => {
  const tasks = [
    makeTask({ id: 1, status: "ready", ...issue(1) }),
    makeTask({ id: 2, status: "failed", ...issue(2) }),
    makeTask({ id: 3, status: "done", ...issue(3) }),
    makeTask({ id: 4, status: "ready", ...issue(1, "other") }),
    // Another project, same repository reference.
    makeTask({ id: 10, projectId: 2, status: "ready", ...blockedBy(1, 2, 3) }),
    makeTask({ id: 11, status: "backlog", ...blockedBy(1) }),
    // Neither a finished nor an archived task counts.
    makeTask({ id: 12, status: "done", ...blockedBy(1) }),
    makeTask({ id: 13, status: "ready", archivedAt: "2026-01-01T00:00:00Z", ...blockedBy(1) }),
  ];

  it("counts unfinished, unarchived dependents of each unfinished task", () => {
    expect([...unblockCounts(tasks)]).toEqual([
      [1, 2],
      [2, 1],
    ]);
  });

  it("treats a cancelled task as finished, on both sides", () => {
    expect(
      unblockCounts([
        makeTask({ id: 1, status: "cancelled", ...issue(1) }),
        makeTask({ id: 2, status: "ready", ...issue(2), ...blockedBy(1) }),
        makeTask({ id: 3, status: "cancelled", ...issue(3), ...blockedBy(2) }),
      ]).size,
    ).toBe(0);
  });

  it("narrows to those tasks, whatever else is filtered", () => {
    expect(ids(scopeTasks(tasks, { ...NO_FILTERS, unblocking: true }))).toEqual([1, 2]);
    // The dependent in project 2 still counts while project 1 alone is shown.
    expect(ids(scopeTasks(tasks, { ...NO_FILTERS, unblocking: true, projectIds: [1] }))).toEqual([
      1, 2,
    ]);
  });
});

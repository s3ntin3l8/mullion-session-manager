import { PROJECT_SLOT_WAIT_DETAIL, WORKER_SLOT_WAIT_PREFIX } from "../../src/shared/constants.js";
import { describe, it, expect } from "vitest";
import {
  TASK_COLUMNS,
  statusLabel,
  dropAction,
  claimBeforeId,
  FRONT_OF_QUEUE,
  orderTasksForColumn,
  computeTaskReorder,
  queuePositions,
  absoluteDropIndex,
  defaultPhoneSegment,
  PHONE_SEGMENTS,
  phoneSegmentCount,
  BOARD_COLUMNS,
  boardColumnOf,
  boardColumnTasks,
  statusTimestamp,
  readTaskSort,
  QUEUE_ORDER,
  foldClaimedCounts,
  openingPhoneSegment,
  phoneSegmentsNeedingYou,
} from "./tasksBoard.js";
import type { TaskSort } from "./tasksBoard.js";
import type { PhoneSegmentId } from "./tasksBoard.js";
import { TASK_STATUSES } from "./api/index.js";
import type { Task, TaskStatus } from "./api/index.js";
import { TASK_DERIVED_DEFAULTS } from "./test/fixtures.js";

function makeTask(overrides: Partial<Task>): Task {
  return {
    id: 1,
    projectId: 1,
    projectName: "demo",
    issueNumber: null,
    title: "Task",
    body: null,
    htmlUrl: null,
    status: "backlog",
    boardOrder: 0,
    placedByHand: false,
    doNextAt: null,
    sessionId: null,
    workerHostId: null,
    workerRoundReason: null,
    workerRoundModel: null,
    seedDelivered: null,
    reviewSessionId: null,
    reviewSeedDelivered: null,
    reviewFindingsIngestedSessionId: null,
    reviewRunId: null,
    reviewRunIngestedId: null,
    reviewRunDispatchedAt: null,
    reviewRunUnsent: false,
    reviewFindings: null,
    autoReturnRounds: 0,
    lastAutoReturnReason: null,
    autoReturnCapped: false,
    inconclusiveRetryAt: null,
    approvalState: null,
    reviewPhase: null,
    reReviewAt: null,
    rebaseAttempts: 0,
    autoReturnCapAnnouncedAt: null,
    needsHumanReason: null,
    worktreePath: null,
    branchName: null,
    agent: null,
    reviewAgent: null,
    agentCommand: null,
    placementRequirement: null,
    prUrl: null,
    prNumber: null,
    prTitle: null,
    ...TASK_DERIVED_DEFAULTS,
    mergeRequestedAt: null,
    mergeError: null,
    releaseRequestedAt: null,
    releaseError: null,
    rebaseStartedAt: null,
    lastReviewVerdict: null,
    assignee: null,
    failureReason: null,
    dispatchFailingSince: null,
    githubSyncError: null,
    workflowChange: null,
    baseSha: null,
    dependencyCount: null,
    blockedState: "clear",
    blockers: [],
    parentIssueNumber: null,
    parentIssueRepo: null,
    parentIssueTitle: null,
    subIssueTotal: null,
    subIssueCompleted: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    queuedAt: null,
    claimedAt: null,
    startedAt: null,
    reviewingAt: null,
    completedAt: null,
    mergedAt: null,
    archivedAt: null,
    endedSupersededAt: null,
    ...overrides,
  };
}

describe("TASK_COLUMNS", () => {
  it("covers every TaskStatus exactly once", () => {
    const ids = TASK_COLUMNS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    const expected: TaskStatus[] = [
      "backlog",
      "ready",
      "claimed",
      "in_progress",
      "reviewing",
      "done",
      "failed",
      "cancelled",
    ];
    expect(ids).toEqual(expected);
  });
});

describe("statusLabel", () => {
  it("labels every column", () => {
    for (const column of TASK_COLUMNS) {
      expect(statusLabel(column.id)).toBe(column.title);
    }
  });
});

describe("dropAction", () => {
  // Every source status against every board column; anything not listed refuses.
  const allowed: Partial<Record<TaskStatus, Partial<Record<TaskStatus, string>>>> = {
    backlog: { backlog: "reorder", ready: "status" },
    ready: { ready: "reorder", backlog: "status", in_progress: "claim" },
    claimed: { in_progress: "reorder", ready: "unclaim" },
    reviewing: { reviewing: "reorder" },
    done: { done: "reorder" },
    failed: { failed: "reorder" },
    cancelled: { cancelled: "reorder" },
  };

  it.each(TASK_STATUSES.flatMap((from) => BOARD_COLUMNS.map((c) => [from, c.id] as const)))(
    "%s onto %s",
    (from, to) => {
      expect(dropAction(from, to, true)).toBe(allowed[from]?.[to] ?? "refuse");
      // Task Master off takes away the claim and nothing else.
      const expected = allowed[from]?.[to] ?? "refuse";
      expect(dropAction(from, to, false)).toBe(expected === "claim" ? "refuse" : expected);
    },
  );
});

describe("claimBeforeId", () => {
  const all = [
    makeTask({ id: 1, status: "in_progress" }),
    makeTask({ id: 2, status: "claimed", boardOrder: 0 }),
    makeTask({ id: 3, status: "claimed", boardOrder: 1 }),
  ];
  const filtered = all.filter((t) => t.id !== 2);

  it("is the front of the whole queue above or on the running cards and on the divider", () => {
    expect(claimBeforeId(all, filtered, FRONT_OF_QUEUE)).toBe(2);
    expect(claimBeforeId(all, filtered, 0)).toBe(2);
  });

  it("is the queued card dropped on, and null below the cards", () => {
    expect(claimBeforeId(all, all, 2)).toBe(3);
    expect(claimBeforeId(all, filtered, 1)).toBe(3);
    expect(claimBeforeId(all, all, 3)).toBeNull();
    expect(claimBeforeId([], [], 0)).toBeNull();
  });
});

describe("orderTasksForColumn", () => {
  it("filters to the given status and sorts by boardOrder", () => {
    const t1 = makeTask({ id: 1, status: "ready", boardOrder: 2 });
    const t2 = makeTask({ id: 2, status: "ready", boardOrder: 0 });
    const t3 = makeTask({ id: 3, status: "backlog", boardOrder: 0 });
    expect(orderTasksForColumn([t1, t2, t3], "ready")).toEqual([t2, t1]);
  });

  it("breaks equal boardOrder ties by id", () => {
    const t1 = makeTask({ id: 5, status: "ready", boardOrder: 0 });
    const t2 = makeTask({ id: 2, status: "ready", boardOrder: 0 });
    expect(orderTasksForColumn([t1, t2], "ready")).toEqual([t2, t1]);
  });
});

describe("computeTaskReorder", () => {
  it("reindexes within the same column", () => {
    const t1 = makeTask({ id: 1, status: "ready", boardOrder: 0 });
    const t2 = makeTask({ id: 2, status: "ready", boardOrder: 1 });
    const t3 = makeTask({ id: 3, status: "ready", boardOrder: 2 });
    const updates = computeTaskReorder([t1, t2, t3], 3, "ready", 0);
    const byId = Object.fromEntries(updates.map((u) => [u.id, u]));
    expect(byId[3]).toEqual({ id: 3, status: "ready", boardOrder: 0 });
    expect(byId[1]).toEqual({ id: 1, status: "ready", boardOrder: 1 });
    expect(byId[2]).toEqual({ id: 2, status: "ready", boardOrder: 2 });
  });

  it("moves a task across columns and reindexes both buckets", () => {
    const t1 = makeTask({ id: 1, status: "backlog", boardOrder: 0 });
    const t2 = makeTask({ id: 2, status: "ready", boardOrder: 0 });
    const t3 = makeTask({ id: 3, status: "ready", boardOrder: 1 });
    const updates = computeTaskReorder([t1, t2, t3], 1, "ready", 1);
    const byId = Object.fromEntries(updates.map((u) => [u.id, u]));
    // Dragged into "ready" at index 1 -> [t2, t1, t3].
    expect(byId[1]).toEqual({ id: 1, status: "ready", boardOrder: 1 });
    expect(byId[3]).toEqual({ id: 3, status: "ready", boardOrder: 2 });
    // t2 didn't move (still index 0) — no update emitted for it.
    expect(byId[2]).toBeUndefined();
    // Source bucket (backlog) is now empty — no update needed there either.
  });

  it("is a no-op when dropped back at its own position", () => {
    const t1 = makeTask({ id: 1, status: "ready", boardOrder: 0 });
    const t2 = makeTask({ id: 2, status: "ready", boardOrder: 1 });
    expect(computeTaskReorder([t1, t2], 2, "ready", 1)).toEqual([]);
  });

  // Independent review, PR #477 — the pre-fix version fed reorder.ts's
  // computeReorder the raw `tasks` input order for tie-breaking equal
  // boardOrder values, which is GET /api/tasks's own `ORDER BY status,
  // boardOrder, createdAt` — not the same tie-break orderTasksForColumn
  // renders with (boardOrder, then id). This only surfaces when the input
  // array's relative order for TWO tied tasks disagrees with their id
  // order, which "is a no-op when dropped back" above doesn't exercise
  // (only one task there has a tie, and it's the dragged one itself).
  it("reindexes tied-boardOrder tasks in the same (boardOrder, id) order the column actually renders, not the input array's own order", () => {
    const t1 = makeTask({ id: 1, status: "ready", boardOrder: 0 });
    const t2 = makeTask({ id: 2, status: "ready", boardOrder: 0 });
    const t3 = makeTask({ id: 3, status: "ready", boardOrder: 1 });
    // Deliberately NOT in id order — t2 precedes t1, the opposite of
    // orderTasksForColumn's own displayed order (t1, t2, t3).
    const updates = computeTaskReorder([t2, t1, t3], 3, "ready", 0);
    const byId = Object.fromEntries(updates.map((u) => [u.id, u]));
    // Dragging t3 to the front of the *displayed* order [t1, t2, t3]
    // produces [t3, t1, t2] — t1 (the lower id) must land at boardOrder 1,
    // not t2.
    expect(byId[3]).toEqual({ id: 3, status: "ready", boardOrder: 0 });
    expect(byId[1]).toEqual({ id: 1, status: "ready", boardOrder: 1 });
    expect(byId[2]).toEqual({ id: 2, status: "ready", boardOrder: 2 });
  });
});

// #610 considered and cut a project filter on this board because "the
// drag/reorder math indexes against the rendered list, not the full store
// list, and filtering would silently corrupt boardOrder on drop."
// absoluteDropIndex (UnifiedBoard.tsx's applyDrop) is what closes that gap —
// these cases are the ones a filtered drop can actually hit.
describe("absoluteDropIndex", () => {
  // Six "ready" tasks, alternating project A (visible under the filter used
  // below) and project B (hidden) — ids 1/3/5 are A, 2/4/6 are B.
  const tasks: Task[] = [
    makeTask({ id: 1, projectId: 1, status: "ready", boardOrder: 0 }),
    makeTask({ id: 2, projectId: 2, status: "ready", boardOrder: 1 }),
    makeTask({ id: 3, projectId: 1, status: "ready", boardOrder: 2 }),
    makeTask({ id: 4, projectId: 2, status: "ready", boardOrder: 3 }),
    makeTask({ id: 5, projectId: 1, status: "ready", boardOrder: 4 }),
    makeTask({ id: 6, projectId: 2, status: "ready", boardOrder: 5 }),
  ];
  const projectAOnly = tasks.filter((t) => t.projectId === 1); // rendered order: 1, 3, 5

  it("is the identity function when no filter is active (visibleTasks === allTasks)", () => {
    for (let i = 0; i <= tasks.length; i++) {
      expect(absoluteDropIndex(tasks, tasks, "ready", i)).toBe(i);
    }
  });

  it("maps a drop past the end of a filtered column to the end of the full column", () => {
    // projectAOnly has 3 rendered cards; dropping into the empty space below
    // them is index 3 in TaskColumn's own rendered list.
    expect(absoluteDropIndex(tasks, projectAOnly, "ready", 3)).toBe(tasks.length);
  });

  it("resolves a drop between two filtered cards to its position in the full column, with hidden tasks on both sides", () => {
    // visibleIndex 1 in [1, 3, 5] is task 3 — hidden task 2 precedes it and
    // hidden task 4 follows it in the full column.
    expect(absoluteDropIndex(tasks, projectAOnly, "ready", 1)).toBe(
      tasks.findIndex((t) => t.id === 3),
    );
  });

  // The discriminating case: reorder.ts's computeReorder excludes the
  // dragged item from its own bucket before splicing at targetIndex
  // (reorder.ts:50-53's bucketOf), so for a same-column drag where the
  // dragged card sits ABOVE the drop target, the "index in the full list
  // including the dragged item" and "index after the dragged item is
  // removed" differ by one. absoluteDropIndex must NOT correct for that —
  // its only job is to reproduce the index this drop would have had against
  // the full column. Verified here by equivalence: dragging task 1 (visible
  // index 0 under the project-A filter) onto task 5 (visible index 2, with
  // hidden tasks 2 and 4 both between them) must land the board in exactly
  // the state a direct, unfiltered drag of task 1 onto task 5 would.
  it("produces the same computeTaskReorder result as the equivalent unfiltered drag, dragged card above a target with hidden tasks between them", () => {
    const filteredIndex = absoluteDropIndex(tasks, projectAOnly, "ready", 2); // onto task 5
    const unfilteredIndex = tasks.findIndex((t) => t.id === 5); // same drop, no filter
    expect(filteredIndex).toBe(unfilteredIndex);

    const updates = computeTaskReorder(tasks, 1, "ready", filteredIndex);
    const byId = Object.fromEntries(updates.map((u) => [u.id, u]));
    expect(byId[2]).toEqual({ id: 2, status: "ready", boardOrder: 0 });
    expect(byId[3]).toEqual({ id: 3, status: "ready", boardOrder: 1 });
    expect(byId[4]).toEqual({ id: 4, status: "ready", boardOrder: 2 });
    expect(byId[5]).toEqual({ id: 5, status: "ready", boardOrder: 3 });
    expect(byId[1]).toEqual({ id: 1, status: "ready", boardOrder: 4 });
    // Task 6 doesn't move — no update emitted for it.
    expect(byId[6]).toBeUndefined();
    expect(updates).toHaveLength(5);
  });
});

describe("phone segments", () => {
  const counts = (over: Partial<Record<TaskStatus, number>> = {}): Record<TaskStatus, number> => ({
    backlog: 0,
    ready: 0,
    claimed: 0,
    in_progress: 0,
    reviewing: 0,
    done: 0,
    failed: 0,
    cancelled: 0,
    ...over,
  });
  const ALL: PhoneSegmentId[] = ["backlog", "ready", "active", "done"];

  it("covers every board status exactly once, Claimed having been folded away", () => {
    const statuses = PHONE_SEGMENTS.flatMap((s) => [...s.statuses]);
    expect(new Set(statuses).size).toBe(statuses.length);
    expect(statuses.sort()).toEqual(BOARD_COLUMNS.map((c) => c.id).sort());
  });

  it("counts a segment across its statuses", () => {
    const active = PHONE_SEGMENTS.find((s) => s.id === "active")!;
    const done = PHONE_SEGMENTS.find((s) => s.id === "done")!;
    expect(phoneSegmentCount(counts({ in_progress: 2, reviewing: 3, ready: 9 }), active)).toBe(5);
    expect(phoneSegmentCount(counts({ done: 1, failed: 4 }), done)).toBe(5);
  });

  it("opens on Active, then Ready, when they hold something", () => {
    expect(defaultPhoneSegment(counts({ reviewing: 1, ready: 2, backlog: 5 }), ALL)).toBe("active");
    expect(defaultPhoneSegment(counts({ ready: 2, backlog: 5 }), ALL)).toBe("ready");
  });

  it("falls back to the first non-empty segment, else Ready", () => {
    expect(defaultPhoneSegment(counts({ done: 2, failed: 1 }), ALL)).toBe("done");
    expect(defaultPhoneSegment(counts({ backlog: 1 }), ALL)).toBe("backlog");
    expect(defaultPhoneSegment(counts(), ALL)).toBe("ready");
  });

  it("only offers segments it was given (Hide done removes Done)", () => {
    const noDone: PhoneSegmentId[] = ["backlog", "ready", "active"];
    expect(defaultPhoneSegment(counts({ done: 4 }), noDone)).toBe("ready");
    expect(defaultPhoneSegment(counts({ done: 4, backlog: 1 }), noDone)).toBe("backlog");
    expect(defaultPhoneSegment(counts(), ["done"])).toBe("done");
  });
});

describe("Claimed folded into In progress (#2841)", () => {
  it("BOARD_COLUMNS is every column except Claimed, in order", () => {
    expect(BOARD_COLUMNS.map((c) => c.id)).toEqual([
      "backlog",
      "ready",
      "in_progress",
      "reviewing",
      "done",
      "failed",
      "cancelled",
    ]);
  });

  it("labels the withdrawn status Cancelled", () => {
    expect(statusLabel("cancelled")).toBe("Cancelled");
  });

  it("shows a claimed task in the In progress column and every other status in its own", () => {
    expect(boardColumnOf("claimed")).toBe("in_progress");
    for (const status of [
      "backlog",
      "ready",
      "in_progress",
      "reviewing",
      "done",
      "failed",
    ] as const) {
      expect(boardColumnOf(status)).toBe(status);
    }
  });

  it("lists running tasks before queued ones, each group in boardOrder", () => {
    const tasks = [
      makeTask({ id: 1, status: "claimed", boardOrder: 0 }),
      makeTask({ id: 2, status: "in_progress", boardOrder: 9 }),
      makeTask({ id: 3, status: "claimed", boardOrder: 1 }),
      makeTask({ id: 4, status: "in_progress", boardOrder: 2 }),
      makeTask({ id: 5, status: "ready" }),
    ];
    expect(boardColumnTasks(tasks, "in_progress").map((t) => t.id)).toEqual([4, 2, 1, 3]);
    expect(boardColumnTasks(tasks, "ready").map((t) => t.id)).toEqual([5]);
  });

  it("folds the claimed count into In progress", () => {
    const counts = {
      backlog: 1,
      ready: 2,
      claimed: 3,
      in_progress: 4,
      reviewing: 5,
      done: 6,
      failed: 7,
      cancelled: 8,
    };
    expect(foldClaimedCounts(counts)).toEqual({ ...counts, claimed: 0, in_progress: 7 });
  });
});

// #3014 — the phone board's dots and its opening lane.
describe("phoneSegmentsNeedingYou", () => {
  const needs = (t: Task) => t.title === "needs";
  it("maps each task needing you to its lane, Claimed into Active", () => {
    const set = phoneSegmentsNeedingYou(
      [
        makeTask({ id: 1, status: "claimed", title: "needs" }),
        makeTask({ id: 2, status: "failed", title: "needs" }),
        makeTask({ id: 3, status: "ready", title: "fine" }),
      ],
      needs,
    );
    expect([...set].sort()).toEqual(["active", "done"]);
  });
  it("is empty when nothing needs you", () => {
    expect(phoneSegmentsNeedingYou([makeTask({ status: "ready" })], needs).size).toBe(0);
  });
});

describe("openingPhoneSegment", () => {
  const counts = Object.fromEntries(
    TASK_COLUMNS.map((c) => [c.id, c.id === "ready" ? 2 : c.id === "in_progress" ? 1 : 0]),
  ) as Record<TaskStatus, number>;
  const all: PhoneSegmentId[] = ["backlog", "ready", "active", "done"];
  it("opens on the first lane, in strip order, holding a task that needs you", () => {
    expect(openingPhoneSegment(counts, all, new Set<PhoneSegmentId>(["done", "ready"]))).toBe(
      "ready",
    );
  });
  it("skips a lane that is not offered", () => {
    expect(
      openingPhoneSegment(
        counts,
        ["backlog", "ready", "active"],
        new Set<PhoneSegmentId>(["done"]),
      ),
    ).toBe("active");
  });
  it("falls back to the usual default without one", () => {
    expect(openingPhoneSegment(counts, all, new Set())).toBe(defaultPhoneSegment(counts, all));
  });
});

describe("queuePositions", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");

  it("numbers claimed tasks first, then ready ones, each in board order", () => {
    const positions = queuePositions(
      [
        makeTask({ id: 1, status: "ready", boardOrder: 1 }),
        makeTask({ id: 2, status: "ready", boardOrder: 0 }),
        makeTask({ id: 3, status: "claimed", boardOrder: 9 }),
        makeTask({ id: 4, status: "in_progress", boardOrder: 0 }),
        makeTask({ id: 5, status: "backlog", boardOrder: 0 }),
      ],
      now,
    );
    expect([...positions]).toEqual([
      [3, 1],
      [2, 2],
      [1, 3],
    ]);
  });

  it("keeps the place of a task that only waits for a slot on a full host", () => {
    const failureReason = `${WORKER_SLOT_WAIT_PREFIX}dev-1`;
    const positions = queuePositions([makeTask({ id: 1, status: "claimed", failureReason })], now);
    expect(positions.get(1)).toBe(1);
  });

  it("gives no place to a task the sweeps would skip", () => {
    const past = new Date(now - 1000).toISOString();
    const future = new Date(now + 1000).toISOString();
    const positions = queuePositions(
      [
        makeTask({ id: 1, status: "ready", blockedState: "blocked" }),
        makeTask({ id: 2, status: "ready", blockedState: "unresolved" }),
        makeTask({ id: 3, status: "ready", rateLimitUntil: future }),
        makeTask({ id: 4, status: "ready", archivedAt: past }),
        makeTask({ id: 5, status: "ready", proposalState: "proposed" }),
        makeTask({ id: 6, status: "claimed", failureReason: "dispatch failed" }),
        makeTask({ id: 8, status: "claimed", blockedState: "blocked" }),
        makeTask({ id: 7, status: "ready", rateLimitUntil: past }),
      ],
      now,
    );
    expect([...positions]).toEqual([[7, 1]]);
  });
});

describe("queuePositions for a full project (#4215)", () => {
  it("keeps the place of a task waiting for a slot in its project", () => {
    const failureReason = PROJECT_SLOT_WAIT_DETAIL;
    const positions = queuePositions([makeTask({ id: 1, status: "claimed", failureReason })]);
    expect(positions.get(1)).toBe(1);
  });
});

describe("queuePositions for a project with auto-claim off (#4215)", () => {
  it("gives its ready tasks no place in line", () => {
    const off = makeTask({ id: 1, projectId: 1, status: "ready" });
    const on = makeTask({ id: 2, projectId: 2, status: "ready" });
    const positions = queuePositions([off, on], Date.now(), new Set([1]));
    expect([...positions]).toEqual([[2, 1]]);
  });
});

describe("boardColumnTasks with Sort by", () => {
  const ids = (tasks: Task[], column: TaskStatus, sort: TaskSort) =>
    boardColumnTasks(tasks, column, undefined, sort).map((t) => t.id);
  const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`;

  it.each([
    ["issue", "newest", [2, 3, 4, 1, 5]],
    ["issue", "oldest", [1, 3, 4, 2, 5]],
    ["time", "newest", [2, 3, 4, 1, 5]],
    ["time", "oldest", [1, 3, 4, 2, 5]],
  ] as const)(
    "sorts by %s, %s first: ties in queue order, missing values last",
    (by, dir, expected) => {
      const make = (id: number, n: number | null, boardOrder: number) =>
        makeTask({
          id,
          status: "ready",
          boardOrder,
          issueNumber: by === "issue" ? n : null,
          createdAt: by === "time" && n !== null ? at(n) : "",
        });
      const tasks = [make(1, 1, 0), make(2, 9, 1), make(3, 5, 2), make(4, 5, 3), make(5, null, 4)];
      expect(ids(tasks, "ready", { by, dir })).toEqual(expected);
    },
  );

  it("keeps proposals before the backlog and running tasks before queued ones", () => {
    const tasks = [
      makeTask({ id: 1, status: "backlog", issueNumber: 9 }),
      makeTask({ id: 2, status: "backlog", issueNumber: 1, proposalState: "proposed" }),
      makeTask({ id: 3, status: "backlog", issueNumber: null, proposalState: "proposed" }),
      makeTask({ id: 4, status: "claimed", issueNumber: 30 }),
      makeTask({ id: 5, status: "claimed", issueNumber: 40 }),
      makeTask({ id: 6, status: "in_progress", issueNumber: 2 }),
      makeTask({ id: 7, status: "in_progress", issueNumber: 3 }),
    ];
    const sort: TaskSort = { by: "issue", dir: "newest" };
    expect(ids(tasks, "backlog", sort)).toEqual([2, 3, 1]);
    expect(ids(tasks, "in_progress", sort)).toEqual([7, 6, 5, 4]);
  });

  it("replaces the unblocks order, and leaves it alone in queue order", () => {
    const tasks = [
      makeTask({ id: 1, status: "ready", boardOrder: 1, issueNumber: 1 }),
      makeTask({ id: 2, status: "ready", boardOrder: 0, issueNumber: 2 }),
    ];
    const unblocks = new Map([[1, 5]]);
    const order = (sort?: TaskSort) =>
      boardColumnTasks(tasks, "ready", unblocks, sort).map((t) => t.id);
    expect(order()).toEqual([1, 2]);
    expect(order(QUEUE_ORDER)).toEqual([1, 2]);
    expect(order({ by: "issue", dir: "newest" })).toEqual([2, 1]);
    expect(ids(tasks, "ready", QUEUE_ORDER)).toEqual([2, 1]);
  });

  it("reads an unknown stored sort as queue order", () => {
    expect(readTaskSort("title", "sideways")).toEqual(QUEUE_ORDER);
    expect(readTaskSort("time", "oldest")).toEqual({ by: "time", dir: "oldest" });
  });

  it.each([
    ["backlog", "createdAt"],
    ["ready", "createdAt"],
    ["claimed", "queuedAt"],
    ["in_progress", "claimedAt"],
    ["reviewing", "reviewingAt"],
    ["done", "completedAt"],
    ["failed", "createdAt"],
    ["cancelled", "completedAt"],
  ] as const)("measures the time in %s from %s", (status, field) => {
    const task = makeTask({
      status,
      createdAt: at(1),
      queuedAt: at(2),
      claimedAt: at(3),
      reviewingAt: at(4),
      completedAt: at(5),
    });
    expect(statusTimestamp(task)).toBe(task[field]);
  });
});

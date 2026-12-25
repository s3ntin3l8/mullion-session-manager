import { describe, it, expect, vi } from "vitest";
import { planPlacement, queueOrder, type QueueTask } from "../../src/shared/task-queue-order.js";

function task(id: number, overrides: Partial<QueueTask> = {}): QueueTask {
  return {
    id,
    status: "ready",
    boardOrder: id,
    body: null,
    issueNumber: id,
    htmlUrl: `https://github.com/Owner/Repo/issues/${id}`,
    dependencyCount: 0,
    blockers: [],
    doNextAt: null,
    placedByHand: false,
    ...overrides,
  };
}

/** Blocked by the given issue numbers of owner/repo. */
const waits = (...numbers: number[]): Partial<QueueTask> => ({
  dependencyCount: numbers.length,
  blockers: numbers.map((number) => ({ owner: "owner", repo: "repo", number })),
});

const ids = (tasks: QueueTask[]) => {
  const places = queueOrder(tasks);
  return [...tasks]
    .sort((a, b) => places.get(a.id)!.rank - places.get(b.id)!.rank)
    .map((t) => t.id);
};

describe("queueOrder", () => {
  it("orders rows from before the migration by unblocks, boardOrder, then id", () => {
    const rows = [
      task(3, { boardOrder: 0 }),
      task(1, { boardOrder: 2 }),
      task(2, { boardOrder: 2 }),
      task(4, { boardOrder: 9 }),
      task(10, { boardOrder: 20, ...waits(4) }),
    ];
    expect(ids(rows)).toEqual([4, 3, 1, 2, 10]);
  });

  it("applies each step over the ones below it", () => {
    const rows = [
      task(1, { body: "Priority: low", doNextAt: 5 }),
      task(2, { body: "priority: HIGH" }),
      task(3, { placedByHand: true, boardOrder: 99 }),
      task(4),
      task(5),
      task(6, { body: "Priority: low", placedByHand: true }),
      task(7, waits(5)),
    ];
    expect(ids(rows)).toEqual([1, 2, 3, 5, 4, 7, 6]);
  });

  it("orders hand-placed tasks by boardOrder alone", () => {
    const rows = [
      task(1, { placedByHand: true, boardOrder: 2 }),
      task(2, { placedByHand: true, boardOrder: 1 }),
      task(3, waits(1)),
    ];
    expect(ids(rows)).toEqual([2, 1, 3]);
  });

  it("puts the earlier mark first, each behind the chain it waits for", () => {
    const rows = [
      task(1),
      task(2, { doNextAt: 20 }),
      task(3),
      task(4, waits(3)),
      task(5, { doNextAt: 10, ...waits(4) }),
    ];
    expect(ids(rows)).toEqual([3, 4, 5, 2, 1]);
    const places = queueOrder(rows);
    expect([3, 4, 5, 2, 1].map((id) => places.get(id)!.doNextFor)).toEqual([5, 5, 5, 2, null]);
  });

  it("ranks a blocker shared by two marks with the earlier one", () => {
    const rows = [
      task(1),
      task(2, { doNextAt: 20, ...waits(1) }),
      task(3, { doNextAt: 10, ...waits(1) }),
    ];
    expect(ids(rows)).toEqual([1, 3, 2]);
    expect(queueOrder(rows).get(1)!.doNextFor).toBe(3);
  });

  it("ends on a cycle", () => {
    const rows = [task(1, waits(2)), task(2, waits(1)), task(3, { doNextAt: 1, ...waits(1) })];
    expect(ids(rows)).toEqual([2, 1, 3]);
  });

  it("names the Backlog task a marked one waits for", () => {
    const rows = [
      task(1, { status: "backlog" }),
      task(2, waits(1)),
      task(3, { doNextAt: 1, ...waits(2) }),
    ];
    expect(queueOrder(rows).get(3)!.waitsInBacklog).toBe(1);
  });

  it("ignores a stale blocker list, another repo's issue and itself", () => {
    const rows = [
      task(1),
      task(2, { htmlUrl: "https://github.com/owner/other/issues/2" }),
      task(3, { doNextAt: 1, ...waits(2, 3) }),
      task(4, { doNextAt: 2, ...waits(1), dependencyCount: 0 }),
    ];
    expect(ids(rows)).toEqual([3, 4, 1, 2]);
  });

  it("reports an unknown Priority: value", () => {
    const onInvalid = vi.fn();
    queueOrder([task(1, { body: "Priority: urgent" })], onInvalid);
    expect(onInvalid).toHaveBeenCalledWith(1, "urgent");
  });

  it("stays linear over 600 tasks in one chain", () => {
    const rows = Array.from({ length: 600 }, (_, i) =>
      task(i + 1, i === 599 ? { doNextAt: 1, ...waits(i) } : i ? waits(i) : {}),
    );
    expect(ids(rows).slice(0, 2)).toEqual([1, 2]);
  });
});

describe("planPlacement", () => {
  const column = [
    task(1, { body: "Priority: high" }),
    task(2),
    task(3),
    task(4),
    task(5, { body: "Priority: low" }),
  ];
  const plan = (taskId: number, target: Parameters<typeof planPlacement>[3]) =>
    planPlacement(column, queueOrder(column), taskId, target);

  it("places the card and the ones above it in its group", () => {
    expect(plan(4, { beforeTaskId: 3 })).toEqual({
      writes: [
        { id: 2, boardOrder: 0 },
        { id: 4, boardOrder: 1 },
      ],
      notice: null,
    });
  });

  it("keeps a card inside its group and says why", () => {
    expect(plan(5, { beforeTaskId: 2 })!.notice).toBe("Priority: low stays below normal tasks");
    expect(plan(1, {})!.notice).toBeNull();
    expect(plan(1, { afterTaskId: 3 })!.notice).toBe("Priority: high stays above normal tasks");
  });

  it("is null when the neighbour has left the column", () => {
    expect(plan(2, { beforeTaskId: 99 })).toBeNull();
  });

  it("leaves a marked card where its mark puts it", () => {
    const marked = [task(1, { doNextAt: 1 }), task(2)];
    expect(planPlacement(marked, queueOrder(marked), 1, {})!.writes).toEqual([]);
    expect(planPlacement(marked, queueOrder(marked), 2, { beforeTaskId: 1 })!.notice).toBe(
      "Priority: normal stays below Do next tasks",
    );
  });
});

// #4490 — project priority and epic marks in the queue order.
import { describe, expect, it } from "vitest";
import { planPlacement, queueOrder, type QueueTask } from "../../src/shared/task-queue-order.js";

function task(id: number, overrides: Partial<QueueTask> = {}): QueueTask {
  return {
    id,
    status: "ready",
    boardOrder: id,
    body: null,
    issueNumber: id,
    htmlUrl: `https://github.com/o/r/issues/${id}`,
    dependencyCount: 0,
    blockers: [],
    doNextAt: null,
    placedByHand: false,
    ...overrides,
  };
}

const inEpic = (at: number | null): Partial<QueueTask> => ({
  parentIssueRepo: "O/R",
  parentIssueNumber: 100,
  epicDoNextAt: at,
});

const ids = (tasks: QueueTask[]) => {
  const places = queueOrder(tasks);
  return [...tasks]
    .sort((a, b) => places.get(a.id)!.rank - places.get(b.id)!.rank)
    .map((t) => t.id);
};

describe("project priority", () => {
  it("orders by Priority: first, then by the project's priority", () => {
    const levels = ["high", "normal", "low"];
    const all = levels.flatMap((own, i) =>
      levels.map((project, j) =>
        task(i * 3 + j + 1, { body: `Priority: ${own}`, projectPriority: project }),
      ),
    );
    // Positions are given in reverse, so only the two priorities can sort them.
    const reversed = all.map((t) => ({ ...t, boardOrder: 100 - t.id })).reverse();
    expect(ids(reversed)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("ranks a project's priority above positions placed by hand", () => {
    expect(
      ids([task(1, { placedByHand: true }), task(2, { projectPriority: "high", boardOrder: 9 })]),
    ).toEqual([2, 1]);
  });

  it("keeps a drop inside the same project priority, and says why", () => {
    const column = [
      task(1, { projectPriority: "high" }),
      task(2),
      task(3),
      task(4, { projectPriority: "low" }),
    ];
    const places = queueOrder(column);
    const up = planPlacement(column, places, 3, { beforeTaskId: 1 })!;
    expect(up.notice).toBe("Project priority normal stays below tasks of high priority projects");
    expect(up.writes.map((w) => w.id)).toEqual([3]);
    const down = planPlacement(column, places, 2, { afterTaskId: 4 })!;
    expect(down.notice).toBe("Project priority normal stays above tasks of low priority projects");
  });
});

describe("a marked epic", () => {
  it("ranks its Ready and queued tasks, and what they wait for, at the epic's time", () => {
    const all = [
      task(1),
      // Outside the epic, needed by 3.
      task(2),
      task(3, {
        ...inEpic(50),
        dependencyCount: 1,
        blockers: [{ owner: "o", repo: "r", number: 2 }],
      }),
      task(4, { ...inEpic(50), status: "claimed" }),
      task(5, { ...inEpic(50), status: "backlog" }),
    ];
    const places = queueOrder(all);
    expect(ids(all)).toEqual([2, 3, 4, 1, 5]);
    expect(places.get(2)).toMatchObject({ doNextFor: 3, doNextEpic: "o/r#100" });
    expect(places.get(4)).toMatchObject({ doNextFor: 4, doNextEpic: "o/r#100" });
    expect(places.get(5)).toMatchObject({ doNextFor: null, doNextEpic: null });
  });

  it("leaves a task marked by itself its own time, earlier or later", () => {
    const all = [
      task(1, inEpic(50)),
      task(2, { ...inEpic(50), doNextAt: 90 }),
      task(3, { ...inEpic(50), doNextAt: 10 }),
      task(4, { doNextAt: 70 }),
    ];
    expect(ids(all)).toEqual([3, 1, 4, 2]);
    expect(queueOrder(all).get(3)!.doNextEpic).toBeNull();
  });

  it("takes in a task added later, keeping the normal order among its tasks", () => {
    const before = [task(1, inEpic(50)), task(2, inEpic(50)), task(9)];
    const after = [...before, task(3, { ...inEpic(50), body: "Priority: high" })];
    expect(ids(after)).toEqual([3, 1, 2, 9]);
  });

  // Field reads rather than a clock: a lookup that scans the list for each task
  // reads hundreds of thousands, however loaded the host is.
  it("stays linear over 600 open tasks of one marked epic in a chain", () => {
    let reads = 0;
    const all = Array.from({ length: 600 }, (_, i) => {
      const row = task(i + 1, {
        ...inEpic(50),
        ...(i > 0 ? { dependencyCount: 1, blockers: [{ owner: "o", repo: "r", number: i }] } : {}),
      });
      return new Proxy(row, {
        get: (target, key: keyof QueueTask) => {
          reads++;
          return target[key];
        },
      });
    });
    const places = queueOrder(all);
    expect(places.size).toBe(600);
    expect(places.get(600)).toMatchObject({ doNextEpic: "o/r#100" });
    expect(reads).toBeLessThan(600 * 100);
  });
});

import { describe, it, expect, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { claimOrderFromDb, readQueuePlaces } from "../../src/services/task-claim-order.js";
import fs from "node:fs";

// The order itself is test/shared/task-queue-order.test.ts.
describe("claim order from the database", () => {
  it("does not read the database when there is nothing to sort", () => {
    const select = vi.fn();
    const app = { db: { select } } as unknown as FastifyInstance;
    expect(claimOrderFromDb(app, [])).toEqual([]);
    expect(select).not.toHaveBeenCalled();
  });

  it("says once that further unknown Priority: warnings are suppressed", () => {
    const warn = vi.fn();
    let rows: object[] = [];
    const query = { from: () => query, where: () => query, all: () => rows };
    const app = { db: { select: () => query }, log: { warn } } as unknown as FastifyInstance;
    rows = Array.from({ length: 1002 }, (_, i) => ({
      id: i + 1,
      status: "ready",
      boardOrder: 0,
      body: "Priority: urgent",
    }));
    readQueuePlaces(app);
    readQueuePlaces(app);

    expect(warn).toHaveBeenCalledTimes(1001);
    expect(warn).toHaveBeenLastCalledWith(
      "[task-claim-order] further unknown Priority: warnings suppressed",
    );
  });
});

interface SharedTask {
  id: number;
  status: string;
  boardOrder: number;
  body?: string;
  blockedBy?: number[];
  doNextAt?: string;
  placedByHand?: boolean;
}
const shared = JSON.parse(
  fs.readFileSync(new URL("../fixtures/queue-order.json", import.meta.url), "utf8"),
) as { tasks: SharedTask[]; ready: number[]; claimed: number[] };

describe("the order the server and the board share", () => {
  it.each(["ready", "claimed"] as const)("claims the %s tasks in the shared order", (status) => {
    const rows = shared.tasks.map((t) => ({
      id: t.id,
      status: t.status,
      boardOrder: t.boardOrder,
      body: t.body ?? null,
      issueNumber: t.id,
      htmlUrl: `https://github.com/o/r/issues/${t.id}`,
      dependencyCount: t.blockedBy?.length ?? 0,
      blockedBy: JSON.stringify(
        (t.blockedBy ?? []).map((number) => ({
          owner: "o",
          repo: "r",
          number,
          title: "t",
          htmlUrl: null,
        })),
      ),
      doNextAt: t.doNextAt ? new Date(t.doNextAt) : null,
      placedByHand: t.placedByHand ?? false,
    }));
    const query = { from: () => query, where: () => query, all: () => rows };
    const app = { db: { select: () => query }, log: {} } as unknown as FastifyInstance;
    const wanted = rows.filter((r) => r.status === status).map((r) => ({ id: r.id }));
    expect(claimOrderFromDb(app, wanted).map((t) => t.id)).toEqual(shared[status]);
  });
});

import { describe, it, expect, vi } from "vitest";
import { claimOrder, type ClaimOrderRow } from "../../src/services/task-claim-order.js";

function row(id: number, overrides: Partial<ClaimOrderRow> = {}): ClaimOrderRow {
  return {
    id,
    boardOrder: 0,
    body: null,
    issueNumber: id,
    htmlUrl: `https://github.com/Owner/Repo/issues/${id}`,
    ...overrides,
  };
}

/** An open task blocked by the given issue numbers of owner/repo. */
function waiting(id: number, ...numbers: number[]) {
  return {
    id,
    dependencyCount: numbers.length,
    blockedBy: JSON.stringify(
      numbers.map((number) => ({
        owner: "owner",
        repo: "repo",
        number,
        title: "t",
        htmlUrl: null,
      })),
    ),
  };
}

const ids = (rows: ClaimOrderRow[], openTasks: ReturnType<typeof waiting>[] = []) =>
  claimOrder(rows, { openTasks }).map((r) => r.id);

describe("claimOrder", () => {
  it("falls back to id when nothing tells the rows apart", () => {
    expect(ids([row(3), row(1), row(2)])).toEqual([1, 2, 3]);
  });

  it("puts the task that unblocks the most first", () => {
    const openTasks = [waiting(10, 2, 3), waiting(11, 3)];
    expect(ids([row(1), row(2), row(3)], openTasks)).toEqual([3, 2, 1]);
  });

  it("lets boardOrder win over the unblocks count", () => {
    const rows = [row(1, { boardOrder: 1 }), row(2, { boardOrder: 2 })];
    expect(ids(rows, [waiting(10, 2)])).toEqual([1, 2]);
  });

  it("puts Priority: high before, and low after, both boardOrder and unblocks", () => {
    const rows = [
      row(1, { body: "Priority: low" }),
      row(2),
      row(3, { boardOrder: 9, body: "priority: HIGH" }),
      row(4, { boardOrder: 5, body: "Priority: high" }),
    ];
    expect(ids(rows, [waiting(10, 1, 2)])).toEqual([4, 3, 2, 1]);
  });

  it.each([
    ["inside a fence", "```\nPriority: high\n```"],
    ["unknown", "Priority: urgent"],
  ])("ignores a Priority: line that is %s", (_name, body) => {
    expect(ids([row(1), row(2, { body })])).toEqual([1, 2]);
  });

  it("takes the first Priority: line and reports an unknown value", () => {
    const onInvalidPriority = vi.fn();
    const rows = [row(1), row(2, { body: "Priority: urgent\nPriority: high" })];
    expect(claimOrder(rows, { openTasks: [], onInvalidPriority }).map((r) => r.id)).toEqual([1, 2]);
    expect(onInvalidPriority).toHaveBeenCalledWith(2, "urgent");
  });

  it("counts neither itself, a stale blockedBy, nor another repo's issue", () => {
    const elsewhere = row(2, { htmlUrl: "https://github.com/owner/other/issues/2" });
    const openTasks = [waiting(3, 3), { ...waiting(10, 3), dependencyCount: 0 }, waiting(11, 2)];
    expect(ids([row(1), elsewhere, row(3)], openTasks)).toEqual([1, 2, 3]);
  });
});

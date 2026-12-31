import { describe, expect, it } from "vitest";
import { makeTask } from "../test/fixtures.js";
import { actionTargets } from "./taskBatch.js";

const ctx = { projects: [], settings: null, taskMasterEnabled: true, multiHost: true };

describe("batch targets after the claim (#4624)", () => {
  const selected = [
    makeTask({ id: 1, status: "in_progress" }),
    makeTask({ id: 2, status: "in_progress" }),
    makeTask({ id: 3, status: "reviewing" }),
    makeTask({ id: 4, status: "reviewing", reviewInFlight: true }),
    makeTask({ id: 5, status: "done" }),
    makeTask({ id: 6, status: "backlog" }),
  ];
  const ids = (kind: Parameters<typeof actionTargets>[0]) =>
    actionTargets(kind, selected, ctx).map((t) => t.id);

  it("sets the reviewer where it is still editable", () => {
    expect(ids("reviewer")).toEqual([1, 2, 3, 6]);
  });

  it.each(["worker", "host"] as const)("keeps %s locked once started", (kind) => {
    expect(ids(kind)).toEqual([6]);
  });
});

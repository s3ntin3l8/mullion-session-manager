import { describe, expect, it } from "vitest";
import { makeTask } from "../test/fixtures.js";
import { columnItems } from "./taskLanes.js";
import {
  pruneSelection,
  selectRange,
  selectableIds,
  shownColumnIds,
  toggleSelected,
  withSelected,
} from "./taskSelection.js";

const set = (...ids: number[]) => new Set(ids);

describe("taskSelection", () => {
  it("toggles one task", () => {
    expect(toggleSelected(set(1), 2)).toEqual(set(1, 2));
    expect(toggleSelected(set(1, 2), 1)).toEqual(set(2));
  });

  it("selects the range in either direction, keeping the rest", () => {
    expect(selectRange(set(9), [1, 2, 3, 4], 2, 4)).toEqual(set(9, 2, 3, 4));
    expect(selectRange(set(), [1, 2, 3, 4], 3, 1)).toEqual(set(1, 2, 3));
  });

  it("adds only the clicked card when the anchor is in another column", () => {
    expect(selectRange(set(7), [1, 2, 3], 7, 3)).toEqual(set(7, 3));
    expect(selectRange(set(), [1, 2, 3], null, 2)).toEqual(set(2));
  });

  it("shows a closed stack's cards to no range, but Select all takes them", () => {
    const url = "https://github.com/o/r/issues/5";
    const blockers = [{ owner: "o", repo: "r", number: 5, title: "b", htmlUrl: url }];
    const tasks = [
      makeTask({ id: 1 }),
      makeTask({ id: 2, blockedState: "blocked", blockers, boardOrder: 1 }),
      makeTask({ id: 3, blockedState: "blocked", blockers, boardOrder: 2 }),
      makeTask({ id: 4, blockedState: "blocked", blockers, boardOrder: 3 }),
    ];
    const items = columnItems(tasks);
    const stack = items.find((i) => i.kind === "stack")!;
    expect(shownColumnIds(items, new Set())).toEqual([1]);
    expect(shownColumnIds(items, new Set([stack.kind === "stack" ? stack.key : ""]))).toEqual([
      1, 2, 3, 4,
    ]);
    expect(withSelected(set(), [...selectableIds(tasks, false)], true)).toEqual(set(1, 2, 3, 4));
  });

  it("leaves out the columns that Hide done folds", () => {
    const tasks = [
      makeTask({ id: 1 }),
      makeTask({ id: 2, status: "done" }),
      makeTask({ id: 3, status: "failed" }),
      makeTask({ id: 4, status: "cancelled" }),
    ];
    expect(selectableIds(tasks, true)).toEqual(set(1));
    expect(selectableIds(tasks, false)).toEqual(set(1, 2, 3, 4));
  });

  it("drops tasks a filter change hides, and keeps the same set otherwise", () => {
    const selected = set(1, 2);
    expect(pruneSelection(selected, set(2, 3))).toEqual(set(2));
    expect(pruneSelection(selected, set(1, 2, 3))).toBe(selected);
  });
});

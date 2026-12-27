// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { LayoutConflictBanner } from "./LayoutConflictBanner.js";

const resolveLayoutConflict = vi.fn();

vi.mock("./store/index.js", () => ({
  useDashboardStore: (selector: (s: unknown) => unknown) =>
    selector({
      layoutConflicts: { 1: {} },
      workspaces: [
        { id: 1, name: "Build" },
        { id: 2, name: "Other" },
      ],
      resolveLayoutConflict,
    }),
}));

describe("LayoutConflictBanner", () => {
  it("names the refused workspace and passes on the choice", () => {
    render(<LayoutConflictBanner />);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toContain('"Build" was changed');
    fireEvent.click(screen.getByText("Load that version"));
    fireEvent.click(screen.getByText("Keep mine"));
    expect(resolveLayoutConflict.mock.calls).toEqual([
      [1, "load"],
      [1, "keep"],
    ]);
  });
});

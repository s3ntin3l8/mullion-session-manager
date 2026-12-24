import { describe, it, expect } from "vitest";
import { parseConventionalTitle } from "./conventionalTitle.js";

describe("parseConventionalTitle", () => {
  it("reads type, scope, the breaking mark and the summary", () => {
    expect(parseConventionalTitle("feat(tasks)!: add filters")).toEqual({
      type: "feat",
      scope: "tasks",
      breaking: true,
      summary: "add filters",
    });
  });

  it("takes a title without a scope, ignoring case", () => {
    expect(parseConventionalTitle("FIX: Focus loss")).toEqual({
      type: "fix",
      scope: null,
      breaking: false,
      summary: "Focus loss",
    });
    expect(parseConventionalTitle("Docs(UIUX): x")?.scope).toBe("uiux");
  });

  it.each([
    "Fix focus loss",
    "design(tasks): an unknown type",
    "feat(tasks) no colon",
    "feat:no space",
    "feat: ",
    "WIP: palette",
    "",
  ])("returns null for %j", (title) => {
    expect(parseConventionalTitle(title)).toBeNull();
  });
});

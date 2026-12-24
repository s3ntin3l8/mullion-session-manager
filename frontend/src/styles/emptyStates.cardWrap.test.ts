import { describe, expect, it } from "vitest";

// import.meta.glob rather than node:fs, as taskBoard.metaRow.test.ts does (browser-only tsconfig).
const files = import.meta.glob("./empty-states.css", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;
const css = files["./empty-states.css"];

// jsdom has no layout, so this pins the CSS contract that lets a long path wrap inside a task
// card (#4365); the rendered result is covered by the `tasks-overlap-hold` visual scene.

/** The declarations of every rule whose selector list names `selector` exactly. */
function declarations(selector: string): string {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selectors]) => selectors.split(",").some((s) => s.trim() === selector))
    .map(([, , body]) => body)
    .join("");
}

describe("task card long words", () => {
  it.each([
    ".task-card-meta-context",
    ".task-card-blocked-strip",
    ".task-card-hint",
    ".task-card-dispatch-reason",
    ".task-card-review-round",
    ".task-card-proposal",
  ])("%s breaks them", (selector) => {
    expect(declarations(selector)).toMatch(/overflow-wrap:\s*anywhere/);
  });
  it("keeps the dispatch reason complete, with its icon on the first line", () => {
    const reason = declarations(".task-card-dispatch-reason");
    expect(reason).not.toMatch(/text-overflow|nowrap/);
    expect(reason).toMatch(/align-items:\s*flex-start/);
    expect(declarations(".task-card-dispatch-reason svg")).toMatch(/flex-shrink:\s*0/);
    expect(declarations(".task-card-blocked-strip svg")).toMatch(/flex-shrink:\s*0/);
  });
});

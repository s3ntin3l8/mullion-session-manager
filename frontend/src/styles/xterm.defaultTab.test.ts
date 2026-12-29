import { describe, expect, it } from "vitest";

// import.meta.glob rather than node:fs, as taskBoard.metaRow.test.ts does (browser-only tsconfig).
const files = import.meta.glob("./xterm.css", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;
const css = files["./xterm.css"]!;

// jsdom has no layout, so this pins the CSS contract that keeps a default
// tab's close button inside a tab narrower than its title.
describe("the default tab with a long title", () => {
  it("shrinks the title to an ellipsis", () => {
    const rule = css.match(/\.cmux-root \.dv-default-tab-content \{[^}]*\}/)?.[0];
    expect(rule).toMatch(/min-width:\s*0;/);
    expect(rule).toMatch(/overflow:\s*hidden;/);
    expect(rule).toMatch(/text-overflow:\s*ellipsis;/);
  });

  it("never shrinks the close button", () => {
    const rule = css.match(/\.cmux-root \.dv-default-tab-action \{[^}]*\}/)?.[0];
    expect(rule).toMatch(/flex-shrink:\s*0;/);
  });
});

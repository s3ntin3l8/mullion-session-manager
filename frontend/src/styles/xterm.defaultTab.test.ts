import { describe, expect, it } from "vitest";

// import.meta.glob rather than node:fs, as taskBoard.metaRow.test.ts does (browser-only tsconfig).
const files = import.meta.glob(["./xterm.css", "./terminal.css"], {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;
// A rule quoted in a comment is not a rule.
const uncomment = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");
// Without its @media blocks: these rules must apply on desktop too.
const css = uncomment(files["./xterm.css"]!).replace(
  /@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g,
  "",
);
const terminalCss = uncomment(files["./terminal.css"]!);

// jsdom has no layout, so this pins the CSS contract that keeps a default
// tab's close button inside a tab narrower than its title.
describe("the default tab with a long title", () => {
  it("shrinks the title to an ellipsis", () => {
    const rule = css.match(/\.cmux-root \.dv-default-tab-content \{[^}]*\}/)?.[0];
    expect(rule).toMatch(/min-width:\s*0;/);
    expect(rule).toMatch(/overflow:\s*hidden;/);
    expect(rule).toMatch(/text-overflow:\s*ellipsis;/);
  });

  // In the header the close button is GuardedTab's own, over a slot in the tab.
  it("never shrinks the close button's slot, and sizes it for touch", () => {
    const rule = terminalCss.match(/\.guarded-tab-slot \{[^}]*\}/)?.[0];
    expect(rule).toMatch(/width:\s*19px;/);
    expect(rule).toMatch(/flex-shrink:\s*0;/);
    const coarse = terminalCss.match(
      /@media \(pointer: coarse\) \{\s*\.guarded-tab-slot \{[^}]*\}/,
    )?.[0];
    expect(coarse).toMatch(/width:\s*27px;/);
    expect(terminalCss).toMatch(/\.guarded-tab-close button \{[^}]*pointer-events:\s*auto;/);
  });

  // The overflow menu has no header row, so dockview's own button is used.
  it("never shrinks the close button in the overflow menu", () => {
    const rule = css.match(/\.cmux-root \.dv-default-tab-action \{[^}]*\}/)?.[0];
    expect(rule).toMatch(/flex-shrink:\s*0;/);
  });
});

import { describe, expect, it } from "vitest";

// import.meta.glob rather than node:fs, as taskBoard.metaRow.test.ts does.
const files = import.meta.glob("./{tablet,index}.css", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;

// #4271: jsdom has no layout, so pin the contract.
describe("Tasks sidebar search touch floor (#4271)", () => {
  it("is 44px tall with 16px text under a coarse pointer", () => {
    const css = files["./tablet.css"]!;
    expect(css).toMatch(
      /@media \(pointer: coarse\) \{(?:(?!@media)[\s\S])*?\.tasks-sidebar-search \.ui-input \{\s*min-height: 44px;\s*font-size: 1rem;/,
    );
  });

  it("loads after .ui-input.small, which has the same specificity", () => {
    const barrel = files["./index.css"]!;
    expect(barrel.indexOf('"./tablet.css"')).toBeGreaterThan(barrel.indexOf('"./modals.css"'));
  });
});

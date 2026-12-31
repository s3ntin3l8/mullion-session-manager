// @vitest-environment jsdom
// The grid the visual check reads off a terminal's DOM. Here because jsdom is
// installed for this workspace only.
import { describe, expect, it } from "vitest";
// @ts-expect-error -- an untyped script of the visual-check harness
import { readTerminalGrid } from "../../../scripts/demo/geometry.mjs";

function screenOf(rows: string[]) {
  const screen = document.createElement("div");
  screen.innerHTML = `<div class="xterm-rows">${rows.map((r) => `<div>${r}</div>`).join("")}</div>`;
  Object.defineProperty(screen, "offsetWidth", { value: 640 });
  for (const span of screen.querySelectorAll("span")) {
    // 8px cells; a wide or symbol run would not measure one.
    const width = span.textContent!.length * (/^[ -~]+$/.test(span.textContent!) ? 8 : 16);
    span.getBoundingClientRect = () => ({ width }) as DOMRect;
  }
  return screen;
}

describe("readTerminalGrid", () => {
  it("counts the rows, and the columns from the longest plain-text run", () => {
    const rows = ["<span>$ ls</span>", "<span>────────────</span><span>total 12</span>", ""];
    expect(readTerminalGrid(screenOf(rows))).toEqual({ cols: 80, rows: 3 });
  });

  it("is null when no run measures a cell", () => {
    expect(readTerminalGrid(screenOf(["<span>──</span>", ""]))).toBeNull();
  });
});

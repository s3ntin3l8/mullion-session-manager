import { describe, it, expect } from "vitest";
import type { IBuffer, IBufferLine, Terminal } from "@xterm/xterm";
import { SCREEN_SEPARATOR, bufferToText, scrollbackSnapshot } from "./terminalBufferText.js";

function fakeBuffer(rows: [string, boolean][]): IBuffer {
  return {
    length: rows.length,
    getLine: (i: number) =>
      rows[i]
        ? ({
            isWrapped: rows[i][1],
            translateToString: (trimRight?: boolean) =>
              trimRight ? rows[i][0].replace(/\s+$/, "") : rows[i][0],
          } as unknown as IBufferLine)
        : undefined,
  } as unknown as IBuffer;
}

// Minimal Terminal stub — scrollbackSnapshot reads only the two buffers.
function fakeTerm(normal: IBuffer, screen?: IBuffer): Terminal {
  const active = screen ? Object.assign(screen, { type: "alternate" }) : normal;
  return { buffer: { normal, active } } as unknown as Terminal;
}

describe("bufferToText", () => {
  it("rejoins soft-wrapped rows and trims trailing whitespace and blank lines", () => {
    const text = bufferToText(
      fakeBuffer([
        ["$ echo hello   ", false],
        ["hello", false],
        ["a very long line that wr", false],
        ["aps", true],
        ["", false],
        ["   ", false],
      ]),
    );
    expect(text).toBe("$ echo hello\nhello\na very long line that wraps");
  });

  it("keeps a space that sits in the last column of a wrapped row", () => {
    // "abcdefghi jkl" at 10 columns: the space is the 10th cell of row 1.
    expect(
      bufferToText(
        fakeBuffer([
          ["abcdefghi ", false],
          ["jkl       ", true],
        ]),
      ),
    ).toBe("abcdefghi jkl");
  });

  it("treats a wrapped first row as its own line", () => {
    expect(bufferToText(fakeBuffer([["x", true]]))).toBe("x");
  });

  it("returns an empty string for an empty buffer", () => {
    expect(bufferToText(fakeBuffer([]))).toBe("");
  });
});

describe("scrollbackSnapshot", () => {
  const history: [string, boolean][] = [
    ["$ echo hello", false],
    ["hello", false],
    ["$ ", false],
  ];
  const screen: [string, boolean][] = [
    ["Proceed? (y/N)", false],
    ["", false],
  ];

  it("is the normal buffer on the normal screen", () => {
    expect(scrollbackSnapshot(fakeTerm(fakeBuffer(history)))).toEqual({
      text: "$ echo hello\nhello\n$",
      screenOnly: false,
    });
  });

  it("is only the screen on the alternate screen with no history", () => {
    expect(scrollbackSnapshot(fakeTerm(fakeBuffer([["", false]]), fakeBuffer(screen)))).toEqual({
      text: "Proceed? (y/N)",
      screenOnly: true,
    });
  });

  it("is the history, a separator, then the screen", () => {
    expect(scrollbackSnapshot(fakeTerm(fakeBuffer(history), fakeBuffer(screen)))).toEqual({
      text: `$ echo hello\nhello\n$\n${SCREEN_SEPARATOR}\nProceed? (y/N)`,
      screenOnly: false,
    });
  });

  it("adds no separator for a blank screen", () => {
    expect(scrollbackSnapshot(fakeTerm(fakeBuffer(history), fakeBuffer([]))).text).toBe(
      "$ echo hello\nhello\n$",
    );
  });
});

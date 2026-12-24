import type { IBuffer, Terminal } from "@xterm/xterm";

/** The whole buffer (scrollback + screen) as plain text: soft-wrapped rows
 * are rejoined into their logical line, trailing whitespace on each line and
 * trailing blank lines are dropped. A row is only right-trimmed when the next
 * row doesn't continue it — a space sitting in the last column of a wrapped
 * row is real content (`"abcdefghi jkl"` at 10 columns). */
export function bufferToText(buffer: IBuffer): string {
  const lines: string[] = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const continuesOnNextRow = buffer.getLine(i + 1)?.isWrapped === true;
    const text = line.translateToString(!continuesOnNextRow);
    if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines.map((l) => l.replace(/\s+$/, "")).join("\n");
}

/** Between the normal buffer's history and the alternate screen under it. */
export const SCREEN_SEPARATOR = "──── current screen ────";

/** What the copy sheet shows for a terminal.
 *
 * On the normal screen that is the NORMAL buffer: the inline transcript and
 * its scrollback. While the program is on the alternate screen there are two
 * places the text can be. A dialog, pager or editor opened over an inline
 * transcript (Codex's question dialog, vim) leaves that transcript in
 * `term.buffer.normal`; a program that runs fullscreen all along never writes
 * there, and all there is to read is `term.buffer.active`. So the text is the
 * history, if any, followed by the visible screen.
 *
 * `screenOnly` says there was no history, only the screen. */
export function scrollbackSnapshot(term: Terminal): { text: string; screenOnly: boolean } {
  const history = bufferToText(term.buffer.normal);
  if (term.buffer.active.type !== "alternate") return { text: history, screenOnly: false };
  const screen = bufferToText(term.buffer.active);
  return {
    text: [history, screen].filter(Boolean).join(`\n${SCREEN_SEPARATOR}\n`),
    screenOnly: history === "",
  };
}

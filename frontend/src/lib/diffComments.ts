import type { DiffLine } from "../diffUtils.js";

// Review comments on diff lines (issue #3981). A comment quotes the lines it
// was made on at the moment it was made, so it survives the diff being
// refreshed, closed or the file changing underneath it.

/** The server's cap on one prompt (MAX_PROMPT_BYTES in hook-adapters/shared.ts). */
export const MAX_COMMENT_MESSAGE_BYTES = 32 * 1024;

export interface QuotedLine {
  type: "add" | "del" | "context";
  /** The old number for a removed line, the new number for the rest. */
  num: number;
  /** The line's content, without the diff's +/-/space marker. */
  text: string;
}

export interface DiffComment {
  id: string;
  path: string;
  lines: QuotedLine[];
  text: string;
}

/** A line a comment can attach to: a content line that has a number. */
export function isCommentableLine(line: DiffLine): boolean {
  if (line.type !== "add" && line.type !== "del" && line.type !== "context") return false;
  return (line.type === "del" ? line.oldLine : line.newLine) !== undefined;
}

export function quoteLine(line: DiffLine): QuotedLine | null {
  if (!isCommentableLine(line)) return null;
  const type = line.type as QuotedLine["type"];
  return {
    type,
    num: (type === "del" ? line.oldLine : line.newLine) as number,
    text: line.text.slice(1),
  };
}

/** Whether a rendered line is one of a comment's quoted lines. */
export function lineIsCommented(
  line: DiffLine,
  comments: readonly DiffComment[],
  path: string,
): boolean {
  const q = quoteLine(line);
  if (!q) return false;
  return comments.some(
    (c) => c.path === path && c.lines.some((l) => l.type === q.type && l.num === q.num),
  );
}

/**
 * `12`, `12-14`, or for removed lines only `12-14 (removed)`: a removed line
 * has no number in the file as it is now, so its OLD number is given and
 * flagged. A range mixing both is given in new numbers; the removed lines
 * inside it are quoted as `[removed @old-number]`, so the old number is always
 * in the message.
 */
export function commentRangeLabel(lines: readonly QuotedLine[]): string {
  const kept = lines.filter((l) => l.type !== "del").map((l) => l.num);
  const nums = kept.length > 0 ? kept : lines.map((l) => l.num);
  const lo = Math.min(...nums);
  const hi = Math.max(...nums);
  const range = lo === hi ? `${lo}` : `${lo}-${hi}`;
  return kept.length > 0 ? range : `${range} (removed)`;
}

function formatComment(c: DiffComment): string {
  const quoted = c.lines.map((l) =>
    l.type === "del" ? `> [removed @${l.num}] ${l.text}` : `> ${l.text}`,
  );
  return [`${c.path}:${commentRangeLabel(c.lines)}`, ...quoted, "", c.text.trim()].join("\n");
}

/** The one message a send delivers: every comment, in the order made. */
export function formatCommentsMessage(comments: readonly DiffComment[]): string {
  const n = comments.length;
  const head = `Review comments on your changes (${n} ${n === 1 ? "comment" : "comments"}):`;
  return [head, ...comments.map(formatComment)].join("\n\n");
}

export function messageBytes(message: string): number {
  return new TextEncoder().encode(message).length;
}

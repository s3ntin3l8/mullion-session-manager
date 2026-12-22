import { useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import type { DiffLine } from "./diffUtils.js";
import { DiffView, type DiffLineExtras } from "./DiffView.js";
import { Button } from "./ui/sidebar/index.js";
import { randomPanelId } from "./random-id.js";
import {
  commentRangeLabel,
  isCommentableLine,
  lineIsCommented,
  quoteLine,
  type QuotedLine,
} from "./lib/diffComments.js";
import { useDiffComments, useDiffCommentsStore } from "./store/diffComments.js";

// A file's diff where lines can be selected and commented (issue #3981). A
// line is a button: click or Enter/Space selects it, Shift+click or
// Shift+Arrow extends the selection to a range inside the same hunk, and the
// composer's "line above/below" buttons do the same without a modifier key
// (a phone has none). Comments land in store/diffComments.ts, keyed by
// checkout, so they outlive this diff being closed.

export interface CommentableDiffProps {
  lines: DiffLine[];
  /** The file's path, as the agent will see it. */
  path: string;
  /** lib/checkoutSharing.ts's key for the checkout this diff is of. */
  checkoutKey: string;
}

interface Selection {
  anchor: number;
  focus: number;
}

export function CommentableDiff({ lines, path, checkoutKey }: CommentableDiffProps) {
  const comments = useDiffComments(checkoutKey);
  const [sel, setSel] = useState<Selection | null>(null);
  const [draft, setDraft] = useState("");
  const [roving, setRoving] = useState<number | null>(null);
  const [seenLines, setSeenLines] = useState(lines);
  const lineEls = useRef(new Map<number, HTMLElement>());
  const focusComposer = useRef(false);
  const composerInput = useRef<HTMLTextAreaElement | null>(null);

  // A refreshed diff renumbers everything: an old selection points at nothing.
  if (seenLines !== lines) {
    setSeenLines(lines);
    setSel(null);
    setRoving(null);
  }

  // Hunk number per line: a range never spans two hunks (the lines between
  // are not in the diff, so quoting them would be a lie).
  const hunkOf: number[] = [];
  let hunk = 0;
  for (const line of lines) {
    if (line.type === "hunk" || line.type === "file") hunk += 1;
    hunkOf.push(hunk);
  }
  const commentable = lines.map(isCommentableLine);
  const step = (from: number, dir: 1 | -1, sameHunk: boolean): number | null => {
    for (let j = from + dir; j >= 0 && j < lines.length; j += dir) {
      if (sameHunk && hunkOf[j] !== hunkOf[from]) return null;
      if (commentable[j]) return j;
    }
    return null;
  };

  const lo = sel ? Math.min(sel.anchor, sel.focus) : -1;
  const hi = sel ? Math.max(sel.anchor, sel.focus) : -1;
  const inRange = (i: number) => sel !== null && i >= lo && i <= hi && commentable[i];
  const rovingIdx = roving !== null && commentable[roving] ? roving : commentable.indexOf(true);
  const quoted: QuotedLine[] = [];
  if (sel) {
    for (let i = lo; i <= hi; i++) {
      const q = commentable[i] ? quoteLine(lines[i]) : null;
      if (q) quoted.push(q);
    }
  }

  const select = (i: number, extend: boolean) => {
    if (extend && sel && hunkOf[i] === hunkOf[sel.anchor]) {
      setSel({ anchor: sel.anchor, focus: i });
      return;
    }
    focusComposer.current = true;
    setSel({ anchor: i, focus: i });
  };
  const focusLine = (i: number | null) => {
    if (i === null) return;
    setRoving(i);
    lineEls.current.get(i)?.focus();
  };
  const grow = (dir: 1 | -1) => {
    if (!sel) return;
    const edge = step(dir === -1 ? lo : hi, dir, true);
    if (edge === null) return;
    setSel(dir === -1 ? { anchor: hi, focus: edge } : { anchor: lo, focus: edge });
  };
  const cancel = () => {
    const back = sel?.anchor ?? null;
    setSel(null);
    setDraft("");
    // The line list does not move, so the element is still mounted.
    focusLine(back);
  };
  const submit = () => {
    const text = draft.trim();
    if (!text || quoted.length === 0) return;
    useDiffCommentsStore
      .getState()
      .add(checkoutKey, { id: randomPanelId(), path, lines: quoted, text });
    cancel();
  };

  const onKeyDown = (i: number, e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      // On a line of the range being built (Shift+Arrow), Enter goes on to
      // the comment instead of starting the selection over.
      if (inRange(i) && !e.shiftKey) composerInput.current?.focus();
      else select(i, e.shiftKey);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = step(i, e.key === "ArrowDown" ? 1 : -1, false);
      if (next === null) return;
      if (e.shiftKey) {
        // Extending starts from the line the arrow was pressed on.
        const base = sel ?? { anchor: i, focus: i };
        if (hunkOf[next] === hunkOf[base.anchor]) setSel({ anchor: base.anchor, focus: next });
      }
      focusLine(next);
    } else if (e.key === "Escape" && sel) {
      e.preventDefault();
      cancel();
    }
  };

  const lineProps = (i: number, line: DiffLine): DiffLineExtras | undefined => {
    if (!commentable[i]) return undefined;
    const q = quoteLine(line) as QuotedLine;
    const selected = inRange(i);
    const cls = ["session-diff-line--commentable"];
    if (selected) cls.push("session-diff-line--selected");
    if (lineIsCommented(line, comments, path)) cls.push("session-diff-line--commented");
    return {
      role: "button",
      tabIndex: i === rovingIdx ? 0 : -1,
      // No aria-label: the name comes from the visible patch text (marker
      // included; the gutter is aria-hidden), so it can never disagree with
      // what is shown (axe label-content-name-mismatch). The line number
      // goes in the description instead.
      "aria-description": `${q.type === "del" ? "Removed line" : "Line"} ${q.num}`,
      "aria-pressed": selected,
      className: cls.join(" "),
      ref: (el: HTMLSpanElement | null) => {
        if (el) lineEls.current.set(i, el);
        else lineEls.current.delete(i);
      },
      onFocus: () => setRoving(i),
      onKeyDown: (e) => onKeyDown(i, e),
      onClick: (e: MouseEvent<HTMLElement>) => {
        // Dragging across text to copy it ends in a click: leave that alone.
        if (window.getSelection()?.toString()) return;
        select(i, e.shiftKey);
      },
    };
  };

  const label = quoted.length > 0 ? `${path}:${commentRangeLabel(quoted)}` : path;
  const composer = (
    <div className="session-diff-composer" key="composer">
      <label className="session-diff-composer-label">
        <span>
          Comment on <span className="mono">{label}</span>
        </span>
        <textarea
          className="session-diff-composer-input"
          rows={3}
          value={draft}
          placeholder="What should the agent change?"
          ref={(el) => {
            composerInput.current = el;
            if (el && focusComposer.current) {
              focusComposer.current = false;
              el.focus();
            }
          }}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              cancel();
            } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              submit();
            }
          }}
        />
      </label>
      <div className="session-diff-composer-actions">
        <Button size="sm" variant="primary" disabled={!draft.trim()} onClick={submit}>
          Add comment
        </Button>
        <Button size="sm" onClick={cancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          aria-label="Include the line above"
          disabled={step(lo, -1, true) === null}
          onClick={() => grow(-1)}
        >
          ↑ line
        </Button>
        <Button
          size="sm"
          aria-label="Include the line below"
          disabled={step(hi, 1, true) === null}
          onClick={() => grow(1)}
        >
          ↓ line
        </Button>
      </div>
    </div>
  );

  return (
    <DiffView
      lines={lines}
      lineProps={lineProps}
      after={(i) => (sel && i === hi ? composer : null)}
    />
  );
}

import { Fragment } from "react";
import type { HTMLAttributes, ReactNode, Ref } from "react";
import type { DiffLine } from "./diffUtils.js";

/** What a caller adds to one rendered line to make it interactive (#3981). */
export interface DiffLineExtras extends Pick<
  HTMLAttributes<HTMLElement>,
  "role" | "tabIndex" | "onClick" | "onKeyDown" | "onFocus" | "aria-description" | "aria-pressed"
> {
  className?: string;
  ref?: Ref<HTMLSpanElement>;
}

export interface DiffViewProps {
  lines: DiffLine[];
  /**
   * Project setup's preview used to append a literal newline inside each
   * line. Kept so that caller copies and wraps the same way it did before
   * the shared view.
   */
  trailingNewline?: boolean;
  /** Per-line props for an interactive caller; plain lines when omitted. */
  lineProps?: (index: number, line: DiffLine) => DiffLineExtras | undefined;
  /** Content rendered right after line `index` (an inline composer). */
  after?: (index: number) => ReactNode;
}

/**
 * One diff rendering for every `session-diff-line` call site (issue #3980).
 * The gutter is `aria-hidden` and `user-select: none` (styles/diff-view.css),
 * and the patch text lives in `.session-diff-text`, so copying a line does
 * not pick up its numbers.
 */
export function DiffView({ lines, trailingNewline = false, lineProps, after }: DiffViewProps) {
  return lines.map((line, i) => {
    const { className, ...extras } = lineProps?.(i, line) ?? {};
    return (
      <Fragment key={i}>
        <span
          {...extras}
          className={`session-diff-line session-diff-${line.type}${className ? ` ${className}` : ""}`}
        >
          <span className="session-diff-gutter" aria-hidden="true">
            <span className="session-diff-gutter-num">{line.oldLine ?? ""}</span>
            <span className="session-diff-gutter-num">{line.newLine ?? ""}</span>
          </span>
          <span className="session-diff-text">
            {line.text}
            {trailingNewline ? "\n" : null}
          </span>
        </span>
        {after?.(i)}
      </Fragment>
    );
  });
}

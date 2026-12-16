import type { DiffLine } from "./diffUtils.js";

export interface DiffViewProps {
  lines: DiffLine[];
  /**
   * Project setup's preview used to append a literal newline inside each
   * line. Kept so that caller copies and wraps the same way it did before
   * the shared view.
   */
  trailingNewline?: boolean;
}

/**
 * One diff rendering for every `session-diff-line` call site (issue #3980).
 * The gutter is `aria-hidden` and `user-select: none` (styles/diff-view.css),
 * and the patch text lives in `.session-diff-text`, so copying a line does
 * not pick up its numbers.
 */
export function DiffView({ lines, trailingNewline = false }: DiffViewProps) {
  return lines.map((line, i) => (
    <span key={i} className={`session-diff-line session-diff-${line.type}`}>
      <span className="session-diff-gutter" aria-hidden="true">
        <span className="session-diff-gutter-num">{line.oldLine ?? ""}</span>
        <span className="session-diff-gutter-num">{line.newLine ?? ""}</span>
      </span>
      <span className="session-diff-text">
        {line.text}
        {trailingNewline ? "\n" : null}
      </span>
    </span>
  ));
}

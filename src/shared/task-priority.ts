// The `Priority: high|normal|low` issue-body directive: a human's "do this
// first" (or "last") in the queue (task-queue-order.ts). Read by the server and
// by the board, so both see the same priority.
// Same matching rules as the other directives (`task-placement-resolve.ts`):
// case-insensitive key, alone on its line, ignored inside fenced code, first
// match wins. The value is case-insensitive too, like `Platform:`'s.

import { stripFencedCode } from "../services/issue-body-directives.js";

export type TaskPriority = "high" | "normal" | "low";

const PRIORITY_LINE_RE = /^\s*Priority:\s*(\S+)\s*$/im;

/** The body's priority, "normal" when it says nothing usable. A value that is
 * not one of the three is handed to `onInvalid` so the caller can log it. */
export function resolveTaskPriority(
  body: string | null,
  onInvalid?: (value: string) => void,
): TaskPriority {
  const match = body === null ? null : PRIORITY_LINE_RE.exec(stripFencedCode(body));
  if (match === null) return "normal";
  const value = match[1].toLowerCase();
  if (value === "high" || value === "normal" || value === "low") return value;
  onInvalid?.(match[1]);
  return "normal";
}

// Terminal geometry bounds for a Session, and the clamp every place that sets
// one goes through. Split out of pty-manager.ts, which re-exports these names.

import { MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS } from "../shared/constants.js";

export { MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS };

// Issue #676 — floor below which a Session's terminal geometry is never
// allowed to sit, no matter which caller (browser WS attach, agent-side
// attach, a resize control frame) supplied the number. Exists because a
// promoted session's terminal pane can attach with a garbage-tiny size:
// TerminalPane.tsx's mount effect calls `fitAddon.fit()` and opens the WS
// connection synchronously, before dockview has necessarily finished
// laying out a BRAND-NEW panel (the case a promote always creates, as
// opposed to a reused, already-laid-out tab) — a live incident captured
// `GET /ws/terminal?sessionId=330&cols=10&rows=13` in production. That
// then reaches here as a real resize/SIGWINCH, and opencode's own "the
// terminal is too small" TUI logic exits(0) cleanly and silently in
// response — no crash, no log line, just gone before a human ever sees
// it. Reproduced deterministically in isolation (a single resize to a
// small size, no dtach/nudge/worktree involved) and binary-searched: the
// actual boundary is a 2D curve (roughly cols>=38 alone is always safe
// regardless of rows; below that, the rows needed to survive rises as
// cols shrinks), which is opencode's own layout detail, not something to
// hard-couple this floor to. MIN_COLS/MIN_ROWS sit comfortably clear of
// every failing point found in that repro rather than chasing the exact
// curve — this is deliberately the same "floor it, don't chase the
// racing timing" posture as RedrawNudge's own `Math.max(4, ...)` dip
// floor (redraw-nudge.ts), which needs no change of its own here.
// RedrawNudge's own `resize` callback (this file's `redrawNudge = new
// RedrawNudge({ resize: (cols, rows) => this.ptyProcess?.resize(cols,
// rows), ... })`) calls the pty directly, bypassing this Session's own
// resize() and its clamp entirely — so a dip can genuinely still take
// rows as low as 4, a real SIGWINCH, not a no-op. That stays safe for the
// crash this fixes: the repro's rows-only sweep at cols=80 never crashed
// anything down to rows=4, since cols — untouched by the dip — is the
// actually load-bearing dimension.
export const MIN_TERMINAL_COLS = 40;
export const MIN_TERMINAL_ROWS = 10;

// MAX_TERMINAL_COLS/ROWS now physically live in src/shared/constants.ts —
// see that file's own doc comment for the full dock resize-runaway
// rationale (this is the one dimension of this fix the frontend genuinely
// needs at build time, unlike MIN_TERMINAL_COLS/ROWS above, which it only
// ever learns at runtime via the GeometryMessage echo). Re-exported here, and
// again from pty-manager.ts, so every existing backend importer keeps working.

/** Clamp a client-supplied terminal size to
 * [MIN_TERMINAL_COLS/ROWS, MAX_TERMINAL_COLS/ROWS] — see those constants'
 * own doc comments for why each bound exists. Applied at every place a
 * Session's geometry can be set (its constructor and resize(), in
 * pty-manager.ts), so
 * it's impossible to construct or resize one outside that range regardless
 * of which attach path or caller supplied the number. */
export function clampTerminalSize(cols: number, rows: number): { cols: number; rows: number } {
  return {
    cols: Math.min(Math.max(cols, MIN_TERMINAL_COLS), MAX_TERMINAL_COLS),
    rows: Math.min(Math.max(rows, MIN_TERMINAL_ROWS), MAX_TERMINAL_ROWS),
  };
}

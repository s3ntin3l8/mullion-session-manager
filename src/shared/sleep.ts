// Issue #3693 — the awaited delays the backend used to write out per module.
// Backend-only: `sleepUnref` calls Node's `Timeout.unref()`, so the frontend
// must not import this module (it has no reason to).
//
// There are two variants because the call sites genuinely differ, and one
// `sleep` for all of them would silently change the event-loop behaviour of
// one group:
//
//   - `sleep` keeps its timer referenced: the delay holds the event loop open
//     for its duration, which is what a caller that is AWAITING the pause
//     wants.
//   - `sleepUnref` unrefs its timer: the timer alone never keeps the process
//     (or, in a test, a vitest worker) alive once everything else finished —
//     for a poll loop or a background wait that must not hold up shutdown.
//
// src/hooks/forwarder-delivery.mjs keeps its own copy: src/hooks/ is plain
// JavaScript copied into dist/ byte-for-byte, so it cannot import this file.

/** Resolves after `ms` milliseconds; the timer keeps the event loop alive. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Resolves after `ms` milliseconds; the timer is unref'd, so it never keeps
 * the process alive on its own. */
export function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // Always a Node Timeout here; the guard only keeps an accidental browser
    // import (where setTimeout returns a number) from throwing.
    if (typeof timer.unref === "function") timer.unref();
  });
}

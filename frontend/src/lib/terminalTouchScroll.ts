import type { Terminal } from "@xterm/xterm";

// Touch scrolling over the terminal, in place of xterm's own.
//
// xterm 6.1 has a touch handler too (VS Code's `Gesture`, listening on
// `document`). It calls preventDefault() on every touchstart, so a tap never
// becomes a click: no focus, no on-screen keyboard, no mouse report, no taking
// over the terminal's size. It also scrolls on its own, doubling this one. There
// is no option to turn it off, so the touches stop here, before `document`.
//
// Each move takes one of two paths (a TUI can switch modes mid-drag):
//
// - Normal buffer, no mouse tracking: `term.scrollLines()` moves the scrollback.
// - Alt-screen or mouse tracking (Claude Code): the scrollback lives in the
//   program, so a synthetic `wheel` event goes to `term.element`, as from a
//   desktop mouse. xterm turns it into mouse bytes or arrow keys and adds up
//   sub-line deltas itself. The target must stay `term.element`: on a
//   descendant the event would also reach xterm's own scrollable viewport.
//
// Accepted: no inertia (it would race live output), no pinch-zoom once a drag
// has started, and after a second finger the scroll resumes only on a new touch.
// `touchstart` is never cancelled, so a move under the threshold stays a tap.

// A drag shorter than this is treated as a tap/jitter, not a scroll intent —
// keeps a tap-to-focus gesture from accidentally eating a couple of
// scrollback lines.
const MOVE_THRESHOLD_PX = 6;

// xterm takes a wheel delta under 50px for an accelerated trackpad and cuts it to
// 0.3 (MouseService `_consumeWheelEvent`, checked in 6.1.0-beta.340). A finger's
// delta is not accelerated, so small ones are divided by that first. Internals of
// xterm: check again on an upgrade.
const TRACKPAD_DAMPING_THRESHOLD_PX = 50;
const TRACKPAD_DAMPING_FACTOR = 0.3;

function measureRowHeight(term: Terminal): number {
  // `.xterm-screen` is not public API, but both xterm renderers set an
  // explicit pixel height on it (DOM renderer directly; @xterm/addon-webgl
  // sets it on `core.screenElement` itself), so this is exact rather than
  // approximate wherever it's available. A v7 internal restructure would
  // degrade to the fallback below, not break.
  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
  const measured = screen && term.rows > 0 ? screen.clientHeight / term.rows : 0;
  if (measured > 0) return measured;
  // jsdom (unit tests) and any environment that hasn't laid out yet report
  // clientHeight 0 — this fallback is the path those actually exercise, not
  // just a defensive guard.
  return (term.options.fontSize ?? 14) * (term.options.lineHeight ?? 1);
}

export function attachTerminalTouchScroll(params: {
  term: Terminal;
  element: HTMLElement;
}): () => void {
  const { term, element } = params;

  let tracking = false;
  let lastY = 0;
  let rowHeight = 0;
  let accumulatedLines = 0;
  let movedPastThreshold = false;

  const reset = () => {
    tracking = false;
    accumulatedLines = 0;
    movedPastThreshold = false;
  };

  // See the header: keeps the touch from xterm's own handler on `document`.
  const keepFromXterm = (event: Event) => event.stopPropagation();

  const onTouchStart = (event: TouchEvent) => {
    if (event.touches.length !== 1) {
      reset();
      return;
    }
    tracking = true;
    lastY = event.touches[0].clientY;
    rowHeight = measureRowHeight(term);
    accumulatedLines = 0;
    movedPastThreshold = false;
  };

  const onTouchMove = (event: TouchEvent) => {
    if (!tracking) return;
    if (event.touches.length !== 1) {
      reset();
      return;
    }
    const currentY = event.touches[0].clientY;
    const deltaY = currentY - lastY;
    if (!movedPastThreshold) {
      if (Math.abs(deltaY) < MOVE_THRESHOLD_PX) return;
      movedPastThreshold = true;
    }
    lastY = currentY;

    if (event.cancelable) event.preventDefault();

    if (term.modes.mouseTrackingMode !== "none" || term.buffer.active.type === "alternate") {
      if (!term.element) return;
      // Finger moving down the screen reveals earlier output, i.e. scrolls
      // up — the DOM convention xterm's own wheel handler reads is negative
      // deltaY for "up" (CoreBrowserTerminal's `ev.deltaY < 0 ? 'A' : 'B'`),
      // the same sign this shim's scrollLines path below already uses,
      // hence the same negation.
      let wheelDeltaY = -deltaY;
      if (Math.abs(wheelDeltaY) < TRACKPAD_DAMPING_THRESHOLD_PX * TRACKPAD_DAMPING_FACTOR) {
        wheelDeltaY /= TRACKPAD_DAMPING_FACTOR;
      }
      term.element.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: wheelDeltaY,
          deltaMode: 0, // WheelEvent.DOM_DELTA_PIXEL
          // Where the finger is: a program with several panes scrolls that one.
          clientX: event.touches[0].clientX,
          clientY: currentY,
          bubbles: true,
          cancelable: true,
        }),
      );
      return;
    }

    if (rowHeight <= 0) return;
    // Finger moving down the screen reveals earlier output, i.e. scrolls up
    // — scrollLines() takes negative to mean "scroll up" (xterm's own doc
    // comment), hence the negation.
    accumulatedLines += -deltaY / rowHeight;
    const wholeLines = Math.trunc(accumulatedLines);
    if (wholeLines !== 0) {
      term.scrollLines(wholeLines);
      accumulatedLines -= wholeLines;
    }
  };

  const onTouchEnd = () => reset();

  element.addEventListener("touchstart", onTouchStart);
  element.addEventListener("touchmove", onTouchMove, { passive: false });
  element.addEventListener("touchend", onTouchEnd);
  element.addEventListener("touchcancel", onTouchEnd);
  const touchEvents = ["touchstart", "touchmove", "touchend", "touchcancel"];
  for (const type of touchEvents) element.addEventListener(type, keepFromXterm);

  return () => {
    element.removeEventListener("touchstart", onTouchStart);
    element.removeEventListener("touchmove", onTouchMove);
    element.removeEventListener("touchend", onTouchEnd);
    element.removeEventListener("touchcancel", onTouchEnd);
    for (const type of touchEvents) element.removeEventListener(type, keepFromXterm);
  };
}

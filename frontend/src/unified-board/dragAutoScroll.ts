// Scrolls a list while a card is dragged near its upper or lower edge (#4489).
// Browsers do this unevenly, and on touch often not at all. Called from
// `dragover`, which keeps firing while the pointer rests.

const EDGE_PX = 56;
const MAX_STEP_PX = 18;

export function dragAutoScroll(target: EventTarget, clientY: number): void {
  let el = target instanceof Element ? target : null;
  for (; el; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight) continue;
    if (!/auto|scroll/.test(getComputedStyle(el).overflowY)) continue;
    const rect = el.getBoundingClientRect();
    const up = rect.top + EDGE_PX - clientY;
    const down = clientY - (rect.bottom - EDGE_PX);
    const depth = Math.max(up, down);
    if (!(depth > 0)) continue;
    const step = Math.ceil((Math.min(depth, EDGE_PX) / EDGE_PX) * MAX_STEP_PX);
    const before = el.scrollTop;
    el.scrollTop = before + (up > down ? -step : step);
    // At its end already: an outer list may still have room.
    if (el.scrollTop !== before) return;
  }
}

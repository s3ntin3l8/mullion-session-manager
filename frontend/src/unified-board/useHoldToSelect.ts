// Hold a card on a touch screen, then let go, to start selecting with it
// (#4489). Holding and then moving drags, as before.
//
// The two are told apart by the distance moved, never by whether a drag
// started: Android fires `dragstart` during the hold itself (and `pointercancel`
// with it, so the release arrives as `dragend`), iOS only after a small movement.
// So the board is not told about a touch drag until the finger has moved: no
// column then stretches, scrolls or takes a drop under a still finger.
import { useEffect, useRef, useState } from "react";
import type { DragEvent, MouseEvent, PointerEvent as ReactPointerEvent } from "react";

export const HOLD_MS = 500;
export const HOLD_SLOP_PX = 10;
// How long after a hold the click the release may produce is ignored.
const CLICK_GUARD_MS = 400;
// A hold on these keeps its own behaviour.
const OWN_BEHAVIOUR = "a, button:not(.task-card-open), input, label, select, textarea";

interface Press {
  x: number;
  y: number;
  recognised: boolean;
  dragging: boolean;
  /** Tells the board the drag began, once it is a real one. */
  begin?: () => void;
  end: (select: boolean) => void;
}

export function useHoldToSelect(onSelect: (() => void) | undefined) {
  const [held, setHeld] = useState(false);
  const press = useRef<Press | null>(null);
  const swallow = useRef(false);

  useEffect(() => () => press.current?.end(false), []);

  const moved = (p: Press, x: number, y: number) => Math.hypot(x - p.x, y - p.y) > HOLD_SLOP_PX;

  const movedAway = (p: Press) => {
    p.begin?.();
    p.end(false);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    press.current?.end(false);
    swallow.current = false;
    if (!onSelect || (e.pointerType !== "touch" && e.pointerType !== "pen")) return;
    if (e.button !== 0) return;
    if (!e.isPrimary || (e.target as Element).closest(OWN_BEHAVIOUR)) return;

    const pointerId = e.pointerId;
    const card = e.currentTarget;
    const timer = setTimeout(() => {
      p.recognised = true;
      setHeld(true);
      navigator.vibrate?.(15);
    }, HOLD_MS);
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId && moved(p, ev.clientX, ev.clientY)) movedAway(p);
    };
    // A drag reports its position here instead of through pointer events.
    const onDragOver = (ev: globalThis.DragEvent) => {
      // Some browsers report 0,0 for "unknown".
      if ((ev.clientX || ev.clientY) && moved(p, ev.clientX, ev.clientY)) movedAway(p);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) p.end(!moved(p, ev.clientX, ev.clientY));
    };
    const onCancel = (ev: PointerEvent) => {
      // With a drag it is the drag taking over; without one, a scroll or swipe.
      if (ev.pointerId === pointerId && !p.dragging) p.end(false);
    };
    const onOtherPointer = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) p.end(false);
    };
    const onScroll = (ev: Event) => {
      // Only a list holding the card: a terminal printing beside it scrolls too.
      if (!p.dragging && (ev.target as Node).contains(card)) p.end(false);
    };
    const listeners = [
      ["pointermove", onMove],
      ["pointerup", onUp],
      ["pointercancel", onCancel],
      ["pointerdown", onOtherPointer],
      ["dragover", onDragOver],
      ["scroll", onScroll],
    ] as [string, EventListener][];
    const p: Press = {
      x: e.clientX,
      y: e.clientY,
      recognised: false,
      dragging: false,
      end: (select) => {
        if (press.current !== p) return;
        press.current = null;
        clearTimeout(timer);
        for (const [type, fn] of listeners) document.removeEventListener(type, fn, true);
        setHeld(false);
        if (!select || !p.recognised) return;
        swallow.current = true;
        setTimeout(() => {
          swallow.current = false;
        }, CLICK_GUARD_MS);
        onSelect();
      },
    };
    press.current = p;
    for (const [type, fn] of listeners) document.addEventListener(type, fn, true);
  };

  return {
    held,
    onPointerDown,
    /** `begin` runs now, or once a held card has moved. */
    onDragStart: (begin: () => void) => {
      const p = press.current;
      if (!p) return begin();
      p.dragging = true;
      p.begin = begin;
    },
    onDragEnd: (e: DragEvent<HTMLElement>) => {
      const p = press.current;
      if (p) p.end(!(e.clientX || e.clientY) || !moved(p, e.clientX, e.clientY));
    },
    onContextMenu: (e: MouseEvent) => {
      if (press.current || swallow.current) e.preventDefault();
    },
    /** True for the click a finished hold produces. */
    swallowsClick: () => swallow.current,
  };
}

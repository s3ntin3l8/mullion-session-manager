import { useCallback, useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";

// A killed session's row leaves its list, taking the focus it held with it
// (and with that the sheet's Escape handling). This moves focus to the next
// row's menu button. Rows carry `data-session-row`, their menu button the
// `session-row-menu` class.
export function useFocusAfterKill(
  containerRef: RefObject<HTMLElement | null>,
  // The sessions that have a menu button, in list order.
  sessionIds: readonly number[],
  onEmptied: () => void,
) {
  // Killed session id -> the rows to try, nearest first.
  const pendingRef = useRef(new Map<number, number[]>());
  useLayoutEffect(() => {
    for (const [killed, candidates] of pendingRef.current) {
      if (sessionIds.includes(killed)) continue;
      pendingRef.current.delete(killed);
      const active = document.activeElement;
      // Focus the user has moved to another control stays where it is.
      if (active?.closest('[role="dialog"]') && active.getAttribute("role") !== "dialog") continue;
      // A listed row without a menu button is passed over.
      let next: HTMLElement | null | undefined;
      for (const id of candidates) {
        if (!sessionIds.includes(id)) continue;
        next = containerRef.current?.querySelector<HTMLElement>(
          `[data-session-row="${id}"] .session-row-menu`,
        );
        if (next) break;
      }
      if (next) next.focus({ preventScroll: true });
      else onEmptied();
    }
  });
  return useCallback(
    (sessionId: number) => {
      const at = sessionIds.indexOf(sessionId);
      pendingRef.current.set(sessionId, [
        ...sessionIds.slice(at + 1),
        ...sessionIds.slice(0, Math.max(at, 0)).reverse(),
      ]);
    },
    [sessionIds],
  );
}

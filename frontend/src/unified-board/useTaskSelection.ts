import { useCallback, useEffect, useRef, useState } from "react";
import { pruneSelection, selectRange, toggleSelected, withSelected } from "./taskSelection.js";

export interface TaskSelection {
  selecting: boolean;
  ids: ReadonlySet<number>;
  /** A batch is running: the mode cannot end under it. */
  locked: boolean;
  setLocked: (locked: boolean) => void;
  start: (id?: number) => void;
  stop: () => void;
  /** A click on a card; `order` is its column as shown, for a shift-click. */
  click: (id: number, shift: boolean, order: readonly number[]) => void;
  setMany: (ids: readonly number[], on: boolean) => void;
  replace: (ids: readonly number[]) => void;
  /** Each column says which cards it has drawn (comma-separated ids); null takes
   * the column back out. */
  reportShown: (column: string, ids: string | null) => void;
  /** Selected tasks with no card on screen: folded away, or in another lane. */
  hidden: number;
}

const NONE: ReadonlySet<number> = new Set();

// Where Escape already means something else.
const OWNS_ESCAPE = "input:not([type=checkbox]), textarea, select, [role=dialog], [role=listbox]";

export function useTaskSelection(shown: ReadonlySet<number>): TaskSelection {
  const [selecting, setSelecting] = useState(false);
  const [ids, setIds] = useState<ReadonlySet<number>>(NONE);
  const [locked, setLocked] = useState(false);
  const anchor = useRef<number | null>(null);
  const [shownBy, setShownBy] = useState<ReadonlyMap<string, string>>(new Map());
  const reportShown = useCallback((column: string, list: string | null) => {
    setShownBy((prev) => {
      if ((prev.get(column) ?? null) === list) return prev;
      const next = new Map(prev);
      if (list === null) next.delete(column);
      else next.set(column, list);
      return next;
    });
  }, []);

  // Adjusted while rendering, so no action can ever see a hidden task in it.
  const pruned = pruneSelection(ids, shown);
  if (pruned !== ids) setIds(pruned);

  const start = useCallback((id?: number) => {
    anchor.current = id ?? null;
    setIds(id === undefined ? NONE : new Set([id]));
    setSelecting(true);
  }, []);
  const stop = useCallback(() => {
    anchor.current = null;
    setIds(NONE);
    setSelecting(false);
  }, []);

  useEffect(() => {
    if (!selecting || locked) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest(OWNS_ESCAPE)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      stop();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selecting, locked, stop]);

  const click = (id: number, shift: boolean, order: readonly number[]) => {
    if (shift) {
      const from = anchor.current;
      setIds((prev) => selectRange(prev, order, from, id));
      // Keep the anchor while it is in this column, so the range can be redrawn.
      if (from !== null && order.includes(from)) return;
    } else {
      setIds((prev) => toggleSelected(prev, id));
    }
    anchor.current = id;
  };

  const drawn = new Set([...shownBy.values()].flatMap((list) => list.split(",").map(Number)));

  return {
    reportShown,
    hidden: [...pruned].filter((id) => !drawn.has(id)).length,
    selecting,
    ids: pruned,
    locked,
    setLocked,
    start,
    stop,
    click,
    setMany: (many, on) => setIds((prev) => withSelected(prev, many, on)),
    replace: (many) => setIds(new Set(many)),
  };
}

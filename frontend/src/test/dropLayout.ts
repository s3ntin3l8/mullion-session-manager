// jsdom has no layout and no DragEvent: these stand in for both, so a test can
// say which half of a card the pointer is over (dropPlacement.ts).
import { vi } from "vitest";
import { createEvent, fireEvent } from "@testing-library/react";

const ROW_PX = 100;
const GAP_PX = 10;

function place(el: Element, top: number, height: number): void {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    top,
    bottom: top + height,
  } as DOMRect);
}

/** Stacks every row of every column body downwards, `ROW_PX` each. */
export function layOutColumns(): void {
  for (const body of document.querySelectorAll(".kanban-column-body")) {
    let y = 0;
    const next = (el: Element) => {
      place(el, y, ROW_PX);
      y += ROW_PX + GAP_PX;
    };
    const groups = [...body.children].filter((el) => el.classList.contains("task-group"));
    const rows = [...body.children].flatMap((el) =>
      el.classList.contains("task-group") ? [...el.children] : [el],
    );
    for (const row of rows) {
      const members = row.querySelectorAll(".task-stack-cards > .task-card");
      if (members.length === 0) {
        next(row);
        continue;
      }
      const top = y;
      next(row.querySelector(".task-stack-head")!);
      members.forEach(next);
      place(row, top, y - GAP_PX - top);
    }
    for (const group of groups) {
      const first = group.firstElementChild!.getBoundingClientRect();
      const last = group.lastElementChild!.getBoundingClientRect();
      place(group, first.top, last.bottom - first.top);
    }
  }
}

export type Half = "upper" | "lower";

export function pointerY(target: Element, half: Half): number {
  const { top, bottom } = target.getBoundingClientRect();
  return half === "upper" ? top + 10 : bottom - 10;
}

/** A drag event at `clientY`; false when the handler called preventDefault. */
export function fireDragAt(
  type: "dragOver" | "drop",
  target: Element,
  dataTransfer: unknown,
  clientY: number,
): boolean {
  const event = createEvent[type](target, { dataTransfer } as object);
  Object.defineProperty(event, "clientY", { value: clientY, configurable: true });
  return fireEvent(target, event);
}

/** Lays the columns out, then drops on one half of `target`. */
export function dropOnHalf(target: Element, dataTransfer: unknown, half: Half): void {
  layOutColumns();
  fireDragAt("drop", target, dataTransfer, pointerY(target, half));
}

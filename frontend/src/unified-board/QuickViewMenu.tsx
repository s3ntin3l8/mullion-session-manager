import { CheckIcon } from "../ui/icons.js";
import { FilterPopover } from "./FilterPopover.js";
import { QUICK_VIEWS } from "./taskFilters.js";
import type { QuickView } from "./taskFilters.js";

/** The compact toolbar's quick views (#4384): one button naming the current view,
 * opening the list of all of them. */
export function QuickViewMenu({
  view,
  counts,
  onPick,
}: {
  view: QuickView;
  counts: Record<QuickView, number>;
  onPick: (view: QuickView) => void;
}) {
  const label = QUICK_VIEWS.find((v) => v.id === view)?.label ?? view;
  const needs = counts["needs-me"];
  const attention = needs > 0 && view !== "needs-me";
  const name = `${label} ${counts[view]}, quick view${
    attention ? `, ${needs} ${needs === 1 ? "task needs" : "tasks need"} you` : ""
  }`;
  return (
    <FilterPopover
      className="task-quick-menu"
      ariaLabel="Quick views"
      buttonLabel={name}
      label={
        <>
          <span className="task-quick-menu-label">{label}</span>{" "}
          <span className="task-view-n">{counts[view]}</span>
          {attention && <span className="task-quick-menu-dot" aria-hidden="true" />}
        </>
      }
    >
      {(close) =>
        QUICK_VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            className={`task-quick-menu-item${v.id === "needs-me" && needs > 0 ? " attention" : ""}`}
            aria-current={v.id === view || undefined}
            onClick={() => {
              onPick(v.id);
              close();
            }}
          >
            <span className="task-quick-menu-check">
              {v.id === view && <CheckIcon size={12} aria-hidden="true" />}
            </span>
            <span className="task-pop-item-label">{v.label}</span>{" "}
            <span className="task-view-n">{counts[v.id]}</span>
          </button>
        ))
      }
    </FilterPopover>
  );
}

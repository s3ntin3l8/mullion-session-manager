import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ChevronDownIcon } from "../ui/icons.js";

// A disclosure button with a panel under it, for the board's project picker, Filter
// and Display menus (#2840). Like ui/ProjectMultiSelect: a disclosure, not a menu or
// listbox, since the panels hold checkboxes and inputs that are real, labelled
// controls. Escape and a click outside close it. The panel's content is the same
// component the phone filter sheet renders inline, so the two cannot drift.
export function FilterPopover({
  label,
  ariaLabel,
  buttonLabel,
  active = false,
  className = "",
  children,
}: {
  label: ReactNode;
  /** Names the panel group, and the button unless `buttonLabel` says otherwise. */
  ariaLabel: string;
  /** The button's accessible name when it differs from the panel's. It must contain the
   * button's visible text (WCAG 2.5.3, axe label-content-name-mismatch): a label of
   * "Projects" on a button that reads "All projects" fails it. */
  buttonLabel?: string;
  /** Something inside is narrowing the board: the button reads as "on". */
  active?: boolean;
  className?: string;
  /** A function gets `close`, for a panel whose own action closes it: like Escape,
   * it returns focus to the button. */
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [open]);

  return (
    <div
      className={`task-pop ${className}`.trim()}
      ref={rootRef}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          // Close this popover only: a drawer or modal's own Escape must not also fire.
          e.stopPropagation();
          close();
        }
      }}
    >
      <button
        type="button"
        ref={buttonRef}
        className={`task-pop-btn${active ? " active" : ""}`}
        aria-label={buttonLabel ?? ariaLabel}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        {label}
        <ChevronDownIcon size={10} aria-hidden="true" />
      </button>
      {open && (
        <div className="task-pop-panel" id={panelId} role="group" aria-label={ariaLabel}>
          {typeof children === "function" ? (
            <ClosablePanel render={children} close={close} />
          ) : (
            children
          )}
        </div>
      )}
    </div>
  );
}

// A component of its own so `close`, which reads the button's ref, is handed over
// as a prop rather than called with during the popover's render.
function ClosablePanel({
  render,
  close,
}: {
  render: (close: () => void) => ReactNode;
  close: () => void;
}) {
  return render(close);
}

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { TaskStatus } from "../api/index.js";
import { prefersReducedMotion } from "../lib/motion.js";
import { useDashboardStore } from "../store/index.js";
import { ChevronDownIcon, ChevronRightIcon } from "../ui/icons.js";
import { TASK_DRAG_MIME } from "./dragTypes.js";
import { TaskStatusStrip } from "./TaskStatusStrip.js";
import { initialOpenSections } from "./stackLayout.js";
import { SelectColumn } from "./SelectColumn.js";
import type { TaskSelection } from "./useTaskSelection.js";
import type { StackSection } from "./stackLayout.js";

const inSectionBody = (target: EventTarget) =>
  target instanceof Element && target.closest(".stacked-section-body") !== null;

// The board while it is narrow (#3011, design section 2 frame 2b): one
// section per status, active ones first, Backlog and Done collapsed. Each
// header carries the count and a dot when a task in it needs the owner; the
// left rail's status list (#3026), or a strip on top where there is none, jumps to a section and
// open it: both raise the store's statusJumpRequest, which this board consumes. The cards themselves are the
// lanes' own (UnifiedBoard renders each section's body through TaskColumn), so
// a card behaves the same in both layouts.
export function StackedBoard({
  sections,
  selectedTaskId,
  selectedStatus,
  hideDone,
  renderBody,
  headerDrop,
  selection,
  statusStrip = true,
}: {
  sections: readonly StackSection[];
  /** The selected task: picking another one re-opens its section if folded. */
  selectedTaskId: number | null;
  /** The section of the selected task, kept open so its card stays on screen. */
  selectedStatus: TaskStatus | null;
  /** The board's "Hide done": Done and Failed show as headers only, as the lanes do. */
  hideDone: boolean;
  renderBody: (section: StackSection) => ReactNode;
  /** The section whose header takes the dragged card, and what a drop does. */
  headerDrop?: { id: TaskStatus; onDrop: (draggedId: number) => void };
  /** While selecting, each header gets its own "select all". */
  selection?: TaskSelection;
  /** Off while the left rail lists the same statuses. */
  statusStrip?: boolean;
}) {
  const [open, setOpen] = useState(() => initialOpenSections(selectedStatus));
  // Selecting a task in a folded section (from the sidebar, a notification)
  // opens that section: adjusted while rendering, React's pattern for state
  // that follows a prop, so the card is there in the same commit.
  // Keyed on the task as well as its status, so picking another task in a
  // section the user folded opens it again.
  const selectedKey = `${selectedTaskId ?? ""}:${selectedStatus ?? ""}`;
  const [seenSelected, setSeenSelected] = useState(selectedKey);
  if (seenSelected !== selectedKey) {
    setSeenSelected(selectedKey);
    if (selectedStatus !== null && !open.has(selectedStatus)) {
      setOpen(new Set([...open, selectedStatus]));
    }
  }

  const sectionEls = useRef(new Map<TaskStatus, HTMLElement>());
  const [jump, setJump] = useState<{ id: TaskStatus; nonce: number } | null>(null);
  const folds = (id: TaskStatus) =>
    hideDone && (id === "done" || id === "failed" || id === "cancelled");
  // A request already in the store when this board mounts (made while the
  // lanes showed, or left over) is not replayed: only a new nonce counts.
  const request = useDashboardStore((s) => s.statusJumpRequest);
  // Adjusted while rendering, like the selection above, so the section is
  // open in the same commit the scroll effect runs in.
  const [seenNonce, setSeenNonce] = useState(request?.nonce ?? 0);
  if (request && request.nonce !== seenNonce) {
    setSeenNonce(request.nonce);
    const id = request.status;
    // A status without a section here (Failed while empty) has nothing to open.
    if (sections.some((s) => s.id === id)) {
      if (!folds(id) && !open.has(id)) setOpen(new Set([...open, id]));
      setJump({ id, nonce: request.nonce });
    }
  }
  useEffect(() => {
    if (!jump) return;
    // Optional call: jsdom has no scrollIntoView.
    sectionEls.current.get(jump.id)?.scrollIntoView?.({
      block: "start",
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }, [jump]);

  const toggle = (id: TaskStatus) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <div className={`stacked-board${statusStrip ? " stacked-board--strip" : ""}`}>
      {statusStrip && (
        <TaskStatusStrip
          statuses={sections.map((s) => ({
            id: s.id,
            title: s.title,
            count: s.tasks.length,
            needsYou: s.needsYou,
            needsYouCount: s.needsYouCount,
          }))}
          onJump={(id) => useDashboardStore.getState().requestStatusJump(id)}
        />
      )}
      {sections.map((section) => {
        const expanded = open.has(section.id) && !folds(section.id);
        const bodyId = `stacked-section-${section.id}`;
        return (
          <section
            key={section.id}
            className="stacked-section"
            data-status={section.id}
            aria-label={section.title}
            ref={(el) => {
              if (el) sectionEls.current.set(section.id, el);
              else sectionEls.current.delete(section.id);
            }}
            // On the section, not the header button, so the header's margin
            // takes the drop too. The body's column handles its own drops.
            onDragOver={(e) => {
              if (headerDrop?.id !== section.id || inSectionBody(e.target)) return;
              if (e.dataTransfer.types.includes(TASK_DRAG_MIME)) e.preventDefault();
            }}
            onDrop={(e) => {
              if (headerDrop?.id !== section.id || inSectionBody(e.target)) return;
              const draggedId = Number(e.dataTransfer.getData(TASK_DRAG_MIME) || NaN);
              if (!Number.isFinite(draggedId)) return;
              e.preventDefault();
              headerDrop.onDrop(draggedId);
            }}
          >
            {selection?.selecting && !folds(section.id) && section.tasks.length > 0 && (
              <SelectColumn title={section.title} tasks={section.tasks} selection={selection} />
            )}
            <button
              type="button"
              className="stacked-section-header"
              aria-expanded={expanded}
              aria-controls={expanded ? bodyId : undefined}
              disabled={folds(section.id)}
              onClick={() => toggle(section.id)}
            >
              {expanded ? (
                <ChevronDownIcon size={12} aria-hidden="true" />
              ) : (
                <ChevronRightIcon size={12} aria-hidden="true" />
              )}
              <span className="stacked-section-title">{section.title}</span>
              <span className="kanban-column-count">{section.tasks.length}</span>
              {section.needsYou && (
                <span
                  className="stacked-section-dot"
                  role="img"
                  aria-label="A task here needs you"
                />
              )}
            </button>
            {expanded && (
              <div className="stacked-section-body" id={bodyId}>
                {renderBody(section)}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

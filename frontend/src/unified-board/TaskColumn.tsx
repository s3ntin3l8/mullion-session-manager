import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import type { Project, Session, Task, TaskStatus } from "../api/index.js";
import type { ResolvedTheme } from "../store/index.js";
import { TASK_DRAG_MIME } from "./dragTypes.js";
import { DIVIDER_KEY, groupAt, planDrop, readDropRows, stackLineKey } from "./dropPlacement.js";
import type { DropLine } from "./dropPlacement.js";
import { TaskCard } from "./TaskCard.js";
import { columnItems } from "./taskLanes.js";
import type { ColumnItem } from "./taskLanes.js";
import { BlockedIcon, ChevronDownIcon, ChevronRightIcon } from "../ui/icons.js";
import { SelectColumn } from "./SelectColumn.js";
import { shownColumnIds } from "./taskSelection.js";
import type { TaskSelection } from "./useTaskSelection.js";
import { Skeleton } from "../ui/Skeleton.js";
import { columnGroups, hasHeading } from "./taskGroups.js";
import type { TaskGroup, TaskGroupId } from "./taskGroups.js";
import { TaskGroupHeading } from "./TaskGroupHeading.js";
import { KeepGroupFocus } from "./KeepGroupFocus.js";
import { useGroupFolds } from "./useGroupFolds.js";

// Split out of UnifiedBoard.tsx (Wave 5 / PR 28 of
// .claude/plans/can-we-do-a-warm-cocke.md) — one status column of the
// board (backlog/ready/claimed/...), rendering its own drop target and the
// TaskCard.tsx list. Drop-target acceptance itself (`acceptsDrop`) stays a
// prop computed by the board — see UnifiedBoard.tsx's own
// "Same lifted-state pattern as TaskColumn's acceptsDrop" comment on
// `draggingSessionId` for why that pattern is lifted rather than owned
// locally.
export function TaskColumn({
  title,
  tasks,
  projectsById,
  sessionsById,
  theme,
  taskMasterEnabled,
  acceptsDrop,
  onOpen,
  onOpenSession,
  onDrop,
  onDragBegin,
  onDragFinish,
  collapsed,
  loading = false,
  rail = false,
  selectedTaskId = null,
  selectionSeq = 0,
  forceOpenGroups = false,
  headless = false,
  status,
  queuePositions,
  draggingId = null,
  unblocks,
  sortedByUnblocks = false,
  sorted = false,
  selection,
  singleProject,
}: {
  title: string;
  tasks: Task[];
  projectsById: Map<number, Project>;
  sessionsById: Map<number, Session>;
  theme: ResolvedTheme;
  taskMasterEnabled: boolean;
  acceptsDrop: boolean;
  onOpen: (task: Task) => void;
  onOpenSession: (session: Session) => void;
  // `before` is the task the card goes before: null for the end of the list,
  // FRONT_OF_QUEUE for the front of the queue. `group` is set for a reorder
  // inside one group: its tasks are then the list whose end null means.
  onDrop: (draggedId: number, before: number | null, group?: Task[]) => void;
  onDragBegin: (id: number) => void;
  onDragFinish: () => void;
  // #746 — the hide-done board filter collapses this column to header-only
  // (title + count) rather than removing it, so the count stays visible
  // without needing to hunt through a hidden column.
  collapsed?: boolean;
  // First task fetch hasn't landed. An empty column would say "No tasks"
  // before we know that, which is the same lie as the board-level "No
  // tasks yet." flash. Card-shaped bones keep the column's shape instead.
  loading?: boolean;
  // #2841 — an empty column shrinks to a narrow rail (name + count) instead of a
  // full-width "No tasks" box. It opens again while a card that can land here is being
  // dragged, so it stays a drop target. Off on phone, which shows one column at a time.
  rail?: boolean;
  // The task the detail view is showing; its card is ringed.
  selectedTaskId?: number | null;
  // Counts the times a task was opened, so opening one again opens its group.
  selectionSeq?: number;
  // A search or quick view is active: every group shows, whatever was saved.
  forceOpenGroups?: boolean;
  // The stacked board's sections draw their own header (title, count, the
  // needs-you dot, the fold), so the column renders its body only.
  headless?: boolean;
  // The lane's status, as data-status, so a jump from the left rail can find it.
  status?: TaskStatus;
  // Computed over the whole board, not this column's (possibly filtered) list.
  queuePositions?: ReadonlyMap<number, number>;
  // The card being dragged, anywhere on the board.
  draggingId?: number | null;
  // Also over the whole board: how many tasks each one is an open blocker of.
  unblocks?: ReadonlyMap<number, number>;
  // `tasks` is in dependent-count order, which a blocked stack would break.
  sortedByUnblocks?: boolean;
  // `tasks` is in the order "Sort by" chose: stacks stay, the queue divider goes.
  sorted?: boolean;
  selection?: TaskSelection;
  // The board is filtered to exactly one project.
  singleProject?: boolean;
}) {
  // What a drag over this column shows: a line where the order counts, else the
  // column highlighted.
  const [indicator, setIndicator] = useState<{ line: DropLine | null; highlight: boolean } | null>(
    null,
  );
  // Adjusted while rendering: the next drag must not start with this one's line.
  if (indicator && !acceptsDrop) setIndicator(null);
  // Which blocked stacks the user has opened, by stack key. Local to the column: a
  // stack is a view of the list, not state anyone else reads.
  const [openStacks, setOpenStacks] = useState<ReadonlySet<string>>(new Set());
  // Out of queue order the running and queued cards get no groups: the
  // divider between them would not say which runs next.
  const groups = useMemo((): TaskGroup[] | null => {
    if (!status || (status === "in_progress" && (sorted || sortedByUnblocks))) return null;
    return columnGroups(status, tasks);
  }, [status, tasks, sorted, sortedByUnblocks]);
  const groupOfId = useMemo(
    () => new Map(groups?.flatMap((g) => g.tasks.map((t) => [t.id, g.def.id] as const))),
    [groups],
  );
  const folds = useGroupFolds();
  // The group of the task opened last, shown until the user folds it. Adjusted
  // while rendering, like StackedBoard's sections.
  const openedKey = `${selectedTaskId ?? ""}:${selectionSeq}`;
  const [revealed, setRevealed] = useState<{ key: string; group: TaskGroupId | null }>({
    key: "",
    group: null,
  });
  // Closing the detail leaves the group as it is, so no card vanishes then.
  if (selectedTaskId !== null && tasks.length > 0 && revealed.key !== openedKey) {
    setRevealed({ key: openedKey, group: groupOfId.get(selectedTaskId) ?? null });
  }

  const sections = (groups ?? [{ def: null, tasks }]).map(({ def, tasks: members }) => {
    const heading = def !== null && hasHeading(def, groups?.length ?? 0);
    const locked = forceOpenGroups || def?.unfoldable === true;
    const open = !heading || locked || revealed.group === def.id || !folds.isFolded(def);
    const items: ColumnItem[] = !open
      ? []
      : sortedByUnblocks
        ? members.map((task, index) => ({ kind: "card", task, index }))
        : columnItems(members);
    return { def, tasks: members, heading, locked, open, items };
  });
  const shownIds = sections.flatMap((s) => shownColumnIds(s.items, openStacks));

  const columnKey = useId();
  const reportShown = selection?.reportShown;
  const shownKey = selection?.selecting && !collapsed ? shownIds.join(",") : null;
  useLayoutEffect(() => {
    reportShown?.(columnKey, shownKey);
    return () => reportShown?.(columnKey, null);
  }, [reportShown, columnKey, shownKey]);
  const bodyRef = useRef<HTMLDivElement>(null);

  const acceptsDrag = (e: DragEvent<HTMLDivElement>) =>
    acceptsDrop && e.dataTransfer.types.includes(TASK_DRAG_MIME);

  // Under "Sort by" and "Unblocks others" the cards are not in queue order, so
  // the place a card is dropped at does not count.
  const placeCounts = !sorted && !sortedByUnblocks;
  // A card of this column reorders inside its own group only. In progress has
  // its own rule (planDrop): everything above "Queued" is the front.
  const ownGroup =
    placeCounts && status !== "in_progress" && draggingId !== null
      ? groups?.find((g) => g.tasks.some((t) => t.id === draggingId))
      : undefined;
  const overOtherGroup = (column: Element, clientY: number) => {
    const body = column.querySelector(".kanban-column-body");
    if (!ownGroup || !body) return false;
    return groupAt(body, clientY)?.getAttribute("data-task-group") !== ownGroup.def.id;
  };
  // Null when a drop here would change nothing, or is over another group.
  const planAt = (column: Element, clientY: number, dragged: number | null) => {
    if (overOtherGroup(column, clientY)) return null;
    const body = column.querySelector(".kanban-column-body");
    const rowsOf = body && ownGroup ? groupAt(body, clientY) : body;
    return planDrop(
      rowsOf ? readDropRows(rowsOf) : { rows: [], dividerBottom: null },
      clientY,
      dragged,
      placeCounts,
    );
  };
  const lineOn = (key: string) => (indicator?.line?.key === key ? indicator.line.edge : undefined);
  const lineClass = (key: string) => {
    const edge = lineOn(key);
    return edge ? ` task-drop-${edge}` : "";
  };

  // Issue: a blocked task's own on-card badge is easy to miss while
  // scrolling past it — a column-level count makes "how many of these can I
  // actually work on" answerable at a glance, without opening each card.
  const blockedCount = tasks.filter((t) => t.blockedState === "blocked").length;
  // Not an empty column yet — we haven't been told there are no tasks.
  const pending = loading && tasks.length === 0;

  const selecting = selection?.selecting ?? false;
  const header = (
    <div className="kanban-column-header">
      {selecting && !collapsed && tasks.length > 0 && (
        <SelectColumn title={title} tasks={tasks} selection={selection!} />
      )}
      <span className="kanban-column-title">{title}</span>
      {/* Length is 0 until the first fetch lands, which is not an answer
          to "how many tasks". Omit the pill entirely: an empty span still
          paints the track (background and padding). */}
      {!pending && <span className="kanban-column-count">{tasks.length}</span>}
      {blockedCount > 0 && (
        <span
          className="kanban-column-blocked-count"
          role="img"
          title={`${blockedCount} blocked`}
          aria-label={`${blockedCount} blocked`}
        >
          <BlockedIcon size={10} aria-hidden="true" />
          {blockedCount}
        </span>
      )}
    </div>
  );

  if (collapsed) {
    return (
      <div className="kanban-column kanban-column-collapsed" data-status={status}>
        {header}
      </div>
    );
  }

  if (rail && tasks.length === 0 && !pending && !acceptsDrop) {
    return (
      <div className="kanban-column kanban-column-rail" data-status={status}>
        <span className="kanban-column-title">{title}</span>
        <span className="kanban-column-count">0</span>
      </div>
    );
  }

  const renderCard = (task: Task, inStack = false) => (
    <TaskCard
      key={task.id}
      task={task}
      project={projectsById.get(task.projectId)}
      workerSession={task.sessionId !== null ? sessionsById.get(task.sessionId) : null}
      reviewSession={task.reviewSessionId !== null ? sessionsById.get(task.reviewSessionId) : null}
      theme={theme}
      taskMasterEnabled={taskMasterEnabled}
      onOpen={() => onOpen(task)}
      onOpenSession={onOpenSession}
      onDragBegin={() => onDragBegin(task.id)}
      onDragFinish={onDragFinish}
      selected={selectedTaskId === task.id}
      inStack={inStack}
      queuePosition={queuePositions?.get(task.id)}
      unblocksCount={unblocks?.get(task.id)}
      dropEdge={lineOn(String(task.id))}
      selecting={selecting}
      checked={selection?.ids.has(task.id)}
      onSelect={(shift) => selection?.click(task.id, shift, shownIds)}
      onStartSelecting={selection ? () => selection.start(task.id) : undefined}
      singleProject={singleProject}
    />
  );

  const toggleStack = (key: string) =>
    setOpenStacks((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const renderStack = (item: Extract<ColumnItem, { kind: "stack" }>) => {
    const open = openStacks.has(item.key);
    const first = item.blockers[0];
    const label = `${item.members.length} blocked by #${first.number}${
      item.blockers.length > 1 ? ` +${item.blockers.length - 1}` : ""
    }`;
    return (
      <div
        key={`stack:${item.key}`}
        className={`task-stack${lineClass(stackLineKey(item.key))}`}
        // Read by dropPlacement.ts.
        data-stack-key={item.key}
        data-first-task-id={item.members[0].task.id}
        data-proposed={item.members[0].task.proposalState === "proposed" ? "" : undefined}
        data-running={item.members[0].task.status === "in_progress" ? "" : undefined}
      >
        <div className="task-stack-head">
          <button
            type="button"
            className="task-stack-summary"
            aria-expanded={open}
            onClick={() => toggleStack(item.key)}
          >
            <BlockedIcon size={12} aria-hidden="true" />
            <span>{label}</span>
            {open ? (
              <ChevronDownIcon size={12} aria-hidden="true" />
            ) : (
              <ChevronRightIcon size={12} aria-hidden="true" />
            )}
          </button>
          {first.htmlUrl && (
            <a
              className="task-stack-link"
              href={first.htmlUrl}
              target="_blank"
              rel="noreferrer"
              title={first.title}
              aria-label={`Open blocker #${first.number} on GitHub`}
            >
              #{first.number} ↗
            </a>
          )}
        </div>
        {open && (
          <div className="task-stack-cards">
            {item.members.map((m) => renderCard(m.task, true))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className={`kanban-column${tasks.length === 0 && !pending ? " kanban-column-is-empty" : ""}${acceptsDrop ? " kanban-column-accepting" : ""}`}
      data-status={status}
      onDragOver={(e) => {
        if (!acceptsDrag(e)) return;
        // Over another group of its own column: refused, with no line.
        if (overOtherGroup(e.currentTarget, e.clientY)) {
          setIndicator(null);
          return;
        }
        e.preventDefault();
        const line = placeCounts
          ? (planAt(e.currentTarget, e.clientY, draggingId)?.line ?? null)
          : null;
        // Moving within a column that cannot be reordered is refused: show nothing.
        const highlight = placeCounts
          ? tasks.length === 0
          : !tasks.some((t) => t.id === draggingId);
        setIndicator((prev) =>
          prev &&
          prev.highlight === highlight &&
          prev.line?.key === line?.key &&
          prev.line?.edge === line?.edge
            ? prev
            : { line, highlight },
        );
      }}
      onDragLeave={(e) => {
        // Crossing from one child to another is not leaving the column.
        const to = e.relatedTarget;
        if (to instanceof Node && e.currentTarget.contains(to)) return;
        setIndicator(null);
      }}
      onDrop={(e) => {
        setIndicator(null);
        if (!acceptsDrag(e)) return;
        e.preventDefault();
        const idStr = e.dataTransfer.getData(TASK_DRAG_MIME);
        const draggedId = Number(idStr);
        if (!idStr || !Number.isFinite(draggedId)) return;
        const plan = planAt(e.currentTarget, e.clientY, draggedId);
        if (plan) onDrop(draggedId, plan.before, ownGroup?.tasks);
      }}
    >
      {!headless && header}
      <div
        ref={bodyRef}
        className={`kanban-column-body${indicator?.highlight ? " kanban-card-drop-target" : ""}`}
      >
        <KeepGroupFocus root={bodyRef} groupOfId={groupOfId}>
          {pending ? (
            <>
              <Skeleton height={72} radius={9} />
              <Skeleton height={48} radius={9} />
            </>
          ) : tasks.length === 0 ? (
            <div className="kanban-column-empty">No tasks</div>
          ) : (
            sections.map(({ def, tasks: members, heading, locked, open, items }) => {
              const nodes = items.map((item) =>
                item.kind === "card" ? renderCard(item.task) : renderStack(item),
              );
              if (!def) return nodes;
              return (
                <div key={def.id} className="task-group" data-task-group={def.id}>
                  {heading && (
                    <TaskGroupHeading
                      def={def}
                      count={members.length}
                      open={open}
                      locked={locked}
                      onToggle={() => {
                        // Folding it also ends its "opened from elsewhere" show,
                        // and no other group's.
                        if (open && revealed.group === def.id)
                          setRevealed({ key: openedKey, group: null });
                        folds.setFolded(def.id, open);
                      }}
                      dropClass={def.id === "queued" ? lineClass(DIVIDER_KEY) : ""}
                    />
                  )}
                  {nodes}
                </div>
              );
            })
          )}
        </KeepGroupFocus>
      </div>
    </div>
  );
}

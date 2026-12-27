import { useBusyAction } from "./hooks/useBusyAction.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { useOpenTask } from "./hooks/useOpenTask.js";
import { useDashboardStore } from "./store/index.js";
import { useShallow } from "zustand/react/shallow";
import {
  BOARD_COLUMNS,
  TASK_COLUMNS,
  boardColumnOf,
  boardColumnTasks,
  claimBeforeId,
  FRONT_OF_QUEUE,
  dropAction,
  computeTaskReorder,
  dropIndex,
  PHONE_SEGMENTS,
  foldClaimedCounts,
  openingPhoneSegment,
  queuePositions,
  withQueuePlaces,
  dropNeighbour,
  isQueueStatus,
  orderTasksForColumn,
  phoneSegmentsNeedingYou,
  phoneSegmentCount,
} from "./tasksBoard.js";
import type { PhoneSegmentId } from "./tasksBoard.js";
import { collectTaskSessionIds, adhocSessionsByColumn } from "./boardLanes.js";
import type { Session, TaskStatus } from "./api/index.js";
import { ApiError } from "./api/index.js";
import { LayersIcon } from "./ui/icons.js";
import { EmptyStateNote } from "./ui/EmptyState.js";
import { TaskFilterBar } from "./unified-board/TaskFilterBar.js";
import { TaskStatsPage } from "./unified-board/TaskStatsPage.js";
import { TaskFacetsPanel } from "./unified-board/TaskFacetsPanel.js";
import { useTaskFilters } from "./unified-board/useTaskFilters.js";
import { NO_EPIC, facetsOpen } from "./unified-board/taskFilters.js";
import type { TaskFilters } from "./unified-board/taskFilters.js";
import { TaskColumn } from "./unified-board/TaskColumn.js";
import { DisplayLayoutControls } from "./unified-board/DisplayLayoutControls.js";
import { TaskLaneHeader } from "./unified-board/TaskLaneHeader.js";
import {
  epicColourSlot,
  epicProgress,
  epicUrl,
  groupLanes,
  laneKeyOf,
} from "./unified-board/taskLanes.js";
import { AdhocLane } from "./unified-board/AdhocLane.js";
import { PhoneLaneStrip } from "./unified-board/PhoneLaneStrip.js";
import { usePhoneLaneSwipe } from "./unified-board/usePhoneLaneSwipe.js";
import { heldText, isFeatureHeld } from "./featureBuild.js";
import { needsYouReason } from "./github/taskMasterSummary.js";
import { openEpicInSidebar } from "./lib/sidebarLinks.js";
import { newUndoToken, offerUndo } from "./undoAction.js";
import { StackedBoard } from "./unified-board/StackedBoard.js";
import { dragAutoScroll } from "./unified-board/dragAutoScroll.js";
import { TaskActionBar } from "./unified-board/TaskActionBar.js";
import { selectableIds } from "./unified-board/taskSelection.js";
import { useTaskSelection } from "./unified-board/useTaskSelection.js";
import { boardCompactsToolbar, boardStacks, stackSections } from "./unified-board/stackLayout.js";
import type { StackSection } from "./unified-board/stackLayout.js";
import {
  MOTION_EASE,
  MOTION_FADE_MS,
  MOTION_LAYOUT_MS,
  prefersReducedMotion,
} from "./lib/motion.js";

const EMPTY_SECTIONS: StackSection[] = [];

// The board's own width, measured (#3011): whether it stacks depends on the
// room it has, not on the device or the tier, so a narrow desktop window and
// an opening right sidebar stack it too. 0 until measured (and always in
// jsdom), which keeps the lanes. `onBeforeChange` runs with the new width
// before React re-renders, while the old layout is still on screen, so the
// caller can note where things were.
function useBoardWidth(
  ref: RefObject<HTMLElement | null>,
  onBeforeChange: (width: number) => void,
): number {
  const [width, setWidth] = useState(0);
  const onBeforeChangeRef = useRef(onBeforeChange);
  useLayoutEffect(() => {
    onBeforeChangeRef.current = onBeforeChange;
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Measured before the first paint, so a narrow board never shows its
    // lanes for a frame and then stacks.
    setWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const next = el.getBoundingClientRect().width;
      onBeforeChangeRef.current(next);
      setWidth(next);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

// The window's inner width, for the facets panel's "Auto" setting.
function useViewportWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return width;
}

// What the empty-board note says when filters hide every task.
function emptyBoardMessage(f: TaskFilters): string {
  const where = f.projectIds.length > 0 ? " in the selected projects" : "";
  if (
    f.agents.length > 0 ||
    f.hosts.length > 0 ||
    f.waitKinds.length > 0 ||
    f.types.length > 0 ||
    f.areas.length > 0 ||
    f.unblocking ||
    f.text.trim() !== ""
  )
    return "No tasks match the current filters.";
  if (f.epicKeys.length > 0) {
    return `No tasks match the selected epic${f.epicKeys.length > 1 ? "s" : ""}${where}.`;
  }
  switch (f.view) {
    case "needs-me":
      return `No tasks need you${where}.`;
    case "startable":
      return `No tasks can start now${where}.`;
    case "running":
      return `No running tasks${where}.`;
    case "blocked":
      return `No blocked tasks${where}.`;
    case "not-blocked":
      return `No unblocked tasks${where}.`;
    case "awaiting-merge":
      return `No tasks awaiting merge${where}.`;
    default:
      return `No tasks in the selected projects.`;
  }
}

// Merges Mullion's two Kanban surfaces (issue #211's session-only
// KanbanBoard.tsx + 6.5/#218's TasksPanel.tsx, both deleted) into one: task
// status columns are the board, every session not owned by a task collects
// in an "ad-hoc sessions" lane beneath it, and a task-owned session instead
// renders nested on its own card (unified-board/TaskCard.tsx's
// TaskSessionSlot). The sole `viewMode === "kanban"` overlay surface in
// App.tsx.
//
// Split into unified-board/*.tsx (Wave 5 / PR 28 of
// .claude/plans/can-we-do-a-warm-cocke.md) — this file now owns the board's
// own orchestration (task drag-and-drop, opening a task in the sidebar or the docked
// panel, the ad-hoc lane's collapse/grouping) while TaskFilterBar/TaskColumn/
// TaskCard/TaskSessionSlot/LaneCard live in unified-board/ as focused,
// mostly-presentational components.
export function UnifiedBoard({
  onOpenSession,
  onSessionEnded,
  phone = false,
  covered = false,
  onOpenHostSettings,
  railStatusList = false,
  selectedTaskId: selectedTaskIdProp,
}: {
  onOpenSession: (session: Session) => void;
  onSessionEnded: (session: Session) => void;
  // Phone tier: one column at a time behind a status strip, filters in a
  // sheet, no ad-hoc lane (the session picker covers those sessions), and
  // Android back closes the task detail. Unset elsewhere = the full board.
  phone?: boolean;
  // Phone tier: a sidebar view, the Inbox or Settings is over the board (#4386).
  covered?: boolean;
  onOpenHostSettings?: () => void;
  // Whether the left rail is on screen with its status list (rail/RailStatusList.tsx):
  // the stacked board's own status strip would only repeat it.
  railStatusList?: boolean;
  // The task whose card is ringed. Unset = the store's selection (the task the
  // right sidebar shows in detail, #2842); the board holds no selection of its own.
  selectedTaskId?: number | null;
}) {
  const { run: retryTasks, busy: retryingTasks } = useBusyAction(() =>
    useDashboardStore.getState().refreshTasks(),
  );
  const storeSelectedTaskId = useDashboardStore((s) => s.selectedTaskId);
  const selectedTaskId =
    selectedTaskIdProp === undefined ? storeSelectedTaskId : selectedTaskIdProp;
  const statsOpen = useDashboardStore((s) => s.taskStatsOpen);
  const selectionSeq = useDashboardStore((s) => s.taskSelectionSeq);

  // P1 perf fix — was a single bare `useDashboardStore()` (whole-store
  // subscription). `refreshTasks`/`updateTask`/`createTask`/`deleteSession`/
  // `setViewMode`/`setKanbanColumnOrder` are all pure action-callers (used
  // inside effects/handlers below, never read as a value) — see the
  // useDashboardStore.getState() calls at their own call sites instead of
  // subscribing to them here.
  const {
    tasks: storeTasks,
    tasksLoaded,
    projectsLoaded,
    projectsError,
    hostsLoaded,
    tasksError,
    sessions,
    projects,
    hosts,
    taskMasterEnabled,
    hideEndedSessions,
    kanbanOrder,
    theme,
  } = useDashboardStore(
    useShallow((s) => ({
      tasks: s.tasks,
      tasksLoaded: s.tasksLoaded,
      projectsLoaded: s.projectsLoaded,
      projectsError: s.projectsError,
      hostsLoaded: s.hostsLoaded,
      tasksError: s.tasksError,
      sessions: s.sessions,
      projects: s.projects,
      hosts: s.hosts,
      taskMasterEnabled: s.taskMasterEnabled,
      hideEndedSessions: s.hideEndedSessions,
      kanbanOrder: s.kanbanOrder,
      theme: s.theme,
    })),
  );

  useEffect(() => {
    void useDashboardStore.getState().refreshTasks();
  }, []);
  // Each task's place in the queue, worked out before any filter or lane.
  const tasks = useMemo(() => withQueuePlaces(storeTasks), [storeTasks]);

  const projectsById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);

  // Every board filter (project, quick view, epic, agent, text, hide done, archived)
  // lives in useTaskFilters (#2840). They are all client-only render-time filters, not
  // fetch params: `tasks` in the store always holds every task install-wide (see
  // store.ts's refreshTasks), and must keep doing so, because computeTaskReorder below
  // reindexes a target column's FULL contents on every drop, including whatever a
  // filter is currently hiding. #610 considered and cut a project filter for exactly
  // this hazard ("the drag/reorder math indexes against the rendered list, not the
  // full store list, and filtering would silently corrupt boardOrder on drop") —
  // applyDrop closes that gap: a TaskColumn reports a drop by its neighbouring task,
  // and dropIndex finds that neighbour in the full, unfiltered column before
  // computeTaskReorder ever sees it, whatever filters produced `visibleTasks`.
  // The project the right sidebar follows, for the project picker's "follow" option (#2858).
  const followedProjectId = useDashboardStore((s) => s.followedProjectId);
  const filterApi = useTaskFilters(
    tasks,
    projects,
    followedProjectId,
    sessions,
    hosts ?? [],
    // A failed first load has nothing to say about what was deleted.
    {
      projects: projectsLoaded && (!projectsError || projects.length > 0),
      epics: tasksLoaded && (!tasksError || tasks.length > 0),
      hosts: hostsLoaded,
    },
  );
  const { visibleTasks, filters, effectiveHideDone: hideDone, density } = filterApi;
  const forceOpenGroups = filters.text.trim() !== "" || filters.view !== "all";
  // #2841 — grouping into lanes needs width and a second axis; phone shows one status
  // column at a time and stays flat.
  const groupBy = phone ? "none" : filterApi.groupBy;
  // Nothing to group yet (empty board, or a filter hid everything): the flat columns
  // still render so the board keeps its shape.
  const grouped = groupBy !== "none" && visibleTasks.length > 0;
  const lanes = useMemo(
    () => groupLanes(visibleTasks, grouped ? groupBy : "none", projectsById),
    [visibleTasks, grouped, groupBy, projectsById],
  );
  const activeProjectIds = filters.projectIds;
  const viewportWidth = useViewportWidth();
  // Stacked (one section per status) while the board is too narrow for three
  // lanes; the phone keeps its own one-column layout.
  const rootRef = useRef<HTMLDivElement>(null);
  // Where the selected card was just before the board changed between lanes
  // and stacked, so it can travel from there to its new place.
  const travelFromRef = useRef<DOMRect | null>(null);
  const stackedRef = useRef(false);
  const boardWidth = useBoardWidth(rootRef, (next) => {
    if (phone || boardStacks(next) === stackedRef.current) return;
    travelFromRef.current = selectedCardRect(rootRef.current, selectedTaskId);
  });
  const stacked = !phone && boardStacks(boardWidth);
  const compactToolbar =
    !phone && boardCompactsToolbar(boardWidth) ? (stacked ? "stacked" : "lanes") : null;
  const facetsShown =
    !phone && !stacked && facetsOpen(filterApi.facets, viewportWidth, projects.length);
  const shownIds = useMemo(() => selectableIds(visibleTasks, hideDone), [visibleTasks, hideDone]);
  const selection = useTaskSelection(shownIds);
  // The statuses with their counts under the current filters: the stacked
  // sections, and what the left rail lists in Tasks mode (#3026), so the two
  // cannot drift. Published to the store for the rail.
  // "Sort by" and "Unblocks others" show the columns in an order that is not the
  // queue's. A chosen sort wins over the filter's.
  const sort = filterApi.sort;
  const sorted = sort.by !== "queue";
  const sortedByUnblocks = filters.unblocking && !sorted;
  const unblockSort = sortedByUnblocks ? filterApi.unblocks : undefined;
  const statusSections = useMemo(
    () => stackSections(visibleTasks, unblockSort, sort),
    [visibleTasks, unblockSort, sort],
  );
  const stackedSections = stacked ? statusSections : EMPTY_SECTIONS;
  useEffect(() => {
    // The rail is not rendered on the phone: publish nothing there, and retract
    // what a wider layout published before the window narrowed.
    useDashboardStore.getState().setBoardStatuses(
      (phone ? [] : statusSections).map((s) => ({
        id: s.id,
        title: s.title,
        count: s.tasks.length,
        needsYou: s.needsYou,
        needsYouCount: s.needsYouCount,
      })),
    );
  }, [statusSections, phone]);
  useEffect(() => () => useDashboardStore.getState().setBoardStatuses([]), []);
  // A jump to a status while the lanes show: scroll that lane into view. (The
  // stacked board consumes the request itself, StackedBoard.tsx.) A request
  // made before this board mounted is not replayed.
  const statusJump = useDashboardStore((s) => s.statusJumpRequest);
  const jumpHandledRef = useRef(statusJump?.nonce ?? 0);
  useEffect(() => {
    if (!statusJump || statusJump.nonce === jumpHandledRef.current) return;
    jumpHandledRef.current = statusJump.nonce;
    const stats = useDashboardStore.getState();
    if (stats.taskStatsOpen) stats.setTaskStatsOpen(false);
    if (stacked || phone) return;
    // Optional call: jsdom has no scrollIntoView.
    // With Group by there is one lane per epic or project, so one column per
    // status in each: prefer one holding cards over an empty rail chip.
    const columns = rootRef.current?.querySelectorAll<HTMLElement>(
      `.kanban-column[data-status="${statusJump.status}"]`,
    );
    const target =
      Array.from(columns ?? []).find(
        (el) =>
          !el.classList.contains("kanban-column-is-empty") &&
          !el.classList.contains("kanban-column-rail"),
      ) ?? columns?.[0];
    // Optional call: jsdom has no scrollIntoView.
    target?.scrollIntoView?.({
      inline: "start",
      block: "nearest",
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }, [statusJump, stacked, phone]);
  const selectedTask =
    selectedTaskId !== null ? (tasks.find((t) => t.id === selectedTaskId) ?? null) : null;
  const selectedStatus = selectedTask ? boardColumnOf(selectedTask.status) : null;

  // The selected card stays in view when the layout changes under it, and
  // travels there (docs/motion.md: layout changes carry their content).
  // The first measurement is where the board starts, not a change: nothing moves.
  const measuredRef = useRef(false);
  useLayoutEffect(() => {
    const firstMeasurement = !measuredRef.current && boardWidth > 0;
    if (boardWidth > 0) measuredRef.current = true;
    if (stackedRef.current === stacked) return;
    stackedRef.current = stacked;
    if (firstMeasurement) return;
    const from = travelFromRef.current;
    travelFromRef.current = null;
    const card = findCard(rootRef.current, selectedTaskId);
    if (!card) return;
    // Optional calls: jsdom has neither scrollIntoView nor animate.
    card.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (typeof card.animate !== "function") return;
    if (prefersReducedMotion() || !from) {
      card.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: MOTION_FADE_MS,
        easing: MOTION_EASE,
      });
      return;
    }
    const to = card.getBoundingClientRect();
    if (!to.width) return;
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    card.animate(
      [
        {
          transform: `translate(${dx}px, ${dy}px) scaleX(${from.width / to.width})`,
          transformOrigin: "0 0",
        },
        { transform: "none", transformOrigin: "0 0" },
      ],
      { duration: MOTION_LAYOUT_MS, easing: MOTION_EASE },
    );
  }, [stacked, selectedTaskId, boardWidth]);

  const taskSessionIds = useMemo(() => collectTaskSessionIds(tasks, sessions), [tasks, sessions]);
  const laneColumns = useMemo(
    () => adhocSessionsByColumn(sessions, taskSessionIds, hideEndedSessions),
    [sessions, taskSessionIds, hideEndedSessions],
  );

  // Issue: this wrapper used to be the ONLY path in the whole frontend that
  // reset viewMode before opening a session's panel — every other entry
  // point (sidebar rows, the command palette, deep links) left it at
  // "kanban", so the panel opened invisibly behind this board's own z-index
  // 100 overlay (.kanban-board-overlay, styles.css). That invariant now
  // lives in usePanelOpener.ts's own leaveTaskView, called first inside
  // EVERY opener it returns (onOpenSession included), which is what makes
  // this wrapper redundant — `onOpenSession` itself does what this used to
  // do, for every call site, not just the ones that went through here.
  // In the store (#3288): the phone's tab bar opens the same form.
  const creating = useDashboardStore((s) => s.newTaskFormOpen);
  // Same fire-and-forget-with-resync posture PR #477 established in
  // TasksPanel.tsx — surfaced here verbatim rather than reimplemented.
  const [dragError, setDragError] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<number | null>(null);
  const queue = useMemo(() => {
    const autoClaimOff = new Set(projects.filter((p) => p.autoClaim === false).map((p) => p.id));
    return queuePositions(tasks, undefined, autoClaimOff);
  }, [tasks, projects]);
  const draggingTask =
    draggingId !== null ? (tasks.find((t) => t.id === draggingId) ?? null) : null;

  // `before` is what the column reported: the task the card goes before, null for
  // below the last card shown, or FRONT_OF_QUEUE.
  // `scope` is the task list the dropped-on column rendered from: every visible task,
  // or one lane's tasks when the board is grouped. `laneKey` is that lane's key (null
  // when ungrouped). In progress also lists Claimed tasks, so a queued card's reorder
  // there is re-aimed at its own status before the index is translated.
  const applyDrop = (
    draggedId: number,
    columnId: TaskStatus,
    before: number | null,
    scope: typeof visibleTasks = visibleTasks,
    laneKey: string | null = null,
  ) => {
    const dragged = tasks.find((t) => t.id === draggedId);
    if (!dragged) return;
    // A lane is an epic or a project: dropping into another one would change the
    // parent (or the project), which dragging never does. Refused, nothing written.
    if (laneKey !== null && laneKeyOf(dragged, groupBy) !== laneKey) return;
    const action = dropAction(dragged.status, columnId, taskMasterEnabled);
    if (action === "refuse") return;
    // #4623 — a held sub-issue offers no claim, by drag either.
    if (action === "claim" && isFeatureHeld(dragged)) {
      setDragError(`${heldText(dragged.featureBuildOf as number)}.`);
      return;
    }
    setDragError(null);
    const fail = (fallback: string) => (err: unknown) => {
      setDragError(err instanceof ApiError ? err.message : fallback);
      void useDashboardStore.getState().refreshTasks();
    };
    // A claim has its own endpoint, which also takes the place in the queue.
    // No optimistic move: a refused claim leaves the card in Ready.
    if (action === "claim") {
      // Out of queue order the queued cards name no place: only a drop on
      // or above the running ones (FRONT_OF_QUEUE) keeps the front.
      useDashboardStore
        .getState()
        .claimTask(draggedId, {
          beforeTaskId:
            (sorted || unblockSort) && before !== FRONT_OF_QUEUE
              ? null
              : claimBeforeId(tasks, scope, draggedId, before),
        })
        .catch(fail("Failed to claim task"));
      return;
    }
    const targetStatus = columnId === "in_progress" ? "claimed" : columnId;
    // The front of a queued column is before its first queued card.
    const neighbour =
      before === FRONT_OF_QUEUE
        ? (orderTasksForColumn(tasks, targetStatus).find((t) => t.id !== draggedId)?.id ?? null)
        : before;
    // Where the shown order is not the queue order a drop cannot reorder, and a
    // move to another column goes to the end of it.
    const outOfOrder = sorted || unblockSort !== undefined;
    if (outOfOrder && action === "reorder") {
      setDragError(
        sorted
          ? "Reordering is off while the board is sorted."
          : 'Reordering is off while "Unblocks others" is on.',
      );
      return;
    }
    const saveFailed = fail("Failed to save the reordered task");
    // #4490 — one token for every request of this drop.
    const token = newUndoToken();
    const movedOn = () => offerUndo(token, `Moved "${dragged.title}"`);
    // Ready and queued cards go through one endpoint, by neighbour.
    if (!outOfOrder && isQueueStatus(targetStatus)) {
      const { placeTask, unclaimTask } = useDashboardStore.getState();
      const target = dropNeighbour(scope, draggedId, targetStatus, neighbour);
      const place = () =>
        placeTask(draggedId, target, token).then((notice) => {
          setDragError(notice);
          movedOn();
        }, saveFailed);
      if (action === "unclaim") {
        // Leave the queue first; only then give the card its place in Ready.
        unclaimTask(draggedId, token).then(place, fail("Failed to move the task back to Ready"));
      } else void place();
      return;
    }
    if (outOfOrder && action === "unclaim") {
      // It joins the end of Ready by itself.
      useDashboardStore
        .getState()
        .unclaimTask(draggedId, token)
        .then(movedOn, fail("Failed to move the task back to Ready"));
      return;
    }
    const targetIndex = outOfOrder
      ? orderTasksForColumn(tasks, targetStatus).length
      : dropIndex(tasks, scope, targetStatus, draggedId, neighbour);
    const updates = computeTaskReorder(tasks, draggedId, targetStatus, targetIndex);
    const saves = updates.map((update) => {
      const patch: { status?: "backlog" | "ready"; boardOrder: number } = {
        boardOrder: update.boardOrder,
      };
      if (update.id === draggedId && update.status !== dragged.status) {
        patch.status = update.status as "backlog" | "ready";
      }
      return useDashboardStore
        .getState()
        .updateTask(update.id, patch, token)
        .then(
          () => true,
          (err: unknown) => {
            saveFailed(err);
            return false;
          },
        );
    });
    void Promise.all(saves).then((saved) => {
      if (saved.includes(true)) movedOn();
    });
  };

  // A card click selects the task and shows its detail (#2843: the board no
  // longer has a drawer of its own): in the right sidebar's Tasks view (#3011),
  // which the phone shows full screen (#3014). useOpenTask owns that for every
  // caller (this board, the GitHub and Git views' task chips, the issue view),
  // so they cannot drift apart.
  const openTask = useOpenTask();

  // Per-status counts (after the board's filters) for the phone's lane strip.
  const statusCounts = useMemo(() => {
    const counts = Object.fromEntries(TASK_COLUMNS.map((c) => [c.id, 0])) as Record<
      TaskStatus,
      number
    >;
    for (const task of visibleTasks) counts[task.status] += 1;
    // Queued tasks are listed under In progress (tasksBoard.ts BOARD_COLUMNS).
    return foldClaimedCounts(counts);
  }, [visibleTasks]);
  // The phone shows four lanes, one at a time (#3014).
  const [phoneSegmentChoice, setPhoneSegmentChoice] = useState<PhoneSegmentId | null>(null);
  const phoneSegments = PHONE_SEGMENTS.filter((seg) => !(hideDone && seg.id === "done"));
  // Lanes holding a task that needs the owner get a dot, and the board opens
  // on the first of them (#3014).
  const segmentsNeedingYou = useMemo(
    () => phoneSegmentsNeedingYou(visibleTasks, (t) => needsYouReason(t) !== null),
    [visibleTasks],
  );
  const phoneSegment =
    phoneSegmentChoice !== null && phoneSegments.some((seg) => seg.id === phoneSegmentChoice)
      ? phoneSegmentChoice
      : openingPhoneSegment(
          statusCounts,
          phoneSegments.map((seg) => seg.id),
          segmentsNeedingYou,
        );
  const lanesBodyRef = useRef<HTMLDivElement>(null);
  usePhoneLaneSwipe(
    lanesBodyRef,
    phone,
    phoneSegments.map((seg) => seg.id),
    phoneSegment,
    setPhoneSegmentChoice,
  );
  // The phone's current lane: the status columns it shows.
  const visibleColumnIds: TaskStatus[] = [
    ...(PHONE_SEGMENTS.find((seg) => seg.id === phoneSegment)?.statuses ?? []),
  ];

  const retryButton = (
    <button
      type="button"
      className="git-panel-fetch-btn"
      disabled={retryingTasks}
      aria-busy={retryingTasks || undefined}
      onClick={retryTasks}
    >
      {retryingTasks ? "Retrying…" : "Retry"}
    </button>
  );
  // The board's empty states (#3243): centred over the lanes area, icon above
  // text, instead of a block in the board's top-left corner. Shown OVER the
  // columns, not instead of them: the empty columns underneath still show the
  // board's shape and stay drop targets. Each is gated on tasksLoaded (store.ts),
  // or it would flash on every board open while the first refreshTasks() is in
  // flight; a failed fetch is not an empty list (audit finding 15), so the
  // "no tasks" note is gated on !tasksError.
  let boardNoteBody: ReactNode = null;
  if (tasksError && tasks.length === 0) {
    boardNoteBody = (
      <>
        <LayersIcon size={20} />
        <div>Couldn't load tasks.</div>
        <div className="tasks-panel-empty-hint">{tasksError}</div>
        {retryButton}
      </>
    );
  } else if (tasksLoaded && tasks.length === 0 && !tasksError) {
    boardNoteBody = (
      <>
        <LayersIcon size={20} />
        <div>No tasks yet.</div>
        <div className="tasks-panel-empty-hint">
          Label a GitHub issue <code>mullion-task</code>, or use "New task" above to create one
          locally.
        </div>
      </>
    );
  } else if (tasksLoaded && tasks.length > 0 && visibleTasks.length === 0) {
    // There ARE tasks, an active filter hides all of them. The message and
    // clear actions are filter-aware rather than always blaming the project
    // filter — a Blocked view with zero blocked tasks isn't fixed by "Clear
    // the project filter".
    boardNoteBody = (
      <>
        <LayersIcon size={20} />
        <div>{emptyBoardMessage(filters)}</div>
        {filters.view !== "all" && (
          <button
            type="button"
            className="tasks-panel-empty-hint-clear"
            onClick={() => filterApi.setView("all")}
          >
            Show every task
          </button>
        )}
        {activeProjectIds.length > 0 && (
          <button
            type="button"
            className="tasks-panel-empty-hint-clear"
            onClick={() => filterApi.setProjectIds([])}
          >
            Clear the project filter
          </button>
        )}
        {filters.epicKeys.length > 0 && (
          <button
            type="button"
            className="tasks-panel-empty-hint-clear"
            onClick={() => filterApi.setEpicKeys([])}
          >
            Clear the epic filter
          </button>
        )}
        {(filters.agents.length > 0 ||
          filters.hosts.length > 0 ||
          filters.waitKinds.length > 0 ||
          filters.types.length > 0 ||
          filters.areas.length > 0 ||
          filters.unblocking ||
          filters.text.trim() !== "") && (
          <button
            type="button"
            className="tasks-panel-empty-hint-clear"
            onClick={filterApi.clearFilters}
          >
            Clear all filters
          </button>
        )}
      </>
    );
  }
  const boardNote =
    boardNoteBody === null ? null : (
      <div className="task-board-empty">
        <EmptyStateNote className="task-board-empty-note">{boardNoteBody}</EmptyStateNote>
      </div>
    );

  return (
    <div
      className="kanban-unified"
      ref={rootRef}
      data-board-layout={stacked ? "stacked" : "lanes"}
      // The board stays laid out but hidden under the stats page, so its
      // filters and scroll positions are still there on the way back.
      data-stats={statsOpen || undefined}
      onDragOverCapture={(e) => {
        if (draggingId !== null) dragAutoScroll(e.target, e.clientY);
      }}
    >
      <div className="kanban-unified-main">
        {!tasksLoaded && (
          <span className="visually-hidden" role="status">
            Loading tasks
          </span>
        )}
        <div
          className={`kanban-unified-tasks task-density-${density}`}
          // Busy marks the columns in flux, not the announcement. The
          // status is a sibling of this element: aria-busy tells assistive
          // technology to defer anything inside the subtree, so nesting the
          // status here would silence it. A role="status" on the region
          // itself would also read the toolbar out.
          aria-busy={tasksLoaded ? undefined : true}
        >
          <TaskFilterBar
            api={filterApi}
            projects={projects}
            phone={phone}
            covered={covered || statsOpen}
            onOpenHostSettings={onOpenHostSettings}
            compact={compactToolbar}
            facetsShown={facetsShown}
            creating={creating}
            onToggleCreate={() => useDashboardStore.getState().setNewTaskFormOpen(!creating)}
            onOpenStats={() => useDashboardStore.getState().setTaskStatsOpen(true)}
            createTask={(projectId, title) =>
              useDashboardStore.getState().createTask(projectId, title)
            }
            onCreated={() => useDashboardStore.getState().setNewTaskFormOpen(false)}
            clearDoneTasks={(opts) => useDashboardStore.getState().clearDoneTasks(opts)}
            selection={{
              selecting: selection.selecting,
              locked: selection.locked,
              toggle: () => (selection.selecting ? selection.stop() : selection.start()),
              selectAll: () => selection.setMany([...shownIds], true),
            }}
            displayExtra={
              <DisplayLayoutControls
                groupBy={filterApi.groupBy}
                onGroupBy={filterApi.setGroupBy}
                sort={filterApi.sort}
                onSort={filterApi.setSort}
                density={density}
                onDensity={filterApi.setDensity}
                // Only the lanes are grouped, so a stacked board has no use for it.
                showGroupBy={!phone && compactToolbar !== "stacked"}
              />
            }
          />
          {phone && (
            <PhoneLaneStrip
              lanes={phoneSegments.map((segment) => ({
                id: segment.id,
                title: segment.title,
                count: phoneSegmentCount(statusCounts, segment),
              }))}
              current={phoneSegment}
              needingYou={segmentsNeedingYou}
              onSelect={setPhoneSegmentChoice}
            />
          )}
          {dragError && (
            <div className="task-detail-error tasks-panel-drag-error" role="status">
              {dragError}
            </div>
          )}
          {!taskMasterEnabled && draggingTask?.status === "ready" && (
            // Over the columns, not above them: a layout shift as a drag starts
            // can end the drag in Chrome.
            <div className="tasks-drag-note" role="status">
              Claiming is disabled — Task Master is off
            </div>
          )}
          {/* Audit finding 15 — a FAILED task fetch is NOT an empty task
              list. When the tasks ARE on screen (the columns below are the
              last known good ones), the failure is a centred line above the
              columns rather than the centred note over them (#3243), which
              would cover the cards. The failure is spelled out in words
              (never by colour alone), and Retry re-runs the fetch. */}
          {tasksError && tasks.length > 0 && (
            <EmptyStateNote className="task-board-stale-note">
              <div>Could not refresh tasks — showing the last known list.</div>
              <div className="tasks-panel-empty-hint">{tasksError}</div>
              {retryButton}
            </EmptyStateNote>
          )}
          <div
            ref={lanesBodyRef}
            className={`task-board-body${facetsShown ? " task-board-body--facets" : ""}`}
          >
            {facetsShown && <TaskFacetsPanel api={filterApi} projects={projects} />}
            {stacked ? (
              <div className="task-board-lanes task-board-lanes--stacked">
                <StackedBoard
                  statusStrip={!railStatusList}
                  selection={selection}
                  sections={stackedSections}
                  selectedTaskId={selectedTaskId}
                  selectedStatus={selectedStatus}
                  hideDone={hideDone}
                  headerDrop={
                    draggingTask &&
                    dropAction(draggingTask.status, "in_progress", taskMasterEnabled) === "claim"
                      ? {
                          id: "in_progress",
                          onDrop: (id) => applyDrop(id, "in_progress", FRONT_OF_QUEUE),
                        }
                      : undefined
                  }
                  renderBody={(section) => (
                    <TaskColumn
                      selection={selection}
                      title={section.title}
                      headless
                      status={section.id}
                      projectsById={projectsById}
                      sessionsById={sessionsById}
                      theme={theme}
                      tasks={section.tasks}
                      taskMasterEnabled={taskMasterEnabled}
                      acceptsDrop={
                        draggingTask !== null &&
                        dropAction(draggingTask.status, section.id, taskMasterEnabled) !== "refuse"
                      }
                      draggingId={draggingId}
                      onOpen={(task) => openTask(task.id)}
                      onOpenSession={onOpenSession}
                      onDrop={(draggedId, before, group) =>
                        applyDrop(draggedId, section.id, before, group)
                      }
                      selectionSeq={selectionSeq}
                      forceOpenGroups={forceOpenGroups}
                      queuePositions={queue}
                      unblocks={filterApi.unblocks}
                      sortedByUnblocks={sortedByUnblocks}
                      sorted={sorted}
                      singleProject={filters.projectIds.length === 1}
                      onDragBegin={setDraggingId}
                      onDragFinish={() => setDraggingId(null)}
                      loading={!tasksLoaded}
                      selectedTaskId={selectedTaskId}
                    />
                  )}
                />
                {/* After the sections, not over them: the stacked rows fill
                    the lanes' width, so the note takes the space below them. */}
                {boardNote}
              </div>
            ) : (
              <div className="task-board-lanes">
                {boardNote}
                {lanes.map((lane) => {
                  const epicKey = groupBy === "epic" && lane.key !== NO_EPIC ? lane.key : null;
                  const sample = lane.tasks[0];
                  const progress = epicKey !== null ? epicProgress(tasks, epicKey) : null;
                  return (
                    <section
                      key={lane.key}
                      className={grouped ? "task-lane" : "task-lane task-lane-flat"}
                      aria-label={grouped ? lane.title : undefined}
                    >
                      {grouped && (
                        <TaskLaneHeader
                          title={lane.title}
                          priority={
                            groupBy === "project"
                              ? (projectsById.get(Number(lane.key))?.priority ?? null)
                              : null
                          }
                          epic={
                            epicKey !== null && sample?.parentIssueRepo && sample.parentIssueNumber
                              ? {
                                  repo: sample.parentIssueRepo,
                                  number: sample.parentIssueNumber,
                                }
                              : null
                          }
                          count={lane.tasks.length}
                          colour={
                            epicKey !== null ? `var(--lane-${epicColourSlot(epicKey)})` : null
                          }
                          progress={progress}
                          href={epicKey !== null && sample ? epicUrl(sample) : null}
                          onOpen={sample ? () => openEpicInSidebar(tasks, sample) : undefined}
                        />
                      )}
                      <div className="kanban-board tasks-board kanban-unified-columns">
                        {(phone
                          ? BOARD_COLUMNS.filter((c) => visibleColumnIds.includes(c.id))
                          : BOARD_COLUMNS
                        ).map((column) => {
                          const columnTasks = boardColumnTasks(
                            lane.tasks,
                            column.id,
                            unblockSort,
                            sort,
                          );
                          // Cancelled is rare: no empty column until something is withdrawn.
                          if (column.id === "cancelled" && columnTasks.length === 0) return null;
                          // A card can only be dropped in its own lane: a lane is an epic or
                          // a project, and dragging never changes either.
                          const acceptsDrop =
                            draggingTask !== null &&
                            (!grouped || laneKeyOf(draggingTask, groupBy) === lane.key) &&
                            dropAction(draggingTask.status, column.id, taskMasterEnabled) !==
                              "refuse";
                          return (
                            <TaskColumn
                              selection={selection}
                              key={column.id}
                              status={column.id}
                              title={column.title}
                              projectsById={projectsById}
                              sessionsById={sessionsById}
                              theme={theme}
                              tasks={columnTasks}
                              taskMasterEnabled={taskMasterEnabled}
                              acceptsDrop={acceptsDrop}
                              draggingId={draggingId}
                              onOpen={(task) => openTask(task.id)}
                              onOpenSession={onOpenSession}
                              selectionSeq={selectionSeq}
                              forceOpenGroups={forceOpenGroups}
                              onDrop={(draggedId, before, group) =>
                                applyDrop(
                                  draggedId,
                                  column.id,
                                  before,
                                  group ?? lane.tasks,
                                  grouped ? lane.key : null,
                                )
                              }
                              onDragBegin={setDraggingId}
                              queuePositions={queue}
                              unblocks={filterApi.unblocks}
                              sortedByUnblocks={sortedByUnblocks}
                              sorted={sorted}
                              singleProject={filters.projectIds.length === 1}
                              onDragFinish={() => setDraggingId(null)}
                              collapsed={
                                hideDone &&
                                (column.id === "done" ||
                                  column.id === "failed" ||
                                  column.id === "cancelled")
                              }
                              loading={!tasksLoaded}
                              rail={!phone}
                              selectedTaskId={selectedTaskId}
                            />
                          );
                        })}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
          </div>
          <TaskActionBar selection={selection} tasks={tasks} shown={shownIds} />
        </div>
      </div>
      <AdhocLane
        laneColumns={laneColumns}
        projectsById={projectsById}
        kanbanOrder={kanbanOrder}
        // From 700px a tap on an ad-hoc session switches to Workspace mode and
        // shows it there (#3011, design 9.6); the phone keeps its own route.
        onOpenSession={
          phone
            ? onOpenSession
            : (session) => useDashboardStore.getState().openSessionInWorkspace(session.id)
        }
        onSessionEnded={onSessionEnded}
      />
      {statsOpen && (
        <TaskStatsPage
          projects={projects}
          initialProjectId={activeProjectIds.length === 1 ? activeProjectIds[0]! : null}
          phone={phone}
          onBack={() => useDashboardStore.getState().setTaskStatsOpen(false)}
        />
      )}
    </div>
  );
}

function findCard(root: HTMLElement | null, taskId: number | null): HTMLElement | null {
  if (!root || taskId === null) return null;
  return root.querySelector<HTMLElement>(`[data-task-id="${taskId}"]`);
}

function selectedCardRect(root: HTMLElement | null, taskId: number | null): DOMRect | null {
  return findCard(root, taskId)?.getBoundingClientRect() ?? null;
}

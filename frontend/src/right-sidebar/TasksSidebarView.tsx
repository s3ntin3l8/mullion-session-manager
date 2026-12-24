import { useBusyAction } from "../hooks/useBusyAction.js";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Task } from "../api/types.js";
import { needsYouReason, taskBucket, type TaskBucket } from "../github/taskMasterSummary.js";
import { useDashboardStore } from "../store/index.js";
import { useCanPopOutTask } from "../hooks/useOpenTask.js";
import { EmptyStateNote } from "../ui/EmptyState.js";
import { ExternalLinkIcon, RefreshIcon } from "../ui/icons.js";
import { SearchInput } from "../ui/primitives.js";
import { clearSearchOnEscape, matchesText } from "../unified-board/taskFilters.js";
import { IconButton, SidebarRow, StatusChip } from "../ui/sidebar/index.js";
import { taskTone } from "../ui/sidebar/linkDecisions.js";
import { taskRowLabel } from "../taskStatusModel.js";
import { TaskDetailView } from "./TaskDetailView.js";
import { SidebarHeader } from "./SidebarHeader.js";
import { VIEW_TITLES } from "./viewTitles.js";
import type { RightSidebarViewProps } from "./views.js";

type StatusFilter = TaskBucket | "all";

// Chip order: what needs a human first, then what is merely in flight.
const FILTERS: Array<{ key: TaskBucket; label: string; status: Task["status"] }> = [
  { key: "failed", label: "failed", status: "failed" },
  { key: "awaitingApproval", label: "awaiting approval", status: "reviewing" },
  { key: "reviewing", label: "reviewing", status: "reviewing" },
  { key: "waiting", label: "waiting", status: "claimed" },
  { key: "running", label: "running", status: "in_progress" },
  { key: "ready", label: "ready", status: "ready" },
  { key: "attention", label: "needs attention", status: "failed" },
];

// The dot matches the chip's tone: red for what is broken, amber for what waits on you.
const DOT_TONE: Record<TaskBucket, "danger" | "warn" | "info" | "success"> = {
  failed: "danger",
  attention: "danger",
  awaitingApproval: "warn",
  waiting: "warn",
  reviewing: "info",
  running: "info",
  ready: "success",
};

const BUCKET_LABEL: Record<TaskBucket, string> = Object.fromEntries(
  FILTERS.map((f) => [f.key, f.label]),
) as Record<TaskBucket, string>;

// Task Master's active work for the followed project, in the sidebar: what is
// running, what needs you, with the same per-status actions as the task panel.
// Done, backlog and archived tasks belong to the board and are not listed.
export function TasksSidebarView({ projectId, actions }: RightSidebarViewProps) {
  const enabled = useDashboardStore((s) => s.taskMasterEnabled);
  const allTasks = useDashboardStore((s) => s.tasks);
  const refreshTasks = useDashboardStore((s) => s.refreshTasks);
  const { run: runRefresh, busy: refreshing } = useBusyAction(refreshTasks);
  const requestOpenTask = useDashboardStore((s) => s.requestOpenTask);
  // The pop-out to a docked panel is offered from 1100px only (#3011, see
  // useCanPopOutTask).
  const canPopOut = useCanPopOutTask();
  const selectedTaskId = useDashboardStore((s) => s.selectedTaskId);
  const selectTask = useDashboardStore((s) => s.selectTask);
  // A PR or issue replaces this whole view, so the chip and the search are
  // saved to the store on the way out and picked up again on the way back (#4381).
  const [saved] = useState(() => {
    const ui = useDashboardStore.getState().tasksListUi;
    return ui?.projectId === projectId ? ui : null;
  });
  const [filter, setFilter] = useState<StatusFilter>(saved?.filter ?? "all");
  // The sidebar's own search, separate from the board's; a project change clears it.
  const [search, setSearch] = useState({ projectId, text: saved?.search ?? "" });
  if (search.projectId !== projectId) setSearch({ projectId, text: "" });
  const query = search.projectId === projectId ? search.text : "";
  const setQuery = (text: string) => setSearch({ projectId, text });
  const latest = useRef({ projectId, filter, search: query });
  useLayoutEffect(() => {
    latest.current = { projectId, filter, search: query };
  });
  // Kept only when the GitHub view is what replaces the list.
  useLayoutEffect(
    () => () => {
      const s = useDashboardStore.getState();
      const toGithub = s.rightSidebarOpen && s.rightSidebarView === "github";
      s.setTasksListUi(toGithub ? latest.current : null);
    },
    [],
  );
  // Opening a task swaps the list for its detail inside this same component,
  // so the filter above survives the round trip; the scroll position does not
  // (the content changes height), so it is saved on the way in and restored on
  // the way back.
  const rootRef = useRef<HTMLDivElement>(null);
  const savedScroll = useRef<number | null>(null);
  const scroller = () => {
    for (let el = rootRef.current?.parentElement ?? null; el; el = el.parentElement) {
      const { overflowY } = getComputedStyle(el);
      if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight) {
        return el;
      }
    }
    return null;
  };
  const openTask = (id: number) => {
    savedScroll.current = scroller()?.scrollTop ?? null;
    selectTask(id);
  };
  const backToList = () => selectTask(null);
  const inDetail = selectedTaskId !== null;
  useLayoutEffect(() => {
    if (inDetail || savedScroll.current === null) return;
    const el = scroller();
    if (el) el.scrollTop = savedScroll.current;
    savedScroll.current = null;
  });

  const rows = useMemo(() => {
    const out: Array<{ task: Task; bucket: TaskBucket; reason: string | null }> = [];
    for (const task of allTasks) {
      if (task.projectId !== projectId) continue;
      const bucket = taskBucket(task);
      if (bucket) out.push({ task, bucket, reason: needsYouReason(task) });
    }
    // Needs-you first; otherwise the store's order (the board's order) holds.
    return out.sort((a, b) => Number(b.reason !== null) - Number(a.reason !== null));
  }, [allTasks, projectId]);
  const searching = query.trim() !== "";
  const matched = useMemo(() => rows.filter((r) => matchesText(r.task, query)), [rows, query]);
  const counts = useMemo(() => {
    const c: Partial<Record<TaskBucket, number>> = {};
    for (const r of matched) c[r.bucket] = (c[r.bucket] ?? 0) + 1;
    return c;
  }, [matched]);
  const needsYou = rows.filter((r) => r.reason !== null).length;
  // A chip disappears once its bucket empties (Retry on the last failed task,
  // a project switch): drop back to All, and write that back so the old filter
  // does not silently return if the bucket refills. Not while searching: typing
  // never changes the chosen status.
  const active: StatusFilter = filter === "all" || searching || counts[filter] ? filter : "all";
  if (active !== filter) setFilter(active);
  const shown = active === "all" ? matched : matched.filter((r) => r.bucket === active);

  const openIssue = (issueNumber: number) =>
    useDashboardStore.getState().openRightSidebarIssue(projectId, issueNumber);

  if (inDetail) return <TaskDetailView taskId={selectedTaskId} onBack={backToList} />;

  return (
    <div className="tasks-sidebar-view" ref={rootRef}>
      <SidebarHeader
        label={VIEW_TITLES.tasks}
        context={
          !enabled
            ? "Task Master is off"
            : needsYou > 0
              ? `${needsYou} need${needsYou === 1 ? "s" : ""} you`
              : `${rows.length} active`
        }
        actions={[
          {
            key: "refresh",
            label: "Refresh",
            icon: RefreshIcon,
            onClick: runRefresh,
            busy: refreshing,
          },
        ]}
        overflow={[{ key: "open-board", label: "Open task board", onClick: actions.onOpenTasks }]}
      />
      {!enabled ? (
        <EmptyStateNote>
          Task Master is off. Turn it on in Settings to queue issues as tasks.
        </EmptyStateNote>
      ) : rows.length === 0 ? (
        <EmptyStateNote>No active tasks.</EmptyStateNote>
      ) : (
        <>
          <div className="tasks-sidebar-search">
            <SearchInput
              small
              className="ui-input-fill"
              placeholder="Search title, issue # or PR #"
              aria-label="Search tasks"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => clearSearchOnEscape(e, query, () => setQuery(""))}
            />
          </div>
          <div className="tasks-sidebar-chips" role="group" aria-label="Filter tasks by status">
            <StatusChip tone="neutral" selected={active === "all"} onClick={() => setFilter("all")}>
              All {matched.length}
            </StatusChip>
            {FILTERS.filter((f) => counts[f.key] || active === f.key).map((f) => (
              <StatusChip
                key={f.key}
                tone={
                  f.key === "awaitingApproval" || f.key === "waiting" ? "warn" : taskTone(f.status)
                }
                selected={active === f.key}
                onClick={() => setFilter(active === f.key ? "all" : f.key)}
              >
                {counts[f.key] ?? 0} {f.label}
              </StatusChip>
            ))}
          </div>
          {searching && shown.length === 0 && (
            <EmptyStateNote>
              {matched.length > 0 && active !== "all"
                ? `No tasks under "${BUCKET_LABEL[active]}" match your search.`
                : "No tasks match your search."}
            </EmptyStateNote>
          )}
          {shown.map(({ task, bucket, reason }) => {
            return (
              <SidebarRow
                key={task.id}
                className="sb-row--tm"
                lead={<span className={`sb-dot sb-dot--${DOT_TONE[bucket]}`} aria-hidden="true" />}
                title={`${taskRowLabel(task)} ${task.title}`}
                meta={reason ?? BUCKET_LABEL[bucket]}
                onClick={() => openTask(task.id)}
                actions={
                  canPopOut ? (
                    <IconButton
                      label="Pop out to a docked panel"
                      onClick={() => requestOpenTask(task.id)}
                    >
                      <ExternalLinkIcon size={13} />
                    </IconButton>
                  ) : undefined
                }
                extra={
                  <>
                    <div className="sb-triad">
                      {task.prNumber != null && (
                        <StatusChip
                          tone="neutral"
                          title="Open the pull request"
                          onClick={() =>
                            useDashboardStore
                              .getState()
                              .openRightSidebarPr(projectId, task.prNumber as number)
                          }
                        >
                          PR #{task.prNumber}
                        </StatusChip>
                      )}
                      {task.issueNumber != null && (
                        <StatusChip
                          tone="neutral"
                          title="Open the issue"
                          onClick={() => openIssue(task.issueNumber as number)}
                        >
                          Issue #{task.issueNumber}
                        </StatusChip>
                      )}
                    </div>
                  </>
                }
              />
            );
          })}
        </>
      )}
    </div>
  );
}

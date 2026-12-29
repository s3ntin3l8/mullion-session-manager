import { featureControlState, isFeatureHeld } from "../featureBuild.js";
import { EpicDoNext } from "../unified-board/EpicDoNext.js";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { api } from "../api/index.js";
import { useIssue, useIssues } from "../hooks/useGitHubData.js";
import { useMullionLinks, type MullionLinkEntry } from "../hooks/useMullionLinks.js";
import { useOpenTask } from "../hooks/useOpenTask.js";
import { useStartSessionFrom } from "../hooks/useStartSessionFrom.js";
import type {
  GitHubIssueLabel,
  GitHubIssueRef,
  GitHubIssueListItem,
  GitHubIssueSort,
} from "../api/types.js";
import { formatRelativeAge } from "../relativeTime.js";
import { useDashboardStore } from "../store/index.js";
import { issueBranchName, issueSeedPrompt } from "./issueWork.js";
import { CommentComposer } from "./Composer.js";
import { EmptyStateNote } from "../ui/EmptyState.js";
import { ErrorText } from "../ui/ErrorText.js";
import {
  BoltIcon,
  BotIcon,
  FilterIcon,
  MessageIcon,
  PlayTriangleIcon,
  SortIcon,
} from "../ui/icons.js";
import { SafeHtml } from "../ui/SafeHtml.js";
import {
  Button,
  DetailHeader,
  IconButton,
  IconPopover,
  SidebarRow,
  SidebarSection,
  StatusChip,
} from "../ui/sidebar/index.js";
import {
  decideIssueSessionAction,
  splitTaskSessions,
  taskTone,
} from "../ui/sidebar/linkDecisions.js";
import { SearchInput } from "../ui/primitives.js";
import { SessionPills } from "../ui/sidebar/SessionPills.js";
import { TaskChip } from "../ui/sidebar/TaskChip.js";
import { TaskStatusBlock } from "../ui/sidebar/TaskStatusBlock.js";
import { goSidebarBack } from "../sidebarBack.js";
import { CommentCard } from "./CommentCard.js";
import { OriginFilter } from "../ui/sidebar/OriginFilter.js";
import { TaskActions } from "../TaskActions.js";
import { TaskRowActions } from "./TaskRowActions.js";
import { hasStripActions } from "../taskStatusModel.js";
import { issueOrigin, matchesOrigin, originClass, type OriginFilterValue } from "./rowOrigin.js";

// The Issues half of the GitHub sidebar: a filterable list (label chips,
// assignee, sort, title search, paging) and a drill-in detail with the
// actions that turn an issue into work — start a session, queue for Task
// Master, or open on github.com.

const SORT_LABELS: Record<GitHubIssueSort, string> = {
  updated: "Recently updated",
  created: "Newest",
  comments: "Most comments",
};
const SORT_OPTIONS = (Object.keys(SORT_LABELS) as GitHubIssueSort[]).map((value) => ({
  value,
  label: SORT_LABELS[value],
}));

/** Opens another issue in the sidebar; Back returns to the one on screen. */
function IssueRefRow({
  issueRef,
  projectId,
  from,
}: {
  issueRef: GitHubIssueRef;
  projectId: number;
  from: number;
}) {
  const label = (
    <>
      <span
        className={`gh-ref-state ${issueRef.state}`}
        role="img"
        aria-label={issueRef.state === "closed" ? "Closed" : "Open"}
      >
        {issueRef.state === "closed" ? "✓" : "○"}
      </span>
      <span className="gh-ref-num">
        {issueRef.repo ? `${issueRef.repo}#` : "#"}
        {issueRef.number}
      </span>
      <span className="gh-ref-title">{issueRef.title}</span>
    </>
  );
  // Another repo's issue is not one of this project's: show it, don't open it.
  if (issueRef.repo) {
    return (
      <span className="gh-ref-row gh-ref-row--static" title={`In ${issueRef.repo}`}>
        {label}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="gh-ref-row"
      onClick={() =>
        useDashboardStore.getState().openRightSidebarIssue(projectId, issueRef.number, {
          kind: "issue",
          projectId,
          number: from,
        })
      }
    >
      {label}
    </button>
  );
}

/** An open issue's open sub-issues; above zero it is an epic. */
const openSubIssueCount = (i: {
  state?: string;
  subIssuesSummary?: { total: number; completed: number } | null;
}) =>
  i.state === "closed" || !i.subIssuesSummary
    ? 0
    : i.subIssuesSummary.total - i.subIssuesSummary.completed;

function LabelChip({ label, active, onClick }: LabelChipProps) {
  const style = { "--label-c": `#${label.color}` } as CSSProperties;
  if (!onClick) {
    return (
      <StatusChip tone="neutral" className="sb-chip--label" style={style}>
        {label.name}
      </StatusChip>
    );
  }
  return (
    <button
      type="button"
      className="sb-chip sb-chip--neutral sb-chip--label"
      style={style}
      aria-pressed={active}
      onClick={onClick}
    >
      {label.name}
    </button>
  );
}

interface LabelChipProps {
  label: GitHubIssueLabel;
  active?: boolean;
  onClick?: () => void;
}

export interface TaskMasterInfo {
  enabled: boolean;
  label: string;
}

export function IssuesSection({
  projectId,
  openIssues,
  issuesHidden,
  onOpenIssue,
  onTaskMaster,
}: {
  projectId: number;
  openIssues: number;
  issuesHidden: boolean;
  onOpenIssue: (number: number) => void;
  /** Reports Task Master availability from the list response, so the detail
   *  view needn't fetch a list page just to learn it. */
  onTaskMaster?: (info: TaskMasterInfo) => void;
}) {
  const [debouncedQuery, setDebouncedQuery] = useState(
    () => useDashboardStore.getState().githubIssueUiByProject[projectId]?.query.trim() ?? "",
  );
  const patchUi = useDashboardStore((s) => s.patchGithubIssueUi);
  const { ui, filterKey, page, data, error, loading } = useIssues(
    projectId,
    debouncedQuery,
    !issuesHidden,
  );
  const onTaskMasterRef = useRef(onTaskMaster);
  useEffect(() => {
    onTaskMasterRef.current = onTaskMaster;
  });
  // `ui.origin` is already "all" while Task Master is off (`issueQueryUi`):
  // the control is gone then, so the pick must not keep filtering.
  const { labels: selected, unassigned, sort, query, knownLabels, origin: originFilter } = ui;

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);

  // Labels seen across every fetched page/filter, so a chip doesn't vanish
  // the moment it is selected and narrows the list to its own issues; and
  // Task Master availability, so the detail view needn't fetch a page.
  useEffect(() => {
    if (!data) return;
    const current = useDashboardStore.getState().githubIssueUiByProject[projectId];
    const byName = new Map((current?.knownLabels ?? []).map((l) => [l.name, l]));
    for (const l of data.labels) byName.set(l.name, l);
    const labels = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
    const taskMaster = { enabled: data.taskMasterEnabled, label: data.taskLabel };
    const sameLabels =
      current?.knownLabels.length === labels.length &&
      current.knownLabels.every((l, i) => l.name === labels[i].name);
    const sameTm =
      current?.taskMaster?.enabled === taskMaster.enabled &&
      current.taskMaster.label === taskMaster.label;
    if (!sameLabels || !sameTm) patchUi(projectId, { knownLabels: labels, taskMaster });
    onTaskMasterRef.current?.(taskMaster);
  }, [data, projectId, patchUi]);

  // Any filter change restarts paging from 1 (the page is tied to the key).
  const setFilter = (patch: Partial<typeof ui>) =>
    patchUi(projectId, { ...patch, pageState: { key: "", page: 1 } });
  const setUnassigned = (v: boolean) => setFilter({ unassigned: v });
  const setSort = (v: GitHubIssueSort) => setFilter({ sort: v });
  const setQuery = (v: string) => setFilter({ query: v });
  const setOriginFilter = (v: OriginFilterValue) => setFilter({ origin: v });
  const toggleLabel = (name: string) =>
    setFilter({
      labels: selected.includes(name) ? selected.filter((n) => n !== name) : [...selected, name],
    });

  const links = useMullionLinks(projectId, { issues: data?.issues });
  const tmOn = useDashboardStore((s) => s.taskMasterEnabled);
  // The server applies the origin filter across pages (#2461); this pass
  // keeps a row that changed hands since the fetch (an issue just queued)
  // from showing under the wrong pick until the next refresh.
  const visibleIssues = (data?.issues ?? []).filter((issue) =>
    matchesOrigin(originFilter, issueOrigin(issue, links.byIssue.get(issue.number))),
  );
  const [starting, setStarting] = useState<ReadonlySet<number>>(new Set());
  const startSessionFrom = useStartSessionFrom(projectId);
  const [queued, setQueued] = useState<ReadonlySet<number>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);

  const startIssueSession = async (issue: GitHubIssueListItem) => {
    if (starting.has(issue.number)) return;
    setStarting((st) => new Set(st).add(issue.number));
    setActionError(null);
    try {
      await startSessionFrom({
        worktree: { branchName: issueBranchName(issue) },
        seedPrompt: issueSeedPrompt(issue),
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not start a session");
    } finally {
      setStarting((st) => {
        const next = new Set(st);
        next.delete(issue.number);
        return next;
      });
    }
  };
  const queueIssue = async (issue: GitHubIssueListItem) => {
    setActionError(null);
    try {
      await api.queueProjectIssue(projectId, issue.number);
      setQueued((q) => new Set(q).add(issue.number));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not queue the issue");
    }
  };

  const filtered = selected.length > 0 || unassigned || debouncedQuery !== "";
  // With an origin pick the count is the server's count of matches across
  // every page, not the repo's open-issue total.
  const count = originFilter === "all" ? openIssues : (data?.total ?? visibleIssues.length);

  return (
    <SidebarSection
      title="Issues"
      count={count}
      persistKey="github-issues"
      actions={
        tmOn ? (
          <OriginFilter
            label="Filter issues by origin"
            value={originFilter}
            onChange={setOriginFilter}
          />
        ) : undefined
      }
    >
      {issuesHidden ? (
        <div className="github-panel-empty-row">
          The GitHub token can't list issues — grant it Issues access
        </div>
      ) : (
        <>
          <div className="gh-issue-bar">
            <SearchInput
              small
              className="gh-issue-search"
              placeholder="Search issues…"
              aria-label="Search issues"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <IconPopover
              label="Filter issues"
              icon={<FilterIcon size={14} />}
              badge={selected.length + (unassigned ? 1 : 0)}
            >
              <label className="sb-pop-row">
                <input
                  type="checkbox"
                  checked={unassigned}
                  onChange={(e) => setUnassigned(e.target.checked)}
                />
                Unassigned
              </label>
              {knownLabels.map((l) => (
                <label key={l.name} className="sb-pop-row">
                  <input
                    type="checkbox"
                    checked={selected.includes(l.name)}
                    onChange={() => toggleLabel(l.name)}
                  />
                  <LabelChip label={l} />
                </label>
              ))}
              {selected.length + (unassigned ? 1 : 0) > 0 && (
                <button
                  type="button"
                  className="gh-link-button"
                  onClick={() => setFilter({ labels: [], unassigned: false })}
                >
                  Clear filters
                </button>
              )}
            </IconPopover>
            <IconPopover label="Sort issues" icon={<SortIcon size={14} />}>
              {(close) => (
                <div role="radiogroup" aria-label="Sort issues">
                  {SORT_OPTIONS.map((o) => (
                    <button
                      key={o.value}
                      type="button"
                      role="radio"
                      aria-checked={sort === o.value}
                      className="sb-pop-row sb-pop-radio"
                      onClick={() => {
                        setSort(o.value);
                        close();
                      }}
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
              )}
            </IconPopover>
          </div>
          {(actionError ?? error) && <ErrorText>{actionError ?? error}</ErrorText>}
          {data && data.issues.length === 0 && !loading && (
            <div className="github-panel-empty-row">
              {data.hasMore
                ? "No matches on this page — load more"
                : data.truncated
                  ? "No matches in the most recent issues — search stopped early"
                  : filtered
                    ? "No issues match these filters"
                    : "No open issues"}
            </div>
          )}
          {data && data.issues.length > 0 && visibleIssues.length === 0 && !loading && (
            <div className="github-panel-empty-row">
              {data.hasMore
                ? "No matches on this page — load more"
                : "No issues match this Task Master / Manual filter"}
            </div>
          )}
          {visibleIssues.map((issue) => (
            <IssueRow
              key={issue.number}
              issue={issue}
              link={links.byIssue.get(issue.number)}
              canQueue={ui.taskMaster?.enabled ?? data?.taskMasterEnabled ?? false}
              queued={queued.has(issue.number)}
              onOpen={() => onOpenIssue(issue.number)}
              onStart={() => startIssueSession(issue)}
              onQueue={() => queueIssue(issue)}
              onActionError={setActionError}
            />
          ))}
          {data?.truncated && data.issues.length > 0 && !loading && (
            <div className="github-panel-empty-row">
              Search stopped early — older issues were not checked
            </div>
          )}
          {loading && <div className="github-panel-empty-row">Loading…</div>}
          {data?.hasMore && !loading && (
            <button
              type="button"
              className="sb-btn sb-btn--secondary sb-btn--block gh-issue-more"
              onClick={() => patchUi(projectId, { pageState: { key: filterKey, page: page + 1 } })}
            >
              Load more
            </button>
          )}
        </>
      )}
    </SidebarSection>
  );
}

function IssueRow({
  issue,
  link,
  canQueue,
  queued,
  onOpen,
  onStart,
  onQueue,
  onActionError,
}: {
  issue: GitHubIssueListItem;
  link: MullionLinkEntry | undefined;
  canQueue: boolean;
  queued: boolean;
  onOpen: () => void;
  onStart: () => void;
  onQueue: () => void;
  onActionError: (message: string | null) => void;
}) {
  const openTask = useOpenTask();
  const done = issue.taskStatus === "done";
  const showQueue = canQueue && !issue.taskStatus && !queued && !openSubIssueCount(issue);
  const action = decideIssueSessionAction(link);
  const task = link?.task;
  const pills = splitTaskSessions(link?.sessions ?? [], task).rest;
  const hasChips =
    issue.labels.length > 0 || issue.taskStatus || task || issue.triage || pills.length || queued;
  return (
    <SidebarRow
      rowKey={`issue:${issue.number}`}
      className={originClass(issueOrigin(issue, link))}
      lead={<span className={`gh-issue-glyph${done ? " gh-issue-glyph--done" : ""}`} aria-hidden />}
      title={issue.title}
      meta={
        <>
          <span className="mono">#{issue.number}</span> · {issue.author ?? "unknown"} ·{" "}
          {formatRelativeAge(Date.parse(issue.updatedAt))}
        </>
      }
      trailing={
        issue.commentCount > 0 ? (
          <span className="gh-issue-count" title={`${issue.commentCount} comments`}>
            <MessageIcon size={12} />
            {issue.commentCount}
          </span>
        ) : undefined
      }
      extra={
        hasChips ? (
          <div className="sb-triad">
            {issue.labels.map((l) => (
              <LabelChip key={l.name} label={l} />
            ))}
            {task ? (
              <TaskChip
                task={task}
                sessions={link?.sessions}
                reviewInFlight={link?.reviewRun?.state === "requested"}
              />
            ) : (
              issue.taskStatus && (
                <StatusChip tone={taskTone(issue.taskStatus)} className="sb-chip--task">
                  <BotIcon size={11} aria-hidden="true" />
                  Task: {issue.taskStatus}
                </StatusChip>
              )
            )}
            {queued && !issue.taskStatus && !task && <StatusChip tone="info">Queued</StatusChip>}
            {issue.triage && (
              <StatusChip tone="info" title={`Triage run ${issue.triage.runId}`}>
                Triage
              </StatusChip>
            )}
            <SessionPills links={pills} />
          </div>
        ) : undefined
      }
      actions={
        <>
          {showQueue && (
            <IconButton label="Queue for Task Master" onClick={onQueue}>
              <BoltIcon size={14} />
            </IconButton>
          )}
          {/* #2461 — a task's issue: the task panel's per-status actions,
              compact (Claim, Retry, Approve / Re-review, the task's own
              session), and the task itself. A hand-started session on it stays
              one tap away as its pill. */}
          {task ? (
            <>
              <TaskRowActions taskId={task.id} onError={onActionError} />
              <IconButton label="Open task" onClick={() => openTask(task.id)}>
                <BotIcon size={14} />
              </IconButton>
            </>
          ) : (
            <IconButton
              label={action.kind === "open-existing" ? "Open session" : "Start session"}
              onClick={
                action.kind === "open-existing"
                  ? () => useDashboardStore.getState().requestOpenSession(action.sessionId)
                  : onStart
              }
            >
              <PlayTriangleIcon size={14} />
            </IconButton>
          )}
        </>
      }
      onClick={onOpen}
    />
  );
}

/** "owner/repo" of an issue's GitHub URL. */
const repoOfIssueUrl = (url: string) => /\/([^/]+\/[^/]+)\/issues\/\d+$/.exec(url)?.[1] ?? "";

export function IssueDetailView({
  projectId,
  number,
  onBack,
  taskMaster,
}: {
  projectId: number;
  number: number;
  onBack: () => void;
  taskMaster?: TaskMasterInfo | null;
}) {
  const openTask = useOpenTask();
  const { data: issue, error: loadError, refresh } = useIssue(projectId, number);
  const [actionError, setActionError] = useState<string | null>(null);
  const error = actionError ?? loadError;
  const [busy, setBusy] = useState<"session" | "queue" | "claim" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The comment just posted: the list shows only the first comments, so a
  // new one on a long issue is linked rather than assumed visible.
  const [postedUrl, setPostedUrl] = useState<string | null>(null);
  const [queued, setQueued] = useState(false);
  const startSessionFrom = useStartSessionFrom(projectId);
  const link = useMullionLinks(projectId).byIssue.get(number);
  const detailPills = splitTaskSessions(link?.sessions ?? [], link?.task).rest;
  const action = decideIssueSessionAction(link);
  // A linked task, or the task status the detail response carries, means it
  // is already queued (survives a remount).
  const isQueued = queued || !!link?.task || !!issue?.taskStatus;

  // #4623 — a sub-issue of a running feature build is not claimed by itself.
  const held = useDashboardStore((s) =>
    s.tasks.some((t) => t.id === link?.task?.id && isFeatureHeld(t)),
  );
  const claimTask = useDashboardStore((s) => s.claimTask);
  // An epic's actions are one row, and a build it can be offered takes the primary style.
  const openSubIssues = issue ? openSubIssueCount(issue) : 0;
  const repo = issue ? repoOfIssueUrl(issue.htmlUrl) : "";
  const canBuild = useDashboardStore(
    (s) =>
      openSubIssues > 0 &&
      s.taskMasterEnabled &&
      featureControlState(s.tasks, repo, number, openSubIssues).canStart,
  );
  // A feature build's task is offered even once it has a session.
  const openTaskId =
    action.kind === "task"
      ? action.taskId
      : openSubIssues && link?.task?.featureMode
        ? link.task.id
        : null;
  const claim = async () => {
    if (action.kind !== "task") return;
    setBusy("claim");
    setNotice(null);
    setPostedUrl(null);
    try {
      // Null: the prerequisites dialog was cancelled.
      if (!(await claimTask(action.taskId))) return;
      setNotice(`Task #${action.taskId} claimed`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not claim the task");
    } finally {
      setBusy(null);
    }
  };

  const startSession = async () => {
    if (!issue || action.kind === "task") return;
    if (action.kind === "open-existing") {
      useDashboardStore.getState().requestOpenSession(action.sessionId);
      return;
    }
    setBusy("session");
    setNotice(null);
    setPostedUrl(null);
    try {
      await startSessionFrom({
        worktree: { branchName: issueBranchName(issue) },
        seedPrompt: issueSeedPrompt(issue),
      });
      setNotice("Session started in a new worktree");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not start a session");
    } finally {
      setBusy(null);
    }
  };

  const queue = async () => {
    setBusy("queue");
    setNotice(null);
    setPostedUrl(null);
    try {
      const res = await api.queueProjectIssue(projectId, number);
      setQueued(true);
      setNotice(`Queued — added the “${res.label}” label`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not queue the issue");
    } finally {
      setBusy(null);
    }
  };

  const postComment = async (body: string) => {
    const res = await api.commentOnProjectIssue(projectId, number, body);
    setPostedUrl(res.htmlUrl);
    setNotice("Comment posted");
    void refresh();
  };

  return (
    <div className="gh-detail sb-detail">
      <DetailHeader
        sticky
        onBack={() => goSidebarBack({ kind: "issue", projectId, number }, onBack)}
        title={issue ? `#${issue.number} · ${issue.title}` : `#${number}`}
        subtitle={
          issue
            ? `${issue.state === "closed" ? "Closed" : "Open"} · ${issue.author ?? "unknown"} · updated ${formatRelativeAge(Date.parse(issue.updatedAt))}`
            : undefined
        }
        externalUrl={issue?.htmlUrl}
        externalLabel={`Open issue #${number} on GitHub`}
      />
      {error && <ErrorText>{error}</ErrorText>}
      {!issue && !error && <EmptyStateNote>Loading…</EmptyStateNote>}
      {issue && (
        <>
          <div className="gh-detail-meta">
            {issue.milestone ? `${issue.milestone}` : ""}
            {issue.assignees.length > 0
              ? `${issue.milestone ? " · " : ""}assigned to ${issue.assignees.join(", ")}`
              : ""}
          </div>
          {issue.parent && (
            <div className="gh-detail-parent">
              <span aria-hidden="true">↑</span> Parent:{" "}
              <IssueRefRow issueRef={issue.parent} projectId={projectId} from={number} />
            </div>
          )}
          {issue.labels.length > 0 && (
            <SidebarSection title="Labels" persistKey="github-issue-labels" variant="card">
              <div className="gh-issue-card">
                {issue.labels.map((l) => (
                  <LabelChip key={l.name} label={l} />
                ))}
              </div>
            </SidebarSection>
          )}
          {/* #4490 — shown only when this issue is an epic with tasks here. */}
          {!openSubIssues && (
            <EpicDoNext repo={repo} number={issue.number} openSubIssues={openSubIssues} />
          )}
          <div className={`gh-detail-actions${openSubIssues ? " gh-detail-actions--epic" : ""}`}>
            {openSubIssues > 0 && (
              <EpicDoNext
                repo={repo}
                number={issue.number}
                openSubIssues={openSubIssues}
                size="md"
              />
            )}
            {openTaskId !== null && (
              <Button
                variant={canBuild ? "secondary" : "primary"}
                disabled={busy !== null}
                onClick={() => openTask(openTaskId, { kind: "issue", projectId, number })}
              >
                Open task
              </Button>
            )}
            {action.kind === "task" ? (
              taskMaster?.enabled &&
              !held &&
              (action.status === "ready" || action.status === "backlog") && (
                <Button disabled={busy !== null} onClick={claim}>
                  {busy === "claim" ? "Claiming…" : "Claim"}
                </Button>
              )
            ) : (
              <Button
                variant={canBuild || openTaskId !== null ? "secondary" : "primary"}
                disabled={busy !== null}
                onClick={startSession}
              >
                {busy === "session"
                  ? "Starting…"
                  : action.kind === "open-existing"
                    ? "Open session"
                    : "Start session"}
              </Button>
            )}
            {taskMaster?.enabled && !openSubIssues && (
              <Button disabled={busy !== null || isQueued} onClick={queue}>
                {busy === "queue" ? "Queueing…" : isQueued ? "Queued" : "Queue for Task Master"}
              </Button>
            )}
          </div>
          {link?.task && (
            <div className="pr-card pr-task-strip" role="region" aria-label="Task">
              <TaskStatusBlock
                task={link.task}
                actions={
                  hasStripActions(link.task) ? (
                    <TaskActions task={link.task} overflow confirmApprove />
                  ) : undefined
                }
                onOpenTask={() =>
                  useDashboardStore
                    .getState()
                    .openRightSidebarTask(link.task!.id, { kind: "issue", projectId, number })
                }
              />
            </div>
          )}
          {detailPills.length > 0 && (
            <SidebarSection title="Sessions" persistKey="github-issue-sessions" variant="card">
              <SessionPills links={detailPills} />
            </SidebarSection>
          )}
          {notice && (
            <div className="gh-detail-notice">
              {notice}
              {postedUrl && (
                <>
                  {" · "}
                  <a href={postedUrl} target="_blank" rel="noreferrer">
                    view on GitHub
                  </a>
                </>
              )}
            </div>
          )}
          <SidebarSection title="Description" persistKey="github-issue-description" variant="card">
            {issue.bodyHtml ? (
              <SafeHtml className="gh-html" html={issue.bodyHtml} />
            ) : (
              <div className="github-panel-empty-row">No description provided</div>
            )}
          </SidebarSection>
          {issue.subIssuesSummary && issue.subIssues.length > 0 && (
            <SidebarSection
              title={`Sub-issues ${issue.subIssuesSummary.completed}/${issue.subIssuesSummary.total}`}
              persistKey="github-issue-subissues"
              variant="card"
            >
              <div className="gh-ref-list">
                {issue.subIssues.map((c) => (
                  <IssueRefRow key={c.number} issueRef={c} projectId={projectId} from={number} />
                ))}
              </div>
            </SidebarSection>
          )}
          {issue.comments.length > 0 && (
            <SidebarSection
              title={`Comments (${issue.comments.length}${issue.commentCount > issue.comments.length ? ` of ${issue.commentCount}` : ""})`}
              persistKey="github-issue-comments"
            >
              {issue.commentCount > issue.comments.length && (
                <div className="github-panel-empty-row">
                  Showing the latest {issue.comments.length} — open on GitHub for the rest
                </div>
              )}
              {/* Newest first; the server returns the latest page, oldest first. */}
              {[...issue.comments].reverse().map((c, i) => (
                <CommentCard
                  key={c.id}
                  author={c.author}
                  at={c.createdAt}
                  bodyHtml={c.bodyHtml}
                  defaultOpen={i === 0}
                />
              ))}
            </SidebarSection>
          )}
          <CommentComposer
            label="Comment on this issue"
            identity={issue.writeIdentity}
            onSubmit={postComment}
          />
        </>
      )}
    </div>
  );
}

import { isQueued } from "../taskActionRules.js";
import { useRef, useState } from "react";
import type { CSSProperties, DragEvent, MouseEvent } from "react";
import { useDashboardStore } from "../store/index.js";
import type { ResolvedTheme } from "../store/index.js";
import type { PlacementMode, Session, Task } from "../api/index.js";
import type { TaskBlocker } from "../api/index.js";
import { commandToBinary } from "../cliLogos.js";
import { commandModelCli } from "../models/modelCatalogs.js";
import { taskModelLabel } from "../models/defaultTaskModel.js";
import { matchSessionPr } from "../github/matchSessionPr.js";
import { sessionPrDotClass } from "../lib/sidebarStatus.js";
import { rowClassNameForSeverity } from "../sessionStatus.js";
import { BlockedIcon, BotIcon, ClockIcon, GitHubIcon, WarningTriangleIcon } from "../ui/icons.js";
import { formatRelativeAge, formatShortAge } from "../relativeTime.js";
import { hostDisplayName } from "../lib/hostBadge.js";
import {
  approvalStateText,
  holdNeedsPerson,
  inconclusiveRetryText,
  isCiHoldReason,
  isMergeNeedsHumanReason,
  needsHumanText,
  isUnchangedRoundPark,
  reviewPhaseText,
  reviewReturnText,
} from "../needsHuman.js";
import { MergeBlockedThreadsDetail } from "../MergeBlockedThreadsDetail.js";
import { describeTaskHost } from "../lib/hostBadge.js";
import { describeAbandonedBranches } from "../lib/abandonedBranches.js";
import { canStartNow, statusTimestamp } from "../tasksBoard.js";
import { isPlainClick, openEpicInSidebar } from "../lib/sidebarLinks.js";
import { parseWorkflowChange, visibleTaskSyncError } from "../workflowChange.js";
import {
  formatBaseCommits,
  formatLocalOnlyCommit,
  parseHeadDivergence,
} from "../headDivergence.js";
import {
  awaitingMergeReason,
  isAwaitingMerge,
  isPrBlocked,
  prBlockedReason,
  supersededLink,
  supersededText,
} from "./awaitingMerge.js";
import { TASK_DRAG_MIME } from "./dragTypes.js";
import { epicColourVar, epicUrl } from "./taskLanes.js";
import { TaskSessionSlot } from "./TaskSessionSlot.js";
import { roundLabel } from "../lib/roundLabels.js";
import { reviewProviderLimitText } from "./reviewProviderLimit.js";
import {
  isFileOverlapHeld,
  rateLimitParkPhase,
  isQuotaExhausted,
  quotaExhaustedText,
  rateLimitParkStripText,
  providerChangeNote,
  reviewRunState,
  claimPacingText,
} from "../taskStatusModel.js";
import {
  AUTO_APPROVED_FOLLOW_UP,
  isSlotWaitDetail,
  WORKER_SLOT_WAIT_PREFIX,
} from "../../../src/shared/constants.js";
import { TaskCardMenu, TaskQueueBadges } from "./TaskQueueMarks.js";
import { useHoldToSelect } from "./useHoldToSelect.js";
import { FeatureBuildCardLines, FeatureBuildStrip } from "./FeatureBuildCardLines.js";
import { isFeatureHeld, ORCHESTRATOR, orchestratorStatus } from "../featureBuild.js";
import { needsYouReason } from "../github/taskMasterSummary.js";

function parseLintFindings(raw: string | null | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((f): f is string => typeof f === "string") : [];
  } catch {
    return [];
  }
}

// #667 — the synthetic "N blocker(s) not visible to this token" entry
// (task-dependencies.ts's refreshTaskBlockers, the defensive-count-shortfall
// case) has no real issue number to show — its own title carries the
// message instead. Every other entry is a real GitHub issue, `#N`.
function blockerLabel(b: TaskBlocker): string {
  return b.htmlUrl === null ? b.title : `#${b.number}`;
}

// Split out of UnifiedBoard.tsx (Wave 5 / PR 28 of
// .claude/plans/can-we-do-a-warm-cocke.md) — a single task card in the
// board's kanban columns (TaskColumn.tsx). Owns its own drag source (the
// column decides where a drop lands) and nested worker/review session strips (TaskSessionSlot.tsx).
/** A full host or project, in the card's words: "Waiting for desktop". */
function slotWaitText(reason: string): string {
  return reason.replace(WORKER_SLOT_WAIT_PREFIX, "Waiting for ");
}

/** The card's worker-nudge note: nudges sent this spell over the cap. */
function nudgeNoteText(task: Pick<Task, "nudgeCount" | "nudgeLimit">): string {
  return `Nudged the worker to continue (${task.nudgeCount}/${task.nudgeLimit})`;
}

export function TaskCard({
  task,
  project,
  workerSession,
  reviewSession,
  theme,
  taskMasterEnabled,
  onOpen,
  onOpenSession,
  onDragBegin,
  onDragFinish,
  selected = false,
  inStack = false,
  queuePosition,
  unblocksCount,
  dropEdge,
  selecting = false,
  checked = false,
  onSelect,
  onStartSelecting,
  singleProject = false,
}: {
  task: Task;
  project:
    | {
        id: number;
        name: string;
        hostId?: string;
        placement?: PlacementMode;
        mergeOnApprove?: boolean | null;
        autoClaim?: boolean | null;
      }
    | undefined;
  // null = task.sessionId/reviewSessionId is null (no session was ever
  // linked); undefined = a session WAS linked but is no longer in
  // store.sessions (killed/reaped) — TaskSessionSlot renders differently
  // for each, see its own doc comment.
  workerSession: Session | undefined | null;
  reviewSession: Session | undefined | null;
  theme: ResolvedTheme;
  taskMasterEnabled: boolean;
  onOpen: () => void;
  onOpenSession: (session: Session) => void;
  onDragBegin: () => void;
  onDragFinish: () => void;
  // #2841 — the task the sidebar detail is showing (#2842 wires it); rings the card.
  selected?: boolean;
  // Inside an expanded blocked stack, whose summary already says what blocks it.
  inStack?: boolean;
  // Place in the run queue (tasksBoard.ts queuePositions); unset for a task
  // that is not waiting to run.
  queuePosition?: number;
  // How many unfinished tasks this one is an open blocker of (taskFilters.ts
  // unblockCounts); unset for none.
  unblocksCount?: number;
  // Where the drop line of a drag over this column sits, if on this card.
  dropEdge?: "before" | "after";
  // The board's multi-select: while on, a click anywhere on the card toggles it.
  selecting?: boolean;
  checked?: boolean;
  onSelect?: (shift: boolean) => void;
  // Ctrl/⌘-click, or a hold on touch, starts the mode with this card.
  onStartSelecting?: () => void;
  // The board is filtered to one project: a narrow card leaves its name out.
  singleProject?: boolean;
}) {
  const hold = useHoldToSelect(selecting ? undefined : onStartSelecting);
  // #3194 — a "Start fresh" that the server refused (409: the task is not
  // waiting for a host any more) has to say so on the card; the promise is
  // not dropped silently.
  const [startFreshError, setStartFreshError] = useState<string | null>(null);
  const [proposalError, setProposalError] = useState<string | null>(null);
  const isProposal = task.proposalState === "proposed";
  const epicColour = epicColourVar(task);
  const hosts = useDashboardStore((s) => s.hosts);
  const sessionsLoaded = useDashboardStore((s) => s.sessionsLoaded);
  // #3194 — "Start fresh" on a card whose retry waits for its original host.
  const startFreshTask = useDashboardStore((s) => s.startFreshTask);
  const approveProposal = useDashboardStore((s) => s.approveProposal);
  const dismissProposal = useDashboardStore((s) => s.dismissProposal);
  const hostChip = describeTaskHost(task, workerSession, project, hosts ?? [], sessionsLoaded);
  const agentName = task.agentCommand ? commandToBinary(task.agentCommand) : null;
  const settings = useDashboardStore((s) => s.settings);
  const workerCli = agentName ? commandModelCli(agentName) : null;
  const ran = task.workerRoundModel;
  const workerModel =
    workerCli && ran !== null
      ? taskModelLabel(workerCli, "worker", task, settings, task.modelOverride, ran)
      : ran;
  // #3229 — a "Start fresh" abandoned a branch on a host: it stays there,
  // with the worker's commits, and the operator has to be able to find it.
  // A task can be started fresh MORE THAN ONCE, so every one of those
  // branches is named — not just the newest.
  const abandonedBranches = describeAbandonedBranches(task.abandonedBranches);
  // #3810 — still a park after the reset, until a claim clears the park reason.
  const providerNote = providerChangeNote(task);
  const rateLimitStrip = rateLimitParkStripText(task, undefined, project?.autoClaim === false);

  // Matched client-side against the project's unfiltered PR list, same
  // posture as Sidebar.tsx's own matchedPr (its doc comment explains why:
  // avoids firing a `?branch=` request per card). Joined by matchSessionPr:
  // the task's recorded PR number first (it survives the worker switching
  // branches), else task.branchName — deterministic (`mullion/task-<id>`, set
  // at claim time) — rather than SessionRow's own displayBranch precedence
  // dance.
  const prsStatus = useDashboardStore((s) => (project ? s.prsByProject[project.id] : undefined));
  const matchedPr = matchSessionPr(prsStatus?.prs, {
    branch: task.branchName,
    taskPrNumber: task.prNumber,
  });

  // Hermes review — the same click-after-drag issue TaskSessionSlot had
  // (see its own comment below): a completed reorder drop on an accepting
  // column still fires a plain click on the source card right after
  // dragend, which would open the task uninvited. Unlike the strip,
  // this card can't just drop `draggable` — the drag IS the reorder. Guard
  // the click instead: dragend fires BEFORE that trailing click, so the
  // flag has to clear on a timeout, not synchronously in onDragEnd, or it'd
  // already be false by the time the click lands.
  const suppressClickRef = useRef(false);

  const onDragStart = (e: DragEvent<HTMLDivElement>) => {
    e.dataTransfer.setData(TASK_DRAG_MIME, String(task.id));
    e.dataTransfer.effectAllowed = "move";
    suppressClickRef.current = true;
    hold.onDragStart(onDragBegin);
  };

  const handleDragEnd = (e: DragEvent<HTMLDivElement>) => {
    hold.onDragEnd(e);
    onDragFinish();
    setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
  };

  const handleClick = () => {
    if (suppressClickRef.current || hold.swallowsClick()) return;
    onOpen();
  };

  // #2918 — a plain click on a linked #issue / PR / epic opens it in the right sidebar's GitHub
  // tab; Ctrl/⌘/middle-click keep the real href (a new tab). `open` returns false when it can't
  // (an epic in a repo no project tracks), and the link then behaves as the external link it is.
  const linkClick = (open: () => boolean) => (e: MouseEvent<HTMLAnchorElement>) => {
    e.stopPropagation();
    if (suppressClickRef.current) {
      e.preventDefault();
      return;
    }
    if (isPlainClick(e) && open()) e.preventDefault();
  };
  const openIssueLink = linkClick(() => {
    if (!project || task.issueNumber === null) return false;
    useDashboardStore.getState().openRightSidebarIssue(project.id, task.issueNumber);
    return true;
  });
  const openPrLink = (n: number) =>
    linkClick(() => {
      if (!project) return false;
      useDashboardStore.getState().openRightSidebarPr(project.id, n);
      return true;
    });
  const openEpicLink = linkClick(() => openEpicInSidebar(useDashboardStore.getState().tasks, task));

  // Capture, so no link or button inside the card acts while selecting.
  const onClickCapture = (e: MouseEvent<HTMLDivElement>) => {
    const target = e.target as Element;
    // The release of a hold: it must not open the task, or untick it again.
    if (hold.swallowsClick()) {
      e.preventDefault();
      e.stopPropagation();
    } else if (selecting) {
      if (target.closest(".task-card-check")) return;
      e.preventDefault();
      e.stopPropagation();
      onSelect?.(e.shiftKey);
    } else if (
      onStartSelecting &&
      (e.ctrlKey || e.metaKey) &&
      // A link keeps its own Ctrl/⌘-click (a new tab).
      !target.closest("a, button:not(.task-card-open)")
    ) {
      e.preventDefault();
      e.stopPropagation();
      onStartSelecting();
    }
  };

  // #4327 — findings still to be sent, or given up on.
  const returnText = reviewReturnText(task, (id) => hostDisplayName(id, hosts));

  // A blocked/failed/waiting worker should be visible at column-scan
  // distance, not just inside its own nested strip — the mitigation for
  // losing the standalone "Needs Attention" session column (see the plan's
  // feature ledger). Only the worker session drives this, not the review
  // session (advisory, secondary).
  const workerClass = workerSession
    ? rowClassNameForSeverity(workerSession.sessionStatusSeverity)
    : "";
  // #4327 — the worker has exited, but the task is not finished with: no fade.
  const severityClass = returnText && workerClass === "status-exited" ? "" : workerClass;

  // D3 — time in the task's current status, at scan distance rather than
  // only in the task detail's own "Created ... Claimed ... Completed" footer
  // (TaskDetail.tsx). Which timestamp that is: tasksBoard.ts's statusTimestamp.
  // Task's timestamps are ISO strings, formatRelativeAge takes epoch ms.
  //
  // Hermes review — a Failed task's timestamp is createdAt, so it can read
  // "3w ago" the day after it failed: the label says "created" only for Failed
  // rather than implying it is the freshness of the failure.
  const since = statusTimestamp(task);
  const statusAge = since ? formatRelativeAge(Date.parse(since)) : null;
  const statusAgeLabel = statusAge && task.status === "failed" ? `created ${statusAge}` : statusAge;

  // Task-claim queueing (rate-limit-storm fix) — "review in flight" vs.
  // "awaiting your approval" for a reviewing task: a review agent that's
  // still running hasn't had its findings ingested yet
  // (reviewFindingsIngestedSessionId is set only once they're read — see
  // task-reconciler.ts's processReviewingTasks); no review agent at all
  // (reviewSessionId null) is pure human review, same "waiting on you" bucket
  // as a finished one.
  //
  // An external (Hermes) review is a run, not a session: same "verdict is in"
  // pairing (reviewRunIngestedId === reviewRunId). An unsent run (dispatch
  // gave up) never ran, so it is never in flight.
  const runState = reviewRunState(task);
  const superseded = supersededLink(task);
  const hasReviewRun = runState !== null;
  const providerLimited = task.status === "reviewing" && !!task.reviewProviderLimit;
  const reviewInFlight =
    task.status === "reviewing" &&
    !providerLimited &&
    ((task.reviewSessionId !== null &&
      task.reviewFindingsIngestedSessionId !== task.reviewSessionId) ||
      runState === "running");

  // Issue #1038 — autoReturnCapped alone answers "has the round budget been
  // spent," not "has the machine actually stopped." autoReturnRounds hits
  // the cap at the START of the last permitted round (see task-reconciler.ts's
  // autoReturnTask), while a worker session is still running and one more
  // review is still guaranteed to spawn afterward — so a capped task isn't
  // genuinely parked for a human until one of the three cap-notice comments
  // has actually landed on the PR (autoReturnCapAnnouncedAt non-null). Below
  // that point it's still working, same bucket as reviewInFlight below.
  const capAnnounced = task.autoReturnCapAnnouncedAt !== null;
  // Computed once per render: each call re-reads Date.now() for the relative time.
  const phaseText = reviewPhaseText(
    task.reviewPhase,
    task.reReviewAt,
    task.reviewFindings !== null,
  );

  // #2108 — the push is held until the operator approves a change to
  // .github/workflows/. The approval control lives in the task detail, so this
  // strip only says WHAT is needed; a click anywhere on the card (the strip
  // included) opens that task detail.
  const workflowHold = parseWorkflowChange(task.workflowChange);
  const headDivergence =
    task.reviewPhase === "head-diverged" ? parseHeadDivergence(task.headDivergence) : null;
  const syncError = visibleTaskSyncError(task);
  // (The strip below is role="status", not this card's usual role="img" +
  // aria-label badge: it has real visible text, and a polite live-region
  // announcement when a hold first appears is deliberate — it is the one badge
  // on this card asking for the operator's action.)

  return (
    <div
      className={`task-card${severityClass ? ` ${severityClass}` : ""}${task.blockedState === "blocked" ? " task-card-is-blocked" : ""}${dropEdge ? ` task-drop-${dropEdge}` : ""}${hold.held ? " task-card-held" : ""}${selected ? " task-card-selected" : ""}${selecting ? " task-card-selecting" : ""}${checked ? " task-card-checked" : ""}${singleProject ? " task-card-one-project" : ""}${task.featureMode ? " task-card-stack" : ""}`}
      style={epicColour ? ({ "--task-epic-colour": epicColour } as CSSProperties) : undefined}
      aria-current={selected ? "true" : undefined}
      // Lets the board find a card again after its layout changes (the
      // stacked switch keeps the selected card in view and moves it, #3011).
      data-task-id={task.id}
      // Read by dropPlacement.ts.
      data-proposed={isProposal ? "" : undefined}
      draggable={!selecting && !isProposal && task.status !== "in_progress"}
      onDragStart={onDragStart}
      onPointerDown={hold.onPointerDown}
      onContextMenu={hold.onContextMenu}
      onDragEnd={handleDragEnd}
      onClick={handleClick}
      onClickCapture={onClickCapture}
    >
      {/* The card root is a plain container (a role="button" root would nest
          the issue/PR/epic links and the session buttons inside a button,
          axe's nested-interactive). Pointer users still open the task by
          clicking anywhere on the card (handleClick); keyboard and
          assistive-technology users get this one real button. It carries no
          onClick of its own: Enter/Space on a button fires a click that
          bubbles to handleClick, so the open runs exactly once, through the
          same suppressClickRef guard as a pointer click. aria-label rather
          than text content: nothing visible to mismatch, and queries by the
          card's text keep finding the title once. */}
      {selecting ? (
        <label className="task-card-check" onClick={(e) => e.stopPropagation()}>
          <input
            type="checkbox"
            checked={checked}
            aria-label={`Select task: ${task.title}`}
            // A click (also the space bar's) is the change event: it carries shift.
            onChange={(e) => onSelect?.((e.nativeEvent as globalThis.MouseEvent).shiftKey)}
          />
        </label>
      ) : (
        <button
          type="button"
          className="visually-hidden task-card-open"
          aria-label={`Open task: ${task.title}`}
        />
      )}
      {!selecting && <TaskCardMenu task={task} taskMasterEnabled={taskMasterEnabled} />}
      {task.featureMode && <FeatureBuildStrip task={task} />}
      {/* D1 — the title is 2-line-clamped (styles.css), so a truncated one
          was previously unreadable even on hover: nothing carried the full
          text. */}
      <div className="task-card-title" title={task.title}>
        {task.title}
      </div>
      {/* One box for both rows, so a narrow card can regroup them into three lines
          (task-card-narrow.css). */}
      <div className="task-card-details">
        <div className="task-card-meta task-card-meta-links">
          {task.issueNumber !== null &&
            (task.htmlUrl ? (
              // D2 — was a <span> whose only use of htmlUrl was as a tooltip;
              // the URL is right there, so make it a real link. Mirrors the PR
              // badge below, including its suppressClickRef guard, so a drag
              // that ends on this badge doesn't also navigate.
              <a
                className="task-card-issue"
                href={task.htmlUrl}
                target="_blank"
                rel="noreferrer"
                onClick={openIssueLink}
              >
                <GitHubIcon size={11} />#{task.issueNumber}
              </a>
            ) : (
              <span className="task-card-issue">
                <GitHubIcon size={11} />#{task.issueNumber}
              </span>
            ))}
          {matchedPr && (
            <a
              className="task-card-pr"
              href={matchedPr.htmlUrl}
              target="_blank"
              rel="noreferrer"
              title={matchedPr.title}
              // Hermes review, PR #577/#580 — this badge sits inside the
              // draggable card; a drag started on it still ends with the
              // trailing post-drop click landing on this anchor.
              // stopPropagation alone only stops handleClick (the card's own
              // open-task handler) from firing — it doesn't stop the
              // anchor's own default navigation, so the PR would still open
              // in a new tab as an unwanted side effect of the drag. Same
              // suppressClickRef guard the card's own handleClick uses above.
              onClick={openPrLink(matchedPr.number)}
            >
              <span className={`github-panel-ci-dot ${sessionPrDotClass(matchedPr.ciStatus)}`} />
              PR #{matchedPr.number}
            </a>
          )}
          {!matchedPr && task.prNumber !== null && task.prUrl && (
            <a
              className="task-card-pr"
              href={task.prUrl}
              target="_blank"
              rel="noreferrer"
              onClick={openPrLink(task.prNumber)}
            >
              PR #{task.prNumber}
            </a>
          )}
          {/* In this row on a wide card, which has room to spare: they add no line of their
              own. A narrow card moves them to its badge line. */}
          <TaskQueueBadges task={task} />
          <span className="task-card-meta-spacer" />
          {agentName && (
            // The worker row below carries the agent: a narrow card does not repeat it.
            <span
              className={`task-card-agent${workerSession ? " task-card-agent-on-worker" : ""}`}
              title={`Agent: ${agentName}`}
            >
              <BotIcon size={11} />
              {agentName}
            </span>
          )}
          {since && statusAgeLabel && (
            <span className="task-card-age" title={statusAgeLabel}>
              {/* A narrow card shows the short form; the full one stays readable. */}
              <span className="task-card-age-full">{statusAgeLabel}</span>
              <span className="task-card-age-short" aria-hidden="true">
                {formatShortAge(Date.parse(since))}
              </span>
            </span>
          )}
        </div>
        <div className="task-card-meta task-card-meta-context">
          {project && <span className="task-card-project">{project.name}</span>}
          {hostChip && (
            <span
              // "auto" is the default, so a narrow card leaves it out.
              className={`task-card-host${hostChip.label === "auto" ? " task-card-host-auto" : ""}`}
              title={hostChip.title}
            >
              {hostChip.label}
            </span>
          )}
          {/* #2841 — the epic is a colour edge on the card plus this tag, not a truncated
              "↳ parent title" line that repeated on every card. The tag links to the epic
              issue; the full title is its tooltip. stopPropagation + suppressClickRef for
              the same drag-then-click reason the issue and PR links use. */}
          {task.parentIssueNumber !== null && (
            <a
              className="task-card-epic"
              href={epicUrl(task) ?? undefined}
              target="_blank"
              rel="noreferrer"
              title={`Epic: ${task.parentIssueTitle ?? `#${task.parentIssueNumber}`}`}
              onClick={openEpicLink}
            >
              <span className="task-card-epic-dot" aria-hidden="true" />
              <span>
                <span className="task-card-epic-word">epic</span> #{task.parentIssueNumber}
              </span>
            </a>
          )}
          {/* Only meaningful when this task is ITSELF someone's parent, which
              requires the parent to also carry the task label — on the
              reference install (branchdam) none currently do, so this
              renders on zero cards there today. Documented so a future
              reader doesn't mistake that for a bug. */}
          {!task.featureMode && task.subIssueTotal !== null && task.subIssueTotal > 0 && (
            <span className="task-card-subissues" title="Sub-issues completed">
              {task.subIssueCompleted ?? 0}/{task.subIssueTotal}
            </span>
          )}
          {/* #1015 (archive) — hidden by default (UnifiedBoard.tsx's
              showArchived toggle), so this badge only ever renders once the
              user has explicitly asked to see archived tasks. */}
          {queuePosition !== undefined && (
            <span
              className="task-card-queue"
              title={queuePosition === 1 ? "Next to run" : `Number ${queuePosition} in the queue`}
            >
              {queuePosition === 1 ? "Next up" : `Queue #${queuePosition}`}
            </span>
          )}
          {unblocksCount !== undefined && (
            <span
              className="task-card-unblocks"
              title={`Open blocker of ${unblocksCount} unfinished ${unblocksCount === 1 ? "task" : "tasks"}`}
            >
              Unblocks {unblocksCount}
            </span>
          )}
          {(isAwaitingMerge(task) || isPrBlocked(task)) && (
            <span
              className="task-card-awaiting-merge"
              title={
                isPrBlocked(task)
                  ? (prBlockedReason(task) ?? undefined)
                  : awaitingMergeReason(task, project?.mergeOnApprove)
              }
            >
              {isPrBlocked(task) ? "PR blocked" : "PR open — needs merge"}
            </span>
          )}
          {task.endedSupersededAt &&
            (superseded ? (
              <a
                className="task-card-superseded"
                href={superseded.url}
                target="_blank"
                rel="noreferrer"
                onClick={openPrLink(superseded.number)}
              >
                {supersededText(task)}
              </a>
            ) : (
              <span className="task-card-superseded">{supersededText(task)}</span>
            ))}
          {task.archivedAt !== null && (
            <span className="task-card-archived" title="Archived">
              Archived
            </span>
          )}
          {/* #667 — the `unresolved` case only: a never-yet-checked task and
              a verified-clear one shouldn't look identical while genuinely
              different, so this stays a small inline chip in the meta row,
              muted via a CSS modifier — it's a "wait and see" state, not
              actionable. `clear` renders nothing here or below: a
              zero-dependency task's card stays byte-identical to before
              #667. The `blocked` case is promoted to its own full-width
              strip below (issue: dependency badges stuck on "Checking
              dependencies…" + blocked tasks being easy to miss) — a task
              that will never move on its own until a human notices deserves
              more than a chip lost in a crowded meta row. Same
              role="img"/aria-label/aria-hidden treatment as the sync-error
              badge below, which already carries the resolution of two
              review rounds on that exact pattern. */}
          {task.blockedState === "unresolved" && (
            <span
              className="task-card-blocked task-card-blocked-unresolved"
              role="img"
              title="Checking dependencies…"
              aria-label="Dependency state not yet checked"
            >
              <BlockedIcon size={11} aria-hidden="true" />
            </span>
          )}
          {/* D4 — #485's own detail-only sync-error banner (TaskDetail.tsx)
              defeats its own stated motivation if a task can be happily
              in_progress while its GitHub sync is silently broken and nothing
              on the board says so.
              Hermes review — this was an icon-only span with no accessible
              name of its own: the title attribute is a hover-only tooltip, so
              a screen reader announced an unnamed graphic. aria-label carries
              the same text as the tooltip; the icon itself is aria-hidden so
              it isn't announced a second time as an unlabeled image.
              Independent review — role="img" is the conventional pairing for
              an aria-label on an icon-conveying-status element like this
              (vs. a plain span, which has no implicit role for
              aria-label to attach meaning to on every screen reader). */}
          {syncError && !workflowHold && (
            <span
              className="task-card-sync-error"
              role="img"
              title={`GitHub sync: ${syncError}`}
              aria-label={`GitHub sync error: ${syncError}`}
            >
              <WarningTriangleIcon size={11} aria-hidden="true" />
            </span>
          )}
          {/* Hover tooltips don't exist on touch, so the sync error above is
              otherwise unreadable there. Hidden everywhere except phone
              (mobile.css); aria-hidden because the icon's aria-label already
              carries this text. */}
          {syncError && (
            <span className="task-card-sync-error-text" aria-hidden="true">
              {syncError}
            </span>
          )}
        </div>
      </div>
      {/* Promoted `blocked` strip — see the meta row's own comment above for
          why `unresolved` stays an inline chip and `blocked` gets this
          full-width treatment instead. Same role="img"/aria-label/
          aria-hidden pattern as every other status badge on this card. */}
      {task.blockedState === "blocked" && !inStack && (
        <div
          className="task-card-blocked-strip"
          role="img"
          title={`Blocked by ${task.blockers.map(blockerLabel).join(", ")}`}
          aria-label={`Blocked by ${task.blockers.map(blockerLabel).join(", ")}`}
        >
          <BlockedIcon size={11} aria-hidden="true" />
          {task.blockers.length > 0 && (
            <span>
              Blocked by {blockerLabel(task.blockers[0])}
              {task.blockers.length > 1 && ` +${task.blockers.length - 1}`}
            </span>
          )}
        </div>
      )}
      <FeatureBuildCardLines task={task} onOpenEpic={openEpicLink} />
      {workflowHold && (
        <div
          className="task-card-workflow-hold"
          role="status"
          title={`Changes ${workflowHold.files.join(", ")} — open the task to approve${syncError ? `; GitHub sync: ${syncError}` : ""}`}
          aria-label={`Needs workflow approval${syncError ? `; GitHub sync error: ${syncError}` : ""}`}
        >
          <WarningTriangleIcon size={11} aria-hidden="true" />
          <span>Needs workflow approval{syncError ? " · GitHub sync error" : ""}</span>
        </div>
      )}
      {/* #2234 — the last review approved and nothing else is going to move
          this task unless a human approves it. role="status", like the
          workflow-hold strip above, so its appearance is announced. */}
      {task.approvalState && (
        <div
          className={
            task.approvalState === "awaiting-human" || holdNeedsPerson(task.autoApproveHold)
              ? "task-card-approval-strip"
              : "task-card-approval-strip task-card-approval-strip-auto"
          }
          role="status"
        >
          <span>
            {approvalStateText(task.approvalState, task.autoReturnRounds, task.autoApproveHold)}
          </span>
        </div>
      )}
      {/* D5 — a Failed column of several identical-looking cards conveys
          nothing on its own; the reason is the one thing worth a glance.
          A quota-exhausted task says so on its own line below instead: its
          reason embeds the provider's full error text. */}
      {task.status === "failed" && task.failureReason && !isQuotaExhausted(task) && (
        <div className="task-card-failure-reason" title={task.failureReason}>
          <WarningTriangleIcon size={11} />
          {task.failureReason}
        </div>
      )}
      {/* A cancelled task was withdrawn (issue closed or unlabelled), not broken:
          the reason, without the failure warning. */}
      {task.status === "cancelled" && task.failureReason && (
        <div className="task-card-cancelled-reason" title={task.failureReason}>
          {task.failureReason}
        </div>
      )}
      {/* #1997 — a QUEUED task that keeps failing to dispatch (an unreachable
          host, a worktree git cannot cut, a required host that is not
          eligible yet) is still retried, so this is a waiting notice, not the
          terminal failure above. Cleared when the task dispatches. */}
      {/* #2940 / #3810 — parked until the provider's usage limit resets, and
          still parked after the reset until a claim actually resumes it.
          The provider's own text (often several repeated sentences) stays in
          the tooltip: the card line already says everything a glance needs. */}
      {providerNote && (
        <div className="task-card-hint" title={providerNote}>
          {providerNote}
        </div>
      )}
      {rateLimitStrip && (
        <div
          className="task-card-dispatch-reason"
          title={task.rateLimitMessage ?? task.failureReason ?? undefined}
        >
          <ClockIcon size={11} />
          {rateLimitStrip}
        </div>
      )}
      {/* #3234 — the quota resets beyond the park limit: failed, with the reset.
          The tooltip is the full reason (provider text and the park limit). */}
      {isQuotaExhausted(task) && (
        <div
          className="task-card-dispatch-reason"
          title={task.failureReason ?? task.rateLimitMessage ?? undefined}
        >
          <ClockIcon size={11} />
          {quotaExhaustedText(task)}
        </div>
      )}
      {/* #4158 — held until the named task is finished. */}
      {isFileOverlapHeld(task) && (
        <div className="task-card-dispatch-reason" title={task.failureReason ?? undefined}>
          <ClockIcon size={11} />
          {task.failureReason}
        </div>
      )}
      {/* The push waits for an approved task to merge first. */}
      {task.status === "reviewing" && task.aheadHoldNote && (
        <div className="task-card-dispatch-reason" title={task.aheadHoldNote}>
          <ClockIcon size={11} />
          {task.aheadHoldNote}
        </div>
      )}
      {task.status === "ready" &&
        task.failureReason &&
        !rateLimitParkPhase(task) &&
        !isFileOverlapHeld(task) &&
        !isFeatureHeld(task) && (
          <div className="task-card-dispatch-reason" title={task.failureReason}>
            <ClockIcon size={11} />
            {isSlotWaitDetail(task.failureReason) ? (
              slotWaitText(task.failureReason)
            ) : (
              <>
                Not dispatched yet
                {task.dispatchFailingSince &&
                  ` (${formatRelativeAge(Date.parse(task.dispatchFailingSince))})`}
                : {task.failureReason}
              </>
            )}
          </div>
        )}
      {/* #4159 — any other hold above says more than pacing does. */}
      {task.status === "ready" &&
        task.claimPacingReason &&
        !task.failureReason &&
        !rateLimitStrip &&
        task.blockedState === "clear" &&
        !isFeatureHeld(task) && (
          <div className="task-card-dispatch-reason" title={claimPacingText(task)!}>
            <ClockIcon size={11} />
            {claimPacingText(task)}
          </div>
        )}
      {/* A reviewing task with no live review session is waiting, not stuck:
          the card has no other line that says what it is waiting for. */}
      {task.status === "reviewing" && task.reviewPhase !== "no-reviewer" && phaseText && (
        <div
          className={`task-card-review-round${task.reviewPhase === "head-diverged" ? " task-card-review-round-capped" : ""}`}
          role="status"
        >
          {phaseText}
          {headDivergence && headDivergence.canAdopt && (
            <div className="task-card-review-round-detail">
              Rebased on remote — open to adopt remote head
            </div>
          )}
          {headDivergence && !headDivergence.canAdopt && headDivergence.dirty && (
            <div className="task-card-review-round-detail">Worktree has uncommitted changes</div>
          )}
          {headDivergence &&
            !headDivergence.canAdopt &&
            headDivergence.localOnlyCommits.length > 0 && (
              <div className="task-card-review-round-detail">
                Local-only: {headDivergence.localOnlyCommits.map(formatLocalOnlyCommit).join(", ")}
              </div>
            )}
          {headDivergence && !headDivergence.canAdopt && headDivergence.baseCommits && (
            <div className="task-card-review-round-detail">
              Also local: {formatBaseCommits(headDivergence.baseCommits)}
            </div>
          )}
        </div>
      )}
      {/* D5 — "sent back to the worker" is the single most useful fact
          about a task sitting in Reviewing (mirrors TaskDetail.tsx's own
          round indicator in the task detail).
          Task 258971's investigation: "returned to worker" is only true
          while a round is actually still cycling — once autoReturnCapped is
          true, the task is (eventually) genuinely parked.
          Issue #1038 — three states, not two: capped-but-not-announced still
          reads as in-progress (a worker session or the confirming review may
          still be running), not "needs a human" — that wording is reserved
          for capAnnounced, the actual "the machine stopped" signal. */}
      {isMergeNeedsHumanReason(task.needsHumanReason) && task.mergedAt === null && (
        <div
          className="task-card-review-round task-card-review-round-capped"
          role="status"
          data-testid="merge-needs-human"
        >
          {`Needs a human: ${needsHumanText(task.needsHumanReason)}`}
          {task.needsHumanReason === "blocked-threads" && (
            <MergeBlockedThreadsDetail raw={task.mergeBlockedThreads} />
          )}
        </div>
      )}
      {/* #3179 — a nudged worker sits still for up to 10 min per nudge; say why.
          nudgeCount is this spell's only (the serializer applies that rule). */}
      {task.status === "in_progress" && task.connectionRetryCount > 0 && (
        <div className="task-card-review-round" role="status">
          {`Connection to the model lost, continuing (${task.connectionRetryCount}/${task.connectionRetryLimit})`}
        </div>
      )}
      {task.status === "in_progress" && task.nudgeCount > 0 && task.connectionRetryCount === 0 && (
        <div
          className="task-card-review-round"
          role="status"
          title={
            task.lastNudgedAt
              ? `Last nudge ${formatRelativeAge(Date.parse(task.lastNudgedAt))}`
              : undefined
          }
        >
          {nudgeNoteText(task)}
        </div>
      )}
      {task.status === "reviewing" && capAnnounced && isCiHoldReason(task.needsHumanReason) && (
        <div
          className="task-card-review-round task-card-review-round-capped"
          role="status"
          data-testid="ci-hold-needs-human"
          title={task.ciHoldNote || undefined}
        >
          {needsHumanText(
            task.needsHumanReason,
            task.ciHoldNote,
            "short",
            task.ciFailureCause,
            task.ciBlockerIssue,
            task.ciRerunCount,
          )}
          {/* Waiting on an issue is not waiting on a person. */}
          {task.needsHumanReason === "ci-unfixable" && task.ciBlockerIssue ? "" : ", needs a human"}
        </div>
      )}
      {task.needsHumanReason === "off-branch" && (
        <div
          className="task-card-review-round task-card-review-round-capped"
          role="status"
          data-testid="off-branch-needs-human"
          title={task.ciHoldNote || undefined}
        >
          {needsHumanText(task.needsHumanReason, task.ciHoldNote, "short")}, needs a human
        </div>
      )}
      {/* The round badge below says it once a round was spent and nothing is approved. */}
      {isUnchangedRoundPark(task) && (task.autoReturnRounds === 0 || !!task.approvalState) && (
        <div
          className="task-card-review-round task-card-review-round-capped"
          role="status"
          data-testid="unchanged-round-needs-human"
        >
          {needsHumanText(task.needsHumanReason)}, needs a human
        </div>
      )}
      {/* #4610 — the reviewer's quota resets too far out to be waited for. */}
      {task.status === "reviewing" && task.needsHumanReason === "rate-limited" && (
        <div className="task-card-review-round task-card-review-round-capped" role="status">
          {needsHumanText(task.needsHumanReason)}, needs a human
        </div>
      )}
      {task.status === "reviewing" && task.needsHumanReason === "review-inconclusive" && (
        <div
          className="task-card-review-round task-card-review-round-capped"
          role="status"
          data-testid="review-inconclusive-needs-human"
        >
          {needsHumanText(task.needsHumanReason)}, needs a human
        </div>
      )}
      {task.status === "reviewing" &&
        task.needsHumanReason !== "review-inconclusive" &&
        (() => {
          const retryText = inconclusiveRetryText(task.inconclusiveRetryAt);
          return retryText ? (
            <div
              className="task-card-review-round"
              role="status"
              data-testid="inconclusive-retry-notice"
            >
              {retryText}
            </div>
          ) : null;
        })()}
      {task.status === "reviewing" &&
        task.autoReturnRounds > 0 &&
        !task.approvalState &&
        !returnText &&
        task.needsHumanReason !== "review-inconclusive" &&
        task.needsHumanReason !== "off-branch" &&
        task.needsHumanReason !== "rate-limited" &&
        !isCiHoldReason(task.needsHumanReason) && (
          <div
            className={
              capAnnounced
                ? "task-card-review-round task-card-review-round-capped"
                : "task-card-review-round"
            }
          >
            {capAnnounced
              ? `Round ${task.autoReturnRounds} · ${needsHumanText(task.needsHumanReason)}, needs a human`
              : task.autoReturnCapped
                ? `Round ${task.autoReturnRounds} · review in flight`
                : `Round ${task.autoReturnRounds} · returned to worker`}
          </div>
        )}
      {returnText && (
        <div
          className={`task-card-review-round${task.needsHumanReason === "review-return-failed" ? " task-card-review-round-capped" : ""}`}
          role="status"
          data-testid="review-return"
        >
          {returnText}
        </div>
      )}
      {(task.needsHumanReason === "review-post-failed" || task.reviewPostFailed) &&
        task.mergedAt === null && (
          <div className="task-card-review-round task-card-review-round-capped" role="status">
            {needsHumanText("review-post-failed")}, needs a human
            {task.githubSyncError ? ` — ${task.githubSyncError}` : ""}
          </div>
        )}
      {providerLimited && task.reviewProviderLimit && (
        <div className="task-card-review-round" role="status">
          {reviewProviderLimitText(task.reviewProviderLimit)}
        </div>
      )}
      {task.reviewPostPending && (
        <div className="task-card-review-round" role="status">
          Review waiting to be posted to GitHub
        </div>
      )}
      {task.sessionId !== null && (
        <TaskSessionSlot
          session={workerSession ?? undefined}
          role="worker"
          round={
            task.featureMode
              ? ORCHESTRATOR
              : task.workerRoundReason
                ? roundLabel(task.workerRoundReason)
                : null
          }
          status={
            task.featureMode && workerSession
              ? orchestratorStatus(task, workerSession.sessionStatus, needsYouReason(task) !== null)
              : null
          }
          // A task row with no agent command still gets its worker row named.
          agentName={agentName ?? (workerSession ? commandToBinary(workerSession.command) : null)}
          model={workerModel}
          theme={theme}
          onOpenSession={onOpenSession}
        />
      )}
      {task.reviewSessionId !== null && (
        <TaskSessionSlot
          session={reviewSession ?? undefined}
          role="review"
          theme={theme}
          onOpenSession={onOpenSession}
        />
      )}
      {hasReviewRun && task.reviewSessionId === null && (
        <span
          className={`task-card-session-strip${runState === "unsent" ? " is-gone" : ""}`}
          data-testid="task-card-hermes-review"
        >
          {runState === "unsent"
            ? "Hermes review · could not be sent"
            : `Hermes review · ${providerLimited ? "rate-limited" : runState}`}
        </span>
      )}
      {task.status === "ready" && !taskMasterEnabled && (
        <div className="task-card-hint">Claiming is disabled — Task Master is off</div>
      )}
      {/* The "waiting for a slot" tell of a queued card, following the same hint
          pattern as the ready/disabled case above.

          Issue #3194 — the hint is for a task that is genuinely QUEUED, so
          it is suppressed as soon as the card has something more to say:
          a retry waiting for its original host (which shows the "Start
          fresh" action instead, below) and any task with a dispatch reason
          (whose "Not dispatched yet: …" notice above already says why it
          has not started — the two together read as two contradictory
          statements about the same card). */}
      {isQueued(task) &&
        !task.retryHostId &&
        !isFeatureHeld(task) &&
        (!canStartNow(task) || !task.failureReason) && (
          <div className="task-card-hint task-card-queued">
            {canStartNow(task) ? "Queued — waiting for a free slot" : "Starts by itself once clear"}
          </div>
        )}
      {/* #3194 — a retry waiting for its ORIGINAL host: the card offers
          "Start fresh" for ANY wait for that host, because the operator is
          the only one who can abandon the preserved branch (it stays on that
          host, with its commits) and start over. Only a wait whose branch is
          CONFIRMED stranded on that host — not on origin — is never failed
          for waiting; every other wait keeps the dispatch give-up. The reason
          is on the card above (the dispatch notice). */}
      {isProposal && (
        <div className="task-card-proposal" role="group" aria-label="Filed by Mullion">
          <span className="task-card-proposal-tag">Filed by Mullion · needs approval</span>
          <button
            type="button"
            className="task-card-proposal-approve"
            onClick={(e) => {
              e.stopPropagation();
              setProposalError(null);
              void approveProposal(task.id, { title: task.title, body: task.body }).catch(
                (err: unknown) =>
                  setProposalError(err instanceof Error ? err.message : "Could not approve"),
              );
            }}
          >
            Approve
          </button>
          <button
            type="button"
            className="task-card-proposal-dismiss"
            title="Close the issue on GitHub"
            onClick={(e) => {
              e.stopPropagation();
              setProposalError(null);
              void dismissProposal(task.id).catch((err: unknown) =>
                setProposalError(err instanceof Error ? err.message : "Could not dismiss"),
              );
            }}
          >
            Dismiss
          </button>
          {parseLintFindings(task.proposalLintFindings).map((finding) => (
            <span key={finding} className="task-card-proposal-finding">
              {finding}
            </span>
          ))}
        </div>
      )}
      {task.proposalState === "approved" &&
        task.approvedVia === AUTO_APPROVED_FOLLOW_UP &&
        task.originTaskId != null && (
          <div className="task-card-hint">auto-approved follow-up of task {task.originTaskId}</div>
        )}
      {proposalError !== null && (
        <div className="task-card-hint task-card-start-fresh-error" role="status">
          {proposalError}
        </div>
      )}
      {task.status === "ready" && Boolean(task.retryHostId) && (
        <button
          type="button"
          className="task-card-hint task-card-start-fresh"
          disabled={!taskMasterEnabled}
          title={`Abandon the branch on ${task.retryHostId} (its commits stay there) and run the task from scratch`}
          onClick={(e) => {
            e.stopPropagation();
            setStartFreshError(null);
            // The store action rethrows the API's error (api/client.ts throws
            // ApiError on any non-2xx), and the app has no unhandledrejection
            // handler: a dropped promise would put a 409 in the console and
            // NOTHING on screen — a stale card (two quick clicks, or the
            // original host coming back between the poll and the click) would
            // fail silently. Report it on the card instead, the way the
            // sidebar's own "Start fresh" does.
            void startFreshTask(task.id).catch((err: unknown) => {
              setStartFreshError(
                err instanceof Error ? err.message : "Could not start the task fresh",
              );
            });
          }}
        >
          Start fresh
        </button>
      )}
      {startFreshError !== null && (
        <div className="task-card-hint task-card-start-fresh-error" role="status">
          {startFreshError}
        </div>
      )}
      {/* #3229 — the branch a "Start fresh" abandoned, and the host it was
          left on: the commits are still there, and the operator has to know
          where to look for them. One line per abandonment — a task can be
          started fresh more than once, and every one of those branches
          holds work of its own. */}
      {abandonedBranches.map((branch) => (
        <div key={branch} className="task-card-hint task-card-abandoned-branch">
          Abandoned branch {branch} — its commits stay there
        </div>
      ))}
      {/* Issue #1038 — once a round badge is showing above (autoReturnRounds
          > 0), it already covers "still working" (capped-but-not-announced)
          or "needs a human" (capped-and-announced); this generic hint would
          otherwise repeat the former and contradict the latter. */}
      {reviewInFlight && task.autoReturnRounds === 0 && (
        <div className="task-card-hint">Review in progress</div>
      )}
    </div>
  );
}

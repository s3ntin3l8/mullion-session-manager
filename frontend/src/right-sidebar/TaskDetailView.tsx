import { RerunFailedJobsButton } from "./RerunFailedJobsButton.js";
import { Fragment, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { SessionTimeline } from "../SessionTimeline.js";
import { TaskActions } from "../TaskActions.js";
import { useCanPopOutTask } from "../hooks/useOpenTask.js";
import { DeleteTaskAction } from "../DeleteTaskAction.js";
import { BlockingAlertDetail } from "../BlockingAlertDetail.js";
import { FailureDiagnostics } from "../FailureDiagnostics.js";
import { MergeBlockedThreadsDetail } from "../MergeBlockedThreadsDetail.js";
import { canDeleteTask } from "../lib/canDeleteTask.js";
import { describeAbandonedBranches } from "../lib/abandonedBranches.js";
import { WorkflowChangeApproval } from "../WorkflowChangeApproval.js";
import { HeadDivergenceAction } from "../HeadDivergenceAction.js";
import { goSidebarBack } from "../sidebarBack.js";
import { epicProjectId, isPlainClick } from "../lib/sidebarLinks.js";
import { EpicDoNext } from "../unified-board/EpicDoNext.js";
import { FeatureParts, FeatureStopReply } from "./FeatureBuildSections.js";
import { heldText, ORCHESTRATOR, orchestratorStatus, plannedBuildText } from "../featureBuild.js";
import { needsYouReason } from "../github/taskMasterSummary.js";
import { api } from "../api/index.js";
import type { Session, Task, TaskBlocker } from "../api/types.js";
import { matchSessionPr } from "../github/matchSessionPr.js";
import { prStatuses, prTriadItems, type PrStatusInput } from "../github/prPhase.js";
import { reviewProviderLimitText } from "../unified-board/reviewProviderLimit.js";
import { hostDisplayName } from "../lib/hostBadge.js";
import { parseReviewRounds } from "../lib/reviewRounds.js";
import {
  approvalStateText,
  ciHoldHint,
  codeScanningAlertsUrl,
  inconclusiveRetryText,
  isCiHoldReason,
  isMergeNeedsHumanReason,
  needsHumanText,
  isUnchangedRoundPark,
  reviewPhaseText,
  reviewReturnText,
} from "../needsHuman.js";
import { visibleTaskSyncError } from "../workflowChange.js";
import { STATUS_PRESENTATION, formatStatusLabel } from "../sessionStatus.js";
import { useDashboardStore } from "../store/index.js";
import {
  providerChangeNote,
  taskStatusBadge,
  reviewRunState,
  taskRelations,
  taskRowLabel,
  findTaskForIssue,
} from "../taskStatusModel.js";
import { EmptyStateNote } from "../ui/EmptyState.js";
import { ExternalLinkIcon } from "../ui/icons.js";
import { Markdown } from "../ui/Markdown.js";
import {
  DetailHeader,
  IconButton,
  SidebarSection,
  StatusChip,
  StatusTriad,
  TaskStatusBlock,
} from "../ui/sidebar/index.js";
import { SidebarDetailSlotContext } from "../ui/sidebar/detailSlot.js";
import { TaskAgents } from "./TaskAgents.js";
import { TaskRounds } from "./TaskRounds.js";

// The Tasks sidebar's detail mode (epic #2847): one task, status first. It
// reads its own task by id from the store, so it does not depend on what the
// list is scoped to: a backlog, done, archived or other-project task opens.
// The section order is the design's: status block, review, pull request,
// actions, details, hierarchy, rounds, timeline. A feature build (#4818) reads
// parts, pull request, review, actions, rounds, details, hierarchy, timeline.

const BODY_COLLAPSED_CHARS = 280;

const HERMES_LABEL = {
  running: "running",
  finished: "finished",
  unsent: "not sent",
  stopped: "stopped",
} as const;

function SessionPill({
  role,
  session,
  ended = false,
  status = null,
}: {
  role: string;
  session: Session | undefined;
  /** The task names a session that is no longer in the store (the card says "ended"). */
  ended?: boolean;
  /** Said in place of the session's status; "" says none. */
  status?: string | null;
}) {
  // "Open session in Workspace" (#3009): from Tasks mode this switches to
  // Workspace and opens the session there; this task stays in the sidebar.
  const openSessionInWorkspace = useDashboardStore((s) => s.openSessionInWorkspace);
  if (!session)
    return (
      <span className="sb-dim">
        {role}: {ended ? "ended" : "none"}
      </span>
    );
  const presentation = STATUS_PRESENTATION[session.sessionStatus];
  return (
    <StatusChip
      tone="info"
      onClick={() => openSessionInWorkspace(session.id)}
      title={`Open the ${role} session in Workspace`}
    >
      {role}
      {status !== "" &&
        ` · ${status ?? formatStatusLabel(presentation, session.sessionStatusDetail, "compact")}`}
      <ExternalLinkIcon size={10} aria-hidden="true" />
    </StatusChip>
  );
}

/** A reference to another task, or to its bare GitHub issue when no task tracks it. */
function TaskRef({
  label,
  task,
  blocker,
  trailing,
}: {
  label: string;
  task?: Task;
  blocker?: TaskBlocker;
  trailing?: ReactNode;
}) {
  const openTaskInSidebar = useDashboardStore((s) => s.openRightSidebarTask);
  return (
    <div className="sb-hier-row">
      {task ? (
        <button
          type="button"
          className="sb-link"
          title={`Open task: ${task.title}`}
          onClick={() => openTaskInSidebar(task.id)}
        >
          {label}
        </button>
      ) : blocker?.htmlUrl ? (
        <a className="sb-link" href={blocker.htmlUrl} target="_blank" rel="noreferrer">
          {label}
          <ExternalLinkIcon size={10} aria-hidden="true" />
        </a>
      ) : (
        <span>{label}</span>
      )}
      <span className="sb-hier-title">{task?.title ?? blocker?.title ?? ""}</span>
      {trailing}
    </div>
  );
}

function RelatedList({ title, tasks }: { title: string; tasks: Task[] }) {
  const [all, setAll] = useState(false);
  if (tasks.length === 0) return null;
  const shown = all ? tasks : tasks.slice(0, 3);
  return (
    <div className="sb-hier-group">
      <div className="sb-hier-label">
        {title} {tasks.length}
      </div>
      {shown.map((t) => {
        const badge = taskStatusBadge(t);
        return (
          <TaskRef
            key={t.id}
            label={taskRowLabel(t)}
            task={t}
            trailing={<StatusChip tone={badge.tone}>{badge.label.toLowerCase()}</StatusChip>}
          />
        );
      })}
      {tasks.length > 3 && !all && (
        <button type="button" className="sb-link" onClick={() => setAll(true)}>
          + {tasks.length - 3} more
        </button>
      )}
    </div>
  );
}

function HumanCallout({ testId, children }: { testId?: string; children: ReactNode }) {
  return (
    <div className="sc-callout sc-callout--warn" role="status" data-testid={testId}>
      {children}
    </div>
  );
}

export function TaskDetailView({
  taskId,
  onBack,
  docked = false,
}: {
  taskId: number;
  onBack: () => void;
  /** Pop-out panel (#3011). Back and delete close that panel; there is no second pop-out. */
  docked?: boolean;
}) {
  const allTasks = useDashboardStore((s) => s.tasks);
  const listed = useDashboardStore((s) => s.tasks.find((t) => t.id === taskId));
  // The list leaves out an archived task's review text. A failed load is tried
  // again when the list refreshes.
  const archived = listed !== undefined && listed.archivedAt !== null;
  const [loaded, setLoaded] = useState<Task | null>(null);
  useEffect(() => {
    if (archived && loaded?.id !== taskId) void api.getTask(taskId).then(setLoaded, () => {});
  }, [taskId, archived, loaded, allTasks]);
  const task =
    listed && archived && loaded?.id === taskId
      ? { ...listed, reviewFindings: loaded.reviewFindings }
      : listed;
  const sessions = useDashboardStore((s) => s.sessions);
  const projects = useDashboardStore((s) => s.projects);
  const hosts = useDashboardStore((s) => s.hosts);
  const prsByProject = useDashboardStore((s) => s.prsByProject);
  const openTaskInSidebar = useDashboardStore((s) => s.openRightSidebarTask);
  const requestOpenTask = useDashboardStore((s) => s.requestOpenTask);
  // The pop-out to a docked panel is offered from 1100px only (#3011, see
  // useCanPopOutTask).
  const canPopOut = useCanPopOutTask();
  const [bodyOpen, setBodyOpen] = useState(false);
  // A task is shown from outside the rail (a board card, a notification, a
  // task chip in the GitHub or Git views) as often as from inside it, and the
  // store selection moves no focus by itself. Without this a keyboard user who
  // pressed Enter on a card lands nowhere: nothing in the sidebar is focused
  // and nothing is announced (the board's old drawer focused its close button,
  // trapped Tab and closed on Escape for exactly that reason). Focus the Back
  // button when a task's detail appears or another task replaces it. In the
  // right sidebar DetailHeader portals the header (Back included) into the
  // drawer's detail slot, outside this view's own root, so Back is looked up
  // in the slot when there is one and in the root otherwise. A screen reader
  // announces "Back, button" there, not the task; the view's region is labelled
  // with the task for when focus moves into the body.
  // `detailSlot` is a dependency because the slot element arrives one render
  // after the panel mounts: the first run finds the inline header, the next
  // finds the portalled one.
  const detailSlot = useContext(SidebarDetailSlotContext);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    (detailSlot ?? rootRef.current)?.querySelector<HTMLElement>('[aria-label="Back"]')?.focus();
  }, [taskId, detailSlot]);

  if (!task) {
    return (
      <div className={`tasks-sidebar-view${docked ? " task-popout-view" : ""}`} ref={rootRef}>
        <DetailHeader title="Task" onBack={onBack} />
        <EmptyStateNote>This task no longer exists.</EmptyStateNote>
      </div>
    );
  }

  const leave = () =>
    docked ? onBack() : goSidebarBack({ kind: "task", taskId: task.id }, onBack);
  const syncError = visibleTaskSyncError(task);
  const capAnnounced = typeof task.autoReturnCapAnnouncedAt === "string";
  const returnText = reviewReturnText(task, (id) => hostDisplayName(id, hosts ?? []));
  const alertsUrl = codeScanningAlertsUrl(task.prUrl);

  const projectName = projects.find((p) => p.id === task.projectId)?.name ?? task.projectName;
  const worker =
    task.sessionId !== null ? sessions.find((s) => s.id === task.sessionId) : undefined;
  const reviewer =
    task.reviewSessionId !== null ? sessions.find((s) => s.id === task.reviewSessionId) : undefined;
  const runState = reviewRunState(task);
  const providerLimit = task.status === "reviewing" ? task.reviewProviderLimit : null;
  const rounds = parseReviewRounds(task.reviewFindings);
  const phaseText = reviewPhaseText(
    task.reviewPhase,
    task.reReviewAt,
    task.reviewFindings !== null,
  );
  const feature = task.featureMode === true;
  // A feature build has no review until one of the whole feature has started.
  const showReview =
    task.status === "reviewing" ||
    task.reviewSessionId !== null ||
    task.reviewRunId !== null ||
    task.reviewFindings !== null ||
    (!feature && (task.status === "done" || worker !== undefined));
  const pr =
    task.prNumber !== null
      ? matchSessionPr(prsByProject[task.projectId]?.prs, {
          branch: task.branchName,
          taskPrNumber: task.prNumber,
        })
      : undefined;
  const openPr = () =>
    useDashboardStore.getState().openRightSidebarPr(task.projectId, task.prNumber as number, {
      kind: "task",
      taskId: task.id,
    });
  const openIssue = () =>
    useDashboardStore.getState().openRightSidebarIssue(task.projectId, task.issueNumber as number, {
      kind: "task",
      taskId: task.id,
    });
  const epicProject = epicProjectId(allTasks, task);
  const openEpicIssue = (projectId: number, number: number) =>
    useDashboardStore.getState().openRightSidebarIssue(projectId, number, {
      kind: "task",
      taskId: task.id,
    });
  const relations = taskRelations(task, allTasks);
  // The Parts card lists a feature build's sub-issues, planned or started.
  const inParts = feature || plannedBuildText(task) !== null;
  const hasHierarchy =
    task.parentIssueNumber !== null ||
    relations.blockedBy.length > 0 ||
    relations.blocks.length > 0 ||
    relations.siblings.length > 0 ||
    (!inParts &&
      (relations.children.length > 0 || (task.subIssueTotal !== null && task.subIssueTotal > 0)));
  const body = task.body?.trim() ?? "";
  const longBody = body.length > BODY_COLLAPSED_CHARS;
  // #3229 — the branch a "Start fresh" abandoned, and the host it was left
  // on: its commits are still there, and the operator has to be able to find
  // them. A task can be started fresh MORE THAN ONCE, so every one of those
  // branches is named — not just the newest.
  const abandonedBranches = describeAbandonedBranches(task.abandonedBranches);

  const reviewSection = showReview && (
    <SidebarSection title="Review" persistKey="task-detail-review" variant="card">
      <dl className="sb-kv">
        <dt>Verdict</dt>
        <dd>
          {rounds?.latest.verdict ?? task.lastReviewVerdict ?? "none yet"}
          {rounds?.latest.counts && (
            <span className="sb-dim">
              {" "}
              · {rounds.latest.counts.critical} critical, {rounds.latest.counts.warnings} warnings,{" "}
              {rounds.latest.counts.suggestions} suggestions
            </span>
          )}
        </dd>
        <dt>Round</dt>
        <dd>
          {rounds ? `${rounds.latest.round}` : "—"}
          {task.autoReturnRounds > 0 && (
            <span className="sb-dim">
              {" "}
              · {task.autoReturnRounds} auto-return{task.autoReturnRounds === 1 ? "" : "s"}
              {task.autoReturnCapped ? " (limit reached)" : ""}
            </span>
          )}
        </dd>
        {/* #4610 — a session reviewer's limit; a Hermes one is on its chip. */}
        {providerLimit?.reviewer && (
          <>
            <dt>Phase</dt>
            <dd>{reviewProviderLimitText(providerLimit)}</dd>
          </>
        )}
        {phaseText && (
          <>
            <dt>Phase</dt>
            <dd>
              {phaseText}
              {task.reviewPhase === "head-diverged" && <HeadDivergenceAction task={task} />}
            </dd>
          </>
        )}
        <dt>Approval</dt>
        <dd>
          {task.approvalState === "awaiting-human"
            ? "waiting for a human"
            : task.approvalState === "auto-pending"
              ? approvalStateText(task.approvalState, 0, task.autoApproveHold)
              : "—"}
        </dd>
        <dt>Sessions</dt>
        <dd className="sb-pills">
          <SessionPill
            role={feature ? ORCHESTRATOR.toLowerCase() : "worker"}
            session={worker}
            ended={task.sessionId !== null}
            status={
              feature && worker
                ? orchestratorStatus(task, worker.sessionStatus, needsYouReason(task) !== null)
                : null
            }
          />
          {task.reviewSessionId === null && runState !== null ? (
            <StatusChip
              tone={runState === "unsent" || providerLimit ? "warn" : "info"}
              onClick={task.prNumber !== null ? openPr : undefined}
              title={
                task.prNumber !== null
                  ? "Open the PR's review in the GitHub tab"
                  : "External review (Hermes)"
              }
            >
              Hermes ·{" "}
              {providerLimit ? reviewProviderLimitText(providerLimit) : HERMES_LABEL[runState]}
            </StatusChip>
          ) : (
            <SessionPill role="reviewer" session={reviewer} ended={task.reviewSessionId !== null} />
          )}
        </dd>
      </dl>
      {rounds ? (
        <>
          <Markdown text={rounds.latest.text} className="task-detail-review-findings" />
          {rounds.earlier.length > 0 && (
            <details>
              <summary>Earlier rounds ({rounds.earlier.length})</summary>
              {rounds.earlier.map((block) => (
                <Markdown key={block} text={block} className="task-detail-review-findings" />
              ))}
            </details>
          )}
        </>
      ) : (
        task.reviewFindings && (
          <Markdown text={task.reviewFindings} className="task-detail-review-findings" />
        )
      )}
    </SidebarSection>
  );
  const prSection = task.prNumber !== null && (
    <SidebarSection title="Pull request" persistKey="task-detail-pr" variant="card">
      <div className="sb-pr-line">
        <button type="button" className="sb-link" onClick={openPr} title="Open the pull request">
          PR #{task.prNumber}
        </button>
        <span className="sb-hier-title">{task.prTitle ?? ""}</span>
      </div>
      {pr && (
        <StatusTriad
          items={prTriadItems(prStatuses(pr as unknown as PrStatusInput, pr.relayReview), () =>
            openPr(),
          )}
        />
      )}
    </SidebarSection>
  );
  const roundsSection = (
    <SidebarSection title="Rounds" persistKey="task-detail-rounds">
      <TaskRounds key={task.id} task={task} />
    </SidebarSection>
  );

  return (
    <div
      className={`tasks-sidebar-view tasks-detail sb-detail${docked ? " task-popout-view" : ""}`}
      data-testid="task-detail-view"
      ref={rootRef}
      role="region"
      aria-label={`Task ${taskRowLabel(task)} ${task.title}`}
    >
      <DetailHeader
        title={`${taskRowLabel(task)} ${task.title}`}
        onBack={leave}
        externalUrl={task.htmlUrl}
        externalLabel="Open the issue on GitHub"
        actions={
          !docked && canPopOut ? (
            <IconButton label="Pop out to a docked panel" onClick={() => requestOpenTask(task.id)}>
              <ExternalLinkIcon size={13} />
            </IconButton>
          ) : undefined
        }
      />
      <TaskStatusBlock
        task={task}
        renderBlocker={(b) => {
          const t = findTaskForIssue(allTasks, b);
          return t ? (
            <button type="button" className="sb-link" onClick={() => openTaskInSidebar(t.id)}>
              #{b.number}
            </button>
          ) : b.htmlUrl ? (
            <a className="sb-link" href={b.htmlUrl} target="_blank" rel="noreferrer">
              #{b.number}
            </a>
          ) : (
            `#${b.number}`
          );
        }}
      />

      {task.featureBuildOf != null && (
        <div className="sc-callout" data-testid="feature-held">
          {task.parentIssueRepo ? (
            <a
              className="sb-link"
              href={`https://github.com/${task.parentIssueRepo}/issues/${task.featureBuildOf}`}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => {
                if (!isPlainClick(e)) return;
                if (relations.parent) openTaskInSidebar(relations.parent.id);
                else if (epicProject !== null)
                  openEpicIssue(epicProject, task.featureBuildOf as number);
                else return;
                e.preventDefault();
              }}
            >
              {heldText(task.featureBuildOf as number)}
            </a>
          ) : (
            heldText(task.featureBuildOf as number)
          )}
        </div>
      )}

      <FeatureStopReply key={task.id} task={task} />

      {task.status === "reviewing" && capAnnounced && isCiHoldReason(task.needsHumanReason) && (
        <HumanCallout testId="ci-hold-needs-human">
          {`Needs a human: ${needsHumanText(task.needsHumanReason, task.ciHoldNote, "full", task.ciFailureCause, null, task.ciRerunCount)}`}
          <div>{ciHoldHint(task.needsHumanReason)}</div>
          {task.ciRerun && (
            <RerunFailedJobsButton taskId={task.id} requested={task.ciRerun === "requested"} />
          )}
          {task.needsHumanReason === "code-scanning-alerts" && alertsUrl && (
            <a className="sb-link" href={alertsUrl} target="_blank" rel="noreferrer">
              Open this PR's alerts
            </a>
          )}
        </HumanCallout>
      )}

      {task.needsHumanReason === "off-branch" && (
        <HumanCallout testId="off-branch-needs-human">
          {`Needs a human: ${needsHumanText(task.needsHumanReason, task.ciHoldNote)}`}
        </HumanCallout>
      )}

      {isUnchangedRoundPark(task) && (
        <HumanCallout testId="unchanged-round-needs-human">
          {`Needs a human: ${needsHumanText(task.needsHumanReason)}`}
          {task.workerLastMessage && (
            <>
              <div>The worker's last message</div>
              <div className="task-worker-message">{task.workerLastMessage}</div>
            </>
          )}
        </HumanCallout>
      )}

      {providerChangeNote(task) && (
        <div className="sc-callout" data-testid="provider-change">
          Runs on {providerChangeNote(task)}.
        </div>
      )}
      {returnText && <HumanCallout testId="review-return">{returnText}</HumanCallout>}

      {task.status === "in_progress" && task.needsHumanReason === "worker-not-started" && (
        <HumanCallout>{`Needs a human: ${needsHumanText(task.needsHumanReason)}`}</HumanCallout>
      )}

      {isMergeNeedsHumanReason(task.needsHumanReason) && !task.mergedAt && (
        <HumanCallout testId="merge-needs-human">
          {`Needs a human: ${needsHumanText(task.needsHumanReason)}`}
          {task.needsHumanReason === "blocked-threads" && (
            <MergeBlockedThreadsDetail raw={task.mergeBlockedThreads} />
          )}
          {task.needsHumanReason === "blocked-threads" && (
            <BlockingAlertDetail taskId={task.id} raw={task.mergeBlockedThreads} />
          )}
          {task.needsHumanReason === "merge-check-cancelled" && task.ciRerun && (
            <RerunFailedJobsButton taskId={task.id} requested={task.ciRerun === "requested"} />
          )}
        </HumanCallout>
      )}

      {(task.needsHumanReason === "review-post-failed" || task.reviewPostFailed) &&
        !task.mergedAt && (
          <HumanCallout>
            {needsHumanText("review-post-failed")}, needs a human
            {task.githubSyncError ? ` — ${task.githubSyncError}` : ""}
          </HumanCallout>
        )}

      {task.needsHumanReason === "review-inconclusive" && (
        <HumanCallout testId="review-inconclusive-needs-human">
          {needsHumanText(task.needsHumanReason)}, needs a human to take it from here
        </HumanCallout>
      )}

      {task.status === "failed" && task.failureDiagnostics && (
        <FailureDiagnostics text={task.failureDiagnostics} />
      )}

      {syncError && <HumanCallout>GitHub sync: {syncError}</HumanCallout>}

      <FeatureParts task={task} />

      {!feature && reviewSection}
      {prSection}
      {feature && reviewSection}

      <WorkflowChangeApproval task={task} />

      {(() => {
        const retryText = inconclusiveRetryText(task.inconclusiveRetryAt, { detail: true });
        return retryText ? (
          <div className="sc-callout" role="status" data-testid="inconclusive-retry-notice">
            {retryText}
          </div>
        ) : null;
      })()}

      <div className="sb-actions-block">
        <TaskActions task={task} confirmApprove />
        {/* Same server-side restrictions and two-stage confirm as the retired
            TaskDetail view; a successful delete leaves the (now gone) task. */}
        {canDeleteTask(task) && (
          <DeleteTaskAction
            taskId={task.id}
            isDone={task.status === "done"}
            isGithubLinked={task.issueNumber !== null}
            branchName={task.branchName}
            worktreePath={task.worktreePath}
            onDeleted={leave}
          />
        )}
      </div>

      {feature && roundsSection}

      <SidebarSection title="Details" persistKey="task-detail-details" variant="card">
        <dl className="sb-kv">
          <dt>Project</dt>
          <dd>{projectName}</dd>
          <dt>Issue</dt>
          <dd>
            {task.issueNumber !== null ? (
              <button type="button" className="sb-link" onClick={openIssue}>
                #{task.issueNumber}
              </button>
            ) : (
              "none (local task)"
            )}
          </dd>
          {/* #3229 — every branch a "Start fresh" abandoned, each with the
              host it was left on: the commits are still there, and the
              operator has to be able to find them. A task can be started
              fresh more than once, so there can be more than one. */}
          {abandonedBranches.map((branch) => (
            <Fragment key={branch}>
              <dt>Abandoned branch</dt>
              <dd>
                {branch}
                <span className="sb-dim"> · its commits stay there</span>
              </dd>
            </Fragment>
          ))}
        </dl>
        <TaskAgents task={task} />
        {body && (
          <div className="sb-body">
            <div
              id={`task-body-${task.id}`}
              className={longBody && !bodyOpen ? "sb-body-text--clamped" : undefined}
            >
              <Markdown text={body} />
            </div>
            {longBody && (
              <button type="button" className="sb-link" onClick={() => setBodyOpen((v) => !v)}>
                {bodyOpen ? "Show less" : "Show more"}
              </button>
            )}
          </div>
        )}
      </SidebarSection>

      {hasHierarchy && (
        <SidebarSection title="Hierarchy" persistKey="task-detail-hierarchy">
          {task.parentIssueNumber !== null && (
            <div className="sb-hier-group">
              <div className="sb-hier-label">
                Epic{" "}
                {!feature && task.parentIssueRepo && (
                  <EpicDoNext repo={task.parentIssueRepo} number={task.parentIssueNumber} />
                )}
              </div>
              {relations.parent ? (
                <TaskRef label={`#${task.parentIssueNumber}`} task={relations.parent} />
              ) : (
                <div className="sb-hier-row">
                  <a
                    className="sb-link"
                    href={`https://github.com/${task.parentIssueRepo}/issues/${task.parentIssueNumber}`}
                    target="_blank"
                    rel="noreferrer"
                    // A plain click opens the epic in the GitHub tab (when a project tracks its
                    // repo); Ctrl/⌘/middle-click keep the real link.
                    onClick={(e) => {
                      if (epicProject !== null && isPlainClick(e)) {
                        e.preventDefault();
                        openEpicIssue(epicProject, task.parentIssueNumber as number);
                      }
                    }}
                  >
                    #{task.parentIssueNumber}
                    <ExternalLinkIcon size={10} aria-hidden="true" />
                  </a>
                  <span className="sb-hier-title">{task.parentIssueTitle ?? ""}</span>
                </div>
              )}
            </div>
          )}
          {!inParts && task.subIssueTotal !== null && task.subIssueTotal > 0 && (
            <div className="sb-hier-group">
              <div className="sb-hier-label">Sub-issues</div>
              <div className="sb-dim">
                {task.subIssueCompleted ?? 0} of {task.subIssueTotal} complete
              </div>
            </div>
          )}
          {relations.blockedBy.length > 0 && (
            <div className="sb-hier-group">
              <div className="sb-hier-label">Blocked by</div>
              {relations.blockedBy.map(({ blocker, task: t }) => (
                <TaskRef
                  key={`${blocker.owner}/${blocker.repo}#${blocker.number}`}
                  label={`#${blocker.number}`}
                  task={t}
                  blocker={blocker}
                  trailing={
                    t ? (
                      <StatusChip tone={taskStatusBadge(t).tone}>
                        {taskStatusBadge(t).label.toLowerCase()}
                      </StatusChip>
                    ) : undefined
                  }
                />
              ))}
            </div>
          )}
          <RelatedList title="Also blocked by the same task" tasks={relations.siblings} />
          <RelatedList title="Blocks" tasks={relations.blocks} />
          {!inParts && <RelatedList title="Sub-issue tasks" tasks={relations.children} />}
        </SidebarSection>
      )}

      {!feature && roundsSection}

      <SidebarSection title="Timeline" persistKey="task-detail-timeline">
        <SessionTimeline
          surface="task"
          params={{
            // A park or return clears sessionId; the last worker sessions keep the history visible.
            sessionIds: task.sessionId !== null ? [task.sessionId] : (task.workerSessionIds ?? []),
          }}
        />
      </SidebarSection>
    </div>
  );
}

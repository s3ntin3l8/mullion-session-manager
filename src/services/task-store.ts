import { epicDoNextAtColumn, projectPriorityColumn } from "./task-queue-columns.js";
import { CLEARED_REVIEW_RUN } from "./task-review-handle.js";
import type { FastifyInstance } from "fastify";
import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { TASK_MODEL_COLUMNS } from "./task-model-patch.js";
import { getProjectById, listProjects } from "./project-store.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import type { MergeRecordedPatch } from "./task-merge-human.js";
import { projects, sessions, tasks, TASK_STATUSES } from "../db/schema.js";
import type { TaskWorkerRound, TaskWorkerSlot } from "../shared/types.js";

// The DB access of the task, task-push, review-relay and webhook routes lives
// here (issue #2817), so those route modules no longer import the schema or
// drizzle. Every function is a thin, query-for-query move of what the routes
// ran inline: ordering, filtering and CAS guards are unchanged.

export { TASK_STATUSES };
// The projects table is owned by project-store; re-exported so task callers keep one import.
export { getProjectById, listProjects };
export type TaskRow = typeof tasks.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
type SessionRow = typeof sessions.$inferSelect;
/** A partial task write, as handed to `updateTask`. */
export type TaskPatch = {
  [K in keyof typeof tasks.$inferInsert]?: (typeof tasks.$inferInsert)[K] | SQL;
};
type NewTask = typeof tasks.$inferInsert;

// Shared row shape for GET /api/tasks and GET /api/tasks/:id — kept as one
// column list rather than duplicated between the two so a newly-added
// column can't silently reach one endpoint's response but not the other's.
const TASK_ROW_COLUMNS = {
  id: tasks.id,
  projectId: tasks.projectId,
  projectName: projects.name,
  issueNumber: tasks.issueNumber,
  title: tasks.title,
  body: tasks.body,
  htmlUrl: tasks.htmlUrl,
  status: tasks.status,
  // A task from this install's own bot waits for a human Approve (task-proposal.ts).
  proposalState: tasks.proposalState,
  approvedVia: tasks.approvedVia,
  originTaskId: tasks.originTaskId,
  proposalLintFindings: tasks.proposalLintFindings,
  boardOrder: tasks.boardOrder,
  placedByHand: tasks.placedByHand,
  doNextAt: tasks.doNextAt,
  // #4619 — read by the board and by deriveApprovalState.
  featureMode: tasks.featureMode,
  featureWorkerIdle: tasks.featureWorkerIdle,
  // #4629 — raw JSON; withTaskDerived parses it.
  workingPartsRaw: sql<string>`(select json_group_array(json_object(
      'sessionId', sessions.id, 'key', task_parts.key, 'title', task_parts.title,
      'hostId', sessions.host_id))
    from task_parts join sessions on sessions.id = task_parts.session_id
    where task_parts.task_id = ${tasks.id} and task_parts.child_working
      and sessions.status = 'active')`,
  // #4623 — raw JSON; withTaskDerived parses it.
  featurePartsRaw: sql<string>`(select json_group_array(json_object(
      'key', key, 'title', title, 'state', state, 'issueNumber', issue_number,
      'sessionId', session_id, 'prNumber', pr_number, 'prUrl', pr_url))
    from (select * from task_parts where task_parts.task_id = ${tasks.id} order by task_parts.id))`,
  // #4623 — `featureBuildHold` (task-feature-hold.ts) for a whole list at once.
  // The epic may be in any project. `project_id in (…)` is always true; it is what
  // lets SQLite use the (project_id, issue_number) index instead of a scan per row.
  featureBuildOf: sql<number | null>`(select epic.issue_number from tasks as epic
    where epic.project_id in (select id from projects)
      and epic.feature_mode and epic.superseded_at is null
      and epic.issue_number = ${tasks.parentIssueNumber}
      and lower(substr(epic.html_url,
            -length('/' || ${tasks.parentIssueRepo} || '/issues/' || ${tasks.parentIssueNumber})))
          = lower('/' || ${tasks.parentIssueRepo} || '/issues/' || ${tasks.parentIssueNumber})
      and not (epic.status = 'cancelled' or (epic.status = 'done' and (
            epic.pr_number is null or epic.ended_superseded_at is not null
            or (epic.merged_at is not null and epic.feature_finished_at is not null))))
    limit 1)`,
  featureStopKind: tasks.featureStopKind,
  featureStopNote: tasks.featureStopNote,
  // #4490 — what the queue order reads beside the task's own columns.
  projectPriority: projectPriorityColumn,
  epicDoNextAt: epicDoNextAtColumn,
  sessionId: tasks.sessionId,
  seedDelivered: tasks.seedDelivered,
  reviewSessionId: tasks.reviewSessionId,
  reviewSeedDelivered: tasks.reviewSeedDelivered,
  // Task-claim queueing (rate-limit-storm fix) — the frontend's own
  // "review in flight vs. awaiting your approval" predicate compares this
  // against reviewSessionId (see TaskCard.tsx); wasn't previously exposed
  // to any API response.
  reviewFindingsIngestedSessionId: tasks.reviewFindingsIngestedSessionId,
  // #2369 — an external reviewer's run, paired like the session columns above:
  // the run, when it was dispatched, and the run whose verdict is ingested.
  // deriveApprovalState reads these off this same row, so they must be named
  // here or they arrive as `undefined`.
  reviewRunId: tasks.reviewRunId,
  reviewRunIngestedId: tasks.reviewRunIngestedId,
  // #4624 — read only to derive `reviewInFlight` (withAutoReturnCapped strips it).
  reviewSpawnClaimedAt: tasks.reviewSpawnClaimedAt,
  reviewRunDispatchedAt: tasks.reviewRunDispatchedAt,
  // #4096 — the provider's rate limit holds the review while the limited run
  // is still the task's own; `withAutoReturnCapped` turns the pair into
  // `reviewProviderLimit` and strips them.
  reviewProviderLimitedRunId: tasks.reviewProviderLimitedRunId,
  reviewProviderResetAt: tasks.reviewProviderResetAt,
  // #4610 — the same for a held review session; its command names the reviewer.
  reviewProviderLimitedSessionId: tasks.reviewProviderLimitedSessionId,
  reviewProviderLimitedCommand: sql<
    string | null
  >`(select command from sessions where sessions.id = ${tasks.reviewProviderLimitedSessionId})`,
  reviewFindings: tasks.reviewFindings,
  // How many auto-rebases the task has been through (the drawer says so).
  // `rebaseStartedAt`, which `reviewPhase`/`reReviewAt` are derived from, is
  // selected further down with the merge-sweep columns.
  rebaseAttempts: tasks.rebaseAttempts,
  // #756 — renamed from reviewRounds: this counter is no longer
  // review-verdict-only (a red CI check and an unresolved PR
  // review comment are later auto-return triggers on the same model — see
  // task-reconciler.ts's AutoReturnReason). lastAutoReturnReason names
  // which trigger most recently spent a round.
  autoReturnRounds: tasks.autoReturnRounds,
  lastAutoReturnReason: tasks.lastAutoReturnReason,
  // Issue #1038 — see schema.ts's doc comment on this column for why it's
  // distinct from autoReturnRounds reaching the cap: this is when the
  // machine actually announced it stopped, not when the counter merely hit
  // the ceiling. Surfaced as-is (no derived-field treatment like
  // autoReturnCapped below) — the frontend combines this with
  // autoReturnCapped/reviewFindingsIngestedSessionId itself to render the
  // three-state distinction (see TaskCard.tsx/TaskDetail.tsx).
  autoReturnCapAnnouncedAt: tasks.autoReturnCapAnnouncedAt,
  needsHumanReason: tasks.needsHumanReason,
  // deriveApprovalState reads it: a round that added no commit is a person's.
  roundOwesCommit: tasks.roundOwesCommit,
  workerLastMessage: tasks.workerLastMessage,
  // #4327 — raw record; withTaskDerived replaces it with what the board shows.
  pendingReviewReturn: tasks.pendingReviewReturn,
  // The check names (and the worker's reason) behind `ci-unfixable` /
  // `ci-still-red` / `ci-cancelled` / `code-scanning-alerts`; without this entry they are written but never reach the UI.
  ciHoldNote: tasks.ciHoldNote,
  aheadHoldNote: tasks.aheadHoldNote,
  // How many re-runs GitHub accepted for the parked head: the `ci-still-red` text names it.
  ciRerunCount: tasks.ciRerunCount,
  // The issue a `ci-unfixable` park waits on ("Waiting for #N" on the board card);
  // without this entry it is written but never reaches the UI.
  ciBlockerIssue: tasks.ciBlockerIssue,
  // The cause the red check's log gave (timeout / infrastructure) and whether
  // the one manual re-run was spent on this parked head; the Re-run button reads them.
  ciFailureKind: tasks.ciFailureKind,
  ciFailureCause: tasks.ciFailureCause,
  prBlockedNote: tasks.prBlockedNote,
  prBlockedKind: tasks.prBlockedKind,
  ciManualRerunHeadSha: tasks.ciManualRerunHeadSha,
  // The head "Re-run failed jobs" was judged for on a `done` task.
  ciCancelledRerunHeadSha: tasks.ciCancelledRerunHeadSha,
  lastReviewedHeadSha: tasks.lastReviewedHeadSha,
  // JSON `HeadDivergenceInfo` when parked on `head-diverged`; without this
  // entry the UI cannot offer "Adopt remote head" or name local-only commits.
  headDivergence: tasks.headDivergence,
  // Task 258971's investigation: declared on the frontend Task type
  // (api/types.ts) but never selected here — the same TASK_ROW_COLUMNS
  // silent-drop that bit #816/#818 (see that PR's own doc comment above).
  // Every read of `task.lastReviewVerdict` was `undefined` at runtime while
  // typechecking as `string | null`.
  lastReviewVerdict: tasks.lastReviewVerdict,
  // Read only to derive `inconclusiveRetryAt` (withAutoReturnCapped strips both).
  lastReviewVerdictAt: tasks.lastReviewVerdictAt,
  inconclusiveReviewRearmCount: tasks.inconclusiveReviewRearmCount,
  // #3348 — a turn-capped Hermes review. Read only to derive `approvalState`
  // (withApprovalState strips it). Without this entry GET /api/tasks passes
  // `undefined` and still reports `auto-pending` for a review the sweep will
  // not merge — the same TASK_ROW_COLUMNS silent-drop as lastReviewVerdict.
  lastReviewUnfinished: tasks.lastReviewUnfinished,
  // Why the sweep is holding an approval; withApprovalState nulls it unless
  // the task is `auto-pending`.
  autoApproveHold: tasks.autoApproveHold,
  // Raw retry payload — not surfaced; withAutoReturnCapped turns it into the
  // `reviewPostPending` boolean the board shows ("review waiting to be posted").
  reviewPostPending: tasks.reviewPostPending,
  // Not surfaced directly — consumed by withAutoReturnCapped below to derive
  // `autoReturnCapped`, then stripped, same treatment as blockedBy/
  // withBlockedState just below. Raw per-project config has no reason to
  // leak into a task response; the frontend only needs the yes/no answer.
  projectMaxAutoReturnRounds: projects.maxAutoReturnRounds,
  // Read only to derive `approvalState` / `reviewPhase` (withApprovalState strips them).
  projectAutoApprove: projects.autoApprove,
  projectDefaultReviewAgent: projects.defaultReviewAgent,
  worktreePath: tasks.worktreePath,
  branchName: tasks.branchName,
  // Issue #3229 — the branches a "Start fresh" abandoned, and the hosts they
  // were abandoned on (JSON). Written by task-start-fresh.ts; the board card
  // and the task sidebar read it to tell the operator where those commits
  // are. Without this entry it would be written but never reach
  // GET /api/tasks or GET /api/tasks/:id — the same TASK_ROW_COLUMNS silent
  // drop the comments above record.
  abandonedBranches: tasks.abandonedBranches,
  baseSha: tasks.baseSha,
  agent: tasks.agent,
  reviewAgent: tasks.reviewAgent,
  agentCommand: tasks.agentCommand,
  // Issue #1954 — where the task REQUIRES its worker to run (`Platform:` /
  // `Host:`), resolved at dispatch and stored as JSON. Without this entry it
  // would be written but never reach GET /api/tasks or GET /api/tasks/:id —
  // the TASK_ROW_COLUMNS silent-drop this constant's other comments record.
  placementRequirement: tasks.placementRequirement,
  // The operator's per-task host choice (Task Details → Host). Same
  // TASK_ROW_COLUMNS silent drop as above without this entry.
  hostOverride: tasks.hostOverride,
  // Issue #3194 — the host a QUEUED RETRY waits for (its original worker's
  // host, whose preserved branch the retry resumes). Without this entry it
  // would be written but never reach GET /api/tasks or GET /api/tasks/:id —
  // and the frontend's "Start fresh" action (TaskCard.tsx/TaskActions.tsx)
  // keys off exactly this field, so without it the operator's way out of a
  // waiting retry would never appear. Same TASK_ROW_COLUMNS silent drop the
  // comments above record (#816/#818/#957/#1954).
  retryHostId: tasks.retryHostId,
  // The host an `in_progress` task holds its worker slot on; the board's
  // worker slots panel groups by it.
  workerHostId: tasks.workerHostId,
  // Issue #957/#958 — the resolved opencode model(s) the worker actually ran
  // under, recorded at claim time (task-model-resolve.ts). Was previously
  // missing here, the exact TASK_ROW_COLUMNS silent-drop that bit #816/#818
  // (see this file's own doc comments below) — GET /api/tasks and
  // GET /api/tasks/:id would have returned `undefined` for both.
  model: tasks.model,
  smallModel: tasks.smallModel,
  ...TASK_MODEL_COLUMNS, // #2491
  prUrl: tasks.prUrl,
  prNumber: tasks.prNumber,
  // #761's Conventional Commits title, and the exact TASK_ROW_COLUMNS
  // silent-drop this constant's own comments record biting #816/#818 and
  // #957/#958 — was written by task-reconciler.ts and read by
  // task-promote.ts, but never exposed to GET /api/tasks or
  // GET /api/tasks/:id. Raw `prTitle === null` is NOT itself "the worker
  // fell back" — resolvePrTitle (task-prompt.ts) keeps an already-conventional
  // issue title over a worker-supplied one, so a task can legitimately have
  // `prTitle === null` and a perfectly fine live PR title. See
  // `withPrTitleFallback` below for the actual "did this fall back to a
  // non-conventional title" computation.
  prTitle: tasks.prTitle,
  // Not surfaced directly — consumed by withPrTitleFallback below to derive
  // `prTitleFallback`, then stripped, same treatment as
  // projectMaxAutoReturnRounds above.
  projectConventionalCommitTitles: projects.conventionalCommitTitles,
  // Hermes review, PR #818 — merge-on-approve (#816) and autorelease (#744)
  // both write these four columns (task-reconciler.ts's attemptMerge/
  // attemptRelease, POST /api/tasks/:id/merge, resolveReleaseMerge) and both
  // frontend TaskDetail.tsx components read them straight off the task
  // object — but neither was ever added here, so GET /api/tasks and
  // GET /api/tasks/:id never actually returned them. Every consumer of
  // `undefined !== null` (both hint/error guards) read that as "true," so
  // TaskMergeStatus's release-pending hint rendered unconditionally and a
  // real releaseError/mergeError could never surface — this was the root
  // cause, not the frontend guards themselves.
  mergeRequestedAt: tasks.mergeRequestedAt,
  mergeError: tasks.mergeError,
  mergeWaiting: tasks.mergeWaiting,
  mergeBlockedThreads: tasks.mergeBlockedThreads,
  // Auto-rebase attempt marker (task-reconciler.ts's attemptAutoRebase): the
  // PR sidebar reads it to say a done task's conflicts are already owned.
  rebaseStartedAt: tasks.rebaseStartedAt,
  // The rebase retry's hold (a rate-limited or rapidly-exited rebase worker):
  // read only to derive `reviewPhase`, so the card says the rebase waits for
  // the quota rather than "waiting for the review to start".
  rapidExitRetryAfter: tasks.rapidExitRetryAfter,
  releaseRequestedAt: tasks.releaseRequestedAt,
  releaseError: tasks.releaseError,
  failureReason: tasks.failureReason,
  failureDiagnostics: tasks.failureDiagnostics,
  // Issue #1997 — since when a queued task has been failing to dispatch.
  dispatchFailingSince: tasks.dispatchFailingSince,
  // #2940 — a rate-limit park leaves the task `ready` until this reset; the
  // board and sidebar read it to say so instead of reading as a plain queued task.
  rateLimitUntil: tasks.rateLimitUntil,
  rateLimitMessage: tasks.rateLimitMessage,
  // The task's latest worker session (comma list, parsed by
  // withWorkerSessionIds). A park or return clears `sessionId`, so the task
  // timeline falls back to these. Worker vs. review is the "· worker" name
  // every spawn path gives its session (no role column exists).
  workerSessionIdsRaw: sql<
    string | null
  >`(select group_concat(id) from (select id from sessions where sessions.task_id = ${tasks.id} and sessions.name like '% · worker' order by id desc limit 1))`,
  // Issue #4177 — the round of the current worker session, for the card's strip.
  // Subqueries of the list's own statement, so the query count does not grow
  // with the number of tasks.
  workerRoundReason: sql<
    TaskWorkerRound["workerRoundReason"]
  >`(select round_reason from session_usage where session_usage.session_id = ${tasks.sessionId})`,
  workerRoundModel: sql<
    string | null
  >`(select model from session_usage where session_usage.session_id = coalesce(${tasks.sessionId},
    (select id from sessions where sessions.task_id = ${tasks.id} and sessions.name like '% · worker' order by id desc limit 1)))`,
  githubSyncError: tasks.githubSyncError,
  // Workflow-change approval gate — raw `{ sha, files }` JSON while a push is
  // held for the operator (parsed client-side; the approved sha is
  // deliberately NOT exposed). Listed here because this projection silently
  // drops any column it doesn't name.
  // #4621 — or a feature build's held part (findHeldPart, task-parts.ts).
  workflowChange: sql<string | null>`coalesce(${tasks.workflowChange}, (
    select workflow_change from task_parts
    where task_parts.task_id = ${tasks.id} and task_parts.workflow_change is not null
      and task_parts.state in ('working', 'review')
    order by task_parts.id limit 1))`,
  dependencyCount: tasks.dependencyCount,
  blockedBy: tasks.blockedBy,
  // #701 — already in their final display shape (unlike blockedBy), no
  // withBlockedState-style transform needed.
  parentIssueNumber: tasks.parentIssueNumber,
  parentIssueRepo: tasks.parentIssueRepo,
  parentIssueTitle: tasks.parentIssueTitle,
  subIssueTotal: tasks.subIssueTotal,
  subIssueCompleted: tasks.subIssueCompleted,
  // #2919 — the parent epic's own state and sub-issue progress.
  parentIssueState: tasks.parentIssueState,
  parentSubIssueTotal: tasks.parentSubIssueTotal,
  parentSubIssueCompleted: tasks.parentSubIssueCompleted,
  createdAt: tasks.createdAt,
  updatedAt: tasks.updatedAt,
  // Task-claim queueing (rate-limit-storm fix) — when the task JOINED the
  // queue, distinct from claimedAt below (when its current worker spell
  // actually started). See task-claim.ts's enqueueTask/dispatchClaimedTask.
  queuedAt: tasks.queuedAt,
  claimedAt: tasks.claimedAt,
  // #3179 — raw nudge columns; withTaskDerived turns them into the card's fields.
  nudgeCount: tasks.nudgeCount,
  lastNudgedAt: tasks.lastNudgedAt,
  connectionRetryCount: tasks.connectionRetryCount,
  connectionRetryAt: tasks.connectionRetryAt,
  startedAt: tasks.startedAt,
  reviewingAt: tasks.reviewingAt,
  completedAt: tasks.completedAt,
  // #1015 (archive) — see schema.ts's own doc comments on why these are two
  // separate columns. Both added here alongside the schema/migration and the
  // frontend Task type in the same commit — this list has twice silently
  // dropped a new column before (#816/#818, task 258971's lastReviewVerdict
  // above), typechecking clean while the API response quietly omitted it.
  mergedAt: tasks.mergedAt,
  archivedAt: tasks.archivedAt,
  endedSupersededAt: tasks.endedSupersededAt,
  supersededByPrNumber: tasks.supersededByPrNumber,
  supersededLeftoverFiles: tasks.supersededLeftoverFiles,
  // Every column the shared task type names must be selected here.
} satisfies Record<keyof (TaskWorkerSlot & TaskWorkerRound), unknown> & Record<string, unknown>;

const taskRowQuery = <T extends object>(app: FastifyInstance, overrides: T) =>
  app.db
    .select({ ...TASK_ROW_COLUMNS, ...overrides })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id));

/** GET /api/tasks rows: board order within each status, optionally filtered. An
 * archived task's review text is left out; GET /api/tasks/:id has it. */
export function listTaskRows(
  app: FastifyInstance,
  { status, projectId, archived }: { status?: string; projectId?: number; archived?: boolean },
) {
  return (
    taskRowQuery(app, {
      reviewFindings: sql<
        string | null
      >`case when ${tasks.archivedAt} is null then ${tasks.reviewFindings} end`,
    })
      .where(
        and(
          archived !== undefined ? (archived ? isNotNull : isNull)(tasks.archivedAt) : undefined,
          status !== undefined ? eq(tasks.status, status as TaskRow["status"]) : undefined,
          projectId !== undefined ? eq(tasks.projectId, projectId) : undefined,
        ),
      )
      // boardOrder is the render/ordering tier: a deterministic order within each status.
      .orderBy(tasks.status, tasks.boardOrder, tasks.createdAt)
      .all()
  );
}

/** One task in the GET /api/tasks/:id row shape (joined with its project's name). */
export function getTaskRowById(app: FastifyInstance, taskId: number) {
  return taskRowQuery(app, {}).where(eq(tasks.id, taskId)).get();
}

export function getTaskById(app: FastifyInstance, taskId: number): TaskRow | undefined {
  const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  return task;
}

export function getSessionById(app: FastifyInstance, sessionId: number): SessionRow | undefined {
  const [session] = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all();
  return session;
}

/** Every project's id/cwd/host, oldest first: the first project on a repo owns its issue import. */
export function listProjectRefsOldestFirst(app: FastifyInstance) {
  return app.db
    .select({ id: projects.id, cwd: projects.cwd, hostId: projects.hostId })
    .from(projects)
    .orderBy(projects.createdAt, projects.id)
    .all();
}

/**
 * The `boardOrder` that puts a task at the bottom of a column: one past the
 * largest in that status. For "claimed" that is the back of the queue (issue
 * #4148). `db` may be a transaction.
 */
export function nextBoardOrder(db: Pick<FastifyInstance["db"], "select">, status: string): number {
  const row = db
    .select({ max: sql<number | null>`max(${tasks.boardOrder})` })
    .from(tasks)
    .where(eq(tasks.status, status))
    .get();
  return (row?.max ?? -1) + 1;
}

export function insertTask(app: FastifyInstance, values: NewTask): TaskRow | undefined {
  const [created] = app.db.insert(tasks).values(values).returning().all();
  return created;
}

/**
 * Update a task and return the new row (undefined when no row matched). With
 * `whenStatus` the write is a compare-and-set on the task's current status;
 * with `whenUnmerged` it also requires `mergedAt IS NULL`.
 */
export function updateTask(
  app: FastifyInstance,
  taskId: number,
  patch: TaskPatch,
  opts: { whenStatus?: TaskRow["status"]; whenUnmerged?: boolean } = {},
): TaskRow | undefined {
  const where = and(
    eq(tasks.id, taskId),
    opts.whenStatus === undefined ? undefined : eq(tasks.status, opts.whenStatus),
    opts.whenUnmerged ? isNull(tasks.mergedAt) : undefined,
  );
  const [updated] = app.db.update(tasks).set(patch).where(where).returning().all();
  return updated;
}

/** A response without the columns no client reads. */
export function withoutOpenReviewPoints(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null) return payload;
  if ("openReviewPoints" in payload) {
    const { openReviewPoints: _internal, ...rest } = payload;
    return rest;
  }
  if ("task" in payload) return { ...payload, task: withoutOpenReviewPoints(payload.task) };
  return payload;
}

/** Update a task with no row returned; the count of rows changed. */
export function updateTaskCount(app: FastifyInstance, taskId: number, patch: TaskPatch): number {
  return app.db.update(tasks).set(patch).where(eq(tasks.id, taskId)).run().changes;
}

/** Delete a task only while it still has `status` (a CAS); the count of rows deleted. */
export function deleteTaskWhenStatus(
  app: FastifyInstance,
  taskId: number,
  status: TaskRow["status"],
): number {
  return app.db
    .delete(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.status, status)))
    .run().changes;
}

/** Every done task, optionally narrowed to some projects. */
export function listDoneTasks(app: FastifyInstance, projectIds?: number[]): TaskRow[] {
  return projectIds && projectIds.length > 0
    ? app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.status, "done"), inArray(tasks.projectId, projectIds)))
        .all()
    : app.db.select().from(tasks).where(eq(tasks.status, "done")).all();
}

/** Done tasks with a PR that no merge has been recorded for, optionally narrowed to some
 * projects. Superseded tasks are left out: their PR has nothing to merge. */
export function listDoneUnmergedWithPr(app: FastifyInstance, projectIds?: number[]): TaskRow[] {
  const doneUnmergedWithPr = and(
    eq(tasks.status, "done"),
    isNotNull(tasks.prNumber),
    isNull(tasks.mergedAt),
    isNull(tasks.endedSupersededAt),
  );
  return projectIds && projectIds.length > 0
    ? app.db
        .select()
        .from(tasks)
        .where(and(doneUnmergedWithPr, inArray(tasks.projectId, projectIds)))
        .all()
    : app.db.select().from(tasks).where(doneUnmergedWithPr).all();
}

/** The worker task of a session that may still push: pushable status and not yet merged. */
export function findPushableTaskBySession(
  app: FastifyInstance,
  sessionId: number,
  pushableStatuses: readonly TaskRow["status"][],
): TaskRow | undefined {
  return (
    app.db
      .select()
      .from(tasks)
      // `mergedAt IS NULL`: a merged task's lingering worker session must
      // not be able to force-push (and so recreate) a branch that is gone.
      .where(
        and(
          eq(tasks.sessionId, sessionId),
          inArray(tasks.status, [...pushableStatuses]),
          isNull(tasks.mergedAt),
        ),
      )
      .get()
  );
}

/** Does a session work or review a task in one of `activeStatuses` (for `prNumber`, when given)? */
export function sessionHasActiveTask(
  app: FastifyInstance,
  sessionId: number,
  activeStatuses: readonly TaskRow["status"][],
  prNumber: number | undefined,
): boolean {
  const rows = app.db
    .select({ prNumber: tasks.prNumber })
    .from(tasks)
    .where(
      and(
        or(eq(tasks.sessionId, sessionId), eq(tasks.reviewSessionId, sessionId)),
        inArray(tasks.status, [...activeStatuses]),
      ),
    )
    .all();
  return rows.some((row) => prNumber === undefined || row.prNumber === prNumber);
}

/** An unmerged task for a project's PR (the merge webhook's match). */
export function findUnmergedTaskByPr(
  app: FastifyInstance,
  projectId: number,
  prNumber: number,
): TaskRow | undefined {
  return app.db
    .select()
    .from(tasks)
    .where(
      and(eq(tasks.projectId, projectId), eq(tasks.prNumber, prNumber), isNull(tasks.mergedAt)),
    )
    .get();
}

/** A reviewing task for a project's PR. */
export function findReviewingTaskByPr(
  app: FastifyInstance,
  projectId: number,
  prNumber: number,
): TaskRow | undefined {
  return app.db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.projectId, projectId),
        eq(tasks.prNumber, prNumber),
        eq(tasks.status, "reviewing"),
      ),
    )
    .get();
}

/** Replace an ingested Hermes run only while its task is still parked on it. Returns rows changed. */
export function adoptRelayReview(
  app: FastifyInstance,
  taskId: number,
  staleRunId: string,
  run: { id: string; headSha: string },
): number {
  return app.db
    .update(tasks)
    .set({
      reviewRunId: run.id,
      reviewRunDispatchedAt: new Date(),
      reviewRunHeadSha: run.headSha,
      reviewRunIngestedId: null,
      ...CLEARED_NEEDS_HUMAN,
      autoReturnCapAnnouncedAt: null,
    })
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.status, "reviewing"),
        eq(tasks.needsHumanReason, "review-inconclusive"),
        eq(tasks.reviewRunId, staleRunId),
        eq(tasks.reviewRunIngestedId, staleRunId),
      ),
    )
    .run().changes;
}

/**
 * Record a PR merge on a task, only while no merge is recorded yet. Returns the
 * rows changed (0 when a concurrent path recorded the merge first).
 */
export function recordMergeIfUnmerged(
  app: FastifyInstance,
  taskId: number,
  patch: MergeRecordedPatch,
): number {
  return app.db
    .update(tasks)
    .set(patch)
    .where(and(eq(tasks.id, taskId), isNull(tasks.mergedAt)))
    .run().changes;
}

/** A project's task for an issue number. */
export function findTaskByIssue(app: FastifyInstance, projectId: number, issueNumber: number) {
  const [task] = app.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, issueNumber)))
    .all();
  return task;
}

/** The id and stored blocker count of a project's task for an issue number. */
export function findTaskBlockerStateByIssue(
  app: FastifyInstance,
  projectId: number,
  issueNumber: number,
) {
  const [task] = app.db
    .select({ id: tasks.id, dependencyCount: tasks.dependencyCount })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, issueNumber)))
    .all();
  return task;
}

/**
 * #4096 — clears a review run the provider's rate limit ended, so the next tick
 * dispatches a fresh one. A compare-and-set on the held run still being the
 * task's; `reviewProviderRetriedResetAt` is deliberately left alone (it only
 * records what the automatic retry spent). The new `reviewingAt` is part of the
 * dispatch's idempotency key: without it Hermes would replay the failed run.
 */
export function retryProviderLimitedReview(
  app: FastifyInstance,
  taskId: number,
  heldRunId: string,
): TaskRow | undefined {
  const [updated] = app.db
    .update(tasks)
    .set({
      ...CLEARED_REVIEW_RUN,
      reviewSpawnClaimedAt: null,
      reviewingAt: new Date(),
    })
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.status, "reviewing"),
        eq(tasks.reviewRunId, heldRunId),
        eq(tasks.reviewProviderLimitedRunId, heldRunId),
      ),
    )
    .returning()
    .all();
  return updated;
}

/**
 * The re-review re-arm write: clear the stale review handle, but only while the
 * task is still reviewing with exactly the handle, verdict and ingest state the
 * caller read (a compare-and-set, so a concurrent approve/reject/ingest wins).
 */
export function rearmStaleReview(
  app: FastifyInstance,
  taskId: number,
  patch: TaskPatch,
  stale: {
    lastReviewVerdict: string;
    reviewSessionId: number | null;
    reviewRunId: string | null;
    reviewIsRun: boolean;
  },
): TaskRow | undefined {
  const [updated] = app.db
    .update(tasks)
    .set(patch)
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.status, "reviewing"),
        eq(tasks.lastReviewVerdict, stale.lastReviewVerdict),
        stale.reviewSessionId === null
          ? isNull(tasks.reviewSessionId)
          : eq(tasks.reviewSessionId, stale.reviewSessionId),
        stale.reviewRunId === null
          ? isNull(tasks.reviewRunId)
          : eq(tasks.reviewRunId, stale.reviewRunId),
        // Same reasoning as the read-time check in the route, re-applied at the
        // write: a concurrent write between the read and this write could
        // otherwise let a stale handle match while an ingest raced in behind it.
        stale.reviewIsRun
          ? isNotNull(tasks.reviewRunIngestedId)
          : isNotNull(tasks.reviewFindingsIngestedSessionId),
      ),
    )
    .returning()
    .all();
  return updated;
}

import type { FastifyInstance } from "fastify";
import {
  deleteTaskWhenStatus,
  getProjectById,
  getTaskById,
  getTaskRowById,
  insertTask,
  listDoneTasks,
  listDoneUnmergedWithPr,
  listTaskRows,
  TASK_STATUSES,
  rearmStaleReview,
  updateTask,
  updateTaskCount,
  type ProjectRow,
  type TaskPatch,
  type TaskRow,
} from "../services/task-store.js";
import * as mergeHuman from "../services/task-merge-human.js";
import { enqueueTask } from "../services/task-claim.js";
import { enqueueRetry } from "../services/task-retry.js";
import { startFreshTask } from "../services/task-start-fresh.js";
import { resolveTaskMasterConfig } from "../services/task-config.js";
import { withTaskDerived } from "../services/task-row-derive.js";
import { canTransition, recordTaskTransition, type TaskStatus } from "../services/task-state.js";
import {
  syncTaskTransition,
  isIssueStillTrackable,
  postTrackingEpicWarning,
} from "../services/task-github-sync.js";
import { dependencyGate, parseBlockedBy } from "../services/task-dependencies.js";
import { withApprovalState } from "../services/task-approval-row.js";
import { retryRefusal } from "./task-retry-refusal.js";
import {
  TASK_MODEL_SCHEMA_PROPS,
  hasModelFields,
  resolveTaskModelPatch,
  type TaskModelPatchBody,
} from "../services/task-model-patch.js";
import { stopHermesRunQuietly } from "../services/hermes-task-review.js";
import { closeDraftPRForTask } from "../services/task-promote.js";
import { approveTask, cleanupTaskWorktree, cleanupTaskSessions } from "../services/task-approve.js";
import {
  resetAutoApproveBackoff,
  resetDraftPrRetryBackoff,
  resolveMaxAutoReturnRounds,
} from "../services/task-reconciler.js";
import { approveWorkflowChange } from "../services/task-workflow-gate.js";
import { resolveTaskWorkerHost } from "../services/session-live-info.js";
import { taskConfigEditRefusal } from "../services/task-config-edit.js";
import { deliverRejectFeedback } from "../services/task-reject.js";
import { resolveRoundStartHeadSha } from "../services/task-reconciler-auto-return.js";
import { readLiveWorkerState } from "../services/task-reseed.js";
import {
  deleteTaskBranch,
  deleteTaskBranchOnOrigin,
  type TaskBranchDelete,
} from "../services/task-branch-delete.js";
import { removeCheckoutForced } from "../services/checkout-removal.js";
import { resolveCleanupTarget } from "../services/task-cleanup.js";
import { isOutcomeUnknown, unknownOutcomeText } from "../services/remote-host-errors.js";
import { resolveGitHubToken, getToken, getIntegration } from "../services/github-integration.js";
import {
  computeCanDismiss,
  fetchAlertSnippet,
  fetchCodeScanningAlert,
  fetchPriorDismissals,
} from "../services/code-scanning.js";
import { listTaskDismissals, recordedPriorDismissals } from "../services/code-scanning-audit.js";
import { resolveRepoRef } from "../services/host-git.js";
import { isMergeOverridable } from "../services/task-merge-override.js";
import { removeLabel } from "../services/github-write.js";
import { isPullRequestMerged } from "../services/github-merged-prs.js";
import { isGitHubRateLimited } from "../services/github-fetch.js";
import { killSession } from "../services/session-lifecycle.js";

import { KNOWN_AGENTS } from "../services/agent-detect.js";
import { HERMES_REVIEW_AGENT, hermesReviewAgentRefusal } from "../services/task-agent-resolve.js";
import { CLEARED_REVIEW_RUN, hasReviewHandle } from "../services/task-review-handle.js";

// A review agent is a CLI, "hermes" (the external reviewer, #2369 — not a CLI,
// so not in KNOWN_AGENTS), or "none"; null falls through to the next tier.
const REVIEW_AGENT_ENUM = [...KNOWN_AGENTS, HERMES_REVIEW_AGENT, "none", null];

// Phase 6 (6.9/#233) — the only two statuses PR1 (this file, pre-6.2) knows
// how to validate: a locally-created task starts "backlog" and the only
// transition available before 6.2's state machine lands is the interactive
// drag-to-ready toggle. Claimed/in_progress/reviewing/done/failed all
// require the full transition table (task-state.ts, 6.2/#215) and are
// deliberately out of PATCH's reach here — see this file's own module
// comment on the local-CRUD routes below.
const LOCAL_CREATABLE_STATUSES = ["backlog", "ready"] as const;
type LocalCreatableStatus = (typeof LOCAL_CREATABLE_STATUSES)[number];

interface CreateTaskBody {
  projectId: number;
  title: string;
  body?: string | null;
  status?: LocalCreatableStatus;
  boardOrder?: number;
  agent?: string | null;
  reviewAgent?: string | null;
}

interface UpdateTaskBody extends TaskModelPatchBody {
  title?: string;
  body?: string | null;
  status?: LocalCreatableStatus;
  boardOrder?: number;
  agent?: string | null;
  reviewAgent?: string | null;
  hostOverride?: string | null; // Task Details → Host; null clears it
}

interface ClaimTaskBody {
  agent?: string | null;
  reviewAgent?: string | null;
}

interface RetryTaskBody {
  agent?: string | null;
  reviewAgent?: string | null;
}

// #746 — no existing route in this codebase returns a per-row ok/failed
// shape (the nearest precedent, git-worktree.ts's cleanupOrphanWorktrees,
// is service-level: `{ removed: string[]; skipped: Array<{ path, reason }> }`
// — this establishes the convention at the route layer, modeled on it).
const clearDoneTasksSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      projectIds: { type: "array", items: { type: "integer", minimum: 1 } },
      deleteBranches: { type: "boolean" },
    },
  },
};

// #1015 (archive), review fix — mirrors clearDoneTasksSchema above, which
// this route was otherwise modeled on directly; a malformed body (e.g.
// projectIds sent as a string) would previously fall through to drizzle's
// inArray and 500 instead of 400.
const archiveMergedTasksSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      projectIds: { type: "array", items: { type: "integer", minimum: 1 } },
    },
  },
};

const createTaskSchema = {
  body: {
    type: "object",
    required: ["projectId", "title"],
    additionalProperties: false,
    properties: {
      projectId: { type: "integer", minimum: 1 },
      title: { type: "string", minLength: 1 },
      body: { type: ["string", "null"] },
      status: { type: "string", enum: [...LOCAL_CREATABLE_STATUSES] },
      boardOrder: { type: "integer", minimum: 0 },
      agent: { type: ["string", "null"], enum: [...KNOWN_AGENTS, null] },
      reviewAgent: { type: ["string", "null"], enum: REVIEW_AGENT_ENUM },
    },
  },
};

const updateTaskSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    minProperties: 1,
    properties: {
      title: { type: "string", minLength: 1 },
      body: { type: ["string", "null"] },
      status: { type: "string", enum: [...LOCAL_CREATABLE_STATUSES] },
      boardOrder: { type: "integer", minimum: 0 },
      agent: { type: ["string", "null"], enum: [...KNOWN_AGENTS, null] },
      reviewAgent: { type: ["string", "null"], enum: REVIEW_AGENT_ENUM },
      hostOverride: { type: ["string", "null"], minLength: 1, maxLength: 200 },
      ...TASK_MODEL_SCHEMA_PROPS, // #2491
    },
  },
};

const claimTaskSchema = {
  body: {
    type: ["object", "null"],
    additionalProperties: false,
    properties: {
      agent: { type: ["string", "null"], enum: [...KNOWN_AGENTS, null] },
      reviewAgent: { type: ["string", "null"], enum: REVIEW_AGENT_ENUM },
    },
  },
};

const retryTaskSchema = claimTaskSchema;

// Phase 2.5 Task Master, Thin Slice (issue #219/#227) — read endpoint for
// the sidebar's Tasks section. Always registered, regardless of Task Master
// being enabled, so the frontend's flag gate (server-info's
// taskMasterEnabled) is the single source of truth for whether the UI shows
// up. The watcher plugin itself always registers too (see
// plugins/task-watcher.ts's own doc comment) — it just skips GitHub
// ingest/auto-claim work when disabled, rather than this route depending on
// the plugin never having run.
//
// Phase 6 (6.9/#233) changed that framing: the local task board works
// regardless of the flag (see the roadmap's Flag semantics decision — the
// flag gates autonomous behavior only, not the local board), so this route
// and the local-CRUD routes below (POST/PATCH/DELETE) are unconditional.
// Only the claim endpoint further down stays flag-gated, since claiming
// spawns an agent — genuinely autonomous behavior.

/**
 * #667 — the single place `dependencyGate` (task-dependencies.ts) gets
 * evaluated for API responses, so the board card and detail drawer both
 * read the same server-computed truth rather than each re-deriving it —
 * `frontend/` is a separate workspace with its own tsconfig and doesn't
 * import backend source, so mirroring the gate table client-side would risk
 * the two drifting. The raw `blockedBy` JSON column is replaced with a
 * parsed `blockers` array; `unresolved`'s blockers are irrelevant (the UI
 * shows "checking…" instead) so `?? []` is a safe fallback either way.
 */
function withBlockedState<
  T extends {
    issueNumber: number | null;
    dependencyCount: number | null;
    blockedBy: string | null;
  },
>(
  row: T,
): Omit<T, "blockedBy"> & {
  blockedState: "clear" | "blocked" | "unresolved";
  blockers: ReturnType<typeof parseBlockedBy>;
} {
  const { blockedBy, ...rest } = row;
  return {
    ...rest,
    blockedState: dependencyGate(row),
    blockers: parseBlockedBy(blockedBy) ?? [],
  };
}

// Task 258971's investigation: TaskCard's "Round {n} · returned to worker"
// and TaskDetail's "Round {n} sent back to the worker automatically" both
// render identically whether the task is genuinely mid-round or has spent
// its every automatic round and is parked in "reviewing" for a human — the
// exact state PR #136 sat in for hours. Deriving the cap here (rather than
// recomputing `resolveMaxAutoReturnRounds` client-side) keeps the one
// existing implementation as the only place that decides "is this task
// capped," same reasoning as blockedState/dependencyGate above it.
function withAutoReturnCapped<
  T extends {
    autoReturnRounds: number;
    projectMaxAutoReturnRounds: number | null;
    reviewPostPending: string | null;
    status: string;
    mergeError: string | null;
  },
>(
  row: T,
  installCap: number,
): Omit<T, "projectMaxAutoReturnRounds" | "reviewPostPending"> & {
  autoReturnCapped: boolean;
  /** "Merge anyway" is offered: only named non-required checks hold the merge. */
  mergeOverridable: boolean;
} & ReturnType<typeof mergeHuman.reviewPostFlags> {
  const { projectMaxAutoReturnRounds, reviewPostPending, ...rest } = row;
  return {
    ...rest,
    ...mergeHuman.reviewPostFlags(reviewPostPending),
    mergeOverridable: isMergeOverridable(row),
    autoReturnCapped:
      row.autoReturnRounds >=
      resolveMaxAutoReturnRounds({ maxAutoReturnRounds: projectMaxAutoReturnRounds }, installCap),
  };
}

interface ListTasksQuery {
  status?: string;
  projectId?: string;
}

const listTasksSchema = {
  querystring: {
    type: "object",
    additionalProperties: false,
    properties: {
      status: { type: "string", enum: [...TASK_STATUSES] },
      projectId: { type: "string", pattern: "^[0-9]+$" },
    },
  },
};

export async function tasksRoute(app: FastifyInstance) {
  app.get<{ Querystring: ListTasksQuery }>(
    "/api/tasks",
    { schema: listTasksSchema },
    async (request) => {
      const rows = listTaskRows(app, {
        status: request.query.status,
        projectId:
          request.query.projectId !== undefined ? Number(request.query.projectId) : undefined,
      });
      const taskMaster = resolveTaskMasterConfig(app);
      const installCap = taskMaster.maxAutoReturnRounds;
      const taskMasterEnabled = taskMaster.enabled;
      return rows.map((row) =>
        withBlockedState(
          withApprovalState(
            app,
            withAutoReturnCapped(withTaskDerived(app, row), installCap),
            taskMasterEnabled,
          ),
        ),
      );
    },
  );

  // Shared by GET /api/tasks/:id below and claim's own 202 response
  // (task-claim queueing, rate-limit-storm fix) — a queued/dispatched task
  // now returns its row, not a session, so it needs the exact same
  // shape/withBlockedState treatment the detail view already gets, not a
  // second, drifting definition of "what a task looks like over the wire."
  function selectTaskRow(taskId: number) {
    const row = getTaskRowById(app, taskId);
    const taskMaster = resolveTaskMasterConfig(app);
    return row
      ? withBlockedState(
          withApprovalState(
            app,
            withAutoReturnCapped(withTaskDerived(app, row), taskMaster.maxAutoReturnRounds),
            taskMaster.enabled,
          ),
        )
      : null;
  }

  app.get<{ Params: { id: string } }>("/api/tasks/:id", async (request, reply) => {
    const taskId = Number(request.params.id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    const row = selectTaskRow(taskId);
    if (!row) return reply.notFound();
    return row;
  });

  // #2998 — read-only detail for the code-scanning alert(s) a done task's PR
  // is blocked on. Only alert numbers stored on the task
  // (`mergeBlockedThreads`) are ever fetched, never a caller-supplied number,
  // and only with the human account token (an App token has no
  // `security_events` permission). A failure on one alert degrades that entry.
  app.get<{ Params: { id: string } }>("/api/tasks/:id/blocking-alerts", async (request, reply) => {
    const taskId = Number(request.params.id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    const row = selectTaskRow(taskId);
    if (!row) return reply.notFound();
    let numbers: number[] = [];
    if (row.needsHumanReason === "blocked-threads" && row.mergeBlockedThreads) {
      try {
        const parsed = JSON.parse(row.mergeBlockedThreads) as {
          threads?: { alert?: { number?: number | null } | null }[];
        };
        numbers = (parsed.threads ?? [])
          .map((t) => t.alert?.number)
          .filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0);
      } catch {
        numbers = [];
      }
    }
    numbers = [...new Set(numbers)];
    // The audit lines (#2999) outlive the block: a task whose only alert was
    // just dismissed still answers, so the line survives a reload.
    const dismissals = listTaskDismissals(app, taskId);
    if (numbers.length === 0 && dismissals.length === 0) {
      return reply.notFound("No blocking code-scanning alert on this task");
    }
    if (numbers.length === 0) return { alerts: [], dismissals };

    const project = getProjectOr404(row.projectId);
    const ref = project ? await resolveRepoRef(app, project) : null;
    if (!ref) return reply.badGateway("Could not resolve the project's GitHub repo");

    const token = getToken(app);
    const scopes = getIntegration(app).scopes;
    const alerts = await Promise.all(
      numbers.map(async (number) => {
        if (!token) {
          return {
            number,
            error: "No GitHub account connected",
            canDismiss: computeCanDismiss(null, scopes, null),
          };
        }
        try {
          const alert = await fetchCodeScanningAlert(token, ref, number);
          const loc = alert.location;
          const [snippet, priorDismissals] = await Promise.all([
            loc && alert.commitSha
              ? fetchAlertSnippet(
                  token,
                  ref,
                  loc.path,
                  alert.commitSha,
                  loc.startLine,
                  loc.endLine,
                ).catch(() => null)
              : null,
            fetchPriorDismissals(
              token,
              ref,
              alert.rule.id,
              loc?.path ?? null,
              number,
              recordedPriorDismissals(app, `${ref.owner}/${ref.repo}`, alert.rule.id),
            ).catch(() => null),
          ]);
          return {
            number,
            alert,
            snippet,
            priorDismissals,
            canDismiss: computeCanDismiss(token, scopes, null),
          };
        } catch (err) {
          app.log.warn({ err, taskId, alert: number }, "blocking-alerts: alert fetch failed");
          return {
            number,
            error: err instanceof Error ? err.message : "Could not load the alert",
            canDismiss: computeCanDismiss(token, scopes, err),
          };
        }
      }),
    );
    return { alerts, dismissals };
  });

  function getProjectOr404(projectId: number) {
    return getProjectById(app, projectId) ?? null;
  }

  function getLocalTaskOr404(taskId: number) {
    return getTaskById(app, taskId) ?? null;
  }

  // Phase 6 (6.9/#233) — local-board creation, works with Task Master off.
  // A task created here has no GitHub
  // issue (issueNumber/htmlUrl stay null) — the roadmap's Task backend
  // decision: the Mullion-local row is the hub, GitHub is an optional
  // synced projection, never a requirement for a task to exist.
  app.post<{ Body: CreateTaskBody }>(
    "/api/tasks",
    { schema: createTaskSchema },
    async (request, reply) => {
      const { projectId, title, body, status, boardOrder, agent, reviewAgent } = request.body;
      if (!getProjectOr404(projectId)) return reply.notFound("Project not found");
      const hermesRefusal = hermesReviewAgentRefusal(app, reviewAgent);
      if (hermesRefusal) return reply.badRequest(hermesRefusal);

      const created = insertTask(app, {
        projectId,
        title,
        body: body ?? null,
        status: status ?? "backlog",
        boardOrder: boardOrder ?? 0,
        agent: agent ?? null,
        reviewAgent: reviewAgent ?? null,
      });
      reply.code(201);
      return created;
    },
  );

  // Phase 6 (6.9/#233) — local-board edit: boardOrder for any task (it's a
  // purely local ordering column with no GitHub representation — safe to
  // edit regardless of link), plus the one status transition PR1 can
  // validate on its own (backlog<->ready, the interactive drag-to-ready
  // toggle from the roadmap's Task Model & Task Board section). Any other
  // status value — including a GitHub-linked task's own claimed/
  // in_progress/reviewing/done/failed — requires 6.2's full transition
  // table and is rejected here with a 409 rather than silently accepted;
  // see task-state.ts once 6.2 lands.
  //
  // title/body are local-CREATE-only for a GitHub-linked task (Hermes
  // review, PR #471): the watcher's onConflictDoUpdate resyncs title/body/
  // htmlUrl from the issue on every poll (see task-watcher.ts), so an edit
  // here would be silently reverted within one poll cycle with no error —
  // the issue itself is where a linked task's title/body get edited.
  app.patch<{ Params: { id: string }; Body: UpdateTaskBody }>(
    "/api/tasks/:id",
    { schema: updateTaskSchema },
    async (request, reply) => {
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const existing = getLocalTaskOr404(taskId);
      if (!existing) return reply.notFound();

      const { title, body, status, boardOrder, agent, reviewAgent, hostOverride } = request.body;
      const hermesRefusal = hermesReviewAgentRefusal(app, reviewAgent);
      if (hermesRefusal) return reply.badRequest(hermesRefusal);
      const modelFieldsGiven = hasModelFields(request.body);
      if ((title !== undefined || body !== undefined) && existing.issueNumber !== null) {
        return reply.conflict(
          "Cannot edit title/body of a task linked to a GitHub issue — edit the issue itself; boardOrder, status, and agents remain editable here",
        );
      }
      // The request schema's own `enum` already restricts `status` to
      // LOCAL_CREATABLE_STATUSES — anything else (e.g. "claimed") 400s
      // before reaching this handler. What's left to guard here is the
      // *existing* row's status: a task already past backlog/ready needs
      // 6.2's full transition table, not this route.
      if (
        status !== undefined &&
        status !== existing.status &&
        existing.proposalState === "proposed"
      ) {
        return reply.code(409).send({
          statusCode: 409,
          error: "Conflict",
          code: "proposal-needs-approval",
          message: "This task was filed by Mullion and needs a human Approve before it can run",
        });
      }
      if (
        status !== undefined &&
        !LOCAL_CREATABLE_STATUSES.includes(existing.status as LocalCreatableStatus)
      ) {
        return reply.conflict(
          `Task is past the backlog/ready stage (status: ${existing.status}) — its status can no longer be edited directly`,
        );
      }

      const configRefusal = taskConfigEditRefusal(app, existing, request.body);
      if (configRefusal?.kind === "conflict") return reply.conflict(configRefusal.message);
      if (configRefusal) return reply.badRequest(configRefusal.message);

      const patch: TaskPatch = {};
      if (modelFieldsGiven || agent !== undefined || reviewAgent !== undefined) {
        const modelPatch = resolveTaskModelPatch(
          app,
          existing,
          getProjectOr404(existing.projectId),
          request.body,
        );
        if ("error" in modelPatch) return reply.badRequest(modelPatch.error);
        Object.assign(patch, modelPatch.patch);
      }
      if (title !== undefined) patch.title = title;
      if (body !== undefined) patch.body = body;
      if (status !== undefined) patch.status = status;
      if (boardOrder !== undefined) patch.boardOrder = boardOrder;
      if (hostOverride !== undefined) patch.hostOverride = hostOverride;
      // `agent: null` alongside a model keeps the pin resolveTaskModelPatch set.
      if (agent !== undefined && !(agent === null && patch.agent)) patch.agent = agent;
      if (reviewAgent !== undefined && !(reviewAgent === null && patch.reviewAgent)) {
        patch.reviewAgent = reviewAgent;
      }

      const updated = updateTask(app, taskId, patch);
      // #488 — the most user-visible transition (drag-to-ready) had no
      // signal of any kind before. Guarded on the status actually changing:
      // this route also carries boardOrder-only PATCHes (drag-to-reorder
      // *within* a column), which must not broadcast a transition event on
      // every reorder.
      if (updated && status !== undefined && status !== existing.status) {
        recordTaskTransition(app, {
          taskId,
          projectId: updated.projectId,
          from: existing.status as TaskStatus,
          to: status,
          via: "patch",
        });
      }
      // Same wire shape as GET (blocked/approval/cap derivations included),
      // so a client folding this response in never sees a row that drifts.
      return selectTaskRow(taskId) ?? updated;
    },
  );

  // Phase 6 (6.9/#233) — deletion is restricted to locally-created tasks
  // (no linked GitHub issue — deleting a GitHub-ingested row would just
  // have the watcher re-create it on the next poll, per its insert-or-
  // update sync) that haven't been claimed yet, plus two later-added
  // exceptions for terminal statuses that are individually safe to delete.
  //
  // #729 — a `failed` GitHub-linked task that was NEVER claimed is the
  // first exception: auto-failed by `syncUnlabeledIssueToLocal` (issue lost
  // the `mullion-task` label, or closed, while still backlog/ready), it has
  // no `branchName`, so there is nothing for Retry to resume (it only resets
  // such a row to `ready`, where it would be claimed afresh against an issue
  // that is no longer tracked) and it was otherwise permanently orphaned —
  // neither refusal above has an escape hatch for it. Gated on
  // `branchName === null`, not just `status === "failed"`: a task that WAS
  // claimed carries a real worktree/branch Retry CAN resume from, and its
  // issue can independently end up closed/unlabeled later (at promote time,
  // a maintainer tidying labels, ...) — deleting that row would silently
  // discard recoverable work with no cascade to clean up the worktree it
  // points at. The branch check does NOT close off a race with a concurrent
  // Retry: Retry moves a branchless `failed` row to `ready` while this
  // handler's own GitHub round-trip is in flight. What keeps that safe is the
  // status compare-and-swap below (`deleteTaskWhenStatus`, and its 409), which
  // is load-bearing — do not remove it.
  //
  // #746 — `done` is the second exception, for both local and GitHub-linked
  // tasks. Deliberately does NOT extend the `branchName === null` guard to
  // it: that guard exists so Retry can still resume a `failed` task, but
  // `done` is terminal (no Retry) and every done task from the normal
  // pipeline has a branch — requiring `branchName === null` here would make
  // this exception dead on arrival. `failed` deliberately stays out of this
  // widening beyond the #729 case above (a separate cleanup effort).
  //
  // Deleting either GitHub-linked exception is only durable if the watcher
  // genuinely won't re-create the row on its next sweep, so this re-checks
  // the linked issue's CURRENT state via `isIssueStillTrackable` rather than
  // trusting the local status alone — the issue could have been reopened
  // (and, for `done`, relabeled back to `mullion-task`) since the task
  // finished. That function already handles both shapes correctly: a
  // `done`-and-closed issue reads `state === "closed"` regardless of its
  // current label, same condition the `failed`-and-unlabeled case checks.
  // Tri-state on purpose — `undefined` means the check couldn't run (no
  // repo/token, GitHub threw), never treated as "confirmed untrackable," so
  // a transient outage can't be mistaken for permission to delete a task
  // the watcher would otherwise still re-ingest. The final delete is
  // additionally status-guarded (same "the row may have moved since this
  // handler's own read" reasoning task-github-sync.ts's own writes use) —
  // belt-and-braces given the GitHub round-trip above already makes this
  // route's read-then-write window unusually wide.
  const deletableTerminalGithubStatus = (status: string): status is "failed" | "done" =>
    status === "failed" || status === "done";

  // #746 — extracted so the bulk clear-done route (below) shares this
  // EXACT logic rather than a second copy that could quietly drift from
  // it, including the tri-state isIssueStillTrackable handling: `undefined`
  // means the check couldn't run (no repo/token, GitHub threw) and must
  // never be treated as "confirmed untrackable," or a transient outage
  // could delete a task the watcher would otherwise still re-ingest. Folds
  // the (practically unreachable — a task's projectId is FK'd to a real
  // row) "project not found" case into the same conflict-shaped result as
  // everything else, since the bulk route has no per-row 404 concept to
  // distinguish it into.
  //
  // #1014 (Abandon) — `force` is the single-task DELETE route's escape
  // hatch, never passed by the bulk clear-done caller below. It skips both
  // the preserved-branch refusal and the isIssueStillTrackable round-trip,
  // because the caller (the DELETE handler) is about to unlabel the issue
  // itself before this row is deleted — re-asking GitHub "is it still
  // tracked" here would just race that write. `deletableTerminalGithubStatus`
  // still applies even under force: Abandon is only ever offered for
  // failed/done tasks, never a task with a live in-flight worker.
  async function checkTaskDeletable(
    existing: TaskRow,
    opts: { force?: boolean } = {},
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (existing.issueNumber !== null) {
      if (!deletableTerminalGithubStatus(existing.status)) {
        return { ok: false, reason: "Cannot delete a task linked to a GitHub issue" };
      }
      if (opts.force) return { ok: true };
      if (existing.status === "failed" && existing.branchName !== null) {
        return {
          ok: false,
          reason: "Cannot delete: this task has a preserved branch — use Retry to resume it",
        };
      }
      const project = getProjectOr404(existing.projectId);
      if (!project) return { ok: false, reason: "Project not found" };
      const trackable = await isIssueStillTrackable(app, existing, {
        cwd: project.cwd,
        hostId: project.hostId,
      });
      if (trackable !== false) {
        const label = app.config.MULLION_TASK_LABEL;
        return {
          ok: false,
          reason:
            trackable === undefined
              ? "Could not confirm the linked GitHub issue is no longer tracked — try again"
              : `Cannot delete: the linked GitHub issue is still open and labeled "${label}" — remove the label or close the issue first`,
        };
      }
    } else {
      // #1014 — force additionally allows a LOCAL failed task (previously
      // not deletable at all: TaskDetail.tsx never even rendered a Delete
      // button for one). Every other locally-creatable state is unaffected.
      const locallyDeletable =
        LOCAL_CREATABLE_STATUSES.includes(existing.status as LocalCreatableStatus) ||
        existing.status === "done" ||
        (opts.force === true && existing.status === "failed");
      if (!locallyDeletable) {
        return {
          ok: false,
          reason: `Cannot delete a task past the backlog/ready stage (status: ${existing.status})`,
        };
      }
    }
    return { ok: true };
  }

  // #1014 (Abandon) — best-effort session/worktree/branch teardown for a
  // force-deleted task, run in this exact order:
  //   1. sessions are AWAITED (not the fire-and-forget cleanupTaskSessions),
  //      so a live worker can't still be writing to the worktree while step
  //      3 force-removes it out from under it.
  //   2. worktree removal uses the FORCED `removeWorktree`, not
  //      `removeWorktreeIfClean` — the whole point of Abandon is to discard
  //      whatever's there, and `removeWorktreeIfClean` would just report
  //      "dirty" and leave it.
  //   3. branch delete, forced, last — once nothing has it checked out.
  // Both halves resolve the WORKER host and that host's project path together
  // (`resolveCleanupTarget`), not the project's own host: a remote-placed
  // task's worktree and branch live in the worker's clone. When that host has
  // no mapped path, both are skipped — never force-removed against a guessed
  // `project.cwd`. Every step here is best-effort and reported, never
  // fatal — by the time this runs the task's row (and, for a GitHub-linked
  // task, its label) are already gone, so a leftover worktree/branch/session
  // is a cleanup gap, not a correctness problem.
  async function teardownAbandonedTask(
    task: TaskRow,
    project: ProjectRow,
  ): Promise<{ worktreeRemoved: boolean; branchDeleted: boolean; unknown: string[] }> {
    // Steps whose connection dropped after the request was sent: the host may
    // have done them, so the caller says so instead of reporting nothing.
    const unknown: string[] = [];
    stopHermesRunQuietly(app, task.reviewRunId);
    for (const sessionId of new Set([task.sessionId, task.reviewSessionId])) {
      if (sessionId === null) continue;
      try {
        await killSession(app, sessionId, "detach");
      } catch (err) {
        app.log.warn({ err, sessionId, taskId: task.id }, "abandon: killSession threw");
      }
    }

    // Issue #3193 — resolve once and use the same target for both halves. A
    // task can have a branch with no worktree (or the reverse); either one is
    // enough to need the worker host's path.
    const target =
      task.worktreePath || task.branchName ? resolveCleanupTarget(app, task, project) : null;

    let worktreeRemoved = false;
    if (task.worktreePath && target) {
      try {
        worktreeRemoved = await removeCheckoutForced(app, {
          projectId: project.id,
          hostId: target.hostId,
          worktreePath: task.worktreePath,
          parentCwd: target.cwdOnHost,
        });
      } catch (err) {
        app.log.warn(
          { err, worktreePath: task.worktreePath, taskId: task.id },
          "abandon: removeWorktree threw",
        );
        if (isOutcomeUnknown(err)) unknown.push("the worktree removal");
      }
    }

    let branchDeleted = false;
    if (task.branchName) {
      if (!target) {
        // resolveCleanupTarget already warned. Do not fall back to project.cwd:
        // that clone does not hold this branch, and a force-delete there would
        // be a guess.
        app.log.warn(
          { taskId: task.id, branch: task.branchName },
          "abandon: branch left in place — no path for this project on the worker host",
        );
      } else {
        const result = await deleteTaskBranch(
          app,
          { hostId: target.hostId, cwd: target.cwdOnHost },
          task.branchName,
        );
        branchDeleted = result.deleted;
        if (!result.deleted) {
          app.log.warn(
            { taskId: task.id, branch: task.branchName, reason: result.reason },
            "abandon: deleteBranch did not delete",
          );
          if (result.reason === "outcome-unknown") unknown.push("the branch delete");
        }
      }
    }

    return { worktreeRemoved, branchDeleted, unknown };
  }

  app.delete<{ Params: { id: string }; Querystring: { force?: string } }>(
    "/api/tasks/:id",
    async (request, reply) => {
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const existing = getLocalTaskOr404(taskId);
      if (!existing) return reply.notFound();
      const force = request.query.force === "true";

      const check = await checkTaskDeletable(existing, { force });
      if (!check.ok) return reply.conflict(check.reason);

      // #1014 (Abandon) — the unlabel MUST succeed before the row is
      // touched. If it fails, the row stays exactly as it was: deleting
      // first and unlabeling after (the ordering attemptBranchDeleteForClearDone
      // uses for a branch, above) would mean a failed unlabel lets the
      // watcher re-ingest this issue into "ready" on its next sweep —
      // auto-claim would then dispatch a fresh worker to the very task the
      // user just asked to get rid of.
      let project: ProjectRow | null = null;
      // Review fix (#1014) — tracked so the CAS-delete-failed branch below
      // can tell the caller the label is ALREADY gone, rather than implying
      // (as the generic "refresh and try again" message would) that nothing
      // happened yet. The unlabel itself is not undone on that path: retrying
      // the request is enough (issueNumber's already unlabeled, so the
      // second attempt's checkTaskDeletable + this whole `if` block is a
      // no-op) and re-adding a label a human or the watcher may have since
      // touched again would be its own race.
      let labelRemoved = false;
      if (force && existing.issueNumber !== null) {
        project = getProjectOr404(existing.projectId);
        if (!project) return reply.notFound();
        const repoRef = await resolveRepoRef(app, project);
        if (!repoRef) {
          return reply.badGateway("Could not resolve the project's GitHub repo");
        }
        const token = await resolveGitHubToken(app, repoRef);
        if (!token) {
          return reply.badGateway("No GitHub token available to remove the task label");
        }
        try {
          await removeLabel(
            token,
            repoRef.owner,
            repoRef.repo,
            existing.issueNumber,
            app.config.MULLION_TASK_LABEL,
          );
          labelRemoved = true;
        } catch (err) {
          app.log.warn(
            { err, taskId, issueNumber: existing.issueNumber },
            "abandon: removeLabel failed — task not deleted",
          );
          return reply.badGateway("Failed to remove the task label on GitHub — task not deleted");
        }
      }

      const deleted = deleteTaskWhenStatus(app, taskId, existing.status);
      if (deleted === 0) {
        // Review fix (#1014) — a concurrent status change (a Retry, the
        // reconciler, a second concurrent force-delete) between this
        // handler's own read and this CAS write can land here AFTER the
        // label above was already removed. The row survives, but it's no
        // longer labeled — say so, rather than the generic message that
        // reads as "nothing happened."
        if (labelRemoved) {
          app.log.warn(
            { taskId, issueNumber: existing.issueNumber },
            "abandon: label removed but the row changed before it could be deleted — retry will finish the delete",
          );
          return reply.conflict(
            "Task changed since this check — the GitHub label was already removed; refresh and try again",
          );
        }
        return reply.conflict("Task changed since this check — refresh and try again");
      }

      if (force || existing.status === "done" || existing.status === "failed") {
        project ??= getProjectOr404(existing.projectId);
        const torndown = force && project ? await teardownAbandonedTask(existing, project) : null;
        if (project) await deleteTaskBranchOnOrigin(app, project, existing.branchName);
        if (torndown && torndown.unknown.length > 0) {
          // The task is gone either way; a 204 here would hide that part of the
          // cleanup may have run (or not) and is not safe to repeat blindly.
          return {
            outcomeUnknown: torndown.unknown,
            message: unknownOutcomeText(torndown.unknown.join(" and ")),
          };
        }
      }

      reply.code(204);
    },
  );

  // #746 — best-effort branch cleanup for the bulk clear-done flow below,
  // opt-in and off by default (records preserved unless the caller asks for
  // branch deletion too). This repo squash-merges, so a merged task
  // branch's commits are NOT literally in main's history — a non-force
  // `git branch -d` would return "unmerged" for practically every done
  // task — but blind `force: true` is not acceptable either. Resolves it
  // explicitly: only force-deletes once a fresh GitHub read confirms the
  // task's PR actually merged; otherwise reports the branch as skipped
  // with its reason and never touches it. A branch failure — including
  // "couldn't confirm merge state" — never blocks the row deletion the
  // caller already committed to; this is called strictly AFTER that DB
  // delete succeeds, so a branch-check failure only means the branch
  // survives, not that the task reappears.
  async function attemptBranchDeleteForClearDone(
    task: TaskRow,
    project: ProjectRow,
    rateLimited: boolean,
  ): Promise<{ id: number; branch: string } & TaskBranchDelete> {
    const branch = task.branchName!;
    if (task.prNumber === null) {
      return { id: task.id, branch, deleted: false, reason: "no-pr" };
    }
    if (rateLimited) {
      return { id: task.id, branch, deleted: false, reason: "rate-limited" };
    }
    const repoRef = await resolveRepoRef(app, project);
    if (!repoRef) {
      return { id: task.id, branch, deleted: false, reason: "no-repo" };
    }
    // "read", not "write" — this only ever reads the PR's merge state.
    const token = await resolveGitHubToken(app, repoRef, "read");
    if (!token) {
      return { id: task.id, branch, deleted: false, reason: "no-token" };
    }
    let merged: boolean;
    try {
      ({ merged } = await isPullRequestMerged(token, repoRef.owner, repoRef.repo, task.prNumber));
    } catch (err) {
      app.log.warn(
        { err, taskId: task.id, prNumber: task.prNumber },
        "clear-done: failed to confirm PR merge state — leaving the branch alone",
      );
      return { id: task.id, branch, deleted: false, reason: "merge-check-failed" };
    }
    if (!merged) {
      return { id: task.id, branch, deleted: false, reason: "not-merged" };
    }
    // Same target Abandon uses: a placed task's branch is in the worker's
    // clone. No mapped path means skip, not a force-delete against project.cwd.
    const target = resolveCleanupTarget(app, task, project);
    if (!target) {
      return { id: task.id, branch, deleted: false, reason: "no-host-path" };
    }
    return {
      id: task.id,
      branch,
      ...(await deleteTaskBranch(app, { hostId: target.hostId, cwd: target.cwdOnHost }, branch)),
    };
  }

  // #746 — bulk companion to DELETE /api/tasks/:id above, scoped to `done`
  // tasks only (the single-row route's other terminal exception, `failed`,
  // stays out of scope here too — see that route's own comment). Shares
  // `checkTaskDeletable` so a row's deletability is decided in exactly one
  // place regardless of which route reaches it.
  //
  // Capped at MAX_CLEAR_DONE_BATCH per call, mirroring task-watcher.ts's own
  // MAX_READBACK_CHECKS_PER_SWEEP precedent — a GitHub-linked done task
  // costs one isIssueStillTrackable round-trip, and 50+ of those in one
  // request is exactly the call-volume pattern #759/#777 exist to prevent.
  // The remainder is reported, not silently dropped; the frontend calls
  // again for the next batch. The install-wide rate-limit budget
  // (isGitHubRateLimited, github-fetch.ts) is checked ONCE per request, not
  // once per task — a GitHub-linked candidate caught by it is reported
  // failed with a rate-limit reason rather than opening a call the
  // transport layer already knows will fail; a local (no issueNumber)
  // candidate is entirely unaffected, since it needs no GitHub call at all.
  const MAX_CLEAR_DONE_BATCH = 20;

  app.post<{ Body: { projectIds?: number[]; deleteBranches?: boolean } }>(
    "/api/tasks/clear-done",
    { schema: clearDoneTasksSchema },
    async (request) => {
      const { projectIds, deleteBranches } = request.body ?? {};

      const candidates = listDoneTasks(app, projectIds);

      const attempted = candidates.slice(0, MAX_CLEAR_DONE_BATCH);
      const remaining = candidates.length - attempted.length;
      if (remaining > 0) {
        app.log.debug(
          { total: candidates.length, attempting: attempted.length },
          "clear-done: batch cap reached — remainder left for a follow-up call",
        );
      }

      const rateLimited = isGitHubRateLimited();
      const deleted: number[] = [];
      const failed: { id: number; error: string }[] = [];
      const branches: {
        id: number;
        branch: string;
        deleted: boolean;
        reason?: string;
        detail?: string;
      }[] = [];

      for (const task of attempted) {
        if (task.issueNumber !== null && rateLimited) {
          failed.push({
            id: task.id,
            error: "GitHub rate limit is in effect — try again shortly",
          });
          continue;
        }
        const check = await checkTaskDeletable(task);
        if (!check.ok) {
          failed.push({ id: task.id, error: check.reason });
          continue;
        }

        if (deleteTaskWhenStatus(app, task.id, "done") === 0) {
          failed.push({
            id: task.id,
            error: "Task changed since this check — refresh and try again",
          });
          continue;
        }
        deleted.push(task.id);

        if (task.branchName !== null) {
          const project = getProjectOr404(task.projectId);
          if (!project) continue;
          if (!rateLimited) await deleteTaskBranchOnOrigin(app, project, task.branchName);
          if (deleteBranches) {
            // Serial, not Promise.all — concurrent git operations across
            // this repo's own worktrees have twice corrupted shared
            // objects; a bulk branch-delete is that exact class of risk.
            branches.push(await attemptBranchDeleteForClearDone(task, project, rateLimited));
          }
        }
      }

      return { deleted, failed, branches, remaining };
    },
  );

  // #1015 (archive) — orthogonal to `status`, not a status transition: hides
  // a `done`/`failed` task from the board's default view without touching
  // its status, its prNumber -> task linkage, or any of the services that
  // branch on `status === "done"`. Restricted to done/failed for the same
  // reason Abandon's force-delete is: archiving an in_progress/reviewing
  // task would hide it from the board while its worker keeps running (and
  // holding a maxConcurrent slot), or from the person whose approval it's
  // waiting on.
  app.post<{ Params: { id: string } }>("/api/tasks/:id/archive", async (request, reply) => {
    const taskId = Number(request.params.id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    const existing = getLocalTaskOr404(taskId);
    if (!existing) return reply.notFound();
    if (existing.status !== "done" && existing.status !== "failed") {
      return reply.conflict(
        `Cannot archive a task that hasn't finished (status: ${existing.status})`,
      );
    }
    const updated = updateTask(app, taskId, { archivedAt: new Date() });
    return updated;
  });

  // Clears ONLY archivedAt, never mergedAt — mergedAt is a fact about the
  // PR (see schema.ts's own doc comment), unarchiving doesn't make it
  // un-merged.
  app.delete<{ Params: { id: string } }>("/api/tasks/:id/archive", async (request, reply) => {
    const taskId = Number(request.params.id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    const existing = getLocalTaskOr404(taskId);
    if (!existing) return reply.notFound();
    const updated = updateTask(app, taskId, { archivedAt: null });
    return updated;
  });

  // #1015 (archive) — both the backfill for tasks that merged before this
  // feature existed (or while the app was down — webhooks have no replay)
  // and the ongoing reconciliation path for a merge task-reconciler.ts never
  // observed (mergeOnApprove off, so nothing ever set mergeRequestedAt to
  // arm that sweep). Modeled directly on /api/tasks/clear-done above: same
  // MAX_CLEAR_DONE_BATCH-shaped cap, same "check the install-wide rate
  // limit once per request, not once per task" reasoning.
  //
  // Review fix — candidates gate on `isNull(tasks.mergedAt)`, not just
  // `isNull(tasks.archivedAt)`. Unarchive (DELETE .../archive) deliberately
  // clears only archivedAt, leaving mergedAt set — the same
  // isNull(mergedAt) guard the other two merge-observation paths
  // (webhooks.ts, task-reconciler.ts's markTaskMerged) already use so a
  // manual unarchive sticks. Without it, this route (meant to be re-run
  // periodically) would re-confirm the same already-known merge and
  // silently re-archive a task the user just asked to bring back.
  app.post<{ Body: { projectIds?: number[] } }>(
    "/api/tasks/archive-merged",
    { schema: archiveMergedTasksSchema },
    async (request) => {
      const { projectIds } = request.body ?? {};

      const candidates = listDoneUnmergedWithPr(app, projectIds);

      const attempted = candidates.slice(0, MAX_CLEAR_DONE_BATCH);
      const remaining = candidates.length - attempted.length;

      const rateLimited = isGitHubRateLimited();
      const archived: number[] = [];
      const failed: { id: number; error: string }[] = [];

      for (const task of attempted) {
        if (rateLimited) {
          failed.push({ id: task.id, error: "GitHub rate limit is in effect — try again shortly" });
          continue;
        }
        const project = getProjectOr404(task.projectId);
        if (!project) {
          failed.push({ id: task.id, error: "Project not found" });
          continue;
        }
        const repoRef = await resolveRepoRef(app, project);
        if (!repoRef) {
          failed.push({ id: task.id, error: "Could not resolve the project's GitHub repo" });
          continue;
        }
        const token = await resolveGitHubToken(app, repoRef, "read");
        if (!token) {
          failed.push({ id: task.id, error: "No GitHub token available" });
          continue;
        }
        let mergedAt: string | null;
        try {
          const pr = await isPullRequestMerged(token, repoRef.owner, repoRef.repo, task.prNumber!);
          if (!pr.merged) {
            failed.push({ id: task.id, error: "PR is not merged" });
            continue;
          }
          mergedAt = pr.mergedAt;
        } catch (err) {
          app.log.warn(
            { err, taskId: task.id, prNumber: task.prNumber },
            "archive-merged: failed to confirm PR merge state",
          );
          failed.push({ id: task.id, error: "Could not confirm PR merge state" });
          continue;
        }
        const now = new Date();
        updateTaskCount(
          app,
          task.id,
          // Review fix — prefers GitHub's own merged_at (the PR's actual
          // merge time) over "whenever this endpoint happened to run," which
          // matters for the backfill case: a task merged days before this
          // route is ever called would otherwise get a misleading mergedAt.
          // Falls back to `now` only when GitHub genuinely doesn't have one
          // (shouldn't happen once pr.merged is confirmed true, but the type
          // is nullable) or a prior run already set one.
          mergeHuman.mergeRecordedSet(task.mergedAt ?? (mergedAt ? new Date(mergedAt) : now), {
            archivedAt: now,
          }),
        );
        archived.push(task.id);
      }

      return { archived, failed, remaining };
    },
  );

  // Phase 6 (6.2/#215) — thin wrapper over task-claim.ts's shared
  // orchestration (also used by task-watcher.ts's auto-claim sweep), which
  // owns the agent-resolution/seed logic. This handler's only job is
  // mapping EnqueueTaskOutcome to an HTTP response.
  //
  // Task-claim queueing (rate-limit-storm fix) — claiming now unconditionally
  // ENQUEUES the task (status -> "claimed") and returns 202, rather than
  // reserving-and-spawning synchronously and returning 201 with the new
  // session. A manual claim can therefore no longer 429 on the concurrency
  // cap at all — see task-claim.ts's enqueueTask/dispatchClaimedTask split.
  // Dispatch (the actual worktree/session spawn) happens asynchronously,
  // off task-dispatch.ts's opportunistic hook or its periodic sweep; the
  // caller observes it via GET /api/tasks (or /ws/tasks) once it happens,
  // not synchronously on this response.
  //
  // Task-Master-enabled-gated (independent review, PR #471; settings
  // override added by the Settings UI follow-up — see task-config.ts):
  // claiming queues real autonomous work — the roadmap's Flag semantics
  // decision names this endpoint explicitly as autonomous behavior the gate
  // must cover, unlike the local board's create/edit/drag routes above.
  // Before this check, a task created via the (deliberately un-gated) local
  // board with `status: "ready"` could reach claim with Task Master off —
  // the exact bypass the gate exists to prevent.
  app.post<{ Params: { id: string }; Body: ClaimTaskBody }>(
    "/api/tasks/:id/claim",
    { schema: claimTaskSchema },
    async (request, reply) => {
      if (!resolveTaskMasterConfig(app).enabled) {
        return reply.forbidden(
          "Task Master is disabled (deploy-time default or a Settings → Task Master override)",
        );
      }
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");

      const body = request.body ?? {};
      const hermesRefusal = hermesReviewAgentRefusal(app, body.reviewAgent);
      if (hermesRefusal) return reply.badRequest(hermesRefusal);
      const outcome = await enqueueTask(app, taskId, {
        auto: false,
        agent: body.agent,
        reviewAgent: body.reviewAgent,
      });
      if (!outcome.ok) {
        switch (outcome.reason) {
          case "not-found":
            return reply.notFound();
          case "not-ready":
            return reply.conflict(outcome.detail ?? "Task is not ready");
          case "archived":
            return reply.conflict(outcome.detail ?? "Task is archived");
          case "no-seed-channel":
            return reply.badRequest(outcome.detail ?? "Resolved agent can't receive a seed prompt");
        }
      }

      reply.code(202);
      return selectTaskRow(taskId);
    },
  );

  // #483 — retries a "failed" task by queueing a resume on its preserved
  // branch (task-retry.ts's enqueueRetry); the dispatch sweep starts it when a
  // concurrency slot is free, so a full cap queues the retry instead of
  // refusing it. Same gate as claim: this leads to spawning a session,
  // genuinely new autonomous work the flag must cover.
  app.post<{ Params: { id: string }; Body: RetryTaskBody }>(
    "/api/tasks/:id/retry",
    { schema: retryTaskSchema },
    async (request, reply) => {
      if (!resolveTaskMasterConfig(app).enabled) {
        return reply.forbidden(
          "Task Master is disabled (deploy-time default or a Settings → Task Master override)",
        );
      }
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");

      const hermesRefusal = hermesReviewAgentRefusal(app, request.body?.reviewAgent);
      if (hermesRefusal) return reply.badRequest(hermesRefusal);
      const outcome = await enqueueRetry(app, taskId, request.body || undefined);
      if (!outcome.ok) {
        return retryRefusal(reply, outcome);
      }

      // Queued, not started: the dispatch sweep resumes the branch once a
      // concurrency slot is free (same 202 as claim). A branchless task is
      // reset to ready instead and waits for a claim (auto-claim, unless the
      // project's auto-claim is paused — then claim it by hand).
      reply.code(202);
      return selectTaskRow(taskId);
    },
  );

  // Issue #3194 — "Start fresh" for a retry that is waiting for its original
  // host (the branch is there and not on origin, so the retry cannot start
  // anywhere else). It abandons the preserved branch — it stays on that
  // host, with its commits — and re-queues the task as a new claim.
  //
  // Gated like the other Task Master actions: it starts a session, so the
  // Task Master flag has to cover it.
  app.post<{ Params: { id: string } }>("/api/tasks/:id/start-fresh", async (request, reply) => {
    if (!resolveTaskMasterConfig(app).enabled) {
      return reply.forbidden(
        "Task Master is disabled (deploy-time default or a Settings → Task Master override)",
      );
    }
    const taskId = Number(request.params.id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");

    const outcome = await startFreshTask(app, taskId);
    if (!outcome.ok) {
      if (outcome.reason === "not-found") return reply.notFound();
      return reply.conflict(outcome.detail ?? "Task is not waiting for a host");
    }
    reply.code(202);
    return selectTaskRow(taskId);
  });

  // Phase 6 (6.2/#215, promotion added in 6.7/#220) — approve acts on a
  // task in "reviewing" (task-state.ts's canTransition table is the single
  // source of truth for legality, so a request against a task not in
  // "reviewing" 409s here the same way it would from any other
  // illegal-transition attempt). Push + PR creation (task-promote.ts) runs
  // BEFORE the local status write below and IS awaited — unlike the
  // best-effort label/comment sync further down, whether the task is
  // actually allowed to reach "done" depends on promotion having
  // succeeded, so there's nothing to fire-and-forget here. A failure
  // leaves the task in "reviewing", untouched and safely retryable —
  // never half-promoted.
  // Operator approval for a held workflow-file change (task-workflow-gate.ts).
  // The body's `sha` is the head commit the operator was shown; the service
  // refuses a stale one, so an approval can never cover commits made after the
  // file list was displayed. Browser-authenticated REST only — there is no
  // control-socket op for this, so a hosted agent cannot approve its own
  // workflow edit.
  app.post<{ Params: { id: string }; Body: { sha?: unknown } }>(
    "/api/tasks/:id/approve-workflow-change",
    async (request, reply) => {
      if (!resolveTaskMasterConfig(app).enabled) {
        return reply.forbidden(
          "Task Master is disabled (deploy-time default or a Settings → Task Master override)",
        );
      }
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const sha = request.body?.sha;
      if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
        return reply.badRequest("sha must be the 40-character head commit shown for approval");
      }
      const existing = getLocalTaskOr404(taskId);
      if (!existing) return reply.notFound();
      const project = getProjectOr404(existing.projectId);
      if (!project) return reply.notFound("Project not found");

      const hostId = resolveTaskWorkerHost(app, existing, project);
      const result = await approveWorkflowChange(app, existing, hostId, sha);
      if (!result.ok) {
        if (result.reason === "nothing-held") {
          return reply.conflict("No workflow change is waiting for approval on this task");
        }
        if (result.reason === "stale") {
          return reply.code(409).send({
            statusCode: 409,
            error: "Conflict",
            message: "The branch changed since this approval was requested — review it again",
            code: "workflow-change-stale",
            change: result.change,
          });
        }
        return reply.badGateway("Could not read the task's head commit on its host");
      }
      // Let the reconciler's retry push right away instead of waiting out its
      // backoff — the operator is watching for this to go through.
      resetAutoApproveBackoff(taskId);
      resetDraftPrRetryBackoff(taskId);
      return { ok: true, sha: result.sha };
    },
  );

  app.post<{ Params: { id: string } }>("/api/tasks/:id/approve", async (request, reply) => {
    // Same resolved-enabled gate as claim (independent review, PR #480) —
    // approve triggers promoteTaskToPR (a branch push, a PR, closing the
    // GitHub issue) and previously had NO server-side gate at all, relying
    // entirely on the Tasks panel disabling the button client-side. A
    // client that believes Task Master is enabled (e.g. a settings PATCH
    // still in flight, or one that silently failed) could otherwise push
    // real GitHub writes while the server's own resolved config says
    // otherwise.
    if (!resolveTaskMasterConfig(app).enabled) {
      return reply.forbidden(
        "Task Master is disabled (deploy-time default or a Settings → Task Master override)",
      );
    }
    const taskId = Number(request.params.id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    const existing = getLocalTaskOr404(taskId);
    if (!existing) return reply.notFound();
    if (!canTransition(existing.status as (typeof TASK_STATUSES)[number], "done")) {
      return reply.conflict(`Cannot approve a task in status "${existing.status}"`);
    }
    const project = getProjectOr404(existing.projectId);
    if (!project) return reply.notFound("Project not found");

    // #1020 — advisory-only tracking-epic guard. An Approve that would close
    // a tracking epic (`subIssueTotal > 0`) with outstanding OPEN children
    // (`subIssueTotal - subIssueCompleted > 0`) used to close the parent
    // issue silently, leaving its children still open. Companion to #1016
    // (which auto-parks ingested epics in `backlog`); that guard is silent
    // by construction — this is the deliberate human-in-the-loop warning
    // before the close itself. Posts a heads-up comment on the issue (best-
    // effort: a failed comment doesn't suppress the 409) and returns 409
    // with a machine-readable `code` so the UI can re-prompt. `?force=true`
    // bypasses the warning for the case where a human deliberately wants
    // to close a deprioritized epic anyway — the route otherwise never
    // hard-blocks (a hard block would strand legitimate
    // deprioritization use cases; advisory-with-confirmation preserves the
    // human's call).
    const forceParam = (request.query as { force?: string }).force;
    const subIssueTotal = existing.subIssueTotal ?? 0;
    const subIssueCompleted = existing.subIssueCompleted ?? 0;
    const openSubIssues = subIssueTotal - subIssueCompleted;
    if (subIssueTotal > 0 && openSubIssues > 0 && !(forceParam === "true")) {
      await postTrackingEpicWarning(app, existing, project);
      const subIssueStatus = `${subIssueTotal} sub-issues, ${subIssueCompleted} completed, ${openSubIssues} open`;
      return reply.code(409).send({
        statusCode: 409,
        error: "Conflict",
        message:
          `This task's underlying issue is a tracking epic with ${subIssueStatus}. ` +
          `Closing it will leave ${openSubIssues} sub-issue${openSubIssues === 1 ? "" : "s"} still open. ` +
          `Re-issue with ?force=true to close anyway.`,
        code: "tracking-epic-with-open-sub-issues",
        subIssueStatus,
      });
    }

    const outcome = await approveTask(app, existing, project, "approve");
    if (!outcome.ok) {
      switch (outcome.reason) {
        case "dirty-tree":
          return reply.conflict(outcome.detail ?? "Worktree has uncommitted changes");
        case "no-worktree":
          return reply.badGateway(outcome.detail ?? "Task has no worktree to promote");
        case "no-token":
          return reply.badRequest(outcome.detail ?? "No GitHub token connected");
        case "no-repo":
          return reply.badGateway(outcome.detail ?? "Could not resolve the project's GitHub repo");
        case "push-failed":
        case "push-forbidden":
          return reply.badGateway(outcome.detail ?? "Failed to push the task's branch");
        case "pr-create-failed":
          return reply.badGateway(outcome.detail ?? "Failed to create the pull request");
        case "remote-not-supported":
          return reply.code(501).send({ error: "remote-not-supported", message: outcome.detail });
        case "workflow-approval-required":
          return reply.code(409).send({
            statusCode: 409,
            error: "Conflict",
            message: outcome.detail,
            code: "workflow-approval-required",
          });
        case "cas-lost":
          // Promotion already succeeded (branch pushed, PR opened) but the
          // task moved out of "reviewing" before the CAS write could land —
          // a concurrent reject, most plausibly. The PR is real and left
          // open; nothing to roll back here (see task-promote.ts's own doc
          // comment on the narrower "PR already exists" retry case this is
          // adjacent to).
          return reply.conflict(
            `Task was no longer in reviewing by the time this ran — a PR was opened at ${outcome.prUrl} but the task's status was not updated`,
          );
      }
    }
    return outcome.task;
  });

  interface RejectBody {
    feedback?: string;
  }
  const rejectSchema = {
    body: {
      type: "object",
      additionalProperties: false,
      properties: { feedback: { type: "string" } },
    },
  };
  app.post<{ Params: { id: string }; Body: RejectBody }>(
    "/api/tasks/:id/reject",
    { schema: rejectSchema },
    async (request, reply) => {
      // Deliberately NOT gated on "enabled" (Hermes review, PR #480, fourth
      // pass), unlike claim/approve. The reconciler never advances a
      // finished task into "reviewing" while disabled (see the gate in
      // task-reconciler.ts), but a task already sitting in "reviewing" when
      // the toggle flips off is still possible — approve is the only other
      // resolver, and it's gated (it creates a real PR and closes the
      // GitHub issue, exactly the kind of consequential write the flag
      // should keep contained). Leaving reject open is the escape hatch:
      // it's a human decision to send an in-flight task back for another
      // attempt, not new autonomous work, and it's the one action that
      // keeps a disabled install from permanently stranding a reviewing
      // task. It types the feedback into the worker session, or re-seeds a
      // fresh one when that session can't take it (see
      // deliverRejectFeedback below) — a bounded continuation of
      // already-approved scope, not a new claim.
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const existing = getLocalTaskOr404(taskId);
      if (!existing) return reply.notFound();
      // Checked directly against "reviewing", not via canTransition(...,
      // "in_progress") — that table entry is also satisfied by "claimed"
      // (claimed -> in_progress is a legal edge on its own), which would
      // let this pass for a task that was never in review and then fall
      // through to a misleading "no longer in reviewing" 409 below.
      if (existing.status !== "reviewing") {
        return reply.conflict(`Cannot reject a task in status "${existing.status}"`);
      }
      // A worker blocked on a dialog can't take the feedback: Enter would
      // answer the dialog, and the only other way to deliver it is to
      // terminate the worker and lose its context. Refuse BEFORE the
      // transition instead, so nothing changes and the human can answer the
      // dialog and reject again. Only that: a "busy" worker (a stale background
      // shell job never settles) still takes a typed prompt, and reject is the
      // escape hatch out of a stranded review. (An unreachable host, an exited
      // session, or an agent that takes no typed prompt is handled after the
      // transition, by deliverRejectFeedback.)
      const worker = await readLiveWorkerState(app, existing);
      if (worker.kind === "blocked") {
        const waiting = worker.status.replace(/^awaiting_/, "").replace(/_/g, " ");
        return reply.conflict(
          `The task's agent is waiting on a dialog (${waiting}) — answer it, then reject again`,
        );
      }
      // #3807 — this is a new spell, same as claimedAt below, but
      // lastAutoReturnReason is left as it is (a seeded round stays seeded).
      // Without a fresh baseline the in_progress sweep compares the worktree
      // to the previous spell's start and treats that spell's commit as
      // progress, so a rate-limited reject turn with no new commit is handed
      // to review and then labelled no-progress. The worktree HEAD is the
      // commit this spell starts from; lastReviewedHeadSha (the head the
      // rejected review covered) is the fallback when the worktree cannot
      // be read.
      const roundStartHeadSha = await resolveRoundStartHeadSha(app, existing);
      const updated = updateTask(
        app,
        taskId,
        {
          status: "in_progress",
          failureReason: request.body.feedback ?? null,
          // Same reasoning as dispatchQueuedRetry's own reservation (task-claim.ts):
          // this is a bounded continuation of already-approved scope, not a
          // new claim, but it re-enters the reconciler's budget-enforced
          // "claimed"/"in_progress" pool (task-reconciler.ts) all the same.
          // Leaving the original claimedAt would let the reconciler measure
          // the budget deadline from a timestamp that predates however long
          // the task already sat in review — and the re-seeded agent below
          // is told a budget window that assumes a fresh clock. Resetting
          // it keeps both true.
          //
          // Unconditional, and it matters for the live-worker path too: the
          // feedback is typed into the surviving agent (deliverRejectFeedback
          // below), whose ORIGINAL prompt still cites the original claim
          // time in its budget line, while enforcement now measures from this
          // reject. Safe direction only — the agent may believe its budget
          // is nearly spent when it isn't — not the reverse.
          claimedAt: new Date(),
          roundStartHeadSha,
          // Issue #1038 — Reject is exactly the escape hatch a capped,
          // announced task relies on (it doesn't spend a round, see
          // task-reconciler.ts's autoReturnRounds doc comment), so this is
          // the one clear site most likely to fire on an announced task.
          // Clearing it here, same write, means the board stops claiming
          // "needs a human" the instant a human has, in fact, acted.
          autoReturnCapAnnouncedAt: null,
          ...mergeHuman.CLEARED_NEEDS_HUMAN,
          // A human sent it back to a worker that may well rebase this time:
          // a spent auto-rebase budget must not outlive that, or the next
          // conflict could never be auto-rebased again.
          rebaseAttempts: 0,
          // A human sent it back: whatever approval a suggestions round was
          // carrying no longer covers the work, so the next finish re-reviews.
          approvalCarriedAt: null,
          // #3809 — the reject's own feedback drives this spell: a park
          // during it must not resume with an earlier auto-return's seed.
          resumeSeedPrompt: null,
        },
        { whenStatus: "reviewing" },
      );
      if (!updated) return reply.conflict("Task was no longer in reviewing by the time this ran");
      recordTaskTransition(app, {
        taskId,
        projectId: updated.projectId,
        from: "reviewing",
        to: "in_progress",
        via: "reject",
      });
      const project = getProjectOr404(updated.projectId);
      if (project) {
        // Deliberately NOT awaited — same request-path latency reasoning
        // as approve's own sync call above.
        void syncTaskTransition(app, updated, project, "rejected", {
          feedback: request.body.feedback,
        });
        // Awaited, unlike the sync above: this can change `sessionId` on
        // the task row, and the response below should reflect that rather
        // than the pre-reseed snapshot.
        const reseeded = await deliverRejectFeedback(
          app,
          updated,
          project,
          request.body.feedback ?? null,
          worker,
        );
        if (!reseeded) {
          // Issue #987 — a re-seed was needed (the previous session had exited,
          // or could not take the feedback) AND it failed (spawn failure, a
          // failed terminate, or lost a race).
          // Leaving the task at "in_progress" here strands it with a dead
          // session and a stale `sessionId` permanently: nothing else ever
          // revisits it. Fail it explicitly instead, same CAS-guarded shape
          // task-reconciler.ts's failReviewingGate/budget-exceeded paths
          // use. Deliberately NOT calling removeWorktreeIfClean, unlike
          // those two — a human just wrote real reject feedback onto a
          // branch that may carry committed work worth a Retry (enqueueRetry,
          // then dispatchQueuedRetry) picking back up, so the worktree is left in place for that.
          const failedAt = new Date();
          const failed = updateTask(
            app,
            taskId,
            {
              status: "failed",
              failureReason: "re-seed spawn failed after reject",
              completedAt: failedAt,
            },
            { whenStatus: "in_progress" },
          );
          if (failed) {
            recordTaskTransition(app, {
              taskId,
              projectId: project.id,
              from: "in_progress",
              to: "failed",
              via: "reject",
            });
            void syncTaskTransition(
              app,
              {
                ...updated,
                status: "failed",
                failureReason: "re-seed spawn failed after reject",
                completedAt: failedAt,
              },
              project,
              "failed",
            );
          }
        }
      }
      const final = getTaskById(app, taskId);
      return final ?? updated;
    },
  );

  // Issue #1345 — the operator-facing half of #1346's fix. That issue's own
  // automatic sweep, reannounceInconclusiveReviewsAfterGrace
  // (task-reconciler.ts), re-arms a task stuck on lastReviewVerdict ===
  // "inconclusive" once an hour after the verdict, bounded to
  // inconclusiveReviewRearmCount < 1 so a genuinely-broken review adapter
  // can't loop forever unattended. Once that one-shot budget is spent — or
  // before the hour has passed and a human wants to act now — nothing
  // re-arms the task at all; #1346's own investigation confirmed reject
  // doesn't already solve this (it resets the WORKER's claim, never touches
  // reviewSessionId/the review agent). This route does exactly what the
  // sweep does — kill the stale review session, null the same four columns
  // — with the two differences appropriate to a human explicitly choosing
  // this over the sweep's own conservative heuristics: no time grace, and
  // no inconclusiveReviewRearmCount upper bound (see this route's own CAS
  // below — it increments the same counter the sweep uses, purely as a
  // durable "this has been re-armed N times" audit trail, but never checks
  // it as a limit).
  app.post<{ Params: { id: string } }>("/api/tasks/:id/re-review", async (request, reply) => {
    // Deliberately NOT gated on "enabled" — same reasoning as reject/give-up
    // above (Hermes review, PR #480): a human decision to re-arm an
    // in-flight task, not new autonomous work, and it's the one action that
    // keeps a disabled install from permanently stranding a task stuck on
    // inconclusive.
    const taskId = Number(request.params.id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    const existing = getLocalTaskOr404(taskId);
    if (!existing) return reply.notFound();
    // Direct field checks, not canTransition — status doesn't change here
    // (reviewing -> reviewing, mirroring reannounceInconclusiveReviewsAfterGrace's
    // own write, which likewise never calls recordTaskTransition since
    // there's no status edge to record), so canTransition's table has
    // nothing to say about this action at all. A task that isn't
    // "reviewing", or has no finished review to re-run, gets a 409.
    if (existing.status !== "reviewing") {
      return reply.conflict(`Cannot re-review a task in status "${existing.status}"`);
    }
    // Any FINISHED review can be re-run, not just an inconclusive one: a
    // changes-requested verdict the human disagrees with, or one made against a
    // head that has since moved ("stale"), has no other way to be asked again
    // short of sending the worker back. (A task that was never reviewed has
    // nothing to re-run.)
    if (existing.lastReviewVerdict === null) {
      return reply.conflict('Cannot re-review a task with no finished review (verdict "none")');
    }
    if (!hasReviewHandle(existing)) {
      return reply.conflict("Task has no review session to re-arm");
    }
    // The review is either a local session or a run on an external reviewer
    // (#2369); whichever it is decides which ingest marker to look at below.
    const reviewIsRun = typeof existing.reviewRunId === "string";
    // Hermes review finding — the automatic sweep's own eligibility query
    // (reannounceInconclusiveReviewsAfterGrace, task-late-findings.ts)
    // requires isNotNull(reviewFindingsIngestedSessionId), and this route
    // must too: a PRIOR re-review (this route, or the automatic sweep)
    // already nulled it, and a review agent's own findings-ingest is what
    // sets it again — atomically alongside lastReviewVerdict
    // (processReviewingTasks). Until that happens, reviewSessionId can
    // still point at a FRESH, not-yet-stalled review session (spawned to
    // replace the one this route or the sweep already killed) while
    // lastReviewVerdict is still the OLD "inconclusive" left over from
    // before — the two columns go stale independently. Without this check,
    // a second click during that window passes every other gate here and
    // kills a legitimately-running review agent for no reason.
    if (
      reviewIsRun
        ? existing.reviewRunIngestedId === null
        : existing.reviewFindingsIngestedSessionId === null
    ) {
      return reply.conflict(
        "Task's review session hasn't produced a result yet — nothing stale to re-arm",
      );
    }
    // The counter is the inconclusive sweep's own bound (it re-arms once on its
    // own); a re-run of a review that DID conclude doesn't spend it.
    const spendsRearm = existing.lastReviewVerdict === "inconclusive" ? 1 : 0;
    // One of these is null: the stale review is a session or a run, not both.
    const staleReviewSessionId = existing.reviewSessionId;
    const staleReviewRunId = existing.reviewRunId;
    const updated = rearmStaleReview(
      app,
      taskId,
      {
        reviewSessionId: null,
        reviewFindingsIngestedSessionId: null,
        reviewSeedDelivered: null,
        reviewSpawnClaimedAt: null,
        ...CLEARED_REVIEW_RUN,
        inconclusiveReviewRearmCount: existing.inconclusiveReviewRearmCount + spendsRearm,
        // The retry answers a "review ended without a verdict" flag.
        ...(existing.needsHumanReason === "review-inconclusive"
          ? { ...mergeHuman.CLEARED_NEEDS_HUMAN, autoReturnCapAnnouncedAt: null }
          : {}),
        // Part of a Hermes dispatch's idempotency key: a human re-review at the same head
        // keeps round, rearms and head, so without a fresh entry time the second click
        // would replay the first run.
        reviewingAt: new Date(),
      },
      {
        lastReviewVerdict: existing.lastReviewVerdict,
        reviewSessionId: staleReviewSessionId,
        reviewRunId: staleReviewRunId,
        reviewIsRun,
      },
    );
    if (!updated) {
      return reply.conflict("Task's review state changed before this ran");
    }
    // Killed AFTER the CAS succeeds, not before — same ordering and race
    // reasoning as reannounceInconclusiveReviewsAfterGrace's own kill call
    // (task-reconciler.ts): a lost race against a concurrent approve/
    // reject/give-up must not leave a session killed out from under a row
    // this route no longer actually touched.
    if (staleReviewSessionId !== null) {
      void killSession(app, staleReviewSessionId).catch((err) => {
        app.log.warn(
          { err, taskId, reviewSessionId: staleReviewSessionId },
          "re-review: failed to kill the stale review session",
        );
      });
    }
    return updated;
  });

  interface GiveUpBody {
    reason?: string;
  }
  const giveUpSchema = {
    body: {
      type: "object",
      additionalProperties: false,
      properties: { reason: { type: "string" } },
    },
  };
  app.post<{ Params: { id: string }; Body: GiveUpBody }>(
    "/api/tasks/:id/give-up",
    { schema: giveUpSchema },
    async (request, reply) => {
      // #483 — the other resolver of a "reviewing" task, alongside
      // approve/reject. NOT gated on "enabled", same reasoning as reject:
      // a human decision to abandon an in-flight task, not new autonomous
      // work — and it's the escape hatch reject already is, just landing
      // on "failed" instead of "in_progress" when the answer is "give up
      // entirely" rather than "try again."
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const existing = getLocalTaskOr404(taskId);
      if (!existing) return reply.notFound();
      // Same direct-status check as reject, not canTransition(...,
      // "failed") — that table entry is also satisfied by several other
      // source statuses, which would let this pass for a task never in
      // review.
      if (existing.status !== "reviewing") {
        return reply.conflict(`Cannot give up on a task in status "${existing.status}"`);
      }
      const updated = updateTask(
        app,
        taskId,
        {
          status: "failed",
          failureReason: request.body.reason ?? "given up during review",
          completedAt: new Date(),
        },
        { whenStatus: "reviewing" },
      );
      if (!updated) return reply.conflict("Task was no longer in reviewing by the time this ran");
      recordTaskTransition(app, {
        taskId,
        projectId: updated.projectId,
        from: "reviewing",
        to: "failed",
        via: "give-up",
      });
      const project = getProjectOr404(updated.projectId);
      if (project) {
        // Deliberately NOT awaited — same request-path latency reasoning
        // as approve/reject's own sync calls above.
        void syncTaskTransition(app, updated, project, "failed");
        // Leaves "reviewing" for a terminal state — cleanupTaskWorktree's
        // own doc comment already describes exactly this case (its other,
        // and previously only, call site is approve).
        cleanupTaskWorktree(app, updated, project);
        // Same reasoning as approveTask's own call — a task leaving
        // "reviewing" for good must not leave its worker/review sessions
        // running with nothing left to do.
        cleanupTaskSessions(app, updated);
        // A draft PR may already be open (task-promote.ts's
        // openDraftPRForTask, best-effort at "-> reviewing") — give-up is
        // the only route that resolves "reviewing" -> "failed" (a
        // budget/session-death failure never reaches "reviewing" in the
        // first place, so it never has one to close). Also not awaited,
        // same fire-and-forget posture as the sync call above.
        void closeDraftPRForTask(app, updated, project);
      }
      return updated;
    },
  );
}

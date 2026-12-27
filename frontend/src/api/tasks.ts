// Task Master CRUD + lifecycle transitions. Split out of the former flat
// frontend/src/api.ts (PR 22 of the refactoring roadmap).
import { request } from "./client.js";
import type {
  Task,
  ClearDoneResult,
  TaskMoveResult,
  TaskMoveTarget,
  TaskPlacementPreview,
  TaskPrerequisiteList,
} from "./types.js";
import type {
  BlockingAlertDismissReason,
  BlockingAlertsResponse,
  DismissBlockingAlertResponse,
} from "./blocking-alerts-types.js";
import type { TaskStats, TaskUndoResult, TaskUsage } from "../../../src/shared/types.js";
import type { TaskStatus } from "../../../src/shared/constants.js";

/** #4490 — names the action a request is part of, so it can be undone. */
const undoQuery = (undo?: string) => (undo ? `?undo=${undo}` : "");

export interface ApproveTaskOptions {
  force?: boolean;
  openThreads?: "resolve" | "leave";
}

export const tasksApi = {
  // #4623 — build an epic as one task, end that, and answer a stop of it.
  startFeatureBuild: (repo: string, number: number) =>
    request<{ taskId: number }>("/api/epics/feature-mode", {
      method: "POST",
      body: JSON.stringify({ repo, number }),
    }),
  stopFeatureBuild: (repo: string, number: number) =>
    request<{ taskId: number }>(
      `/api/epics/feature-mode?${new URLSearchParams({ repo, number: String(number) }).toString()}`,
      { method: "DELETE" },
    ),
  replyToFeatureStop: (id: number, text: string) =>
    request<{ ok: true }>(`/api/tasks/${id}/feature-reply`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  undoTaskAction: (token: string) =>
    request<TaskUndoResult>(`/api/task-undo/${token}`, { method: "POST" }),
  markEpic: (repo: string, number: number, undo?: string) =>
    request<{ notice: string | null }>(`/api/epic-marks${undoQuery(undo)}`, {
      method: "POST",
      body: JSON.stringify({ repo, number }),
    }),
  removeEpicMark: (repo: string, number: number) =>
    request<{ notice: string | null }>(
      `/api/epic-marks?${new URLSearchParams({ repo, number: String(number) }).toString()}`,
      { method: "DELETE" },
    ),

  // Phase 2.5 Task Master, Thin Slice (issue #219), extended by Phase 6's
  // task board (6.5/#218) with the optional filters GET /api/tasks now
  // accepts. Always 200s with [] when the feature is disabled or nothing's
  // been ingested yet (see ServerInfo's taskMasterEnabled) — the local board
  // itself works regardless (see the roadmap's Flag semantics decision).
  listTasks: (params?: { status?: TaskStatus; projectId?: number }) => {
    const q = new URLSearchParams();
    if (params?.status !== undefined) q.set("status", params.status);
    if (params?.projectId !== undefined) q.set("projectId", String(params.projectId));
    const qs = q.toString();
    return request<Task[]>(`/api/tasks${qs ? `?${qs}` : ""}`);
  },

  // Phase 6 (6.9/#233) — local-board creation, works with
  // MULLION_TASK_MASTER_ENABLED off. A task created here has no GitHub
  // issue link (issueNumber/htmlUrl stay null).
  createTask: (
    projectId: number,
    title: string,
    body?: string | null,
    opts?: { agent?: string | null; reviewAgent?: string | null },
  ) =>
    request<Task>("/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        projectId,
        title,
        body: body ?? undefined,
        agent: opts?.agent ?? undefined,
        reviewAgent: opts?.reviewAgent ?? undefined,
      }),
    }),

  // boardOrder is editable for any task; title/body only for a task with no
  // linked GitHub issue; status, agent, and reviewAgent only while the task
  // is still backlog/ready (see routes/tasks.ts's own doc comment —
  // claimed/in_progress/reviewing/done/failed require claim/approve/reject instead).
  updateTask: (
    id: number,
    patch: {
      title?: string;
      body?: string | null;
      status?: "backlog" | "ready";
      boardOrder?: number;
      agent?: string | null;
      reviewAgent?: string | null;
      // The host the worker must run on; null clears the choice.
      hostOverride?: string | null;
      // #2491 — task-level model choices; null clears one.
      model?: string | null;
      smallModel?: string | null;
      reviewerModel?: string | null;
    },
    undo?: string,
  ) =>
    request<Task>(`/api/tasks/${id}${undoQuery(undo)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  // Where the worker would run if the task were claimed right now (the Task
  // Details Host row). A NOW reading: load can move it before the claim.
  taskPlacementPreview: (id: number) =>
    request<TaskPlacementPreview>(`/api/tasks/${id}/placement-preview`),

  // #1014 (Abandon) — `force` bypasses the server's preserved-branch and
  // still-tracked-issue guards, mirroring the Hosts cascade-delete pattern
  // (api/hosts.ts's deleteHost): a plain delete first, and only on a 409
  // does the UI re-prompt and re-issue with force.
  // A 204 is a clean delete. A 200 means the task is gone but part of the
  // Abandon cleanup (the worktree removal, the branch delete) lost its
  // connection mid-request, so it may or may not have run (`message` says so).
  deleteTask: (id: number, opts?: { force?: boolean }) =>
    request<{ outcomeUnknown: string[]; message: string } | undefined>(
      `/api/tasks/${id}${opts?.force ? "?force=true" : ""}`,
      { method: "DELETE" },
    ),

  // #1015 (archive) — orthogonal to status (see db/schema.ts's own doc
  // comment); restricted server-side to done/failed tasks.
  archiveTask: (id: number) => request<Task>(`/api/tasks/${id}/archive`, { method: "POST" }),
  // Clears only archivedAt — mergedAt (a fact about the PR) is untouched.
  unarchiveTask: (id: number) => request<Task>(`/api/tasks/${id}/archive`, { method: "DELETE" }),

  // #746 — bulk companion to deleteTask, scoped to `done` tasks only. A
  // single call; capped server-side (20/call) — `result.remaining > 0`
  // means the caller (TasksToolbar's own "Clear done" handler) needs to
  // call again to finish the sweep.
  clearDoneTasks: (opts?: { projectIds?: number[]; deleteBranches?: boolean }) =>
    request<ClearDoneResult>("/api/tasks/clear-done", {
      method: "POST",
      body: JSON.stringify({
        projectIds: opts?.projectIds ?? undefined,
        deleteBranches: opts?.deleteBranches ?? undefined,
      }),
    }),

  // Task-claim queueing (rate-limit-storm fix) — claiming a ready task now
  // unconditionally QUEUES it (status -> "claimed") and returns the task
  // row, not a spawned Session. Dispatch (creating the worktree, spawning
  // the agent) happens asynchronously once a concurrency slot is free —
  // watch the task's own status via refreshTasks()/`/ws/tasks` rather than
  // this response for when it actually starts.
  // `beforeTaskId` queues the task directly before that queued one (the board's
  // drop position); without it, or once that one started, it goes to the back.
  claimTask: (
    id: number,
    opts?: {
      agent?: string | null;
      reviewAgent?: string | null;
      beforeTaskId?: number | null;
      // #4218 — queued first, in run order.
      prerequisiteTaskIds?: number[];
    },
  ) =>
    // `queueNotice`: why it did not land at `beforeTaskId`.
    request<Task & { queueNotice?: string }>(`/api/tasks/${id}/claim`, {
      method: "POST",
      body: opts ? JSON.stringify(opts) : undefined,
    }),

  // #4484 — factory stats over the tasks merged in the last `days` days.
  getTaskStats: (params: { days: 7 | 30; projectId?: number; timeZone: string }) => {
    const q = new URLSearchParams({ days: String(params.days), timeZone: params.timeZone });
    if (params.projectId !== undefined) q.set("projectId", String(params.projectId));
    return request<TaskStats>(`/api/tasks/stats?${q.toString()}`);
  },

  // #4177 — a task's sessions, their rounds and token usage.
  getTaskUsage: (id: number) => request<TaskUsage>(`/api/tasks/${id}/usage`),

  // #4218 — what a blocked task still waits for, prerequisites first.
  getTaskPrerequisites: (id: number) =>
    request<TaskPrerequisiteList>(`/api/tasks/${id}/prerequisites`),

  // The same list for several tasks at once (at most 100), each entry once.
  getTasksPrerequisites: (ids: number[]) =>
    request<TaskPrerequisiteList>(`/api/tasks/prerequisites?taskIds=${ids.join(",")}`),

  // To the bottom of each task's own queue (at most 500).
  moveTasks: (taskIds: number[], undo?: string) =>
    request<TaskMoveResult>(`/api/tasks/move${undoQuery(undo)}`, {
      method: "POST",
      body: JSON.stringify({ taskIds, to: "bottom" satisfies TaskMoveTarget }),
    }),
  unclaimTask: (id: number, undo?: string) =>
    request<Task>(`/api/tasks/${id}/unclaim${undoQuery(undo)}`, { method: "POST" }),

  // #4228 — a drop next to a neighbouring card; neither is the bottom. `notice`
  // says why the card did not land where it was dropped.
  placeTask: (
    id: number,
    target: { beforeTaskId?: number | null; afterTaskId?: number | null },
    undo?: string,
  ) =>
    request<{ notice: string | null }>(`/api/tasks/${id}/place${undoQuery(undo)}`, {
      method: "POST",
      body: JSON.stringify(target),
    }),
  markDoNext: (id: number, undo?: string) =>
    request<{ notice: string | null }>(`/api/tasks/${id}/do-next${undoQuery(undo)}`, {
      method: "POST",
    }),
  removeDoNext: (id: number) =>
    request<{ notice: string | null }>(`/api/tasks/${id}/do-next`, { method: "DELETE" }),

  // reviewing -> done: pushes the branch, opens a PR, closes the issue.
  // #1020 — `force` bypasses the tracking-epic-with-open-sub-issues warning
  // (server returns 409 when the underlying issue is a tracking epic with
  // open children; the UI re-prompts the human and re-issues with
  // `force=true` to acknowledge the warning). Mirrors `deleteTask`'s own
  // `?force=true` (#1014) shape.
  // `openThreads` answers the 409 (`open-review-threads`) an approval over
  // still-open review findings gets.
  approveTask: (id: number, opts?: ApproveTaskOptions) =>
    request<Task>(`/api/tasks/${id}/approve${opts?.force ? "?force=true" : ""}`, {
      method: "POST",
      ...(opts?.openThreads ? { body: JSON.stringify({ openThreads: opts.openThreads }) } : {}),
    }),

  // "Merge now" / "Retry merge" — re-arms the merge sweep for a `done` task
  // with a linked PR; does not merge inline (main's branch protection can't
  // guarantee that synchronously). See task-reconciler.ts's
  // processMergeRequests for what actually lands it.
  // `overrideNonRequiredChecks` is "Merge anyway": the server binds it to the PR
  // head it reads now and refuses unless only named non-required checks hold the merge.
  mergeTask: (id: number, opts?: { overrideNonRequiredChecks?: boolean }) =>
    request<Task>(
      `/api/tasks/${id}/merge${opts?.overrideNonRequiredChecks ? "?overrideNonRequiredChecks=true" : ""}`,
      { method: "POST" },
    ),

  // "Re-run failed jobs" on a task parked for a timed-out / flaky check: one
  // request per head, refused (409) after that. Never automatic.
  rerunFailedJobsTask: (id: number) =>
    request<{ rerun: boolean; runs: number }>(`/api/tasks/${id}/rerun-failed-jobs`, {
      method: "POST",
    }),

  // Operator approval for a held `.github/workflows/` change. `sha` is the
  // head commit the drawer showed; the server refuses (409
  // `workflow-change-stale`) if the branch has moved since.
  getWorkflowDiff: (id: number, sha: string) =>
    request<{ patch: string; truncated: boolean }>(
      `/api/tasks/${id}/workflow-diff?sha=${encodeURIComponent(sha)}`,
    ),
  approveWorkflowChange: (id: number, sha: string) =>
    request<{ ok: true; sha: string }>(`/api/tasks/${id}/approve-workflow-change`, {
      method: "POST",
      body: JSON.stringify({ sha }),
    }),
  dismissWorkflowChange: (id: number) =>
    request<{ ok: true }>(`/api/tasks/${id}/dismiss-workflow-change`, {
      method: "POST",
    }),

  // reviewing -> in_progress: posts optional feedback, re-seeds a fresh
  // session in the same worktree if the worker's own session already exited.
  rejectTask: (id: number, feedback?: string) =>
    request<Task>(`/api/tasks/${id}/reject`, {
      method: "POST",
      body: JSON.stringify(feedback ? { feedback } : {}),
    }),

  // #483 — failed -> claimed: queues a resume on the task's preserved
  // mullion/task-<id> branch (no work lost); it starts when a concurrency
  // slot is free. A task with no branch (it never got a worktree) goes
  // failed -> ready instead, for a normal claim. Same response shape as claimTask.
  retryTask: (id: number, opts?: { agent?: string | null; reviewAgent?: string | null }) =>
    request<Task>(`/api/tasks/${id}/retry`, {
      method: "POST",
      body: opts ? JSON.stringify(opts) : undefined,
    }),

  // #3194 — abandons a retry that is WAITING for its original host (the
  // preserved branch is there and not on origin, so the retry cannot start
  // anywhere else). The branch stays on that host, with its commits; the
  // task is re-queued as a new claim. Same response shape as claimTask.
  startFreshTask: (id: number) => request<Task>(`/api/tasks/${id}/start-fresh`, { method: "POST" }),
  // A task from an issue Mullion's own bot filed: Approve makes it claimable,
  // Dismiss closes the issue on GitHub.
  // Sends the title and body on screen: the server refuses if the issue changed
  // since, so a human never approves text they did not read.
  approveProposal: (id: number, seen: { title: string; body: string | null }) =>
    request<Task>(`/api/tasks/${id}/approve-proposal`, {
      method: "POST",
      body: JSON.stringify(seen),
    }),
  dismissProposal: (id: number) =>
    request<Task>(`/api/tasks/${id}/dismiss-proposal`, { method: "POST" }),

  // #483 — reviewing -> failed: the other resolver of a reviewing task,
  // alongside approve/reject, for when the answer is "give up entirely"
  // rather than "try again."
  giveUpTask: (id: number, reason?: string) =>
    request<Task>(`/api/tasks/${id}/give-up`, {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
    }),

  // Issue #1345 — reviewing -> reviewing: re-arms a task stuck on
  // lastReviewVerdict === "inconclusive", the operator-facing counterpart
  // to #1346's automatic reannounceInconclusiveReviewsAfterGrace sweep
  // (task-reconciler.ts). Kills the stale review session and re-spawns a
  // fresh one, without that sweep's own hour-long grace or one-shot
  // inconclusiveReviewRearmCount bound.
  reReviewTask: (id: number) => request<Task>(`/api/tasks/${id}/re-review`, { method: "POST" }),

  adoptRemoteHead: (id: number) =>
    request<Task>(`/api/tasks/${id}/adopt-remote-head`, { method: "POST" }),

  // #2998 — read-only rule/snippet/past-dismissal detail for the code-scanning
  // alert(s) a done task's PR is blocked on. 404 unless the task is
  // `blocked-threads` with a stored alert number.
  getBlockingAlerts: (id: number) =>
    request<BlockingAlertsResponse>(`/api/tasks/${id}/blocking-alerts`),
  // #2999 — human-only: dismisses the alert, replies to and resolves its
  // thread, and reopens the merge. 409 `alert-not-blocking` when the alert is
  // no longer what the task is blocked on.
  dismissBlockingAlert: (
    id: number,
    alertNumber: number,
    body: { reason: BlockingAlertDismissReason; comment: string },
  ) =>
    request<DismissBlockingAlertResponse>(
      `/api/tasks/${id}/blocking-alerts/${alertNumber}/dismiss`,
      { method: "POST", body: JSON.stringify(body) },
    ),
};

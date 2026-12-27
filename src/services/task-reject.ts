// Reject flow's delivery of the human's feedback to the task's agent
// (`routes/tasks.ts`'s POST /api/tasks/:id/reject).
//
// A worker whose task reached review is almost always still ALIVE, idle at
// its prompt, so the feedback is typed into that session
// (promptLiveTaskWorker, task-reseed.ts) — keeping its context and
// scrollback — and its next turn end sends the task back to review. When
// the session can't take it (an agent with no typed-prompt support, or a
// prompt that failed after the route's idle check passed) the still-active
// worker is terminated and re-seeded the way task-reconciler.ts's
// review-feedback auto-return does (`force: true`): a stuck worker must not
// leave the feedback undelivered. A worker blocked on a dialog never gets this
// far — the route refuses with a 409 first, so its context is kept.
// When the session had already exited, a fresh one is spawned in the SAME
// worktree, seeded with the feedback, so a reject doesn't strand the task
// with no agent attached. The spawn-or-not mechanics are shared with that
// auto-return via reseedTaskIfSessionExited (task-reseed.ts), so the paths
// can't drift apart.
import { freshBudget } from "./task-budget.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import type { FastifyInstance } from "fastify";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { sessions, tasks as tasksTable } from "../db/schema.js";
import type { projects, tasks } from "../db/schema.js";
import { deriveTaskBranchName } from "./git-worktree.js";
import { resolveBackend, resolveSessionsDirWithFallback } from "./session-backend.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { resolveRoundStartHeadSha } from "./task-reconciler-auto-return.js";
import { REBASE_ATTEMPT_STALE_MS } from "./task-auto-rebase.js";
import { commandSupportsSeed } from "./task-agent-resolve.js";
import { discardRecreatedWorktree, recreateDoneTaskWorktree } from "./task-reopen-worktree.js";
import { parkOffBranch } from "./task-off-branch.js";
import { recordTaskTransition } from "./task-state.js";
import { getTaskById, updateTask } from "./task-store.js";
import { isMergeCallInFlight } from "./task-merged.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { resolveWorkerDelegation } from "./task-delegation.js";
import { resolveTaskIssueContextSafe } from "./task-issue-context.js";
import { resolveWorkerSpawnModels } from "./task-model-resolve.js";
import {
  buildRejectFollowUpPrompt,
  buildRejectPrompt,
  taskCommitTitlePath,
} from "./task-prompt.js";
import {
  promptLiveTaskWorker,
  readLiveWorkerState,
  reseedTaskIfSessionExited,
  type LiveWorkerState,
} from "./task-reseed.js";
import { withReviewReturnHeld } from "./task-review-return-record.js";
import { NO_LOST_CONNECTION } from "./task-connection-lost.js";

const MERGE_RUNNING = "A merge of the task's pull request is running — wait for it to finish";

type RejectPromptOptions = Parameters<typeof buildRejectFollowUpPrompt>[0];

async function resolveRejectPromptOptions(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect | null,
  feedback: string | null,
): Promise<RejectPromptOptions> {
  // #778 — resolve the title path against the project's own host.
  const commitTitlePath = project?.conventionalCommitTitles
    ? taskCommitTitlePath(
        await resolveSessionsDirWithFallback(app, resolveBackend(app, project.hostId), {
          taskId: task.id,
          hostId: project.hostId,
        }),
        task.id,
      )
    : undefined;
  return { branchName: task.branchName ?? deriveTaskBranchName(task), feedback, commitTitlePath };
}

async function resolveRejectSeed(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect | null,
  worktreePath: string,
  options: RejectPromptOptions,
): Promise<string> {
  // Extra issue context is fail-open. The title and body are always available.
  const issueContext = project ? await resolveTaskIssueContextSafe(app, task, project) : null;
  return buildRejectPrompt({
    task: { ...task, ...issueContext },
    ...options,
    worktreePath,
    budgetMinutes: resolveTaskMasterConfig(app).budgetMinutes,
    agentCommand: task.agentCommand,
    delegation: task.agentCommand ? resolveWorkerDelegation(app, task.agentCommand, task) : null,
    issueLabel: app.config.MULLION_TASK_LABEL,
    hasSetupRecipe: Boolean(project?.setupRecipe?.trim()),
  });
}

export async function beginRejectSpell(...args: Parameters<typeof writeRejectSpell>) {
  const [app, task] = args;
  return withReviewReturnHeld(app, task.id, () => writeRejectSpell(...args));
}

async function writeRejectSpell(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect | null,
  feedback: string | null,
  // Send-back only: the row was just reopened from `done`, so a merge landing
  // before this write must win (the write then loses and the row stays
  // `reviewing`, where the merged-reviewing machinery ends it).
  opts: { whenUnmerged?: boolean } = {},
) {
  // #3807 — this is a new spell, same as claimedAt below, but
  // lastAutoReturnReason is left as it is (a seeded round stays seeded).
  // Without a fresh baseline the in_progress sweep compares the worktree
  // to the previous spell's start and treats that spell's commit as
  // progress, so a rate-limited reject turn with no new commit is handed
  // to review and then labelled no-progress. The worktree HEAD is the
  // commit this spell starts from; lastReviewedHeadSha (the head the
  // rejected review covered) is the fallback when the worktree cannot
  // be read.
  const roundStartHeadSha = await resolveRoundStartHeadSha(app, task);
  const promptOptions = await resolveRejectPromptOptions(app, task, project, feedback);
  const seed = task.worktreePath
    ? await resolveRejectSeed(app, task, project, task.worktreePath, promptOptions)
    : null;
  const updated = updateTask(
    app,
    task.id,
    {
      status: "in_progress",
      // Issue #4016 — re-entering in_progress takes a host slot again.
      workerHostId: resolveTaskWorkerHost(
        app,
        task,
        project ? { hostId: project.hostId } : undefined,
      ),
      failureReason: feedback,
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
      ...freshBudget(),
      ...NO_LOST_CONNECTION,
      roundStartHeadSha,
      roundOwesCommit: true,
      workerLastMessage: null,
      // Issue #1038 — Reject is exactly the escape hatch a capped,
      // announced task relies on (it doesn't spend a round, see
      // task-reconciler.ts's autoReturnRounds doc comment), so this is
      // the one clear site most likely to fire on an announced task.
      // Clearing it here, same write, means the board stops claiming
      // "needs a human" the instant a human has, in fact, acted.
      autoReturnCapAnnouncedAt: null,
      ...CLEARED_NEEDS_HUMAN,
      pendingReviewReturn: null,
      // A human sent it back to a worker that may well rebase this time:
      // a spent auto-rebase budget must not outlive that, or the next
      // conflict could never be auto-rebased again.
      rebaseAttempts: 0,
      // A fresh budget starts with no push-time ancestry fact.
      rebasePushContainedBaseTip: null,
      rebaseInterruptedBy: null,
      // A human sent it back: whatever approval a suggestions round was
      // carrying no longer covers the work, so the next finish re-reviews.
      approvalCarriedAt: null,
      openThreadsAccepted: null,
      // A park resume starts a fresh worker, which needs the full task spec
      // and preamble along with the feedback that failureReason held.
      resumeSeedPrompt: seed,
      // Not an auto-return: a park resume of this round takes no round model.
      resumeRoundReason: null,
    },
    { whenStatus: "reviewing", whenUnmerged: opts.whenUnmerged },
  );
  return { updated, prepared: { options: promptOptions, seed } };
}

/**
 * Returns whether the task is left with a live agent holding the feedback:
 * `true` covers "typed into the live worker", "re-seeded a fresh session",
 * "the worker's host is unreachable, so it was left alone" (and a task with
 * no session to speak of — nothing to deliver to). `false` means a re-seed was needed AND failed (spawn failure, a
 * failed terminate, or lost a race) — issue #987: that used to leave the
 * task sitting at "in_progress" with a dead session and a stale
 * `sessionId` forever, since nothing ever revisits it. The caller fails the
 * task explicitly instead.
 *
 * When the live session's recorded `sessions.model` and the task's current
 * resolved model (`resolveWorkerSpawnModels`) are both known and differ,
 * `promptLiveTaskWorker` is skipped so the old-model worker is terminated and
 * a fresh session starts on the right model with the full reject prompt. A
 * `null` `sessions.model` is "unknown", not "different" — a session launched
 * without a model flag, or before #3263, cannot be told apart from one
 * launched on the CLI's default, so it keeps the live-typing behaviour
 * (likewise when the resolved model is `null`).
 */
export async function deliverRejectFeedback(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  feedback: string | null,
  // The caller's own fresh read of the worker, when it has one.
  worker?: LiveWorkerState,
  prepared?: { options: RejectPromptOptions; seed: string | null },
): Promise<boolean> {
  if (!task.sessionId || !task.worktreePath || !task.agentCommand) return true;
  const [session] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
  const wasActive = session?.status === "active";
  const launchedModel = session?.model ?? null;
  const wantedModel = resolveWorkerSpawnModels(app, task.agentCommand, task).model ?? null;
  const modelMismatch =
    launchedModel !== null && wantedModel !== null && launchedModel !== wantedModel;
  const opts =
    prepared?.options ?? (await resolveRejectPromptOptions(app, task, project, feedback));
  if (wasActive) {
    const state = worker ?? (await readLiveWorkerState(app, task));
    if (state.kind === "unreachable") {
      app.log.info(
        { taskId: task.id, sessionId: task.sessionId },
        "task reject: the worker's host did not answer, leaving the session alone",
      );
      return true;
    }
    if (!modelMismatch) {
      const delivery = await promptLiveTaskWorker(
        app,
        task,
        buildRejectFollowUpPrompt(opts),
        "task reject",
        state,
      );
      if (delivery === "typed") return true;
      // The worker's host is not answering: the session may be healthy, and
      // terminating it through that host would fail and then fail the task
      // ("re-seed spawn failed") though no spawn was ever attempted. Leave it
      // as it was before this existed — the feedback is on the issue and in
      // `failureReason` — and let the session reconciler take over if it dies.
      if (delivery === "unreachable") return true;
    } else {
      app.log.info(
        { taskId: task.id, sessionId: task.sessionId, launchedModel, wantedModel },
        "task reject: live worker model differs from task's resolved model, re-seeding",
      );
    }
  }
  const prompt =
    prepared?.seed ?? (await resolveRejectSeed(app, task, project, task.worktreePath, opts));
  return reseedTaskIfSessionExited(app, task, project, prompt, "task reject", {
    force: wasActive,
  });
}

export type SendBackResult =
  { ok: true; task: typeof tasks.$inferSelect } | { ok: false; reason: string };

/**
 * Reject's first half for an approved task: put a `done`, unmerged task with a
 * PR back into `reviewing` (`done -> reviewing`, via `reject`) with its worktree
 * recreated, so the ordinary reject spell can take it from there. A human
 * action, so it is neither gated on `project.autoApprove` nor counted against
 * `autoReturnRounds` / `postApproveCiFixAttempts`. Nothing changes on a refusal.
 */
export async function reopenApprovedTaskForReject(
  app: FastifyInstance,
  loaded: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect | null,
): Promise<SendBackResult> {
  // The caller loaded the row before awaiting the worker's state: re-read it so
  // the guards below see an auto-rebase or merge that landed in between.
  const task = getTaskById(app, loaded.id) ?? loaded;
  if (task.mergedAt !== null) return { ok: false, reason: "Cannot send back a merged task" };
  if (isMergeCallInFlight(task.id)) return { ok: false, reason: MERGE_RUNNING };
  if (!project) return { ok: false, reason: "The task's project no longer exists" };
  if (!task.agentCommand || !commandSupportsSeed(task.agentCommand)) {
    return {
      ok: false,
      reason: "The task's agent cannot take a seed prompt, so it cannot be sent back",
    };
  }
  // An auto-rebase worker owns the worktree while its attempt is live.
  if (
    task.rebaseStartedAt !== null &&
    Date.now() - task.rebaseStartedAt.getTime() < REBASE_ATTEMPT_STALE_MS
  ) {
    return {
      ok: false,
      reason: "An auto-rebase is running in the task's worktree — wait for it, then send it back",
    };
  }
  const recreated = await recreateDoneTaskWorktree(app, task, project, "task send back");
  if (!recreated.ok) {
    if (recreated.broken) parkOffBranch(app, task, recreated.reason);
    return { ok: false, reason: recreated.reason };
  }
  const { worktree } = recreated;
  // Asked again: the sweep may have started its merge call during that await.
  if (isMergeCallInFlight(task.id)) {
    await discardRecreatedWorktree(app, task, project, worktree, "task send back");
    return { ok: false, reason: MERGE_RUNNING };
  }
  // CAS on `done` and unmerged: a merge landing at the same moment wins, and
  // the merge request is dropped here and re-armed by the next approve.
  const updated = app.db
    .update(tasksTable)
    .set({
      openThreadsAccepted: null,
      status: "reviewing",
      reviewingAt: new Date(),
      completedAt: null,
      endedSupersededAt: null,
      supersededByPrNumber: null,
      supersededLeftoverFiles: null,
      mergeRequestedAt: null,
      mergeError: null,
      mergeWaiting: false,
      mergeOverrideHeadSha: null,
      staleBaseRefreshes: 0,
      rebaseStartedAt: null,
      worktreePath: worktree.path,
      branchName: worktree.branch,
    })
    .where(
      and(
        eq(tasksTable.id, task.id),
        eq(tasksTable.status, "done"),
        isNull(tasksTable.mergedAt),
        // An auto-rebase whose final CAS landed after the check above owns the
        // worktree: lose to it rather than clear its marker and race it.
        or(
          isNull(tasksTable.rebaseStartedAt),
          lt(tasksTable.rebaseStartedAt, new Date(Date.now() - REBASE_ATTEMPT_STALE_MS)),
        ),
      ),
    )
    .run();
  if (updated.changes === 0) {
    await discardRecreatedWorktree(app, task, project, worktree, "task send back");
    return {
      ok: false,
      reason: "Task was no longer an unmerged approved task by the time this ran",
    };
  }
  recordTaskTransition(app, {
    taskId: task.id,
    projectId: task.projectId,
    from: "done",
    to: "reviewing",
    via: "reject",
  });
  const reopened = getTaskById(app, task.id);
  return reopened
    ? { ok: true, task: reopened }
    : { ok: false, reason: "Task disappeared while being sent back" };
}

// Pushes a finished auto-rebase for a worker that did not call
// `mullion task push` (#2143). The rebase worker is told to push through
// Mullion, but an older CLI or an agent that ignored the prompt just ends its
// turn, and the correct rebase would age out unpushed. This sweep pushes it
// through the same gated path the route uses (`openDraftPRForTask`), never a
// raw `git push`.
import { and, eq, gt, inArray, isNotNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, sessions, tasks } from "../db/schema.js";
import { resolveBackend } from "./session-backend.js";
import { resolveSessionHostId, resolveTaskWorkerHost } from "./session-live-info.js";
import { getStoredSettings } from "./settings.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { resolveHostWorktreeTipState } from "./host-git.js";
import { resolveCommitSha } from "./git-refs.js";
import { operationInProgress } from "./git-branch-ops.js";
import { CLOCK_SKEW_TOLERANCE_MS, REBASE_ATTEMPT_STALE_MS } from "./task-auto-rebase.js";
import { openDraftPRForTask } from "./task-promote.js";
import { recordRebasePushAncestry } from "./task-rebase-ancestry.js";
import { recordMergeError } from "./task-merge-human.js";
import { promptLiveTaskWorker } from "./task-reseed.js";
import { readPrHeadSha } from "./worker-rapid-exit.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

/** What this process has done for a task's current rebase attempt (keyed by `rebaseStartedAt`). */
interface AttemptState {
  startedAt: number;
  /** Set once the push landed (or the PR already carried the head) or can only be fixed by an operator. */
  settled: boolean;
  /**
   * Non-null once the worker was handed a failed push (at most one prompt per
   * attempt): the worker's `workFinishedAt` (host clock) at that moment. A retry
   * needs a strictly later one. One field, so a prompt cannot exist without it.
   */
  promptedAtTurnEnd: number | null;
  /** Earliest next push attempt after an outcome that is neither settled nor prompted. */
  retryAfter: number;
}
// Memory only: a restart forgets `settled` and `promptedAtTurnEnd`, so the one-prompt
// guarantee is per process, not per attempt (a restart inside the 30-minute
// window can repeat the prompt or re-push an already pushed head).
const RETRY_BACKOFF_MS = 5 * 60_000;
const attempts = new Map<number, AttemptState>();

/** Test hook: forget every attempt. */
export function resetRebasePushState(): void {
  attempts.clear();
}

// Failures only the operator can fix: recorded on the card, never prompted.
const OPERATOR_ONLY = new Set([
  "workflow-approval-required",
  "push-forbidden",
  "no-token",
  "no-repo",
]);

interface TipState {
  headSha: string | null;
  branchSha: string | null;
  inProgress: boolean;
}

/** HEAD, the branch tip and a stopped rebase/merge, on the worker's host; null when unreadable. */
async function readTip(
  app: FastifyInstance,
  task: TaskRow,
  hostId: string,
): Promise<TipState | null> {
  const cwd = task.worktreePath;
  const branch = task.branchName;
  if (!cwd || !branch) return null;
  try {
    if (hostId !== LOCAL_HOST_ID) {
      const res = await resolveHostWorktreeTipState(app, hostId, cwd, branch);
      if (!res.ok || typeof res.value !== "object" || res.value === null) return null;
      return {
        headSha: res.value.headSha,
        branchSha: res.value.branchSha,
        inProgress: res.value.operationInProgress !== false,
      };
    }
    const [headSha, branchSha, inProgress] = await Promise.all([
      resolveCommitSha(cwd, "HEAD"),
      resolveCommitSha(cwd, `refs/heads/${branch}`),
      operationInProgress(cwd),
    ]);
    return { headSha, branchSha, inProgress };
  } catch {
    return null;
  }
}

function buildPushFailedPrompt(detail: string | undefined): string {
  return (
    `Mullion's push of your rebase failed: ${detail ?? "unknown error"}; ` +
    "fix it, then run `mullion task push`"
  );
}

async function sweepTask(app: FastifyInstance, task: TaskRow, project: ProjectRow): Promise<void> {
  const startedAt = task.rebaseStartedAt;
  if (startedAt === null || task.sessionId === null || task.rebaseSpawnHeadSha === null) return;
  let state = attempts.get(task.id);
  if (state === undefined || state.startedAt !== startedAt.getTime()) {
    state = {
      startedAt: startedAt.getTime(),
      settled: false,
      promptedAtTurnEnd: null,
      retryAfter: 0,
    };
    attempts.set(task.id, state);
  }
  if (state.settled) return;

  if (Date.now() < state.retryAfter) return;

  // Guards before any push, and before the session lookup (so a worker that
  // has not moved HEAD costs no live-status read): a detached HEAD or a
  // stopped rebase/merge is a half-finished rebase.
  const hostId = resolveTaskWorkerHost(app, task);
  const tip = await readTip(app, task, hostId);
  if (tip === null || tip.inProgress) return;
  if (tip.headSha === null || tip.headSha !== tip.branchSha) return;
  if (tip.headSha === task.rebaseSpawnHeadSha) return;

  const [session] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
  if (session === undefined) return;
  const idleMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  const info = (
    await resolveBackend(app, resolveSessionHostId(app, session)).liveStatus(
      [String(session.id)],
      idleMs,
    )
  )[String(session.id)];
  // The worker's work must have finished since the rebase began (the same
  // comparison as turnFinishedSinceClaim, tolerating clock skew: a remote host
  // stamps its own). After a prompt, a new turn is a strictly later host stamp,
  // compared host to host so skew in either direction cannot admit the old turn.
  if (!info || info.workFinishedAt === null) return;
  if (state.promptedAtTurnEnd !== null) {
    if (info.workFinishedAt <= state.promptedAtTurnEnd) return;
  } else if (info.workFinishedAt < startedAt.getTime() - CLOCK_SKEW_TOLERANCE_MS) return;

  // The worker (or an earlier tick) already pushed this head.
  if ((await readPrHeadSha(app, task, project)) === tip.headSha) {
    state.settled = true;
    return;
  }

  const outcome = await openDraftPRForTask(app, task, project, hostId);
  if (outcome.ok) {
    await recordRebasePushAncestry(app, task, hostId);
    state.settled = true;
    return;
  }
  const detail = outcome.detail ? `: ${outcome.detail}` : "";
  // Every outcome below that does not settle or prompt (dirty tree, no
  // worktree, approval pending, ...) retries on a backoff, not every tick.
  state.retryAfter = Date.now() + RETRY_BACKOFF_MS;
  if (OPERATOR_ONLY.has(outcome.reason)) {
    recordMergeError(
      app,
      task.id,
      `Auto-rebase push needs an operator (${outcome.reason})${detail}`,
    );
    // An approval can still arrive within the window; the rest cannot.
    if (outcome.reason !== "workflow-approval-required") state.settled = true;
    return;
  }
  if (outcome.reason !== "push-failed") return;
  state.retryAfter = 0;
  if (state.promptedAtTurnEnd !== null) {
    recordMergeError(app, task.id, `Auto-rebase push failed again${detail}`);
    state.settled = true;
    return;
  }
  const typed = await promptLiveTaskWorker(
    app,
    task,
    buildPushFailedPrompt(outcome.detail),
    "task rebase push",
  );
  if (typed === "typed") state.promptedAtTurnEnd = info.workFinishedAt;
  else recordMergeError(app, task.id, `Auto-rebase push failed${detail}`);
}

/**
 * Pushes the rebased branch of every `reviewing`/`done` task whose rebase
 * window is open and whose worker finished its turn without pushing. Each task
 * fails open and alone: one unreadable host never stalls the others.
 */
export async function pushFinishedRebases(app: FastifyInstance): Promise<void> {
  const now = Date.now();
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        inArray(tasks.status, ["reviewing", "done"]),
        isNotNull(tasks.rebaseSpawnHeadSha),
        gt(tasks.rebaseStartedAt, new Date(now - REBASE_ATTEMPT_STALE_MS)),
      ),
    )
    .all();
  const live = new Set(rows.map((r) => r.task.id));
  for (const id of attempts.keys()) if (!live.has(id)) attempts.delete(id);
  await Promise.all(
    rows.map(async ({ task, project }) => {
      try {
        await sweepTask(app, task, project);
      } catch (err) {
        app.log.warn({ err, taskId: task.id }, "task rebase push: sweep failed");
      }
    }),
  );
}

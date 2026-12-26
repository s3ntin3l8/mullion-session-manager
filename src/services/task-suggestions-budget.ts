// A suggestions round that runs out of budget (#3552).
//
// The round exists only to apply optional nits on a pull request that is
// already approved. Failing it throws that approval away. On a local host,
// kill the worker, keep whatever it had not pushed on `<branch>-suggestions-wip`
// (never pushed), reset the worktree to `origin/<branch>` — the approved
// head, because the worker pushes only through Task Master — and send the
// task back to `reviewing` with the verdict untouched so auto-approve can
// merge that head. A remote host, or any other budget expiry, is not this
// path: the caller fails the task as before.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import type { projects, sessions } from "../db/schema.js";
import { tasks } from "../db/schema.js";
import { LOCAL_HOST_ID } from "../shared/constants.js";
import { commitWipChanges } from "./git-worktree.js";
import { probeOwnWorktree } from "./git-own-worktree.js";
import { GIT_NO_AUTO_GC, gitEnv } from "./git-env.js";
import { resolveGitIdentity } from "./git-identity.js";
import { killSession } from "./session-lifecycle.js";
import { resolveBackend } from "./session-backend.js";
import { getStoredSettings } from "./settings.js";
import type { SessionBackend } from "./session-backend.js";
import { killDiags } from "./task-gate-failure.js";
import { recordTaskTransition } from "./task-state.js";

const execFileAsync = promisify(execFile);

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;
type SessionRow = typeof sessions.$inferSelect;

export interface SuggestionsBudgetParams {
  task: TaskRow;
  session: SessionRow;
  project: ProjectRow;
  hostId: string;
  backend: SessionBackend;
  now: Date;
  budgetMinutes: number;
}

/**
 * Handles the budget expiry when this task is a local suggestions round.
 * Returns true when the caller must not also fail the task (the round was
 * returned to `reviewing`, or a concurrent transition already moved it).
 * Returns false when this is not that case, or the approved head could not
 * be restored — the caller then fails the task the way it always has.
 */
export async function returnSuggestionsRoundOnBudget(
  app: FastifyInstance,
  params: SuggestionsBudgetParams,
): Promise<boolean> {
  const { task, session, project, hostId, backend, now, budgetMinutes } = params;
  if (!isSuggestionsBudgetFallback(task, hostId)) return false;

  // Same order as the failure path: the scrollback dies with the PTY.
  // Kept on the transition: this path does not write failureDiagnostics
  // (the task is not failing), and dropping the string would make the
  // read a pure delay.
  const diagnostics = await killDiags(app, task, session, backend, now);
  await killSession(app, session.id).catch((err) => {
    app.log.warn(
      { err, taskId: task.id, sessionId: session.id },
      "task reconcile: failed to kill the suggestions-round session on budget",
    );
  });
  // killSession marks the row killed even when terminate() fails, and the
  // agent may still be writing this worktree. A reset under that process
  // is the one outcome this path must not produce (same bar as
  // session-worktree-reclaim). Anything but a confirmed-dead process falls
  // through so the caller fails the task without touching git.
  const liveness = (await resolveBackend(app, hostId).liveness([String(session.id)]))[
    String(session.id)
  ];
  if (liveness !== "dead") {
    app.log.warn(
      { taskId: task.id, sessionId: session.id, liveness: liveness ?? null },
      "task reconcile: suggestions-round session not confirmed dead — failing the task",
    );
    return false;
  }

  const saved = await preserveAndReset(app, task, project);
  if (!saved.ok) {
    app.log.warn(
      { taskId: task.id, detail: saved.detail },
      "task reconcile: suggestions-round budget could not restore the approved head — failing the task",
    );
    return false;
  }

  const updated = app.db
    .update(tasks)
    .set({
      status: "reviewing",
      reviewingAt: now,
      // Every other in_progress → reviewing write nulls these. A leftover
      // rapidExitRetryAfter denies the next auto-rebase for its backoff,
      // and the seed prompt must not be replayed into a later round.
      rapidExitRetryAfter: null,
      suggestionsSeedPrompt: null,
      resumeSeedPrompt: null,
    })
    .where(and(eq(tasks.id, task.id), inArray(tasks.status, ["claimed", "in_progress"])))
    .run();
  if (updated.changes === 0) return true;

  const context = {
    sessionId: session.id,
    budgetMinutes,
    wipBranch: saved.wipBranch,
    ...(diagnostics !== null ? { diagnostics } : {}),
  };
  recordTaskTransition(app, {
    taskId: task.id,
    projectId: project.id,
    from: "in_progress",
    to: "reviewing",
    via: "suggestions-budget",
    context,
  });
  // No GitHub sync. The suggestions auto-return that entered `in_progress`
  // does not sync either, so the issue never left "reviewing" — syncing
  // here would post a second "ready for review" for a review already announced.
  return true;
}

function isSuggestionsBudgetFallback(task: TaskRow, hostId: string): boolean {
  return (
    task.status === "in_progress" &&
    task.lastAutoReturnReason === "suggestions" &&
    task.lastReviewVerdict === "approved-with-suggestions" &&
    hostId === LOCAL_HOST_ID &&
    task.worktreePath !== null &&
    task.branchName !== null &&
    isSafeBranch(task.branchName)
  );
}

/** A branch name that can be interpolated into a ref without being an option or a traversal. */
function isSafeBranch(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 200 &&
    !name.startsWith("-") &&
    !name.startsWith("/") &&
    !name.endsWith("/") &&
    !name.includes("..") &&
    /^[A-Za-z0-9._/-]+$/.test(name)
  );
}

type PreserveResult = { ok: true; wipBranch: string | null } | { ok: false; detail: string };

async function preserveAndReset(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<PreserveResult> {
  const cwd = task.worktreePath!;
  const branch = task.branchName!;
  const origin = `refs/remotes/origin/${branch}`;
  // Git run in a task folder that lost its `.git` answers for the main
  // checkout, and the reset below would move the user's branch (#4593).
  const probe = await probeOwnWorktree(cwd);
  if (!probe.answered || !probe.own) {
    const why = !probe.answered && probe.stderr ? ` (${probe.stderr})` : "";
    return { ok: false, detail: `${cwd} is not a working git worktree of its own${why}` };
  }
  const dirty = await git(cwd, ["status", "--porcelain"]);
  if (dirty.code !== 0) return { ok: false, detail: dirty.stderr || "git status failed" };
  const ahead = await git(cwd, ["rev-list", "--count", `${origin}..HEAD`]);
  if (ahead.code !== 0) return { ok: false, detail: ahead.stderr || `cannot read ${origin}` };

  const wasDirty = dirty.stdout.trim().length > 0;
  const hadExtraCommits = Number(ahead.stdout.trim()) > 0;
  let wipBranch: string | null = null;
  if (wasDirty || hadExtraCommits) {
    if (wasDirty) {
      const identity = resolveGitIdentity(
        project.gitIdentity,
        getStoredSettings(app.db).sessions.gitIdentity,
      );
      const committed = await commitWipChanges(
        cwd,
        "wip: suggestions round ran out of budget",
        identity,
        !getStoredSettings(app.db).taskMaster.signCommits,
      );
      if (committed.error) return { ok: false, detail: committed.error };
      const still = await git(cwd, ["status", "--porcelain"]);
      if (still.code !== 0 || still.stdout.trim().length > 0) {
        return { ok: false, detail: "uncommitted work remained after the salvage commit" };
      }
    }
    wipBranch = `${branch}-suggestions-wip`;
    const free = await freeWipBranch(cwd, wipBranch);
    if (free === null) {
      return {
        ok: false,
        detail: "could not find a free suggestions-wip ref without overwriting an earlier one",
      };
    }
    wipBranch = free;
    const pointed = await git(cwd, ["update-ref", `refs/heads/${wipBranch}`, "HEAD"]);
    if (pointed.code !== 0)
      return { ok: false, detail: pointed.stderr || "could not point the wip branch" };
  }

  const reset = await git(cwd, ["reset", "--hard", origin]);
  if (reset.code !== 0) return { ok: false, detail: reset.stderr || "git reset failed" };
  return { ok: true, wipBranch };
}

/** The first `<base>` or `<base>-N` ref that does not already exist. An earlier
 * overrun's branch is the only copy of that round's unpushed work, so a later
 * one must not overwrite it. Null when git cannot answer or every suffix is taken. */
async function freeWipBranch(cwd: string, base: string): Promise<string | null> {
  for (let n = 1; n <= 20; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    const ref = await git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
    if (ref.code === 0) continue;
    // 1 is "no such ref". Anything else (git missing, a bad name) is a failure.
    if (ref.code !== 1) return null;
    return name;
  }
  return null;
}

async function git(
  cwd: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...GIT_NO_AUTO_GC, "-C", cwd, ...args], {
      env: gitEnv(),
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const failed = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failed.code === "number" ? failed.code : 1,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? String(err),
    };
  }
}

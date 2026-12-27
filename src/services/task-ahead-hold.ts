// The hold before a reviewing task's push: an approved task of the same project
// that waits for its merge and changes the same files goes first, so this task's
// CI runs once, on the result. Bounded: once per worker round, 20 minutes at
// most, and any answer that is missing lets the push go.
import path from "node:path";
import { and, asc, eq, isNotNull, isNull, ne } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import { readBranchChanges } from "./git-branch-changes.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { resolveGitHubToken } from "./github-integration.js";
import {
  getPullRequestByNumber,
  getPullRequestReviewDecision,
  listPullRequestReviews,
} from "./github-write.js";
import { isRedCheckConclusion, latestCheckRunsByName } from "./github.js";
import { resolveHostBaseRef, resolveHostBranchChanges, resolveRepoRef } from "./host-git.js";
import { parseHostCwds } from "./host-cwds.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { readPrCheckRuns } from "./pr-check-runs.js";
import { projectCwdOnHost } from "./placement.js";
import { resolveBackend } from "./session-backend.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { broadcastTaskEvent } from "./task-events.js";
import { isCountedPath, readPrChangedPaths } from "./task-pr-base-changes.js";
import { REVIEW_POST_FAILED_MARKER } from "./task-merge-human.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

/** The longest a push waits for the task ahead. */
export const MAX_AHEAD_HOLD_MS = 20 * 60_000;

const MAX_NAMED_FILES = 5;

interface Github {
  repoRef: GitHubRepoRef;
  token: string;
}

type AheadState = "waiting" | "merged" | "stuck";

const seconds = (date: Date): number => Math.floor(date.getTime() / 1000);

/** Whether the task's current worker round already had its hold. */
function heldThisRound(task: TaskRow): boolean {
  return (
    task.aheadHoldStartedAt !== null &&
    task.reviewingAt !== null &&
    seconds(task.aheadHoldStartedAt) >= seconds(task.reviewingAt)
  );
}

/** True while the task's push is held. Every other reconciler push and review
 * of a `reviewing` task asks this and stands back. */
export function isAheadHeld(task: TaskRow): boolean {
  return task.status === "reviewing" && task.aheadHoldNote !== null && heldThisRound(task);
}

async function github(app: FastifyInstance, project: ProjectRow): Promise<Github | null> {
  try {
    const repoRef = await resolveRepoRef(app, project);
    const token = repoRef ? await resolveGitHubToken(app, repoRef, "read") : null;
    return repoRef && token ? { repoRef, token } : null;
  } catch {
    return null;
  }
}

/**
 * GitHub's `reviewDecision` alone misses a block: it is null without a
 * required-review rule, and it leaves out a bot's review. So the standing
 * reviews are read too, as `derivePrPhase` does.
 */
async function changesRequested(gh: Github, prNumber: number): Promise<boolean> {
  const { owner, repo } = gh.repoRef;
  const decision = await getPullRequestReviewDecision(gh.token, owner, repo, prNumber);
  if (decision === "CHANGES_REQUESTED") return true;
  const standing = new Map<string, { state: string; authorIsBot: boolean }>();
  // Oldest first. A later comment does not lift a block, so it does not count.
  for (const review of await listPullRequestReviews(gh.token, owner, repo, prNumber)) {
    if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) {
      standing.set(review.author, review);
    }
  }
  return [...standing.values()].some(
    (r) => r.state === "CHANGES_REQUESTED" && (decision === null || r.authorIsBot),
  );
}

/**
 * Whether the task ahead can still merge without help. Read live, so a check
 * that turns red ends the hold on the next sweep. Anything unreadable is
 * `stuck`: a missing answer never holds.
 */
async function readAhead(
  app: FastifyInstance,
  ahead: TaskRow,
  gh: Github | null,
): Promise<{ state: AheadState; headSha?: string; baseRef?: string }> {
  if (ahead.mergedAt !== null) return { state: "merged" };
  const stuck = { state: "stuck" as const };
  if (ahead.status !== "done" || ahead.mergeRequestedAt === null || ahead.prNumber === null) {
    return stuck;
  }
  if (!gh) return stuck;
  try {
    const { owner, repo } = gh.repoRef;
    const pr = await getPullRequestByNumber(gh.token, owner, repo, ahead.prNumber);
    if (pr.merged) return { state: "merged" };
    if (
      pr.state === "closed" ||
      pr.mergeableState === "dirty" ||
      ahead.needsHumanReason !== null ||
      ahead.reviewPostPending === REVIEW_POST_FAILED_MARKER
    ) {
      return stuck;
    }
    // A human's "Merge anyway" on this head settles its red non-required checks.
    if (ahead.mergeOverrideHeadSha !== pr.headSha) {
      const checks = await readPrCheckRuns(
        app,
        ahead,
        gh.token,
        gh.repoRef,
        pr.headSha,
        "ahead-hold",
      );
      // A superseded run stays on the head: only the latest of each name counts.
      if (
        !checks.ok ||
        latestCheckRunsByName(checks.runs).some((run) => isRedCheckConclusion(run.conclusion))
      ) {
        return stuck;
      }
    }
    if (await changesRequested(gh, ahead.prNumber)) return stuck;
    return { state: "waiting", headSha: pr.headSha, baseRef: pr.baseRef };
  } catch {
    return stuck;
  }
}

/** The counted files the task's branch changed, or null when they cannot be read. */
async function ownChangedPaths(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<string[] | null> {
  const hostId = resolveTaskWorkerHost(app, task);
  const cwd = projectCwdOnHost(project, hostId, parseHostCwds(project.hostCwds));
  if (cwd === null || task.baseSha === null) return null;
  const query = {
    cwd,
    worktreePath: task.worktreePath,
    branch: task.branchName,
    baseSha: task.baseSha,
  };
  try {
    let changes;
    if (hostId === LOCAL_HOST_ID) {
      changes = await readBranchChanges(query);
    } else {
      const result = await resolveHostBranchChanges(app, hostId, query);
      changes = result.ok ? result.value.changes : null;
    }
    return changes?.files?.filter(isCountedPath) ?? null;
  } catch {
    return null;
  }
}

/** The first approved task, by approval, that this one should let merge first. */
async function findTaskAhead(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<{ ahead: TaskRow; shared: string[] } | null> {
  const candidates = app.db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.projectId, task.projectId),
        ne(tasks.id, task.id),
        eq(tasks.status, "done"),
        isNotNull(tasks.mergeRequestedAt),
        isNotNull(tasks.prNumber),
        isNull(tasks.mergedAt),
      ),
    )
    .orderBy(asc(tasks.mergeRequestedAt), asc(tasks.id))
    .all();
  if (candidates.length === 0) return null;
  const own = await ownChangedPaths(app, task, project);
  if (!own || own.length === 0) return null;
  const gh = await github(app, project);
  if (!gh) return null;
  for (const ahead of candidates) {
    const read = await readAhead(app, ahead, gh);
    if (read.state !== "waiting") continue;
    const theirs = await readPrChangedPaths({
      ...gh.repoRef,
      token: gh.token,
      baseRef: read.baseRef!,
      headSha: read.headSha!,
    });
    const shared = own.filter((file) => theirs?.has(file)).sort();
    if (shared.length > 0) return { ahead, shared };
  }
  return null;
}

function holdNote(prNumber: number, shared: string[]): string {
  const names = shared.slice(0, MAX_NAMED_FILES).map((f) => path.posix.basename(f));
  if (shared.length > MAX_NAMED_FILES) names.push("…");
  return `Waiting for #${prNumber} to merge first (both change ${names.join(", ")})`;
}

/**
 * Rebases the held branch onto the freshly fetched base. A rebase that cannot
 * run, a conflict included, is aborted by the host and the branch is pushed as
 * it is: a conflicting PR gets no review and goes to the existing auto-rebase,
 * and the pre-merge check covers the rest. True when the branch was rewritten.
 */
async function rebaseOntoBase(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<boolean> {
  // A feature branch is never rebased (#4621).
  if (!task.worktreePath || task.featureMode) return false;
  try {
    const hostId = resolveTaskWorkerHost(app, task);
    // Read where the rebase runs: a placed task's project host may be offline.
    const cwd = projectCwdOnHost(project, hostId, parseHostCwds(project.hostCwds));
    if (cwd === null) return false;
    const base = await resolveHostBaseRef(app, hostId, cwd);
    if (!base.ok || base.value.baseRef === "HEAD") return false;
    const result = await resolveBackend(app, hostId).rebaseBranch(
      task.worktreePath,
      base.value.baseRef,
    );
    app.log.info(
      { taskId: task.id, onto: base.value.baseRef, ok: result.ok, reason: result.reason },
      "task ahead hold: rebase before the push",
    );
    return result.ok && result.reason !== "already-up-to-date";
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "task ahead hold: could not rebase before the push");
    return false;
  }
}

function announce(task: TaskRow): void {
  broadcastTaskEvent({
    taskId: task.id,
    projectId: task.projectId,
    kind: "dispatch",
    ts: Date.now(),
  });
}

/**
 * Ends the wait, rebasing first when the task ahead was merged during it. A
 * rewritten branch that has a PR keeps its line until the push lands: nothing
 * else retries a push whose head diverged from the PR's.
 */
async function release(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  merged: boolean,
): Promise<void> {
  const rewritten = merged && (await rebaseOntoBase(app, task, project));
  app.db
    .update(tasks)
    .set({
      aheadHoldNote:
        rewritten && task.prNumber !== null ? "Rebased after a merge, pushing the branch" : null,
      aheadHoldEndedAt: new Date(),
    })
    .where(eq(tasks.id, task.id))
    .run();
  announce(task);
}

/**
 * Asked before the reconciler pushes a task's branch at the step to
 * `reviewing`. True: do not push now, a later sweep asks again. Starts the
 * round's one hold, and ends it.
 */
export async function holdForTaskAhead(
  app: FastifyInstance,
  taskId: number,
  project: ProjectRow,
): Promise<boolean> {
  const task = app.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
  if (!task || task.status !== "reviewing" || task.reviewingAt === null) return false;

  if (isAheadHeld(task)) {
    // Already rebased: only the push is owed, and a second rebase would undo it.
    if (task.aheadHoldEndedAt !== null) return false;
    const ahead =
      task.aheadHoldTaskId === null
        ? undefined
        : app.db.select().from(tasks).where(eq(tasks.id, task.aheadHoldTaskId)).get();
    const state = ahead ? (await readAhead(app, ahead, await github(app, project))).state : "stuck";
    const expired = Date.now() - task.aheadHoldStartedAt!.getTime() >= MAX_AHEAD_HOLD_MS;
    if (state === "waiting" && !expired && project.mergeOnApprove) return true;
    await release(app, task, project, state === "merged");
    return false;
  }

  if (heldThisRound(task) || !project.mergeOnApprove) return false;
  // A review that already reads this head must not have it rebased under it. A
  // suggestions round keeps its handle for the carried approval: nothing runs.
  const reviewed = task.reviewSessionId !== null || task.reviewRunId !== null;
  if (reviewed && task.approvalCarriedAt === null) return false;
  // Parked for a human already: nothing to wait out.
  if (task.needsHumanReason !== null || !task.worktreePath) return false;
  const found = await findTaskAhead(app, task, project);
  if (!found) return false;
  const { changes } = app.db
    .update(tasks)
    .set({
      aheadHoldStartedAt: new Date(),
      aheadHoldEndedAt: null,
      aheadHoldTaskId: found.ahead.id,
      aheadHoldNote: holdNote(found.ahead.prNumber!, found.shared),
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "reviewing")))
    .run();
  if (changes === 0) return false;
  app.log.info(
    { taskId: task.id, aheadTaskId: found.ahead.id, files: found.shared },
    "task ahead hold: waiting with the push for an approved task to merge",
  );
  announce(task);
  return true;
}

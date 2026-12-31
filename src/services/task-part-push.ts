// #4621 — what Mullion does on GitHub for the parts of a feature build: puts the
// feature branch on origin before a child is cut from it, pushes a child's
// branch and opens its pull request into the feature branch, notices the merge,
// and deletes the branches nothing needs any more. The rows are in task-parts.ts.
//
// The target is always the task's own branch and the source the branch Mullion
// cut for the child: neither is ever taken from the caller.
import { and, eq, isNull, ne } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, sessions, taskParts, tasks } from "../db/schema.js";
import type { WorkflowChange } from "../shared/types.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { resolveGitHubToken } from "./github-integration.js";
import {
  createPullRequest,
  deleteRemoteBranch,
  findPullRequestByHead,
  getPullRequestByNumber,
  updatePullRequestTitle,
} from "./github-write.js";
import { fetchHostBranch, resolveHostWorktreeTipState, resolveRepoRef } from "./host-git.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { CHILD_BRANCH_PREFIX } from "./session-lifecycle-types.js";
import { resolveSessionHostId } from "./session-host.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { resolveWorkerModel } from "./task-model-resolve.js";
import { commandModelShortFlag } from "./hook-adapters/index.js";
import { extractModelFlag } from "./hook-adapters/shared.js";
import { noteBuiltSubIssues } from "./task-feature-sub-issues.js";
import {
  announceParts,
  findFeatureBuild,
  findHeldPart,
  listTaskParts,
  partSpawnRefusal,
  partsInReview,
  partsWithSpentBranch,
  recordPartPullRequest,
  type TaskPart,
} from "./task-parts.js";
import {
  announceWorkflowHold,
  pushBranchThroughGate,
  type PromoteFailure,
  type PushNotes,
} from "./task-promote.js";
import { createRetryBackoff } from "./task-retry-backoff.js";
import {
  parseWorkflowChange,
  taskHoldStore,
  type WorkflowHoldStore,
} from "./task-workflow-gate.js";
import { readWorktreeTipState } from "./worktree-tip-state.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

// One GitHub or branch operation at a time per key, so two calls for one part
// cannot both find no pull request and both open one.
const lanes = new Map<string, Promise<unknown>>();
function inLane<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (lanes.get(key) ?? Promise.resolve()).then(work, work);
  lanes.set(key, run);
  const done = () => {
    if (lanes.get(key) === run) lanes.delete(key);
  };
  run.then(done, done);
  return run;
}

// ---- The feature branch as a child's base ----

export type ChildBase = { ok: true; baseRef: string } | { ok: false; detail: string };

/** The feature branch as it is on origin, fetched into the clone the child's
 * worktree is cut from. Pushes the orchestrator's commits first. */
function featureBaseFor(app: FastifyInstance, task: TaskRow, project: ProjectRow) {
  return (hostId: string, cwd: string): Promise<ChildBase> =>
    inLane(`task:${task.id}`, async (): Promise<ChildBase> => {
      const branch = task.branchName;
      if (!branch) return { ok: false, detail: "The feature build has no branch yet" };
      const workerHost = resolveTaskWorkerHost(app, task, project);
      const pushed = await pushBranchThroughGate(app, task, project, workerHost);
      if (!pushed.ok) {
        const why = pushed.detail ?? pushed.reason;
        return { ok: false, detail: `The feature branch could not be pushed: ${why}` };
      }
      const fetched = await fetchHostBranch(app, hostId, cwd, branch, pushed.token);
      if (fetched.ok && fetched.value.success) return { ok: true, baseRef: `origin/${branch}` };
      const why = fetched.ok ? fetched.value.error : fetched.detail;
      return { ok: false, detail: `The feature branch could not be fetched: ${why ?? "unknown"}` };
    }).catch((err: unknown): ChildBase => ({
      ok: false,
      detail: `The feature branch could not be prepared: ${errorText(err)}`,
    }));
}

/**
 * What a feature build adds to the launch of one of its orchestrator's children:
 * the base of its worktree, and the part it is given to. `{}` for any other
 * launch. A child with a part always gets a worktree of its own.
 */
export function resolveFeatureChild(
  app: FastifyInstance,
  body: {
    parentSessionId?: number;
    projectId: number;
    isolate?: boolean;
    part?: string;
    command: string;
    model?: string;
  },
):
  | {
      ok: true;
      extra: {
        isolate?: true;
        isolateBase?: ReturnType<typeof featureBaseFor>;
        partId?: number;
        model?: string;
      };
    }
  | { ok: false; detail: string } {
  const { parentSessionId, part: key } = body;
  const task =
    parentSessionId === undefined ? undefined : findFeatureBuild(app.db, parentSessionId);
  if (!task || task.projectId !== body.projectId) {
    return key === undefined
      ? { ok: true, extra: {} }
      : { ok: false, detail: "Only the worker of a feature build can give a child a part of it" };
  }
  if (key === undefined && !body.isolate) return { ok: true, extra: {} };
  const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;
  const isolateBase = featureBaseFor(app, task, project);
  if (key === undefined) return { ok: true, extra: { isolateBase } };
  const part = listTaskParts(app.db, task.id).find((p) => p.key === key);
  if (!part) return { ok: false, detail: `There is no part "${key}" in the plan` };
  const refusal = partSpawnRefusal(app.db, part);
  if (refusal !== null) return { ok: false, detail: refusal };
  // The plan decides, also against a model flag written into the command.
  const flag = extractModelFlag(body.command, commandModelShortFlag(body.command));
  if (body.model !== undefined || flag !== undefined) {
    const detail = `Do not choose a model for part ${key}: set it in the plan (task parts set), and leave it out here`;
    return { ok: false, detail };
  }
  const own = { modelOverride: part.model, body: null };
  const model = resolveWorkerModel(app, body.command, own) ?? undefined;
  return { ok: true, extra: { isolate: true, isolateBase, partId: part.id, model } };
}

// ---- Pushing a part ----

function partHoldStore(app: FastifyInstance, part: TaskPart, task: TaskRow): WorkflowHoldStore {
  const write = (set: Partial<typeof taskParts.$inferInsert>) => {
    app.db.update(taskParts).set(set).where(eq(taskParts.id, part.id)).run();
    announceParts(task);
  };
  return {
    record: (change: WorkflowChange) => {
      const row = app.db.select().from(taskParts).where(eq(taskParts.id, part.id)).get();
      const isNew = parseWorkflowChange(row?.workflowChange ?? null)?.sha !== change.sha;
      if (isNew) write({ workflowChange: JSON.stringify(change) });
      return isNew;
    },
    clear: () => {
      if (part.workflowChange !== null) write({ workflowChange: null });
    },
    approve: (sha) => write({ workflowApprovedSha: sha, workflowChange: null }),
  };
}

/** The task as the gate and the push read it, but for a part's branch and
 * worktree. An approval of the same change on the feature branch covers it. */
function partView(app: FastifyInstance, part: TaskPart, task: TaskRow) {
  if (part.sessionId === null) return null;
  const child = app.db.select().from(sessions).where(eq(sessions.id, part.sessionId)).get();
  if (!child?.cwd) return null;
  const view: TaskRow = {
    ...task,
    worktreePath: child.cwd,
    branchName: part.branch,
    prNumber: part.prNumber,
    workflowChange: part.workflowChange,
    workflowApprovedSha: part.workflowApprovedSha ?? task.workflowApprovedSha,
  };
  return { view, hostId: resolveSessionHostId(app, child) };
}

/** What the operator's workflow approval is about: the task's own branch, or
 * else the part that is held. */
export function resolveWorkflowHold(app: FastifyInstance, task: TaskRow, project: ProjectRow) {
  const own = {
    task,
    hostId: resolveTaskWorkerHost(app, task, project),
    store: taskHoldStore(app, task),
    part: undefined as TaskPart | undefined,
  };
  if (task.workflowChange !== null || !task.featureMode) return own;
  const part = findHeldPart(app, task.id);
  const seen = part && partView(app, part, task);
  if (!seen) return own;
  return { task: seen.view, hostId: seen.hostId, store: partHoldStore(app, part, task), part };
}

export type PartPushOutcome =
  | { ok: true; prUrl: string; prNumber: number }
  | (Omit<PromoteFailure, "reason"> & { reason: PromoteFailure["reason"] | "part-closed" });

const closed = (detail: string): PartPushOutcome => ({ ok: false, reason: "part-closed", detail });

/** Pushes a part's branch and opens its pull request, or updates the one it has. */
export function pushPart(
  app: FastifyInstance,
  partId: number,
  title: string,
): Promise<PartPushOutcome> {
  return inLane(`part:${partId}`, async () => {
    const row = app.db
      .select({ part: taskParts, task: tasks, project: projects })
      .from(taskParts)
      .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .where(and(eq(taskParts.id, partId), isNull(tasks.mergedAt)))
      .get();
    if (!row) return closed("The part no longer exists");
    const { part, task, project } = row;
    if (part.state !== "working" && part.state !== "review") {
      return closed(`Part ${part.key} is ${part.state}`);
    }
    const seen = partView(app, part, task);
    const { branch } = part;
    // The prefix alone rules out the default branch and every task's branch.
    if (!seen || !task.branchName || !branch?.startsWith(CHILD_BRANCH_PREFIX)) {
      return { ok: false, reason: "no-worktree", detail: "The part has no worktree of its own" };
    }
    // The workflow gate reads the worktree's HEAD, the push sends the branch.
    const { hostId } = seen;
    const cwd = seen.view.worktreePath!;
    const tip =
      hostId === LOCAL_HOST_ID
        ? { ok: true as const, value: await readWorktreeTipState(cwd, branch) }
        : await resolveHostWorktreeTipState(app, hostId, cwd, branch);
    if (!tip.ok) {
      const detail = `Could not read the worktree: ${tip.detail}`;
      return { ok: false, reason: "no-worktree", detail };
    }
    if (tip.value.headSha === null || tip.value.headSha !== tip.value.branchSha) {
      const detail = `The worktree is not on ${branch}. Check that branch out with your commits on it`;
      return { ok: false, reason: "no-worktree", detail };
    }
    app.db.update(taskParts).set({ prTitle: title }).where(eq(taskParts.id, part.id)).run();
    try {
      return await pushAndOpen(app, { part, task, project, title, branch, ...seen });
    } catch (err) {
      // An answer may have been lost: the next call finds the pull request by
      // its head before it opens one.
      return { ok: false, reason: "pr-create-failed", detail: errorText(err) };
    }
  });
}

async function pushAndOpen(
  app: FastifyInstance,
  opts: {
    part: TaskPart;
    task: TaskRow;
    project: ProjectRow;
    title: string;
    branch: string;
    view: TaskRow;
    hostId: string;
  },
): Promise<PartPushOutcome> {
  const { part, task, project, title, branch } = opts;
  // Before the push: one to a merged part's branch would bring it back.
  if (part.prNumber !== null) {
    const pr = await readPartPr(app, project, part.prNumber);
    if (pr?.merged) {
      markPartMerged(app, part, task);
      return closed(`Part ${part.key} is already merged (#${part.prNumber})`);
    }
    if (pr?.state === "closed") {
      return closed(`Pull request #${part.prNumber} was closed without being merged`);
    }
  }
  const store = partHoldStore(app, part, task);
  const notes: PushNotes = {
    // The child is told, and passes it on: nothing here is about the task's PR.
    syncError: () => undefined,
    hold: (change) => {
      if (store.record(change)) announceWorkflowHold(app, task);
    },
    clearHold: store.clear,
    pushed: () => undefined,
    diverged: async () => undefined,
  };
  const pushed = await pushBranchThroughGate(app, opts.view, project, opts.hostId, notes);
  if (!pushed.ok) return pushed;

  const { owner, repo } = pushed.repoRef;
  const { token } = pushed;
  const base = task.branchName!;
  const findOpen = async () => {
    const pr = await findPullRequestByHead(token, owner, repo, `${owner}:${branch}`);
    return pr?.baseRef === base ? pr : null;
  };
  let pr = await findOpen();
  if (pr && pr.title !== title) {
    await updatePullRequestTitle(token, owner, repo, pr.number, title);
  }
  if (!pr) {
    const epic = task.issueNumber === null ? "a feature build" : `#${task.issueNumber}`;
    const issue = part.issueNumber === null ? "" : ` It builds #${part.issueNumber}.`;
    const body = `Part \`${part.key}\` of ${epic}: ${part.title}.${issue}\n\n---\nOpened by Mullion Task Master.`;
    try {
      const made = { title, head: branch, base, body, draft: false };
      const opened = await createPullRequest(token, owner, repo, made);
      pr = { ...opened, draft: false, title };
    } catch (err) {
      pr = await findOpen().catch(() => null);
      if (!pr) throw err;
    }
  }
  recordPartPullRequest(app, part.id, { number: pr.number, url: pr.htmlUrl });
  announceParts(task);
  return { ok: true, prUrl: pr.htmlUrl, prNumber: pr.number };
}

// ---- After the merge ----

/** For a feature whose own pull request has merged, which the sweep below no
 * longer covers: the parts GitHub merged but no pass has recorded. Throws when
 * one cannot be read. */
export async function settlePartsBeforeFinish(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<void> {
  for (const part of listTaskParts(app.db, task.id)) {
    if (part.state !== "review" || part.prNumber === null) continue;
    const pr = await readPartPr(app, project, part.prNumber);
    if (!pr) throw new Error(`Could not read pull request #${part.prNumber}`);
    if (pr.merged) markPartMerged(app, part, task);
  }
}

async function readPartPr(app: FastifyInstance, project: ProjectRow, prNumber: number) {
  const ref = await resolveRepoRef(app, project);
  const token = ref && (await resolveGitHubToken(app, ref, "read"));
  return token ? getPullRequestByNumber(token, ref.owner, ref.repo, prNumber) : null;
}

// The webhook and the sweep can both report one merge; the second changes nothing.
function markPartMerged(app: FastifyInstance, part: TaskPart, task: TaskRow): void {
  const before = listTaskParts(app.db, task.id);
  const { changes } = app.db
    .update(taskParts)
    .set({ state: "merged", workflowChange: null })
    .where(and(eq(taskParts.id, part.id), ne(taskParts.state, "merged")))
    .run();
  if (changes === 0) return;
  announceParts(task);
  noteBuiltSubIssues(app, task, before);
}

/** The `pull_request` webhook's shortcut to what the sweep finds. */
export function notePartPrMerged(app: FastifyInstance, projectId: number, prNumber: number): void {
  for (const { part, task } of partsInReview(app)) {
    if (task.projectId === projectId && part.prNumber === prNumber) {
      markPartMerged(app, part, task);
    }
  }
}

const SWEEP_MS = 2 * 60_000;
const checkedAt = new Map<number, number>();
const branchDeletes = createRetryBackoff<number>({
  ttlMs: 60_000,
  maxTtlMs: 60 * 60_000,
  maxEntries: 500,
});

/** Asks GitHub which parts in review were merged, each at most every `minAgeMs`. */
export async function settleMergedParts(
  app: FastifyInstance,
  { taskId, minAgeMs = SWEEP_MS }: { taskId?: number; minAgeMs?: number } = {},
): Promise<void> {
  const rows = partsInReview(app, taskId);
  if (taskId === undefined) {
    const live = new Set(rows.map(({ part }) => part.id));
    for (const id of checkedAt.keys()) if (!live.has(id)) checkedAt.delete(id);
  }
  for (const { part, task } of rows) {
    if (Date.now() - (checkedAt.get(part.id) ?? 0) < minAgeMs) continue;
    const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;
    if (await isProjectGitHubPaused(app, project, "read")) continue;
    checkedAt.set(part.id, Date.now());
    try {
      const pr = await readPartPr(app, project, part.prNumber!);
      if (pr?.merged) markPartMerged(app, part, task);
    } catch (err) {
      app.log.warn({ err, taskId: task.id, part: part.key }, "task parts: could not read the PR");
    }
  }
}

/** The reconciler's pass: merged parts, then the branches nothing needs. */
export async function processTaskParts(app: FastifyInstance): Promise<void> {
  await settleMergedParts(app);
  for (const { part, task } of partsWithSpentBranch(app)) {
    if (!branchDeletes.shouldAttempt(part.id, Date.now())) continue;
    const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;
    if (await isProjectGitHubPaused(app, project)) continue;
    branchDeletes.record(part.id, Date.now());
    if (!(await deletePartBranches(app, project, [part.branch!]))) continue;
    branchDeletes.clear(part.id);
    app.db
      .update(taskParts)
      .set({ branchDeletedAt: new Date() })
      .where(eq(taskParts.id, part.id))
      .run();
  }
}

/** The branches of a task's parts that are still on origin. Read before the
 * task's row is deleted, which takes its parts along. */
export function listPartBranches(app: FastifyInstance, taskId: number): string[] {
  return listTaskParts(app.db, taskId).flatMap((part) =>
    part.branch !== null && part.branchDeletedAt === null ? [part.branch] : [],
  );
}

/** Deletes them on origin, which closes a pull request that is still open. */
export async function deletePartBranches(
  app: FastifyInstance,
  project: ProjectRow,
  branches: string[],
): Promise<boolean> {
  const spent = branches.filter((branch) => branch.startsWith(CHILD_BRANCH_PREFIX));
  if (spent.length === 0) return true;
  try {
    const ref = await resolveRepoRef(app, project);
    const token = ref && (await resolveGitHubToken(app, ref, "write"));
    if (!token) return false;
    for (const branch of spent) await deleteRemoteBranch(token, ref.owner, ref.repo, branch);
    return true;
  } catch (err) {
    app.log.warn({ err, branches: spent }, "task parts: could not delete a branch on origin");
    return false;
  }
}

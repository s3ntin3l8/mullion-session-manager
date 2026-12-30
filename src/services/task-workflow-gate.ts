// Workflow-change approval gate for Task Master pushes.
//
// A task branch that edits `.github/workflows/` can change what CI runs with
// repository secrets, so it is not pushed under the GitHub App's ordinary
// token (which never carries `workflows: write` — github-app.ts's
// WRITE_PERMISSIONS). Instead the push is HELD until an operator approves
// the specific head commit, and only then is a one-off elevated token minted
// (github-integration.ts's resolveWorkflowWriteToken). A later head keeps the
// approval only while its workflow change against base is verifiably the one
// approved (approvalStillCovers); any other change voids it.
//
// This module is the enforcement, not GitHub. Only an App installation token
// is refused by GitHub for lacking `workflows`; the shared PAT/OAuth fallback
// (resolveGitHubToken) may carry the `workflow` scope and would push a workflow
// edit unchallenged. So anything this module cannot positively verify as free
// of workflow changes is `unverified` and waits, rather than reading as clear.
import type { FastifyInstance } from "fastify";
import { eq, isNotNull, and } from "drizzle-orm";
import { projects, taskParts, tasks } from "../db/schema.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { createRetryBackoff } from "./task-retry-backoff.js";
import { CHILD_BRANCH_PREFIX } from "./session-lifecycle-types.js";
import {
  getDiffStats,
  getDefaultBaseRef,
  fetchOriginForGate,
  branchExistsOnOrigin,
  getUpstreamWorkflowFiles,
} from "./git-diff.js";
import {
  listWorkflowFilesDifferingFromBase,
  workflowChangeStillMatches,
  workflowDiffAt,
  type WorkflowDiff,
} from "./git-workflow-approval.js";
import { resolveCommitSha } from "./git-refs.js";
import { resolveHostGitLog } from "./host-git.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { getRemoteHostClient } from "./remote-host-client.js";
import type { WorkflowChange } from "../shared/types.js";
export type { WorkflowChange } from "../shared/types.js";

type TaskRow = typeof tasks.$inferSelect;

export type WorkflowGate =
  /** Verified: nothing under `.github/workflows/` changed. */
  | { kind: "clear" }
  /** The changed files could not be read (a diff timeout, no base ref, an
   * unreachable host, an agent build that predates the gate). Never treated
   * as clear: the push waits and is retried, with no operator action. */
  | { kind: "unverified"; detail: string }
  /** The operator approved this head commit, or an earlier one whose
   * workflow change against base is identical. */
  | { kind: "approved"; sha: string }
  /** Workflow files changed and no approval covers the current head. */
  | { kind: "held"; change: WorkflowChange }
  /** The branch changes no workflow file itself, but it is behind a default
   * branch that did since their merge-base. GitHub compares the pushed tip of a
   * NEW branch with the default branch, so it reads the missing upstream
   * workflow changes as this push changing workflows and refuses it. The
   * branch is rebased onto `base` (`origin/<default>`) before the push. */
  | { kind: "behind-workflows"; base: string; files: string[] };

export function parseWorkflowChange(raw: string | null): WorkflowChange | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<WorkflowChange>;
    if (typeof v.sha === "string" && Array.isArray(v.files)) {
      return { sha: v.sha, files: v.files.filter((f): f is string => typeof f === "string") };
    }
  } catch {
    // fall through — a corrupt value reads as "nothing waiting"
  }
  return null;
}

/** Start of every `unverified` detail, so a later hold can recognise (and
 * drop) a banner this gate wrote without touching other sync errors. */
export const WORKFLOW_UNVERIFIED_PREFIX =
  "Could not verify whether this branch changes .github/workflows/";

/** Why the changed files could not be read. */
type WorkflowFilesUnknown = "no-base" | "host";

/** What the gate read from the host that owns the worktree. */
interface WorkflowListing {
  /** Workflow files the branch changes against the default base. */
  files: string[];
  /** The default base ref, and the workflow files it changed since the merge
   * with HEAD. Null when the host could not report them (an agent build
   * without the fetch option, a failed diff): the gate then behaves as it did
   * before it looked at the upstream side. */
  upstream: { base: string; files: string[] } | null;
}

/** Workflow files the task's branch changes against the repo's default
 * base, read fresh (never the 5 s diff-stat cache) after fetching the default
 * branch, or why they could not be read. "Unknown" is deliberately distinct
 * from `[]` (verified none). A failed fetch is logged and the gate reads the
 * ref the clone already had: it must not fail a promotion by itself. */
async function listWorkflowFiles(
  app: FastifyInstance,
  cwd: string,
  hostId: string,
  branch: string | null,
): Promise<WorkflowListing | WorkflowFilesUnknown> {
  if (hostId === LOCAL_HOST_ID) {
    const fetched = await fetchOriginForGate(cwd);
    if (!fetched) {
      app.log.warn({ cwd }, "workflow gate: fetching origin failed, gating on the cached ref");
    }
    // No base ref -> no branch diff to inspect (`git diff HEAD` of a clean
    // tree is empty whatever the branch holds), so that is "unknown", not "none".
    const base = await getDefaultBaseRef(cwd, { fresh: true });
    if (base === null) return "no-base";
    const stats = await getDiffStats(cwd, base, { fresh: true });
    if (!stats?.workflowFiles) return "host";
    // Filter out workflow files whose content at HEAD is already identical to
    // the freshly fetched default branch tip (e.g. cherry-picked or merged
    // independently). Skip when fetch failed so a stale cached ref can only
    // preserve a hold, never clear one.
    let workflowFiles = stats.workflowFiles;
    if (fetched && workflowFiles.length > 0) {
      const differing = await listWorkflowFilesDifferingFromBase(cwd, base, "HEAD");
      if (differing === null) return "host";
      const differingSet = new Set(differing);
      workflowFiles = workflowFiles.filter((f) => differingSet.has(f));
    }
    // A failed fetch leaves today's behaviour: the cached ref is not trusted
    // to say the default branch changed workflows, so no rebase is proposed.
    // GitHub's refusal is the new-branch check: a branch already on origin is
    // never rebased, so its upstream delta is not looked at.
    // An unanswerable branch check (`null`) proposes nothing, like a failed fetch.
    const upstream =
      fetched &&
      workflowFiles.length === 0 &&
      (!branch || (await branchExistsOnOrigin(cwd, branch)) === false)
        ? await getUpstreamWorkflowFiles(cwd, base)
        : null;
    return {
      files: workflowFiles,
      upstream: upstream === null ? null : { base, files: upstream },
    };
  }
  try {
    const res = await getRemoteHostClient(app, hostId).git.diffStats(cwd, "AUTO", {
      fresh: true,
      fetch: true,
      ...(branch ? { branch } : {}),
    });
    const { stats, baseResolved, strictHistory } = res;
    if (res.fetched === false) {
      app.log.warn(
        { cwd, hostId },
        "workflow gate: fetching origin failed, gating on the cached ref",
      );
    }
    // `strictHistory` is the agent's capability advertisement (#3717), not a
    // change in enforcement: a build from before #3718 honors replace refs,
    // grafts and the commit-graph, so a forged `.git` there can hide or
    // understate a workflow edit, and the primary cannot tell such a build
    // from a #3718-era one (which reads strictly but predates the flag). An
    // unflagged listing therefore proves nothing either way — not "clear", and
    // not a file list an approval could rest on — and reads as unknown
    // (retried, with "update the host agent").
    if (strictHistory !== true) return "host";
    // Same rule as the local branch: an unresolvable base made the host diff
    // `HEAD`, whose EMPTY result must not read as "no workflow changes". A
    // non-empty list is a real workflow edit whatever the base, so it still
    // holds (and shows the Approve panel). The flag must be positively `true`
    // for an empty list to count.
    if (baseResolved !== true && !stats?.workflowFiles?.length) {
      return baseResolved === false ? "no-base" : "host";
    }
    if (!stats?.workflowFiles) return "host";
    // Older host agents return an unfiltered merge-base workflow list that may
    // include files already identical on the default branch. Only trust a
    // non-empty list when the agent advertises `workflowFilesAgainstBase` (or
    // when fetch failed, where the pre-filter list is intentionally kept).
    if (
      res.fetched !== false &&
      stats.workflowFiles.length > 0 &&
      res.workflowFilesAgainstBase !== true
    ) {
      return "host";
    }
    // An agent that predates `branch` never answers `branchOnOrigin`: with a
    // branch to check, only an explicit `false` lets its delta count.
    const upstream =
      res.fetched !== false &&
      (!branch || res.branchOnOrigin === false) &&
      typeof res.baseRef === "string" &&
      Array.isArray(res.upstreamWorkflowFiles)
        ? {
            base: res.baseRef,
            files: res.upstreamWorkflowFiles.filter((f): f is string => typeof f === "string"),
          }
        : null;
    return { files: stats.workflowFiles, upstream };
  } catch {
    return "host";
  }
}

/** The worktree's current head commit on whichever host owns it. */
async function resolveHeadSha(
  app: FastifyInstance,
  cwd: string,
  hostId: string,
): Promise<string | null> {
  if (hostId === LOCAL_HOST_ID) return resolveCommitSha(cwd, "HEAD");
  const result = await resolveHostGitLog(app, hostId, cwd, { skip: 0, limit: 1, scope: "head" });
  if (!result.ok || result.value.forbidden) return null;
  return result.value.value?.[0]?.sha ?? null;
}

/**
 * Whether an approval given for `approvedSha` still covers `headSha`: the
 * branch's workflow change against base is verifiably the one approved
 * (git-workflow-approval.ts's workflowChangeStillMatches, run on the host
 * that owns the worktree). A remote host answers only from an agent build
 * with the strict route; an older agent (404), an unreachable host or any
 * answer but a literal `true` keeps the per-commit rule (held).
 */
async function approvalStillCovers(
  app: FastifyInstance,
  cwd: string,
  hostId: string,
  approvedSha: string,
  headSha: string,
): Promise<boolean> {
  if (hostId === LOCAL_HOST_ID) return workflowChangeStillMatches(cwd, approvedSha, headSha);
  try {
    const res = await getRemoteHostClient(app, hostId).git.workflowApprovalCovers(
      cwd,
      approvedSha,
      headSha,
    );
    return res?.covers === true;
  } catch {
    return false;
  }
}

/** The workflow patch of the held commit `sha`, from the host that owns the
 * worktree, or null when it could not be read (including an agent build
 * without the route). */
export async function readWorkflowDiff(
  app: FastifyInstance,
  cwd: string,
  hostId: string,
  sha: string,
): Promise<WorkflowDiff | null> {
  if (hostId === LOCAL_HOST_ID) return workflowDiffAt(cwd, sha);
  try {
    const res = await getRemoteHostClient(app, hostId).git.workflowDiff(cwd, sha);
    return typeof res?.patch === "string"
      ? { patch: res.patch, truncated: res.truncated === true }
      : null;
  } catch (err) {
    app.log.warn({ err, cwd, hostId }, "workflow gate: reading the held diff failed");
    return null;
  }
}

/**
 * Decides whether this task's branch may be pushed with the ordinary token.
 * An undeterminable head SHA with workflow changes present is `held` with an
 * empty sha: nothing can match it, so it can never be approved by accident.
 * An unreadable file list is `unverified`, never `clear`.
 */
export async function evaluateWorkflowGate(
  app: FastifyInstance,
  task: TaskRow,
  hostId: string,
): Promise<WorkflowGate> {
  if (!task.worktreePath) return { kind: "clear" };
  const listing = await listWorkflowFiles(app, task.worktreePath, hostId, task.branchName);
  if (listing === "no-base") {
    return {
      kind: "unverified",
      detail: `${WORKFLOW_UNVERIFIED_PREFIX} — the repository has no origin/main or origin/master ref to diff against (fetch the remote; retrying)`,
    };
  }
  if (listing === "host") {
    return {
      kind: "unverified",
      detail: `${WORKFLOW_UNVERIFIED_PREFIX} — the diff could not be read on its host (retrying; update the host agent if this persists)`,
    };
  }
  const { files, upstream } = listing;
  if (files.length === 0) {
    if (upstream && upstream.files.length > 0) {
      return { kind: "behind-workflows", base: upstream.base, files: upstream.files };
    }
    return { kind: "clear" };
  }
  const sha = (await resolveHeadSha(app, task.worktreePath, hostId)) ?? "";
  const approved = task.workflowApprovedSha;
  if (sha !== "" && approved) {
    if (sha === approved) return { kind: "approved", sha };
    // The head moved on since the approval (a review fix, say). The approval
    // still covers it when the branch's workflow change is verifiably the
    // one the operator approved; anything unverifiable stays held.
    if (await approvalStillCovers(app, task.worktreePath, hostId, approved, sha)) {
      return { kind: "approved", sha };
    }
  }
  // #4826 — a feature branch is also covered by the approval of one of its
  // parts, when its change is identical; it is then the task's own approval.
  if (sha !== "" && task.featureMode && !task.branchName?.startsWith(CHILD_BRANCH_PREFIX)) {
    const parts = app.db.select().from(taskParts).where(eq(taskParts.taskId, task.id)).all();
    for (const { workflowApprovedSha: seen } of parts) {
      if (seen && (await approvalStillCovers(app, task.worktreePath, hostId, seen, sha))) {
        taskHoldStore(app, task).approve(sha);
        return { kind: "approved", sha };
      }
    }
  }
  return { kind: "held", change: { sha, files } };
}

/**
 * Records the hold on the task row so the board and drawer can show it.
 * Returns whether this is a NEW hold (a different head commit than the one
 * already recorded): the push is retried on every sweep tick, and only the
 * first sighting of a head is worth telling the operator about.
 */
export function recordWorkflowHold(
  app: FastifyInstance,
  taskId: number,
  change: WorkflowChange,
): boolean {
  const previous = app.db
    .select({ workflowChange: tasks.workflowChange })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  const isNew = parseWorkflowChange(previous?.workflowChange ?? null)?.sha !== change.sha;
  app.db
    .update(tasks)
    .set({ workflowChange: JSON.stringify(change), updatedAt: new Date() })
    .where(eq(tasks.id, taskId))
    .run();
  return isNew;
}

/** Drops a hold that no longer applies (the workflow edit was removed). */
export function clearWorkflowHold(app: FastifyInstance, task: TaskRow): void {
  if (!task.workflowChange) return;
  app.db
    .update(tasks)
    .set({ workflowChange: null, updatedAt: new Date() })
    .where(eq(tasks.id, task.id))
    .run();
}

/** Where a hold and its approval are kept: the task's row, or a part's (#4621). */
export interface WorkflowHoldStore {
  /** True for a head not seen held before. */
  record(change: WorkflowChange): boolean;
  clear(): void;
  approve(sha: string): void;
}

export function taskHoldStore(app: FastifyInstance, task: TaskRow): WorkflowHoldStore {
  return {
    record: (change) => recordWorkflowHold(app, task.id, change),
    clear: () => clearWorkflowHold(app, task),
    approve: (sha) => {
      app.db
        .update(tasks)
        .set({ workflowApprovedSha: sha, workflowChange: null, updatedAt: new Date() })
        .where(eq(tasks.id, task.id))
        .run();
    },
  };
}

export type ApproveWorkflowResult =
  | { ok: true; sha: string }
  | { ok: false; reason: "nothing-held" | "stale" | "unreadable"; change?: WorkflowChange };

/**
 * Approves the held change. The operator saw the file list for `change.sha`;
 * if the branch has moved on since, the approval is refused (`stale`) with the
 * fresh change recorded, so a commit made between viewing and clicking can
 * never ride along on an approval given for different content.
 */
export async function approveWorkflowChange(
  app: FastifyInstance,
  task: TaskRow,
  hostId: string,
  expectedSha: string,
  store: WorkflowHoldStore = taskHoldStore(app, task),
): Promise<ApproveWorkflowResult> {
  const held = parseWorkflowChange(task.workflowChange);
  if (!held) return { ok: false, reason: "nothing-held" };
  const gate = await evaluateWorkflowGate(app, task, hostId);
  if (gate.kind === "unverified") return { ok: false, reason: "unreadable" };
  if (gate.kind === "clear" || gate.kind === "behind-workflows") {
    // Nothing of the branch's own is held; a behind branch is rebased before its first push.
    store.clear();
    return { ok: false, reason: "nothing-held" };
  }
  if (gate.kind === "approved") {
    store.clear();
    if (gate.sha !== expectedSha) {
      return { ok: false, reason: "stale", change: { sha: gate.sha, files: [] } };
    }
    return { ok: true, sha: gate.sha };
  }
  const { change } = gate;
  if (change.sha === "") return { ok: false, reason: "unreadable", change };
  if (change.sha !== expectedSha || (held.sha !== "" && held.sha !== change.sha)) {
    // Deliberately not announced: this is the operator's own approval click
    // finding the branch moved, so they are already looking at it (the push
    // path, task-promote.ts's holdWorkflowChange, announces a new hold).
    store.record(change);
    return { ok: false, reason: "stale", change };
  }
  store.approve(change.sha);
  return { ok: true, sha: change.sha };
}

const MAX_HELD_WORKFLOW_CHECKS_PER_SWEEP = 20;
const SAME_HEAD_RECHECK_TTL_MS = 60_000;
const heldWorkflowRecheckBackoff = createRetryBackoff<number>({
  ttlMs: SAME_HEAD_RECHECK_TTL_MS,
  maxTtlMs: SAME_HEAD_RECHECK_TTL_MS,
  maxEntries: 500,
});

/** Re-checks held workflow approvals on every reconciler tick: whenever the
 * branch head has moved (commit, push, rebase) it re-evaluates immediately
 * against the freshly fetched default branch; for an unchanged head it
 * re-checks on a flat 60 s interval in case the default branch moved. Clears
 * the hold when the branch no longer edits `.github/workflows/` (or is already
 * approved), updates it to the new head when it still edits workflows, and
 * leaves it untouched when verification is `unverified`. */
export async function reconcileHeldWorkflowChanges(app: FastifyInstance): Promise<void> {
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(isNotNull(tasks.workflowChange), isNotNull(tasks.worktreePath)))
    .all();
  if (rows.length === 0) return;

  const byHost = new Map<string, typeof rows>();
  for (const row of rows) {
    const hostId = resolveTaskWorkerHost(app, row.task, row.project);
    const group = byHost.get(hostId) ?? [];
    group.push(row);
    byHost.set(hostId, group);
  }

  const now = Date.now();
  let checked = 0;
  await Promise.all(
    [...byHost.entries()].map(async ([hostId, hostRows]) => {
      for (const { task } of hostRows) {
        if (checked >= MAX_HELD_WORKFLOW_CHECKS_PER_SWEEP) return;
        const held = parseWorkflowChange(task.workflowChange);
        if (!held) {
          clearWorkflowHold(app, task);
          continue;
        }
        const headSha = task.worktreePath
          ? await resolveHeadSha(app, task.worktreePath, hostId)
          : null;
        const headChanged = headSha !== null && headSha !== held.sha;
        if (!headChanged && !heldWorkflowRecheckBackoff.shouldAttempt(task.id, now)) continue;
        checked++;
        heldWorkflowRecheckBackoff.record(task.id, now);

        const gate = await evaluateWorkflowGate(app, task, hostId);
        if (gate.kind === "clear" || gate.kind === "behind-workflows" || gate.kind === "approved") {
          clearWorkflowHold(app, task);
          heldWorkflowRecheckBackoff.clear(task.id);
        } else if (gate.kind === "held" && gate.change.sha !== held.sha) {
          recordWorkflowHold(app, task.id, gate.change);
        }
      }
    }),
  );
}

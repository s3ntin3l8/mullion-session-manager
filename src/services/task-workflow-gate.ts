// Workflow-change approval gate for Task Master pushes.
//
// A task branch that edits `.github/workflows/` can change what CI runs with
// repository secrets, so it is not pushed under the GitHub App's ordinary
// token (which never carries `workflows: write` — github-app.ts's
// WRITE_PERMISSIONS). Instead the push is HELD until an operator approves
// the specific head commit, and only then is a one-off elevated token minted
// (github-integration.ts's resolveWorkflowWriteToken). A later commit keeps
// the approval only while it leaves `.github/workflows/` untouched (verified
// by diffing from the approved commit); one that edits a workflow voids it.
//
// This module is the enforcement, not GitHub. Only an App installation token
// is refused by GitHub for lacking `workflows`; the shared PAT/OAuth fallback
// (resolveGitHubToken) may carry the `workflow` scope and would push a workflow
// edit unchallenged. So anything this module cannot positively verify as free
// of workflow changes is `unverified` and waits, rather than reading as clear.
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { tasks } from "../db/schema.js";
import { getDiffStats, getDefaultBaseRef } from "./git-diff.js";
import { isAncestorOf, resolveCommitSha } from "./git-refs.js";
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
  /** The operator approved this head commit, or an ancestor of it with
   * identical `.github/workflows/` content. */
  | { kind: "approved"; sha: string }
  /** Workflow files changed and no approval covers the current head. */
  | { kind: "held"; change: WorkflowChange };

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

/** Workflow files the task's branch changes against the repo's default
 * base, read fresh (never the 5 s diff-stat cache), or why they could not be
 * read. "Unknown" is deliberately distinct from `[]` (verified none). */
async function listWorkflowFiles(
  app: FastifyInstance,
  cwd: string,
  hostId: string,
): Promise<string[] | WorkflowFilesUnknown> {
  if (hostId === LOCAL_HOST_ID) {
    // No base ref -> no branch diff to inspect (`git diff HEAD` of a clean
    // tree is empty whatever the branch holds), so that is "unknown", not "none".
    const base = getDefaultBaseRef(cwd, { fresh: true });
    if (base === null) return "no-base";
    const stats = await getDiffStats(cwd, base, { fresh: true });
    return stats?.workflowFiles ?? "host";
  }
  try {
    const { stats, baseResolved } = await getRemoteHostClient(app, hostId).git.diffStats(
      cwd,
      "AUTO",
      { fresh: true },
    );
    // Same rule as the local branch: an unresolvable base made the host diff
    // `HEAD`, whose EMPTY result must not read as "no workflow changes". A
    // non-empty list is a real workflow edit whatever the base, so it still
    // holds (and shows the Approve panel). The flag must be positively `true`
    // for an empty list to count: a host agent that predates it omits the key,
    // and that skew reads as unknown (retried, with "update the host agent").
    if (baseResolved !== true && !stats?.workflowFiles?.length) {
      return baseResolved === false ? "no-base" : "host";
    }
    return stats?.workflowFiles ?? "host";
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

/** How far back a remote worktree's history is searched for the approved
 * commit. A head further ahead than this is held (re-approval, the old rule). */
const REMOTE_APPROVAL_WINDOW = 200;

/** Whether `approvedSha` is an ancestor of `headSha`, on the owning host.
 * Anything unreadable is false. */
async function descendsFrom(
  app: FastifyInstance,
  cwd: string,
  hostId: string,
  approvedSha: string,
  headSha: string,
): Promise<boolean> {
  if (hostId === LOCAL_HOST_ID) return isAncestorOf(cwd, approvedSha, headSha);
  const result = await resolveHostGitLog(app, hostId, cwd, {
    skip: 0,
    limit: REMOTE_APPROVAL_WINDOW,
    scope: "head",
  });
  if (!result.ok || result.value.forbidden) return false;
  const shas = (result.value.value ?? []).map((c) => c.sha);
  // The log must still lead with the head the gate is deciding on: a commit
  // landing between the two reads is decided on its own next evaluation.
  return shas[0] === headSha && shas.includes(approvedSha);
}

/** True only when the head descends from the approved commit AND
 * `<approvedSha>...HEAD` is positively verified to change nothing under
 * `.github/workflows/`. The ancestry check matters: the three-dot diff runs
 * from the merge-base, so for a head that does NOT descend from the approved
 * commit (a reset below it, a rebase) an empty diff would say nothing about
 * whether its workflow files match what the operator approved. */
async function workflowsUnchangedSince(
  app: FastifyInstance,
  cwd: string,
  hostId: string,
  approvedSha: string,
  headSha: string,
): Promise<boolean> {
  try {
    if (!(await descendsFrom(app, cwd, hostId, approvedSha, headSha))) return false;
    const stats =
      hostId === LOCAL_HOST_ID
        ? await getDiffStats(cwd, approvedSha, { fresh: true })
        : (await getRemoteHostClient(app, hostId).git.diffStats(cwd, approvedSha, { fresh: true }))
            .stats;
    return Array.isArray(stats?.workflowFiles) && stats.workflowFiles.length === 0;
  } catch {
    return false;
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
  const files = await listWorkflowFiles(app, task.worktreePath, hostId);
  if (files === "no-base") {
    return {
      kind: "unverified",
      detail: `${WORKFLOW_UNVERIFIED_PREFIX} — the repository has no origin/main or origin/master ref to diff against (fetch the remote; retrying)`,
    };
  }
  if (files === "host") {
    return {
      kind: "unverified",
      detail: `${WORKFLOW_UNVERIFIED_PREFIX} — the diff could not be read on its host (retrying; update the host agent if this persists)`,
    };
  }
  if (files.length === 0) return { kind: "clear" };
  const sha = (await resolveHeadSha(app, task.worktreePath, hostId)) ?? "";
  const approved = task.workflowApprovedSha;
  if (sha !== "" && approved) {
    if (sha === approved) return { kind: "approved", sha };
    // The head moved on since the approval (a review fix, say). The approval
    // still covers it when no commit since touched `.github/workflows/`: the
    // workflow files are then exactly what the operator approved. Anything
    // that cannot be verified (a head that no longer descends from it after a
    // reset or rebase, a host error) keeps the old rule: held.
    if (await workflowsUnchangedSince(app, task.worktreePath, hostId, approved, sha)) {
      return { kind: "approved", sha };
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
): Promise<ApproveWorkflowResult> {
  const held = parseWorkflowChange(task.workflowChange);
  if (!held) return { ok: false, reason: "nothing-held" };
  const gate = await evaluateWorkflowGate(app, task, hostId);
  if (gate.kind === "unverified") return { ok: false, reason: "unreadable" };
  if (gate.kind === "clear") {
    clearWorkflowHold(app, task);
    return { ok: false, reason: "nothing-held" };
  }
  if (gate.kind === "approved") {
    clearWorkflowHold(app, task);
    return { ok: true, sha: gate.sha };
  }
  const { change } = gate;
  if (change.sha === "") return { ok: false, reason: "unreadable", change };
  if (change.sha !== expectedSha) {
    // Deliberately not announced: this is the operator's own approval click
    // finding the branch moved, so they are already looking at it (the push
    // path, task-promote.ts's holdWorkflowChange, announces a new hold).
    recordWorkflowHold(app, task.id, change);
    return { ok: false, reason: "stale", change };
  }
  app.db
    .update(tasks)
    .set({ workflowApprovedSha: change.sha, workflowChange: null, updatedAt: new Date() })
    .where(eq(tasks.id, task.id))
    .run();
  return { ok: true, sha: change.sha };
}

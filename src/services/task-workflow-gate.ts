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
import { eq } from "drizzle-orm";
import { tasks } from "../db/schema.js";
import { getDiffStats, getDefaultBaseRef } from "./git-diff.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GIT_NO_AUTO_GC, GIT_STRICT_HISTORY, GIT_STRICT_HISTORY_ENV, gitEnv } from "./git-env.js";
import { resolveCommitSha } from "./git-refs.js";
import { resolveHostGitLog } from "./host-git.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { getRemoteHostClient } from "./remote-host-client.js";
import type { WorkflowChange } from "../shared/types.js";
export type { WorkflowChange } from "../shared/types.js";

type TaskRow = typeof tasks.$inferSelect;

const execFileAsync = promisify(execFile);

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

const WORKFLOW_DIR = ".github/workflows";
const CARRY_FORWARD_GIT_TIMEOUT_MS = 10_000;

/** A read-only git call for the carry-forward check, or null on any failure.
 * Replace refs, grafts and the commit-graph file are switched off: each lets
 * a local `.git` change which objects or parents git sees, which would make
 * the comparison below describe history the push does not send. */
async function gitStrict(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      [...GIT_NO_AUTO_GC, ...GIT_STRICT_HISTORY, "-C", cwd, ...args],
      {
        env: { ...gitEnv(), ...GIT_STRICT_HISTORY_ENV },
        timeout: CARRY_FORWARD_GIT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      },
    );
    return stdout;
  } catch {
    return null;
  }
}

/** The `.github/workflows` tree entry at `rev` ("" when the directory is
 * absent there), or null when it could not be read. */
async function workflowTreeAt(cwd: string, rev: string): Promise<string | null> {
  const commit = (await gitStrict(cwd, ["rev-parse", "--verify", "-q", `${rev}^{commit}`]))?.trim();
  if (!commit) return null;
  const entry = await gitStrict(cwd, ["ls-tree", "-d", commit, "--", WORKFLOW_DIR]);
  return entry === null ? null : entry.trim();
}

/** The single merge-base of `a` and `b`, or null when there is none, more
 * than one (a criss-cross history: which one git picks is arbitrary, so the
 * comparison would not be exact), or it could not be read. */
async function soleMergeBase(cwd: string, a: string, b: string): Promise<string | null> {
  const out = await gitStrict(cwd, ["merge-base", "--all", a, b]);
  const bases = out?.trim().split("\n").filter(Boolean) ?? [];
  return bases.length === 1 ? bases[0]! : null;
}

/**
 * Whether an approval given for `approvedSha` still covers `headSha`: true
 * only when BOTH are verified identical —
 *  - the workflow files themselves: `.github/workflows` at the head is the
 *    very tree the operator approved, and
 *  - what the branch changes them against: the base's workflow tree at the
 *    head's merge-base equals the one at the approved commit's. Without this,
 *    merging main into the branch could revert a workflow change main made
 *    while the head's own tree still matched the approval.
 * Together these make the branch's workflow diff against base exactly the
 * approved one, whatever commits, merges or rebases happened in between.
 * Local hosts only: a remote host keeps the per-commit rule (held), since the
 * host agent has no strict tree read.
 */
async function approvalStillCovers(
  cwd: string,
  hostId: string,
  approvedSha: string,
  headSha: string,
): Promise<boolean> {
  if (hostId !== LOCAL_HOST_ID) return false;
  // A `.git/shallow` list hides parents from merge-base, so the base-side
  // comparison below could be steered; carry forward only in a full history.
  if ((await gitStrict(cwd, ["rev-parse", "--is-shallow-repository"]))?.trim() !== "false") {
    return false;
  }
  const baseRef = getDefaultBaseRef(cwd, { fresh: true });
  if (baseRef === null) return false;
  // One resolution of the base for both merge-bases: a fetch in between must
  // not compare two different base commits.
  const base = (
    await gitStrict(cwd, ["rev-parse", "--verify", "-q", `${baseRef}^{commit}`])
  )?.trim();
  if (!base) return false;
  const [approvedTree, headTree] = await Promise.all([
    workflowTreeAt(cwd, approvedSha),
    workflowTreeAt(cwd, headSha),
  ]);
  if (approvedTree === null || headTree === null || approvedTree !== headTree) return false;
  const [approvedBase, headBase] = await Promise.all([
    soleMergeBase(cwd, base, approvedSha),
    soleMergeBase(cwd, base, headSha),
  ]);
  if (approvedBase === null || headBase === null) return false;
  const [approvedBaseTree, headBaseTree] = await Promise.all([
    workflowTreeAt(cwd, approvedBase),
    workflowTreeAt(cwd, headBase),
  ]);
  return approvedBaseTree !== null && approvedBaseTree === headBaseTree;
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
    // still covers it when the branch's workflow change is verifiably the
    // one the operator approved; anything unverifiable stays held.
    if (await approvalStillCovers(task.worktreePath, hostId, approved, sha)) {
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

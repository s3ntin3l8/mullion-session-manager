// Task -> PR promotion (Phase 6 Task Master, 6.7/#220) — push the task's
// worktree branch and open a PR against the repo's current default branch.
//
// A PR is now opened as a DRAFT as soon as a task reaches "reviewing"
// (openDraftPRForTask, called best-effort from task-reconciler.ts), not
// only at approve — draft, because CI (ci-cd.yml/codeql.yml both trigger
// on plain `pull_request:`, drafts included) and Task Master's own review
// agent can then see real signal on the diff before anyone commits to it.
//
// branchdam-mobile task 348423 / PR #83's investigation: an external,
// GitHub-Actions-triggered reviewer (Hermes) racing the exact instant a
// task flipped to "done" — its very first look at the diff could arrive on
// (or after) a task already considered finished, with nowhere for its
// findings to land (`done` is terminal — task-state.ts). Undraft still
// happens only at approve (`promoteTaskToPR`'s own mark-ready call below,
// unchanged) — the fix for #83 is structural instead: such a workflow
// excludes Task Master's own branches from its automatic trigger entirely
// (`mullion/task-*`, a closed namespace — see `docs/tasks-internals.md`'s
// "External review workflows"), so there is no external reviewer left to race against
// this timing at all. An earlier design (PR #989) instead tried to
// sequence the undraft around an external reviewer's convergence; retired
// once the branch-exclusion made that sequencing unnecessary — see issues
// #981/#982/#991 (closed as superseded) and the PR that removed it.
//
// Approve (promoteTaskToPR) now has two paths: the common one marks an
// already-open draft ready-for-review; the fallback recreates the old
// direct-create behavior for a task that reached "reviewing" before this
// shipped (or whose draft-open attempt never succeeded — best-effort, see
// task-reconciler.ts). Both paths — and a second "-> reviewing" after an
// auto-returned review round (see task-reconciler.ts's review-feedback
// loop) — push first: the draft, once opened, is not automatically kept in
// sync with new commits, and a stale approve or a stale second review would
// otherwise look at old code.
//
// Deliberately does the push + PR-create/mark-ready BEFORE any local status
// write (routes/tasks.ts's approve handler only flips the task to "done"
// once promoteTaskToPR returns ok:true) — a failure here must leave the
// task in "reviewing", safely retryable, never half-promoted.
//
// #485 — a failure reaching or authenticating with GitHub here
// (no-token/no-repo/push-failed/pr-create-failed — NOT the purely local
// dirty-tree/no-worktree/remote-not-supported checks, nor the
// pr-create-failed sub-case where resolveDefaultBaseRef itself can't
// determine a default branch, also purely local — see that check's own
// comment, Hermes review PR #495 second pass) also records
// tasks.githubSyncError, via the same helper task-github-sync.ts's own
// catch blocks use. Previously this path's only visible trace of a
// failure was routes/tasks.ts's synchronous HTTP error response — real in
// the moment, but gone the instant the browser tab closes or remounts.
// openDraftPRForTask follows the identical posture (it shares
// preparePromotion with promoteTaskToPR below) — its own caller
// (task-reconciler.ts) never separately records a sync error itself, since
// this module already does for every reason that deserves one.
import { recordTaskPush } from "./task-push-record.js";
import { GitHubRateLimitError } from "./github-fetch.js";
import type { FastifyInstance } from "fastify";
import type { ComparedPush } from "./git-push.js";
import { tasks, type projects } from "../db/schema.js";
import { and, eq, isNull, or } from "drizzle-orm";
import { resolveGitHubToken, resolveWorkflowWriteToken } from "./github-integration.js";
import type { GitHubRepoRef } from "./git-remote.js";
import {
  createPullRequest,
  findPullRequestByHead,
  getPullRequestByNumber,
  markPullRequestReadyForReview,
  closePullRequest,
  updatePullRequestTitle,
  GitHubWriteScopeError,
} from "./github-write.js";
import { getPullRequestBody, updatePullRequestBody } from "./github-pr-body.js";
import { GitHubApiError } from "./github.js";
import {
  resolveHostGitStatus,
  resyncHostStaleWorktree,
  resolveHostBaseRef,
  inspectHostHeadDivergence,
  pushHostBranch,
  resolveRepoRef,
} from "./host-git.js";
import { unknownOutcomeText } from "./remote-host-errors.js";
import { recordGithubSyncError, clearGithubSyncError } from "./task-github-sync.js";
import { broadcastTaskEvent } from "./task-events.js";
import { notifyTaskNeedsAttention } from "./push-delivery.js";
import { resolvePrTitle } from "./task-prompt.js";
import {
  applyWorkerDecisionsSection,
  collectDeclaredDecisions,
  renderWorkerDecisionsSection,
} from "./task-decisions.js";
import { resolveBackend } from "./session-backend.js";
import { attemptAutoRebase } from "./task-auto-rebase.js";
import { hasStartedParts } from "./task-parts.js";
import {
  evaluateWorkflowGate,
  recordWorkflowHold,
  clearWorkflowHold,
  WORKFLOW_UNVERIFIED_PREFIX,
  type WorkflowChange,
  type WorkflowGate,
} from "./task-workflow-gate.js";
import { runTaskWork } from "./task-slow-work.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

export type PromoteOutcome =
  | { ok: true; prUrl: string; prNumber: number }
  | {
      ok: false;
      reason:
        | "no-worktree"
        | "dirty-tree"
        | "no-token"
        | "no-repo"
        | "push-failed"
        | "pr-create-failed"
        | "remote-not-supported"
        // The branch edits `.github/workflows/` and the operator has not
        // approved its current head (task-workflow-gate.ts). Nothing was pushed.
        | "workflow-approval-required"
        // The default branch changed `.github/workflows/` since this branch
        // diverged and the mechanical rebase onto it conflicted (or could not
        // run): GitHub would refuse the push, so nothing was pushed. Not an
        // approval hold and not a push failure; the branch needs a rebase.
        | "rebase-needed"
        // GitHub answered the push with a 403 (`Permission to o/r denied to
        // <app>[bot]`): the App installation lacks access or Contents: write.
        // Permanent until the operator changes the installation, so callers
        // retry at their slowest cadence instead of stepping up to it.
        | "push-forbidden";
      detail?: string;
    };

export type PromoteFailure = PromoteOutcome & { ok: false };

// git's stderr when GitHub says the credential has no write access to the repo
// (`remote: Permission to o/r.git denied to <identity>.`) — the one 403 shape
// that does not heal by waiting. A bare `error: 403` is deliberately NOT
// matched: a secondary rate limit, an SSO/IP-allowlist block or a grant that
// has not propagated yet are recoverable and stay ordinary `push-failed`.
// The workflows-permission refusal is a different message, matched separately.
const FORBIDDEN_PUSH_PATTERN = /Permission to (\S+?)(?:\.git)? denied to (.+?)\.?\s*$/m;

/**
 * #2108 — a NEW hold (a head commit not seen held before) is worth telling the
 * operator about: ring the board's doorbell so the "needs workflow approval"
 * chip shows now, and push a notification. Once per head: the retry sweeps
 * call this path every tick, and `recordWorkflowHold` only reports a hold as
 * new the first time it sees that sha.
 */
export function announceWorkflowHold(app: FastifyInstance, task: TaskRow): void {
  broadcastTaskEvent({
    taskId: task.id,
    projectId: task.projectId,
    kind: "workflow-hold",
    ts: Date.now(),
  });
  void notifyTaskNeedsAttention(
    app,
    task.id,
    `Task #${task.id}: a workflow change needs your approval`,
  ).catch((err) =>
    app.log.warn({ err, taskId: task.id }, "task promote: workflow-hold notification failed"),
  );
}

/** Where a gated push keeps what it learned: the task's row, or a part's (#4621). */
export interface PushNotes {
  syncError(detail: string): void;
  /** Keeps the hold and tells the operator about a new one. */
  hold(change: WorkflowChange): void;
  clearHold(): void;
  pushed(sha: string | null): void;
  /** The remote branch has commits the worktree never had. */
  diverged(hostId: string, remoteHeadSha: string | undefined): Promise<void>;
}

function taskPushNotes(app: FastifyInstance, task: TaskRow): PushNotes {
  return {
    syncError: (detail) => recordGithubSyncError(app, task.id, detail),
    hold: (change) => recordTaskHold(app, task, change),
    clearHold: () => clearWorkflowHold(app, task),
    pushed: (sha) => {
      recordTaskPush(app, task.id, sha);
      clearDivergedPark(app, task);
    },
    diverged: (hostId, remoteHeadSha) => parkDiverged(app, task, hostId, remoteHeadSha),
  };
}

/** Builds the outcome that stops a push over a workflow change. */
function holdWorkflowChange(notes: PushNotes, change: WorkflowChange): PromoteFailure {
  notes.hold(change);
  const detail = `This branch changes ${change.files.join(", ")} — approve the workflow change to push it`;
  return { ok: false, reason: "workflow-approval-required", detail };
}

function recordTaskHold(app: FastifyInstance, task: TaskRow, change: WorkflowChange): void {
  const isNewHold = recordWorkflowHold(app, task.id, change);
  if (isNewHold) announceWorkflowHold(app, task);
  // Not a sync error: this is an expected operator gate, shown by its own
  // panel from `tasks.workflowChange`. Drop only a banner this gate wrote
  // itself (an earlier unverified attempt), never an unrelated sync failure.
  if (task.githubSyncError?.startsWith(WORKFLOW_UNVERIFIED_PREFIX)) {
    clearGithubSyncError(app, task.id);
  }
}

/** Prefix of the sync error a rebase-needed outcome records. */
const REBASE_NEEDED_PREFIX = "Rebase needed: default branch changed workflows";

/**
 * A behind branch whose default branch changed `.github/workflows/` since the
 * merge-base (task-workflow-gate.ts's `behind-workflows`): GitHub would refuse
 * its first push as a workflow change it never made. Rebases it mechanically
 * onto the default branch on the host that owns the worktree and re-reads the
 * gate; the push then delivers the rewritten branch (a `mullion/task-*` push is
 * force-with-lease). A rebase that cannot complete (a conflict, a stopped
 * operation) is `rebase-needed`: nothing is pushed, and where the project
 * auto-approves, the agent-driven auto-rebase takes over.
 */
async function rebaseBehindWorkflows(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  hostId: string,
  behind: Extract<WorkflowGate, { kind: "behind-workflows" }>,
): Promise<{ ok: true; gate: WorkflowGate } | { ok: false; outcome: PromoteFailure }> {
  const needed = (why: string): { ok: false; outcome: PromoteFailure } => {
    const detail = `${REBASE_NEEDED_PREFIX} (${behind.files.join(", ")}) — ${why}`;
    recordGithubSyncError(app, task.id, detail);
    return { ok: false, outcome: { ok: false, reason: "rebase-needed", detail } };
  };
  let result;
  try {
    result = await resolveBackend(app, hostId).rebaseBranch(task.worktreePath!, behind.base);
  } catch (err) {
    // The host could not be reached: a retryable push failure, not a verdict
    // on the branch.
    const detail = `Could not rebase the task's branch on its host: ${err instanceof Error ? err.message : String(err)}`;
    recordGithubSyncError(app, task.id, detail);
    return { ok: false, outcome: { ok: false, reason: "push-failed", detail } };
  }
  if (!result.ok) {
    const generatedNote = result.generated?.length
      ? `; ${result.generated.slice(0, 5).join(", ")} ${result.generated.length === 1 ? "is" : "are"} generated: resolve the source and regenerate, do not hand-merge`
      : "";
    const why =
      result.reason === "conflicts"
        ? `rebasing onto ${result.detail ?? behind.base} conflicts${result.conflicts?.length ? ` in ${result.conflicts.slice(0, 5).join(", ")}` : ""}${generatedNote}`
        : `the rebase onto ${behind.base} could not run (${result.reason})`;
    // attemptAutoRebase only accepts a task that is not in a worker round; the
    // worker's own in_progress push keeps the plain rebase-needed detail.
    if (project.autoApprove && (task.status === "done" || task.status === "reviewing")) {
      try {
        await runTaskWork(app, task.id, async () => {
          await attemptAutoRebase(app, task, project, behind.base.replace(/^origin\//, ""), {
            conflicts: result.conflicts?.length
              ? { paths: result.conflicts, generated: result.generated }
              : undefined,
          });
        });
      } catch (err) {
        app.log.warn({ err, taskId: task.id }, "task promote: auto-rebase hand-off failed");
      }
    }
    return needed(why);
  }
  app.log.info(
    { taskId: task.id, onto: behind.base, files: behind.files },
    "task promote: rebased a branch behind the default branch's workflow changes",
  );
  const again = await evaluateWorkflowGate(app, task, hostId);
  if (again.kind === "behind-workflows")
    return needed(`still behind ${behind.base} after the rebase`);
  return { ok: true, gate: again };
}

/** The failure a non-pushable gate result maps to, or null when the push may
 * go ahead (clear or approved). `unverified` is a retryable push failure, not
 * an approval request: nothing is known to need the operator. */
function workflowGateBlock(notes: PushNotes, gate: WorkflowGate): PromoteFailure | null {
  if (gate.kind === "held") return holdWorkflowChange(notes, gate.change);
  if (gate.kind === "unverified") {
    notes.syncError(gate.detail);
    return { ok: false, reason: "push-failed", detail: gate.detail };
  }
  return null;
}

/** A token mint refused during the rate-limit pause (#4238), as a failure the
 * promotion can report. Anything else is rethrown. */
function rateLimitRefusal(err: unknown): { ok: false; detail: string } {
  if (!(err instanceof GitHubRateLimitError)) throw err;
  return { ok: false, detail: err.message };
}

/**
 * Shared preamble for every path that advances a PR-bearing task: the
 * worktree/dirty-tree gate and GitHub repo/token resolution. Deliberately
 * does NOT push — callers on the "no PR yet" branch need to resolve the
 * base ref FIRST and fail cleanly with nothing pushed if that's
 * undeterminable (Hermes review, PR #475's original ordering, preserved
 * here); the mark-ready branch (a draft already exists) has no base-ref
 * dependency at all and would otherwise pay for a needless local git call.
 * Each caller pushes itself, after whatever pre-push check it needs — see
 * pushForPromotion below, which every caller uses for that push so the
 * idempotency/error-recording behavior stays in one place.
 *
 * Returns the resolved repo ref + token on success so callers don't
 * re-resolve them for their own push/create/mark-ready calls.
 */
async function preparePromotion(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  // Issue #1724 — the host that HOLDS the task's worktree, which after
  // placement is the worker session's host and not necessarily the
  // project's. Defaults to the project's own host, which is where the
  // worktree was before placement existed.
  worktreeHostId: string = project.hostId,
  notes: PushNotes = taskPushNotes(app, task),
): Promise<
  | {
      ok: true;
      repoRef: GitHubRepoRef;
      token: string;
      // The elevated `workflows: write` token, present only for an approved
      // workflow change. Used for the branch push ALONE; every PR API call
      // keeps using `token`.
      pushToken?: string;
    }
  | { ok: false; outcome: PromoteFailure }
> {
  // #2522 — a copy a project merge superseded is never promoted (both openDraftPRForTask and promoteTaskToPR go through here): another task
  // owns its issue, and its cleared issue number would leave the PR without a
  // `Closes #N` line. Reuses "no-repo" (no repo link left to promote against)
  // rather than widening the outcome union every caller switches over.
  if (task.supersededAt) {
    return {
      ok: false,
      outcome: {
        ok: false,
        reason: "no-repo",
        detail: "task was superseded by a project merge",
      },
    };
  }
  if (!task.worktreePath || !task.branchName) {
    return {
      ok: false,
      outcome: {
        ok: false,
        reason: "no-worktree",
        detail: "Task has no recorded worktree/branch to promote",
      },
    };
  }

  // #484 — routed through host-git.ts so this reaches a remote-hosted
  // project's own filesystem the same way worktree create/remove/prune
  // already do, always via the same forceFresh read the local path always
  // used (Hermes review, PR #475): the default 5s-cached read could serve
  // "clean" from before the agent's last commit — pushing on a stale read
  // would silently exclude work the human never got to see excluded,
  // exactly what this gate exists to prevent.
  //
  // Two distinct failure reasons, deliberately not collapsed into one:
  // "unsupported" (an agent build predating #484's proxy routes) is a
  // durable, version-skew refusal — the only remaining meaning of
  // `remote-not-supported` now that promotion itself works for any
  // sufficiently-new remote host. "unreachable" (a network blip, a host
  // that's down) is exactly as retryable as any other transient git-status
  // failure, so it's folded into the same "no-worktree" reason the local
  // `status === null` branch below already uses, not surfaced as a
  // permanent-sounding remote-not-supported.
  // Issue #1724 — the worktree's host, not the project's: after placement
  // the task's worktree lives where its worker session was placed.
  const statusResult = await resolveHostGitStatus(app, worktreeHostId, task.worktreePath);
  if (!statusResult.ok) {
    if (statusResult.reason === "unsupported") {
      return {
        ok: false,
        outcome: {
          ok: false,
          reason: "remote-not-supported",
          detail:
            "This host's agent build doesn't support promoting a task to a PR yet — update it and retry",
        },
      };
    }
    return {
      ok: false,
      outcome: {
        ok: false,
        reason: "no-worktree",
        detail: `Could not reach the task's host: ${statusResult.detail}`,
      },
    };
  }
  const { isRepo } = statusResult.value;
  let { status } = statusResult.value;
  if (!isRepo) {
    return {
      ok: false,
      outcome: {
        ok: false,
        reason: "no-worktree",
        detail: `Could not read git status for ${task.worktreePath}`,
      },
    };
  }
  if (!status) {
    return {
      ok: false,
      outcome: {
        ok: false,
        reason: "no-worktree",
        detail: `Could not read git status for ${task.worktreePath} (transient failure — retry)`,
      },
    };
  }
  // The human should see uncommitted work, not have it silently excluded
  // from the PR — refuse rather than pushing a partial branch. A caller on
  // the automatic "-> reviewing" path (openDraftPRForTask, best-effort)
  // treats this as "skip the PR for now," not a blocked transition; approve
  // surfaces it as a 409, same as always.
  // A branch moved from outside the worktree (a rebase in another checkout)
  // leaves its index and files at the old tip while HEAD follows the ref: the
  // reversed delta shows as staged changes nothing in the tree actually
  // lacks. Resync it, but only when the host proves the state equals an
  // earlier tip of this branch with no unstaged/untracked change (see
  // resyncStaleWorktree), then re-read the status.
  if (!status.isClean && !status.hasConflicts) {
    const resync = await resyncHostStaleWorktree(
      app,
      worktreeHostId,
      task.worktreePath,
      task.branchName,
    );
    // A failed call (unsupported agent, unreachable) keeps the plain refusal.
    if (resync.ok && resync.value.outcome === "resynced") {
      app.log.info(
        {
          taskId: task.id,
          branch: task.branchName,
          staleTree: resync.value.tree,
          matchedCommit: resync.value.matchedCommit,
          head: resync.value.head,
        },
        "task promote: resynced a worktree left stale by an outside branch move",
      );
      const recheck = await resolveHostGitStatus(app, worktreeHostId, task.worktreePath);
      if (!recheck.ok || !recheck.value.status) {
        return {
          ok: false,
          outcome: {
            ok: false,
            reason: "no-worktree",
            detail: `Could not re-read git status for ${task.worktreePath} after resyncing it (transient failure — retry)`,
          },
        };
      }
      status = recheck.value.status;
    } else if (resync.ok && resync.value.outcome === "failed") {
      return {
        ok: false,
        outcome: {
          ok: false,
          reason: "dirty-tree",
          detail: `Worktree is out of date with its branch and could not be resynced: ${resync.value.error}`,
        },
      };
    }
  }
  if (!status.isClean || status.hasConflicts) {
    return {
      ok: false,
      outcome: {
        ok: false,
        reason: "dirty-tree",
        detail: status.hasConflicts
          ? "Worktree has unresolved merge conflicts"
          : "Worktree has uncommitted changes — commit or discard them before approving",
      },
    };
  }

  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) {
    notes.syncError("Could not resolve the project's GitHub repo");
    return {
      ok: false,
      outcome: {
        ok: false,
        reason: "no-repo",
        detail: "Could not resolve the project's GitHub repo",
      },
    };
  }
  // A branch that edits `.github/workflows/` is held for the operator rather
  // than pushed under the ordinary token — see task-workflow-gate.ts. Checked
  // after the dirty-tree gate (a half-committed tree has no meaningful head)
  // and before any token is resolved, so a held task never reaches the remote.
  let gate = await evaluateWorkflowGate(app, task, worktreeHostId);
  // Only a branch not yet on origin is rebased: GitHub's refusal is the
  // new-branch check. The gate drops the delta for a branch it finds on origin
  // (even one whose PR was never created); an open PR (`prNumber`) is the cheap
  // first check here, and a rewrite of its head would also leave a caller's
  // ComparedPush (the pre-rebase tip) out of step with what is pushed.
  if (gate.kind === "behind-workflows" && task.prNumber !== null) {
    gate = { kind: "clear" };
  } else if (
    gate.kind === "behind-workflows" &&
    task.featureMode &&
    hasStartedParts(app, task.id)
  ) {
    // #4621 — a rebase would flatten the parts merged into the feature branch.
    const detail = `${REBASE_NEEDED_PREFIX} (${gate.files.join(", ")}) — the feature branch has to merge ${gate.base} first`;
    notes.syncError(detail);
    return { ok: false, outcome: { ok: false, reason: "rebase-needed", detail } };
  } else if (gate.kind === "behind-workflows") {
    const rebased = await rebaseBehindWorkflows(app, task, project, worktreeHostId, gate);
    if (!rebased.ok) return { ok: false, outcome: rebased.outcome };
    gate = rebased.gate;
  }
  const blocked = workflowGateBlock(notes, gate);
  if (blocked) return { ok: false, outcome: blocked };
  let pushToken: string | undefined;
  if (gate.kind === "approved") {
    // No PAT/OAuth fallback: a workflow edit must never go out under the
    // operator's own broad credential. A failed mint says what to grant.
    const elevated = await resolveWorkflowWriteToken(app, repoRef).catch((err: unknown) =>
      rateLimitRefusal(err),
    );
    if (!elevated.ok) {
      notes.syncError(elevated.detail);
      return {
        ok: false,
        outcome: { ok: false, reason: "no-token", detail: elevated.detail },
      };
    }
    // The mint is a network round trip; a commit landing during it would be
    // pushed under an approval that covered a different head. Re-verify now,
    // as late as possible before the push (the push itself still follows by a
    // local git call, so this narrows the window rather than closing it).
    const recheck = await evaluateWorkflowGate(app, task, worktreeHostId);
    const reblocked = workflowGateBlock(notes, recheck);
    if (reblocked) return { ok: false, outcome: reblocked };
    // `held` here means a new commit voided the approval; `clear`, that the
    // workflow edit was removed meanwhile — an ordinary push then.
    // Either way any recorded hold is stale: an approval carried forward to a
    // newer head (task-workflow-gate.ts) may follow a hold recorded for it.
    if (recheck.kind === "approved") pushToken = elevated.token;
    notes.clearHold();
  } else {
    notes.clearHold();
  }

  // #489 — repo-scoped (App installation token when configured, falling
  // back to the shared PAT/OAuth token) rather than the plain getToken this
  // used before.
  let token: string | null;
  try {
    token = await resolveGitHubToken(app, repoRef);
  } catch (err) {
    const { detail } = rateLimitRefusal(err);
    notes.syncError(detail);
    return { ok: false, outcome: { ok: false, reason: "no-token", detail } };
  }
  if (!token) {
    notes.syncError("No GitHub token connected");
    return {
      ok: false,
      outcome: { ok: false, reason: "no-token", detail: "No GitHub token connected" },
    };
  }

  return { ok: true, repoRef, token, pushToken };
}

/** Resolves the base branch on whichever host owns `project.cwd`
 * (`resolveHostBaseRef` returns e.g. "origin/main", or bare "HEAD" when it
 * couldn't determine one — the PR API wants a bare branch name). Only the
 * create sub-path calls this, and only BEFORE pushing (see
 * preparePromotion's own doc comment on why). A transport failure
 * (unreachable/unsupported host) collapses into the same `null` an
 * undeterminable local base ref already produces — both callers already
 * treat `null` as "nothing to push yet, fail cleanly," the correct posture
 * either way. */
async function resolveBaseBranch(
  app: FastifyInstance,
  project: ProjectRow,
): Promise<string | null> {
  const result = await resolveHostBaseRef(app, project.hostId, project.cwd);
  if (!result.ok) return null;
  const { baseRef: baseRefRaw } = result.value;
  const base = baseRefRaw.startsWith("origin/") ? baseRefRaw.slice("origin/".length) : baseRefRaw;
  return base === "HEAD" ? null : base;
}

const WORKFLOW_PERMISSION_REFUSAL = /without `?workflows?`? (permission|scope)/;

/** The sync error for a push GitHub refused over workflow permission. The
 * gate already cleared this branch (it would have held it otherwise), so the
 * host CAN report workflow changes: do not blame it. Quote GitHub's own reason,
 * which names the workflow file; the ref names before it can be long enough to
 * cut it off. With a pull request open, the refusal is about how the worktree
 * differs from the PR branch, so a rebase is not the advice. */
function workflowRefusalDetail(stderr: string, hasPullRequest: boolean): string {
  const line = stderr
    .split("\n")
    .map((l) => l.replace(/^remote:\s*/, "").trim())
    .find((l) => WORKFLOW_PERMISSION_REFUSAL.test(l));
  const reason = line && (/\((.*)\)\s*$/.exec(line)?.[1] ?? line);
  const quoted = reason ? ` ("${reason.length > 300 ? `${reason.slice(0, 300)}…` : reason}")` : "";
  const advice = hasPullRequest
    ? "The worktree's commit differs from the pull request branch in workflow files: compare the two before pushing"
    : "The usual cause is a branch behind the default branch's workflow changes: rebase it onto the default branch, or push it manually";
  return `GitHub refused the push over workflow permission, which the approval check did not see${quoted}. ${advice}`;
}

/** Shows a refused push on a `reviewing` task's card (`head-diverged`, with
 * what the worktree has against the remote tip). Another hold is left alone. */
async function parkDiverged(
  app: FastifyInstance,
  task: TaskRow,
  hostId: string,
  remoteHeadSha: string | undefined,
): Promise<void> {
  const inspected = remoteHeadSha
    ? await inspectHostHeadDivergence(
        app,
        hostId,
        task.worktreePath!,
        task.branchName!,
        remoteHeadSha,
      )
    : null;
  const info = inspected?.ok && !inspected.value.unknown ? inspected.value : null;
  app.db
    .update(tasks)
    .set({
      needsHumanReason: "head-diverged",
      headDivergence: info ? JSON.stringify(info) : null,
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        or(isNull(tasks.needsHumanReason), eq(tasks.needsHumanReason, "head-diverged")),
      ),
    )
    .run();
}

/** A push that went through ends a `head-diverged` park. */
function clearDivergedPark(app: FastifyInstance, task: TaskRow): void {
  if (task.needsHumanReason !== "head-diverged") return;
  app.db
    .update(tasks)
    .set({ needsHumanReason: null, headDivergence: null })
    .where(and(eq(tasks.id, task.id), eq(tasks.needsHumanReason, "head-diverged")))
    .run();
}

/** The push every caller below shares, once preparePromotion (and, on the
 * create sub-path, resolveBaseBranch) has already succeeded. `pushBranch`
 * is idempotent (a plain `git push -u origin <branch>`, no `--force` — see
 * git-push.ts's own doc comment: "Everything up-to-date" exits 0 same as a
 * real push), so calling this on a re-entry (a second "-> reviewing" after
 * an auto-returned review round, or approve running after a draft is
 * already open) correctly delivers whatever new commits exist without
 * needing its own "has this already run" check. #484 — routed through
 * host-git.ts so this reaches a remote-hosted project's own filesystem;
 * both a git-level push failure and a transport failure (unreachable/
 * unsupported host) surface as the same retryable "push-failed" reason. */
async function pushForPromotion(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  token: string,
  // Issue #1724 — the host that holds the task's worktree; see
  // preparePromotion's own comment.
  worktreeHostId: string = project.hostId,
  compared?: ComparedPush,
  onPushed?: () => void,
  notes: PushNotes = taskPushNotes(app, task),
): Promise<PromoteFailure | null> {
  // Issue #1724 — the branch lives in the task's WORKTREE, so it is pushed
  // from the host that holds it.
  const pushResult = await pushHostBranch(
    app,
    worktreeHostId,
    task.worktreePath!,
    task.branchName!,
    token,
    ...(compared ? [compared] : []),
  );
  if (!pushResult.ok) {
    const detail =
      pushResult.reason === "unsupported"
        ? "This host's agent build doesn't support pushing a task's branch yet — update it and retry"
        : pushResult.reason === "outcome-unknown"
          ? unknownOutcomeText("the push", pushResult.detail)
          : `Could not reach the task's host: ${pushResult.detail}`;
    notes.syncError(detail);
    return { ok: false, reason: "push-failed", detail };
  }
  const { value } = pushResult;
  if (value.ok) {
    if (value.behindRemote) {
      app.log.info(
        { taskId: task.id },
        "task promote: the worktree is only behind the task's branch on origin — not pushed",
      );
    } else {
      notes.pushed(value.pushedSha ?? null);
      // Before any await: what depends on the new head lands with its record.
      onPushed?.();
    }
    return null;
  }
  // #4409 — checked before the stderr patterns: this detail quotes commit subjects.
  if (value.foreignRemoteCommits) {
    const detail = value.detail ?? "The pull request branch has commits the worktree never had";
    await notes.diverged(worktreeHostId, value.remoteHeadSha);
    notes.syncError(detail);
    return { ok: false, reason: "push-failed", detail };
  }
  // Backstop for a host whose agent cannot report workflow paths: GitHub
  // refuses a workflow edit pushed without `workflows` permission, so say
  // what that means instead of leaving the raw git stderr.
  const forbiddenMatch = FORBIDDEN_PUSH_PATTERN.exec(value.detail ?? "");
  if (forbiddenMatch) {
    // The push token is the App's, or the shared PAT when the App could not
    // mint one, so name who was refused instead of assuming it was the App.
    const forbidden = `GitHub refused the push (403): ${forbiddenMatch[2]} has no write access to ${forbiddenMatch[1]}. For the GitHub App, give the installation access to the repository with Contents: write; for a PAT, grant it write access (Settings → Integrations → GitHub shows what the App is missing). It retries on its own within the hour, or right away once the credential is re-saved`;
    notes.syncError(forbidden);
    return { ok: false, reason: "push-forbidden", detail: forbidden };
  }
  const stderr = value.detail ?? "";
  const detail = WORKFLOW_PERMISSION_REFUSAL.test(stderr)
    ? workflowRefusalDetail(stderr, task.prNumber !== null)
    : stderr || "Failed to push the task's branch";
  notes.syncError(detail);
  return { ok: false, reason: "push-failed", detail };
}

/**
 * The gated push alone, with no pull request (#4621): a feature branch before a
 * child is cut from it, or a part's branch (then `task` names that branch and
 * its worktree, and `notes` keeps the outcome off the task's row).
 */
export async function pushBranchThroughGate(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  worktreeHostId: string,
  notes?: PushNotes,
): Promise<{ ok: true; repoRef: GitHubRepoRef; token: string } | PromoteFailure> {
  const prepared = await preparePromotion(app, task, project, worktreeHostId, notes);
  if (!prepared.ok) return prepared.outcome;
  const { repoRef, token, pushToken } = prepared;
  const failure = await pushForPromotion(
    app,
    task,
    project,
    pushToken ?? token,
    worktreeHostId,
    undefined,
    undefined,
    notes,
  );
  return failure ?? { ok: true, repoRef, token };
}

/**
 * Shared `#782` re-sync logic for the three call sites below that already
 * hold a still-open PR (the 422-adopt branch, `openDraftPRForTask`'s
 * re-entry, and `promoteTaskToPR`'s approve-time sync) — each independently
 * duplicated this exact "gate on `task.prTitle !== null`, resolve the
 * desired title, optionally compare against a live title, PATCH, swallow
 * and warn on failure" shape before being consolidated here.
 *
 * Gated on `task.prTitle !== null`: with no worker-supplied title,
 * `resolvePrTitle` depends only on the (constant) `task.title`, so there is
 * nothing that could have drifted since the PR's title was last set — and
 * without this guard, a live title a human edited by hand (or a 422-adopt
 * picked up from an out-of-band PR) would get silently overwritten back to
 * the computed one on every sync, for every project, not just ones using
 * this feature.
 *
 * `liveTitle` is optional: two call sites already have a live title in hand
 * (the 422-adopt's `existing.title`, approve's `pr.title`) and skip the
 * PATCH entirely when it already matches — zero extra API calls in the
 * common case. `openDraftPRForTask`'s re-entry branch makes NO other GitHub
 * call at all (see its own call site below), so fetching one just to
 * compare would double its call count for a branch whose whole point is
 * "nothing left to create, just push" — it omits `liveTitle` and PATCHes
 * unconditionally once the gate passes; idempotent when the title hasn't
 * changed, so there's no correctness cost to skipping the comparison.
 *
 * Never lets a title-sync failure fail the caller's own operation — same
 * "never gate promotion on the title" posture `#761` established.
 */
async function syncPrTitleIfNeeded(
  app: FastifyInstance,
  task: TaskRow,
  repoRef: GitHubRepoRef,
  token: string,
  prNumber: number,
  liveTitle?: string,
): Promise<void> {
  if (task.prTitle === null) return;
  const desiredTitle = resolvePrTitle(task);
  if (liveTitle !== undefined && desiredTitle === liveTitle) return;
  try {
    await updatePullRequestTitle(token, repoRef.owner, repoRef.repo, prNumber, desiredTitle);
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, prNumber },
      "task promote: failed to re-sync the PR title — leaving the live GitHub title as-is",
    );
  }
}

/**
 * Re-syncs the "Worker decisions" section of an already-open PR after a new
 * push: reads the live description and replaces only that section, so a body
 * a human edited keeps its edits. Skips the PATCH when nothing changes, and —
 * like `syncPrTitleIfNeeded` — only warns on failure.
 */
async function syncWorkerDecisions(
  app: FastifyInstance,
  task: TaskRow,
  repoRef: GitHubRepoRef,
  token: string,
  prNumber: number,
  decisions: string[],
): Promise<void> {
  // A branch only ever gains commits, so nothing declared means nothing to
  // add and no section of ours to refresh: skip the two GitHub calls.
  if (decisions.length === 0) return;
  try {
    const live = await getPullRequestBody(token, repoRef.owner, repoRef.repo, prNumber);
    const next = applyWorkerDecisionsSection(live, decisions);
    if (next === live) return;
    await updatePullRequestBody(token, repoRef.owner, repoRef.repo, prNumber, next);
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, prNumber },
      "task promote: failed to re-sync the PR's worker decisions — leaving the live description as-is",
    );
  }
}

/**
 * #486 — if a previous create attempt already pushed AND created a PR but
 * failed before the caller recorded `prNumber`/`prUrl` (e.g. the process
 * crashed in between), a retry's `createPullRequest` call gets GitHub's 422
 * "A pull request already exists for <owner>:<branch>". Rather than surface
 * that as a generic pr-create-failed, this resolves the existing PR via
 * `findPullRequestByHead` instead.
 */
async function createOrRecoverPR(
  app: FastifyInstance,
  task: TaskRow,
  repoRef: GitHubRepoRef,
  token: string,
  base: string,
  draft: boolean,
  decisions: string[],
): Promise<PromoteOutcome> {
  // A feature build's epic is closed by task-feature-finish.ts, which knows
  // whether every part is in it: the merge itself must not close it.
  const keyword = task.featureMode ? "Refs" : "Closes";
  const closesLine = task.issueNumber !== null ? `\n\n${keyword} #${task.issueNumber}` : "";
  const decisionsSection = renderWorkerDecisionsSection(decisions);
  const body = `${task.body ?? ""}${closesLine}${decisionsSection ? `\n\n${decisionsSection}` : ""}\n\n---\nOpened by Mullion Task Master.`;

  try {
    const pr = await createPullRequest(token, repoRef.owner, repoRef.repo, {
      // #761 — the agent-supplied Conventional Commits title, ingested and
      // validated by task-reconciler.ts at the "-> reviewing" transition.
      // resolvePrTitle prefers an already-conventional issue title over
      // this (see its own doc comment); falls back to the raw task title
      // when both that and prTitle are absent/unusable — never blocks
      // promotion on this.
      title: resolvePrTitle(task),
      head: task.branchName!,
      base,
      body,
      draft,
    });
    clearGithubSyncError(app, task.id);
    return { ok: true, prUrl: pr.htmlUrl, prNumber: pr.number };
  } catch (err) {
    if (err instanceof GitHubApiError && err.statusCode === 422) {
      const existing = await findPullRequestByHead(
        token,
        repoRef.owner,
        repoRef.repo,
        `${repoRef.owner}:${task.branchName}`,
      ).catch(() => null);
      if (existing) {
        // Hermes review, PR #574 — this 422 can now resolve to the
        // reconciler's own DRAFT: openDraftPRForTask (best-effort, at
        // "-> reviewing") and this fallback create race for the same head
        // branch, so a caller that wanted `draft: false` (approve) can land
        // here holding a still-draft PR. Returning ok:true as-is would flip
        // the task straight to "done" with the PR never marked ready —
        // hermes.yml's own `draft == false` gate means it's never reviewed.
        if (!draft && existing.draft) {
          try {
            await markPullRequestReadyForReview(token, existing.nodeId);
          } catch (markErr) {
            const detail =
              markErr instanceof GitHubWriteScopeError
                ? markErr.message
                : markErr instanceof Error
                  ? markErr.message
                  : String(markErr);
            recordGithubSyncError(app, task.id, detail);
            return { ok: false, reason: "pr-create-failed", detail };
          }
        }
        // #782 — this 422-adopt path picks up whatever title the PR was
        // opened with (a human's out-of-band PR, or openDraftPRForTask's own
        // earlier create for the same head branch), which can differ from
        // task.prTitle. Without this, approve's own createOrRecoverPR call
        // (the only caller that can reach this branch with prNumber still
        // null going in) would adopt a stale title with nothing left to
        // correct it before attemptMerge reads pr.title for the squash-merge
        // commit message. See syncPrTitleIfNeeded's own doc comment.
        await syncPrTitleIfNeeded(app, task, repoRef, token, existing.number, existing.title);
        await syncWorkerDecisions(app, task, repoRef, token, existing.number, decisions);
        clearGithubSyncError(app, task.id);
        return { ok: true, prUrl: existing.htmlUrl, prNumber: existing.number };
      }
    }
    const detail =
      err instanceof GitHubWriteScopeError
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err);
    recordGithubSyncError(app, task.id, detail);
    return { ok: false, reason: "pr-create-failed", detail };
  }
}

/**
 * Opens (or, on re-entry, just pushes new commits to and re-syncs the
 * title of) a draft PR for a task entering "reviewing" — called
 * best-effort from task-reconciler.ts, never blocking the transition that
 * already committed. `task.prNumber !== null` means a draft already exists
 * (this is a second "-> reviewing" after an auto-returned review round):
 * nothing left to create, just push whatever new commits exist (`#782`
 * also re-syncs the title, since a later round can rewrite it).
 */
export async function openDraftPRForTask(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  // Issue #1724 — the worktree's host; see preparePromotion's own comment.
  worktreeHostId?: string,
  compared?: ComparedPush,
  // Runs right after a push to the existing pull request is recorded.
  onPushed?: () => void,
): Promise<PromoteOutcome> {
  const prepared = await preparePromotion(app, task, project, worktreeHostId);
  if (!prepared.ok) return prepared.outcome;
  const { repoRef, token, pushToken } = prepared;

  if (task.prNumber !== null) {
    const pushFailure = await pushForPromotion(
      app,
      task,
      project,
      pushToken ?? token,
      worktreeHostId,
      compared,
      onPushed,
    );
    if (pushFailure) return pushFailure;
    // #782 — this branch makes NO other GitHub call today (it returns
    // task.prUrl/prNumber straight from the DB row), so this omits
    // syncPrTitleIfNeeded's `liveTitle` — a GET-then-compare would double
    // the call count for a branch whose whole point is "nothing left to
    // create, just push." See that function's own doc comment.
    await syncPrTitleIfNeeded(app, task, repoRef, token, task.prNumber);
    await syncWorkerDecisions(
      app,
      task,
      repoRef,
      token,
      task.prNumber,
      await collectDeclaredDecisions(app, task, project, worktreeHostId ?? project.hostId),
    );
    clearGithubSyncError(app, task.id);
    // #972 — task.prUrl can still be null here on a row that predates
    // enqueueRetry clearing prUrl/prNumber together (a retry that cleared only
    // prUrl left this exact inconsistent pair). Asserting it non-null would
    // hand `null` to a caller (maybeOpenDraftPR) that writes it straight
    // back into tasks.prUrl, re-affirming the bad state forever. Fetch the
    // live URL instead of trusting the DB row when it's missing.
    if (task.prUrl !== null) {
      return { ok: true, prUrl: task.prUrl, prNumber: task.prNumber };
    }
    try {
      const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
      return { ok: true, prUrl: pr.htmlUrl, prNumber: task.prNumber };
    } catch (err) {
      const detail =
        err instanceof GitHubWriteScopeError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      recordGithubSyncError(app, task.id, detail);
      return { ok: false, reason: "pr-create-failed", detail };
    }
  }

  // Base resolved BEFORE pushing (Hermes review, PR #475's original
  // ordering, preserved through this file's refactor into
  // preparePromotion/pushForPromotion): an undeterminable default branch
  // fails cleanly with nothing pushed, rather than leaving a
  // pushed-but-PR-less branch on origin a retry has to reconcile.
  const base = await resolveBaseBranch(app, project);
  if (base === null) {
    // Deliberately does NOT recordGithubSyncError here (Hermes review, PR
    // #495, second pass, carried over from the original promoteTaskToPR):
    // resolveHostBaseRef's local path is a purely local git resolution, not
    // a GitHub write/scope problem — and a remote transport failure here
    // will already have been recorded moments earlier by
    // preparePromotion's own status check, or is about to be by the push
    // right below, so this would just be a duplicate.
    return {
      ok: false,
      reason: "pr-create-failed",
      detail: "Could not determine the repository's default branch",
    };
  }

  const pushFailure = await pushForPromotion(
    app,
    task,
    project,
    pushToken ?? token,
    worktreeHostId,
  );
  if (pushFailure) return pushFailure;

  return createOrRecoverPR(
    app,
    task,
    repoRef,
    token,
    base,
    /* draft */ true,
    await collectDeclaredDecisions(app, task, project, worktreeHostId ?? project.hostId),
  );
}

/**
 * Approve's promotion call. If a draft PR is already open
 * (`task.prNumber !== null` — the common path once openDraftPRForTask above
 * runs at every "-> reviewing"), pushes any new commits and marks it ready
 * for review. Otherwise falls back to the original direct-create behavior
 * (non-draft — there's nothing left to wait on at approve time) for a task
 * that reached "reviewing" before this shipped, or whose draft-open attempt
 * never succeeded.
 */
export async function promoteTaskToPR(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  // Issue #1724 — the worktree's host; see preparePromotion's own comment.
  worktreeHostId?: string,
): Promise<PromoteOutcome> {
  const prepared = await preparePromotion(app, task, project, worktreeHostId);
  if (!prepared.ok) return prepared.outcome;
  const { repoRef, token, pushToken } = prepared;

  if (task.prNumber !== null) {
    const pushFailure = await pushForPromotion(
      app,
      task,
      project,
      pushToken ?? token,
      worktreeHostId,
    );
    if (pushFailure) return pushFailure;
    try {
      const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
      // Hermes review, PR #574 — task.prNumber can point at an already
      // ready-for-review PR (e.g. a prior approve attempt's mark-ready
      // succeeded but crashed before this returned, or a 422-recovery
      // elsewhere resolved to a non-draft). GitHub's GraphQL mutation
      // errors when called on a PR that's already ready, which would fail
      // approve on every retry — skip it once already true.
      //
      // This is the ONLY undraft point — a task's PR stays draft through
      // all of "reviewing" and is marked ready-for-review right here, at
      // approve, not any earlier (see this file's own header comment for
      // why an external reviewer racing this timing, PR #83's original
      // defect, is no longer a concern for Task Master's own branches).
      if (pr.draft) {
        await markPullRequestReadyForReview(token, pr.nodeId);
      }
      // #782 — a later auto-return round can rewrite tasks.prTitle with a
      // changed Conventional Commits type (e.g. round 1 seeds `docs:`,
      // review feedback in round 2 turns it into real functional work
      // warranting `feat:`), but nothing previously re-synced that to the
      // live GitHub PR — the squash-merge commit message (attemptMerge
      // reads pr.title, not task.prTitle) stayed frozen at whichever round
      // first opened the PR. Already have `pr` in hand here, so
      // syncPrTitleIfNeeded's `liveTitle` comparison costs zero extra API
      // calls in the common (unchanged) case. See that function's own doc
      // comment.
      await syncPrTitleIfNeeded(app, task, repoRef, token, task.prNumber, pr.title);
      await syncWorkerDecisions(
        app,
        task,
        repoRef,
        token,
        task.prNumber,
        await collectDeclaredDecisions(app, task, project, worktreeHostId ?? project.hostId),
      );
      clearGithubSyncError(app, task.id);
      return { ok: true, prUrl: pr.htmlUrl, prNumber: pr.number };
    } catch (err) {
      const detail =
        err instanceof GitHubWriteScopeError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      recordGithubSyncError(app, task.id, detail);
      return { ok: false, reason: "pr-create-failed", detail };
    }
  }

  // Same before-the-push ordering as openDraftPRForTask above.
  const base = await resolveBaseBranch(app, project);
  if (base === null) {
    return {
      ok: false,
      reason: "pr-create-failed",
      detail: "Could not determine the repository's default branch",
    };
  }

  const pushFailure = await pushForPromotion(
    app,
    task,
    project,
    pushToken ?? token,
    worktreeHostId,
  );
  if (pushFailure) return pushFailure;

  return createOrRecoverPR(
    app,
    task,
    repoRef,
    token,
    base,
    /* draft */ false,
    await collectDeclaredDecisions(app, task, project, worktreeHostId ?? project.hostId),
  );
}

/**
 * Closes a task's still-open draft PR — called from give-up (the only route
 * that resolves "reviewing" -> "failed"; a budget/session-death failure
 * never reaches "reviewing" in the first place, so it never has a PR to
 * close). Best-effort and fire-and-forget from the caller's point of view,
 * same posture as cleanupTaskWorktree (routes/tasks.ts) it's meant to run
 * alongside: a failure here is a real, no-retry-queue GitHub write gap
 * (docs/tasks-internals.md's GitHub sync section already accepts this for every
 * other write in this module), so it's recorded via recordGithubSyncError
 * rather than silently swallowed — a task already in its terminal "failed"
 * state won't get another chance to sync, but a human looking at the row
 * later should still be able to tell the PR was left open.
 */
export async function closeDraftPRForTask(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<void> {
  if (task.prNumber === null) return;

  // #484 — no host guard: closing a PR is a pure GitHub API write, with no
  // filesystem/git dependency on the task's host at all (unlike every other
  // function in this module) — it never actually needed isPromotionSupported
  // for a technical reason, and a draft PR can exist for a remote-hosted
  // task now that promotion itself does.
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return;
  try {
    const token = await resolveGitHubToken(app, repoRef);
    if (!token) return;
    await closePullRequest(token, repoRef.owner, repoRef.repo, task.prNumber);
    clearGithubSyncError(app, task.id);
  } catch (err) {
    const detail =
      err instanceof GitHubWriteScopeError
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err);
    recordGithubSyncError(app, task.id, `Failed to close the draft PR: ${detail}`);
  }
}

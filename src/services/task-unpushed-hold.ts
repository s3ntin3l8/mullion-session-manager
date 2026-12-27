// The review's hold while a task's branch head is not the pull request's (#3382,
// #3639). A Hermes run reviews a clone of the PR's head, and a session reviewer
// dispatched before the push lands is judging a tree GitHub does not have, so
// either one reads the previous round as "no progress".
import type { FastifyInstance } from "fastify";
import { and, eq, isNull, like, or } from "drizzle-orm";
import { tasks } from "../db/schema.js";
import type { ComparedPush } from "./git-push.js";
import { FOREIGN_PUSH_ERROR_PREFIX } from "./git-push-foreign.js";
import { resolveGitHubToken } from "./github-integration.js";
import {
  adoptHostRemoteHead,
  fetchHostBranch,
  inspectHostHeadDivergence,
  resolveRepoRef,
} from "./host-git.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { getStoredSettings } from "./settings.js";
import { recordGithubSyncError } from "./task-github-sync.js";
import { getProjectById } from "./task-store.js";
import { worktreeAheadOfPr } from "./task-worktree-ahead.js";

type TaskRow = typeof tasks.$inferSelect;

// Refused pushes for one tip before the card says the push is stuck and
// automatic same-tree retries stop. The review stays held. Reviewing the
// PR's earlier head is what parked a worker that had committed as
// `no-progress` (#3639). The workflow approval gate is exempt, since a human
// is the only thing that can clear it.
export const UNPUSHED_HEAD_MAX_PUSHES = 3;
const MAX_ENTRIES = 500;
// Per task, process-local like the other retry ledgers: a restart just restarts the count.
const state = new Map<
  number,
  {
    tip: string;
    pushes: number;
    gated: boolean;
    notedPush: boolean;
  }
>();
// Bounded per-task memo of the prHeadSha whose fetch failure was already warned about,
// so an offline host or expired token logs on transition/head change instead of every tick.
const fetchFailureLogged = new Map<number, string>();

/** FIFO-bounded insert: past `max`, the oldest key makes room for a new one. */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (!map.has(key) && map.size >= max) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
}

export interface UnpushedHoldDeps {
  /** The draft-PR retry ledger: a push is only retried when it allows. */
  backoff: {
    shouldAttempt(taskId: number, now: number): boolean;
    record(taskId: number, now: number): void;
  };
  /** Retries the push; resolves to the refusal reason, or null when it went through. */
  push: (compared?: ComparedPush) => Promise<string | null>;
}

const PUSH_HOLD_ERROR_PREFIX = "The branch's latest commits could not be pushed after ";
const LEGACY_DIVERGED_ERROR_PREFIX = "The worktree head ";

/** Drop the per-task push retry ledger entry after a manual remote-head adoption. */
export function clearUnpushedHoldState(taskId: number): void {
  state.delete(taskId);
  fetchFailureLogged.delete(taskId);
}

/** True when `githubSyncError` is a hold message owned by this module. */
export function isUnpushedHoldSyncError(error: string | null | undefined): boolean {
  if (!error) return false;
  return (
    error.startsWith(PUSH_HOLD_ERROR_PREFIX) ||
    error.startsWith(FOREIGN_PUSH_ERROR_PREFIX) ||
    (error.startsWith(LEGACY_DIVERGED_ERROR_PREFIX) &&
      error.includes("so the push was not retried."))
  );
}

/** Hold dispatch while unpublished commits remain. Retry a fast-forward or
 * an exact tree match, leasing the latter against the PR head we compared.
 * `baseRef`, the PR's base branch, only shortens the divergence report. */
export async function holdForUnpushedHead(
  app: FastifyInstance,
  task: TaskRow,
  prHeadSha: string,
  now: number,
  deps: UnpushedHoldDeps,
  baseRef?: string,
): Promise<boolean> {
  let comparison = await worktreeAheadOfPr(app, task, prHeadSha);
  let fetchedBranchOk: boolean | null = null;
  const ensureBranchFetched = async (): Promise<boolean> => {
    if (fetchedBranchOk !== null) return fetchedBranchOk;
    if (!task.worktreePath || !task.branchName) {
      fetchedBranchOk = false;
      return false;
    }
    const hostId = resolveTaskWorkerHost(app, task);
    const project = getProjectById(app, task.projectId);
    const repoRef = project ? await resolveRepoRef(app, project) : null;
    const token = repoRef ? await resolveGitHubToken(app, repoRef, "git-read") : null;
    const fetched = await fetchHostBranch(
      app,
      hostId,
      task.worktreePath,
      task.branchName,
      token ?? undefined,
    );
    fetchedBranchOk = fetched.ok && fetched.value.success;
    if (fetchedBranchOk) {
      fetchFailureLogged.delete(task.id);
    } else if (fetchFailureLogged.get(task.id) !== prHeadSha) {
      setBounded(fetchFailureLogged, task.id, prHeadSha, MAX_ENTRIES);
      app.log.warn(
        {
          taskId: task.id,
          branch: task.branchName,
          error: fetched.ok ? fetched.value.error : fetched.reason,
        },
        "task reconcile: could not fetch remote branch before divergence check; leaving held",
      );
    }
    return fetchedBranchOk;
  };

  // If the worktree tip differs from the PR head and the comparison could not
  // tell whether it carries commits (typically because an externally rebased
  // PR head was never fetched), fetch the PR branch and re-compare.
  if (
    comparison.tip !== null &&
    comparison.tip !== prHeadSha &&
    !comparison.carriesCommits &&
    task.worktreePath &&
    task.branchName &&
    (await ensureBranchFetched())
  ) {
    comparison = await worktreeAheadOfPr(app, task, prHeadSha);
  }
  const { ahead, tip, carriesCommits, sameTree } = comparison;
  const pendingRound = and(
    eq(tasks.id, task.id),
    eq(tasks.status, "reviewing"),
    isNull(tasks.reviewSessionId),
    isNull(tasks.reviewRunId),
    task.reviewingAt === null ? isNull(tasks.reviewingAt) : eq(tasks.reviewingAt, task.reviewingAt),
  );
  if (tip === prHeadSha) {
    fetchFailureLogged.delete(task.id);
    // Matching commits resolve these specific holds, even if a human pushed.
    // Other GitHub write failures need their own successful write to clear.
    app.db
      .update(tasks)
      .set({ githubSyncError: null, headDivergence: null })
      .where(
        and(
          pendingRound,
          or(
            like(tasks.githubSyncError, `${PUSH_HOLD_ERROR_PREFIX}%`),
            like(tasks.githubSyncError, `${FOREIGN_PUSH_ERROR_PREFIX}%`),
            like(
              tasks.githubSyncError,
              `${LEGACY_DIVERGED_ERROR_PREFIX}%so the push was not retried.%`,
            ),
          ),
        ),
      )
      .run();
  }
  let held = state.get(task.id);
  const diverged = tip !== null && carriesCommits && !ahead;
  const differentTree = diverged && !sameTree;
  const exhaustedSameTree =
    diverged && sameTree && held?.tip === tip && held.pushes >= UNPUSHED_HEAD_MAX_PUSHES;
  if (differentTree) {
    let divergenceJson: string | null = task.headDivergence;
    if (task.worktreePath && task.branchName) {
      const hostId = resolveTaskWorkerHost(app, task);
      // `differentTree` already implies `prHeadSha` resolved locally in
      // `worktreeAheadOfPr` (after the optional fetch above), so inspect
      // directly instead of re-fetching on every reconcile tick.
      const inspected = await inspectHostHeadDivergence(
        app,
        hostId,
        task.worktreePath,
        task.branchName,
        prHeadSha,
        baseRef,
      );
      if (inspected.ok) {
        let info = inspected.value;
        const autoAdopt =
          info.canAdopt && getStoredSettings(app.db).taskMaster.autoAdoptRebasedRemote === true;
        if (autoAdopt) {
          const adopted = await adoptHostRemoteHead(
            app,
            hostId,
            task.worktreePath,
            task.branchName,
            prHeadSha,
            baseRef,
          );
          if (
            adopted.ok &&
            (adopted.value.outcome === "adopted" || adopted.value.outcome === "already-in-sync")
          ) {
            app.log.info(
              { taskId: task.id, prHeadSha, tip, outcome: adopted.value.outcome },
              "task reconcile: adopted rebased remote head automatically",
            );
            app.db
              .update(tasks)
              .set({
                headDivergence: null,
                ...(task.needsHumanReason === "head-diverged" ? { needsHumanReason: null } : {}),
                ...(isUnpushedHoldSyncError(task.githubSyncError) ? { githubSyncError: null } : {}),
              })
              .where(pendingRound)
              .run();
            clearUnpushedHoldState(task.id);
            return false;
          }
          if (adopted.ok && adopted.value.outcome === "refused") {
            info = adopted.value.info;
          } else {
            app.log.warn(
              {
                taskId: task.id,
                prHeadSha,
                error: adopted.ok
                  ? adopted.value.outcome === "failed"
                    ? adopted.value.error
                    : adopted.value.outcome
                  : adopted.reason,
              },
              "task reconcile: auto-adopt of rebased remote head failed; leaving held",
            );
          }
        }
        divergenceJson = info.unknown ? task.headDivergence : JSON.stringify(info);
      }
    }
    const shouldSetReason =
      task.needsHumanReason === null || task.needsHumanReason === "head-diverged";
    if (shouldSetReason || task.headDivergence !== divergenceJson) {
      app.db
        .update(tasks)
        .set({
          headDivergence: divergenceJson,
          ...(shouldSetReason ? { needsHumanReason: "head-diverged" } : {}),
        })
        .where(pendingRound)
        .run();
    }
  } else if (exhaustedSameTree) {
    if (task.needsHumanReason !== "head-diverged" || task.headDivergence !== null) {
      app.db
        .update(tasks)
        .set({ needsHumanReason: "head-diverged", headDivergence: null })
        .where(
          and(
            pendingRound,
            or(isNull(tasks.needsHumanReason), eq(tasks.needsHumanReason, "head-diverged")),
          ),
        )
        .run();
    }
  } else if (task.needsHumanReason === "head-diverged" || task.headDivergence !== null) {
    app.db
      .update(tasks)
      .set({
        headDivergence: null,
        ...(task.needsHumanReason === "head-diverged" ? { needsHumanReason: null } : {}),
      })
      .where(pendingRound)
      .run();
  }
  if (differentTree || tip === null || !carriesCommits) {
    state.delete(task.id);
    return differentTree;
  }
  if (held?.tip !== tip) {
    held = { tip, pushes: 0, gated: false, notedPush: false };
    setBounded(state, task.id, held, MAX_ENTRIES);
    app.log.info(
      { taskId: task.id, tip, prHeadSha, ahead, sameTree },
      "task reconcile: holding the review — the worktree head carries commits the pull request does not",
    );
  }
  if (!held.gated && held.pushes >= UNPUSHED_HEAD_MAX_PUSHES && !held.notedPush) {
    held.notedPush = true;
    app.log.warn(
      { taskId: task.id, tip, prHeadSha, pushes: held.pushes },
      "task reconcile: the worktree's commits could not be pushed — the review stays held",
    );
    // A dirty-tree refusal records no sync error of its own, so say it here.
    // The review is not dispatched on the old head (#3639).
    const recovery = exhaustedSameTree
      ? "Fix the push refusal and push the worktree head."
      : "Clean the worktree or fix the push.";
    recordGithubSyncError(
      app,
      task.id,
      `${PUSH_HOLD_ERROR_PREFIX}${held.pushes} attempts. The review is held until the pull request carries that head. ${recovery}`,
    );
  }
  if (
    (ahead || held.pushes < UNPUSHED_HEAD_MAX_PUSHES) &&
    deps.backoff.shouldAttempt(task.id, now)
  ) {
    deps.backoff.record(task.id, now);
    const failure = await deps.push(
      ahead ? undefined : { expectedRemoteSha: prHeadSha, sourceSha: tip },
    );
    held.gated = failure === "workflow-approval-required";
    if (failure !== null && !held.gated) held.pushes++;
  }
  return true;
}

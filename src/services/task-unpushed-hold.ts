// The review's hold while a task's branch head is not the pull request's (#3382,
// #3639). A Hermes run reviews a clone of the PR's head, and a session reviewer
// dispatched before the push lands is judging a tree GitHub does not have, so
// either one reads the previous round as "no progress".
import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { recordGithubSyncError } from "./task-github-sync.js";
import { worktreeAheadOfPr } from "./task-worktree-ahead.js";

type TaskRow = typeof tasks.$inferSelect;

// Pushes tried for one branch tip before the card says the push is stuck.
// Counting stops the silence; it does not release the review. Reviewing the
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
    notedMismatch: boolean;
    mismatched: number;
  }
>();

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
  push: () => Promise<string | null>;
}

/**
 * True while the worktree tip carries commits the pull request does not, so
 * a review would target the wrong commit. A tip that is strictly ahead also
 * retries the push on the draft-PR backoff (a force-with-lease, so a branch
 * that is merely behind, or diverged, is not pushed). A behind tip reviews
 * the pull request head: it has nothing the PR lacks, and holding it cannot
 * make the heads meet. An unreadable tip does not hold. Past
 * {@link UNPUSHED_HEAD_MAX_PUSHES} the card records why and an ahead or
 * diverged review stays held; a later tick whose heads match dispatches.
 */
export async function holdForUnpushedHead(
  app: FastifyInstance,
  task: TaskRow,
  prHeadSha: string,
  now: number,
  deps: UnpushedHoldDeps,
): Promise<boolean> {
  const { ahead, tip, carriesCommits } = await worktreeAheadOfPr(app, task, prHeadSha);
  if (tip === null || tip === prHeadSha || !carriesCommits) {
    state.delete(task.id);
    return false;
  }
  let held = state.get(task.id);
  if (held?.tip !== tip) {
    held = { tip, pushes: 0, gated: false, notedPush: false, notedMismatch: false, mismatched: 0 };
    setBounded(state, task.id, held, MAX_ENTRIES);
    app.log.info(
      { taskId: task.id, tip, prHeadSha, ahead },
      "task reconcile: holding the review — the worktree head carries commits the pull request does not",
    );
  }
  // Diverged: the tip has commits the PR lacks, but it is not a fast-forward.
  // Holding is safe; pushing (a force-with-lease) is not.
  if (!ahead) {
    held.mismatched += 1;
    if (!held.notedMismatch && held.mismatched >= UNPUSHED_HEAD_MAX_PUSHES) {
      held.notedMismatch = true;
      app.log.warn(
        { taskId: task.id, tip, prHeadSha },
        "task reconcile: the worktree head still differs from the pull request and the branch is not ahead — the review stays held",
      );
      recordGithubSyncError(
        app,
        task.id,
        `The worktree head ${tip} does not match the pull request head ${prHeadSha}, and the branch is not a fast-forward of the pull request, so the push was not retried. The review is held until they match. Rebase the worktree onto the pull request head, or push that head from this checkout.`,
      );
    }
    return true;
  }
  if (!held.gated && held.pushes >= UNPUSHED_HEAD_MAX_PUSHES && !held.notedPush) {
    held.notedPush = true;
    app.log.warn(
      { taskId: task.id, tip, prHeadSha, pushes: held.pushes },
      "task reconcile: the worktree's commits could not be pushed — the review stays held",
    );
    // A dirty-tree refusal records no sync error of its own, so say it here.
    // The review is not dispatched on the old head (#3639).
    recordGithubSyncError(
      app,
      task.id,
      `The branch's latest commits could not be pushed after ${held.pushes} attempts. The review is held until the pull request carries that head. Clean the worktree or fix the push.`,
    );
  }
  if (deps.backoff.shouldAttempt(task.id, now)) {
    deps.backoff.record(task.id, now);
    const failure = await deps.push();
    held.gated = failure === "workflow-approval-required";
    if (!held.gated) held.pushes++;
  }
  return true;
}

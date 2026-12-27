import type { Task } from "../api/index.js";

// A task's `done` means approved, not merged (docs/tasks.md) — a done task with
// a PR and no `mergedAt` still has an open PR waiting on a merge. Derived from
// fields the board already loads; `mergedAt` is set whether Mullion or a human
// merged it, so the badge clears itself when the task update arrives.
export function isAwaitingMerge(task: Task): boolean {
  return (
    task.status === "done" &&
    task.prNumber !== null &&
    task.mergedAt === null &&
    !task.endedSupersededAt
  );
}

export const SUPERSEDED_TEXT = "Superseded — PR closed, nothing to merge";

type SupersededFields = Pick<
  Task,
  "prNumber" | "prUrl" | "supersededByPrNumber" | "supersededLeftoverFiles"
>;

/** What a superseded task says, naming the PR that landed its work when known. */
export function supersededText(task: SupersededFields): string {
  const { supersededByPrNumber: by, supersededLeftoverFiles: files, prNumber } = task;
  const left =
    files !== null && files > 0 && prNumber !== null
      ? `#${prNumber} still has changes to ${files} ${files === 1 ? "file" : "files"}`
      : null;
  if (by) return left ? `Done through #${by} — ${left}` : `Done through #${by}`;
  return left ?? SUPERSEDED_TEXT;
}

/** The PR `supersededText` is about: the one that landed the work, else its own. */
export function supersededLink(task: SupersededFields): { number: number; url: string } | null {
  if (task.prNumber === null || !task.prUrl) return null;
  const by = task.supersededByPrNumber;
  if (!by) return { number: task.prNumber, url: task.prUrl };
  return { number: by, url: task.prUrl.replace(/\/pull\/\d+$/, `/pull/${by}`) };
}

// #4637 — the server's `task-pr-blocked.ts` sweep sets the note; a merged or
// superseded task never shows it, whatever is still on the row.
export function isPrBlocked(task: Task): boolean {
  if (!task.prBlockedNote || task.mergedAt !== null || task.endedSupersededAt) return false;
  return task.status === "reviewing" || isAwaitingMerge(task);
}

/** Why a blocked PR is blocked: a recorded `mergeError` wins over the note. */
export function prBlockedReason(task: Pick<Task, "mergeError" | "prBlockedNote">): string | null {
  return task.mergeError ?? task.prBlockedNote ?? null;
}

// The reason, from existing fields only. `mergeOnApprove` is the project's
// setting (null/undefined = off, the default).
export function awaitingMergeReason(
  task: Pick<Task, "mergeRequestedAt" | "mergeError" | "prBlockedNote">,
  mergeOnApprove: boolean | null | undefined,
): string {
  const blocked = prBlockedReason(task);
  if (blocked) return blocked;
  if (task.mergeRequestedAt !== null) return "Merge requested, waiting";
  if (!mergeOnApprove) return "Merge on approve is off for this project";
  return "PR is still open";
}

// The reconciler records this prefix (MERGE_UNCONFIRMED_PREFIX,
// src/services/task-reconciler.ts) when a merge request timed out on the wire
// and GitHub could not be asked what happened. It is neither a failure nor a
// proof the PR is still open, so the task detail renders it neutrally.
export const MERGE_UNCONFIRMED_PREFIX = "Merge status unconfirmed";

export function isMergeUnconfirmed(task: Pick<Task, "mergeError">): boolean {
  return task.mergeError?.startsWith(MERGE_UNCONFIRMED_PREFIX) ?? false;
}

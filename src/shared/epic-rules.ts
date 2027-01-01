// The rules about epics that the server (task-feature-hold.ts) and the board
// (frontend/src/featureBuild.ts) both apply.

type ResumeFlags = { status?: string; resumeQueued?: boolean | null };
type SubIssueCounts = { subIssueTotal?: number | null; subIssueCompleted?: number | null };

export const hasOpenSubIssues = (t: SubIssueCounts) =>
  (t.subIssueTotal ?? 0) > (t.subIssueCompleted ?? 0);

/**
 * A branch a worker has been on, queued again (an auto-return, or a rate-limit
 * park, which waits in `ready`). `resumeQueued` is stale on a finished task.
 */
export const isQueuedResume = (t: ResumeFlags) => !!t.resumeQueued && t.status === "ready";

/** Not started yet: in Backlog or Ready. */
export const isUnstarted = (t: ResumeFlags) =>
  !isQueuedResume(t) && (t.status === "backlog" || t.status === "ready");

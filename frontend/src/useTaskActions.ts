import { useState } from "react";
import { ApiError } from "./api/index.js";
import type { Task } from "./api/index.js";
import { useDashboardStore } from "./store/index.js";

/** The 409 an Approve gets for a tracking epic with open sub-issues (#1020). */
export function isTrackingEpicConflict(err: unknown): err is ApiError {
  return (
    err instanceof ApiError &&
    err.statusCode === 409 &&
    err.code === "tracking-epic-with-open-sub-issues"
  );
}

/** The open review conversations an Approve has to answer for (#4647). */
export interface OpenThreadsWarning {
  own: number;
  others: number;
  /** The refused request had `force`, so the answer must carry it too. */
  force: boolean;
}

function openThreadsConflict(err: unknown): { own: number; others: number } | null {
  if (!(err instanceof ApiError) || err.code !== "open-review-threads") return null;
  return (err.body?.openThreads as { own: number; others: number } | undefined) ?? null;
}

/**
 * The request side of a task's spawn/promote actions (Claim, Retry, Approve,
 * Re-review): one `submitting` flag, one error, and the per-action failure
 * text. Shared by the full `TaskActions` block and the GitHub sidebar's
 * compact row actions (#2461), so the two cannot drift.
 *
 * No optimistic state: each action fires its request and the next tasks poll
 * reflects whatever actually happened (GateActions' pattern).
 *
 * `onError`, when given, receives every error (and `null` when an action
 * starts) instead of the hook keeping it: a list row has no room for its own
 * error line and reports it to its section.
 */
export function useTaskActions(
  task: Task,
  opts: { onError?: (message: string | null) => void } = {},
) {
  const claimTask = useDashboardStore((s) => s.claimTask);
  const unclaimTask = useDashboardStore((s) => s.unclaimTask);
  const retryTask = useDashboardStore((s) => s.retryTask);
  const approveTask = useDashboardStore((s) => s.approveTask);
  const reReviewTask = useDashboardStore((s) => s.reReviewTask);
  const [submitting, setSubmitting] = useState(false);
  const [ownError, setOwnError] = useState<string | null>(null);
  // #1020 — non-null while a tracking-epic warning awaits confirmation.
  const [trackingEpicWarning, setTrackingEpicWarning] = useState<string | null>(null);
  const [openThreadsWarning, setOpenThreadsWarning] = useState<OpenThreadsWarning | null>(null);
  const setError = opts.onError ?? setOwnError;

  const run = async (
    action: () => Promise<unknown>,
    fallback: string,
    // Retry has always shown any Error's message, the rest only an ApiError's.
    anyError = false,
  ): Promise<boolean> => {
    setSubmitting(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (err) {
      const shown = anyError ? err instanceof Error : err instanceof ApiError;
      setError(shown ? (err as Error).message : fallback);
      return false;
    } finally {
      setSubmitting(false);
    }
  };

  /** Approve; a tracking epic's 409 sets `trackingEpicWarning` (and returns
   *  "tracking-epic") instead of an error, so the caller can ask to confirm.
   *  Open review findings do the same with `openThreadsWarning`. */
  const approve = async (
    force = false,
    openThreads?: "resolve" | "leave",
  ): Promise<"ok" | "tracking-epic" | "open-threads" | "error"> => {
    setSubmitting(true);
    setError(null);
    const options = { ...(force ? { force } : {}), ...(openThreads ? { openThreads } : {}) };
    try {
      await (force || openThreads ? approveTask(task.id, options) : approveTask(task.id));
      setTrackingEpicWarning(null);
      setOpenThreadsWarning(null);
      return "ok";
    } catch (err) {
      if (isTrackingEpicConflict(err)) {
        setTrackingEpicWarning(err.message);
        return "tracking-epic";
      }
      const open = openThreadsConflict(err);
      if (open) {
        setTrackingEpicWarning(null);
        setOpenThreadsWarning({ ...open, force });
        return "open-threads";
      }
      // Back to the normal row, which has the error line.
      setOpenThreadsWarning(null);
      setError(err instanceof ApiError ? err.message : "Failed to approve task");
      return "error";
    } finally {
      setSubmitting(false);
    }
  };

  return {
    submitting,
    error: ownError,
    setError,
    trackingEpicWarning,
    setTrackingEpicWarning,
    openThreadsWarning,
    setOpenThreadsWarning,
    claim: () => run(() => claimTask(task.id), "Failed to claim task"),
    unclaim: () => run(() => unclaimTask(task.id), "Failed to move the task back to Ready"),
    retry: () => run(() => retryTask(task.id), "Failed to retry task", true),
    reReview: () => run(() => reReviewTask(task.id), "Failed to re-review task"),
    approve,
  };
}

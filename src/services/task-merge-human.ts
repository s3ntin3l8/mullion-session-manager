import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import type { PrReviewThreadsResult } from "./github-write.js";
import { CODE_SCANNING_AUTHOR } from "./trusted-author.js";

// Reasons a task needs a human that are tied to a merge that cannot proceed
// (as opposed to the review-loop reasons `cap` / `no-progress` /
// `finding-persisted`). They live and die with `tasks.mergeError`: recorded
// with it, cleared wherever it is cleared, and by a merge.
export type MergeNeedsHumanReason =
  | "rebase-exhausted"
  | "blocked-threads"
  | "review-comments-incomplete"
  | "workflow-merge"
  | "merge-check-cancelled";

/**
 * A `.set()` value for `tasks.needsHumanReason` that clears a merge-tied
 * reason and leaves every other value (a review-loop reason) alone. Use it at
 * each site that clears `mergeError` without recording a merge. For a recorded
 * merge, use `mergeRecordedSet` instead.
 */
export const clearMergeNeedsHumanReason = sql<
  string | null
>`CASE WHEN needs_human_reason IN ('rebase-exhausted', 'blocked-threads', 'review-comments-incomplete', 'workflow-merge', 'merge-check-cancelled') THEN NULL ELSE needs_human_reason END`;

/** The CI and code-scanning holds, for SQL: they end with the review. */
export const CI_PARK_SQL = sql.raw(
  "'ci-unfixable', 'ci-still-red', 'ci-cancelled', 'code-scanning-alerts'",
);

/** The `.set()` values that drop what a hold recorded beside its reason, where
 * the reason is one of `reasons`. */
export function clearedHoldDetails(reasons: SQL) {
  const unless = <T>(column: string) =>
    sql<T | null>`CASE WHEN needs_human_reason IN (${reasons}) THEN NULL ELSE ${sql.raw(column)} END`;
  return {
    ciHoldNote: unless<string>("ci_hold_note"),
    ciBlockerIssue: unless<number>("ci_blocker_issue"),
    ciFailureKind:
      unless<NonNullable<(typeof tasks.$inferSelect)["ciFailureKind"]>>("ci_failure_kind"),
    ciFailureCause: unless<string>("ci_failure_cause"),
  };
}

/** Like clearMergeNeedsHumanReason, for a recorded merge: the PR is merged, so
 * a `review-post-failed` hold (nothing left to hold) is released too. */
const clearNeedsHumanOnMerge = sql<
  string | null
>`CASE WHEN needs_human_reason IN ('rebase-exhausted', 'blocked-threads', 'review-comments-incomplete', 'workflow-merge', 'merge-check-cancelled', 'review-post-failed', 'pr-closed', 'review-return-failed', 'off-branch', ${CI_PARK_SQL}) THEN NULL ELSE needs_human_reason END`;

/**
 * `tasks.reviewPostPending` value once an approving review's post failed for
 * good (permanent failure, stale head, or the 24 h give-up). It is a terminal
 * hold that lives beside whatever `needsHumanReason` the task carries, which a
 * single column cannot (`holdsForReviewPost` honours it like a pending post);
 * the retry sweep never posts it. Human exits (approve, merge request, the next
 * round's ingest) clear it, and the sweep drops it once the task leaves review.
 */
export const REVIEW_POST_FAILED_MARKER = "review-post-failed";

/** The board's two booleans for the raw `tasks.reviewPostPending` column. */
export function reviewPostFlags(raw: string | null) {
  return {
    reviewPostPending: raw !== null && raw !== REVIEW_POST_FAILED_MARKER,
    reviewPostFailed: raw === REVIEW_POST_FAILED_MARKER,
  };
}

/** A `.set()` value for `tasks.reviewPostPending` that clears only the
 * terminal failed marker, leaving a genuinely pending post untouched. */
export const clearReviewPostFailedMarker = sql<
  string | null
>`CASE WHEN review_post_pending = 'review-post-failed' THEN NULL ELSE review_post_pending END`;

/**
 * The one `.set()` value for every site that records a merge (`mergedAt`): it
 * pairs the date with the reason clear (`clearNeedsHumanOnMerge`) and the
 * review-post marker clear (and `endedSupersededAt` with its two companions), because a merged PR has
 * nothing left to hold.
 * `extra` carries the site's own columns (`archivedAt`, `status`, ...).
 * `test/services/task-merge-set-sites.test.ts` fails a site that assigns
 * `mergedAt` without it.
 */
export function mergeRecordedSet<T extends object>(mergedAt: Date, extra?: T) {
  return {
    ...extra,
    mergedAt,
    staleBaseRefreshes: 0,
    endedSupersededAt: null,
    supersededByPrNumber: null,
    supersededLeftoverFiles: null,
    // A hold that only waited is moot now; a recorded failure is left to the sweep.
    mergeError: sql<string | null>`CASE WHEN merge_waiting THEN NULL ELSE merge_error END`,
    mergeWaiting: false,
    needsHumanReason: clearNeedsHumanOnMerge,
    ...clearedHoldDetails(sql`'off-branch', ${CI_PARK_SQL}`),
    reviewPostPending: clearReviewPostFailedMarker,
    pendingReviewReturn: null,
  } as T & {
    mergedAt: Date;
    staleBaseRefreshes: 0;
    endedSupersededAt: null;
    supersededByPrNumber: null;
    supersededLeftoverFiles: null;
    mergeError: SQL<string | null>;
    mergeWaiting: false;
    needsHumanReason: typeof clearNeedsHumanOnMerge;
  } & ReturnType<typeof clearedHoldDetails> & {
      reviewPostPending: typeof clearReviewPostFailedMarker;
      pendingReviewReturn: null;
    };
}

/** What `recordMergeIfUnmerged` takes, so a caller cannot record a merge with a
 * hand-built patch (it lacks the marker and reason clears, so it fails to type-check). */
export type MergeRecordedPatch = ReturnType<typeof mergeRecordedSet<{ archivedAt?: Date }>>;

/** The `.set()` fields that clear a human-attention flag and its paired CI-hold
 * note together, so clearing `needsHumanReason` never leaves a stale `ciHoldNote`
 * on the row. */
export const CLEARED_NEEDS_HUMAN = {
  needsHumanReason: null,
  ciHoldNote: null,
  ciBlockerIssue: null,
  ciFailureKind: null,
  ciFailureCause: null,
} as const;

/** The `.set()` fields that clear a merge error and its merge-tied reason. A
 * "Merge anyway" override (`mergeOverrideHeadSha`) goes with it: it answers one
 * hold, so a cleared hold must not leave it armed for the next. */
export const CLEARED_MERGE_ERROR = {
  mergeError: null,
  mergeWaiting: false,
  mergeBlockedThreads: null,
  mergeOverrideHeadSha: null,
  needsHumanReason: clearMergeNeedsHumanReason,
};

/** Like CLEARED_MERGE_ERROR, for a human merge request: that also acts on a
 * `review-post-failed` hold (holdsForReviewPost), so it is released too. A hold
 * that only waits has not failed, so its reason stays (#4823). */
export function clearedFor(reason: string | null | undefined) {
  return {
    ...CLEARED_MERGE_ERROR,
    ...(reason === "review-post-failed" ? CLEARED_NEEDS_HUMAN : {}),
    mergeError: sql<string | null>`CASE WHEN merge_waiting THEN merge_error END`,
    mergeWaiting: sql<boolean>`merge_waiting`,
    reviewPostPending: clearReviewPostFailedMarker,
  };
}

/** `merge-check-cancelled` also takes over whatever an approval left behind on a
 * `done` task (`cap`, `code-scanning-alerts`, ...): that is history by then, and
 * "Re-run failed jobs" hangs off this reason. */
function replacesLeftover(reason: MergeNeedsHumanReason) {
  return reason === "merge-check-cancelled" ? sql`status = 'done'` : sql`0`;
}

// A confirmed-merged task never carries a merge error: `mergedAt` wins over a
// late failure from an in-flight request or a slow sweep (a webhook or a
// concurrent reconcile may have recorded the merge while this one was still
// waiting on a timeout), so the write is a no-op once `mergedAt` is set.
//
// `needsHumanReason` names a merge failure only a human can fix. It is set
// whatever the task's status, but never over a review-loop reason (`cap`, ...)
// already parked on the task (`replacesLeftover` excepted). Recording any other error clears a stale
// merge-tied reason: the cause changed.
export function recordMergeError(
  app: FastifyInstance,
  taskId: number,
  message: string,
  needsHumanReason?: MergeNeedsHumanReason,
  blockedThreads?: MergeBlockedThreads | null,
  // The hold needs nobody: the merge happens by itself once what it waits for is done.
  waiting = false,
): void {
  app.db
    .update(tasks)
    .set({
      mergeError: message,
      mergeWaiting: waiting,
      // A recorded hold replaces the one a "Merge anyway" answered: it must not stay
      // armed for whatever the PR reads as next on the same head.
      mergeOverrideHeadSha: null,
      mergeBlockedThreads:
        needsHumanReason === "blocked-threads" && blockedThreads
          ? JSON.stringify(blockedThreads)
          : null,
      needsHumanReason: needsHumanReason
        ? sql`CASE WHEN needs_human_reason IS NULL OR needs_human_reason IN ('rebase-exhausted', 'blocked-threads', 'review-comments-incomplete', 'workflow-merge', 'merge-check-cancelled') OR ${replacesLeftover(needsHumanReason)} THEN ${needsHumanReason} ELSE needs_human_reason END`
        : clearMergeNeedsHumanReason,
    })
    .where(and(eq(tasks.id, taskId), isNull(tasks.mergedAt)))
    .run();
}

/** One foreign open review thread, as shown on the task. */
export interface BlockedThread {
  author: string;
  /** `path:line` of the first comment, when it has a path. */
  location: string | null;
  /** First line of the first comment, markdown noise stripped, capped. */
  excerpt: string;
  /** The thread's first comment on GitHub. */
  url: string | null;
  /** Set when the thread is a code-scanning alert annotation. */
  alert: { number: number | null; url: string | null } | null;
}

export interface MergeBlockedThreads {
  /** How many foreign threads are open (may exceed `threads.length`). */
  total: number;
  threads: BlockedThread[];
}

const MAX_BLOCKED_THREADS = 3;
export const ALERT_URL_RE =
  /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/security\/code-scanning\/(\d+)/;

function firstLine(body: string): string {
  for (const raw of body.split("\n")) {
    const line = raw
      .replace(/^[\s#>*_-]+/, "")
      .replace(/[*_`]+/g, "")
      .trim();
    if (line) return line.length > 140 ? `${line.slice(0, 139)}…` : line;
  }
  return "";
}

/**
 * The unresolved threads Mullion did not open (a code-scanning bot, a
 * reviewer), classified by author rather than `isResolved` alone because the
 * thread snapshot predates Mullion's own resolve pass.
 */
export async function foreignOpenThreads(
  result: PrReviewThreadsResult,
  resolveMullionLogins: (viewerLogin: string | null) => Promise<ReadonlySet<string>>,
): Promise<PrReviewThreadsResult["threads"]> {
  const mullionLogins = await resolveMullionLogins(result.viewerLogin);
  return result.threads.filter(
    (t) =>
      !t.isResolved &&
      !(t.comments.length > 0 && t.comments.every((c) => mullionLogins.has(c.author ?? ""))),
  );
}

/** The merge-error message for a blocked PR's thread list, plus the capped
 * summary of the foreign open threads (null when there are none). Null result:
 * nothing unresolved, so the caller's generic message stands. */
export async function describeBlockingThreads(
  result: PrReviewThreadsResult,
  resolveMullionLogins: (viewerLogin: string | null) => Promise<ReadonlySet<string>>,
): Promise<{ message: string; detail: MergeBlockedThreads | null } | null> {
  if (result.truncated) {
    return {
      message: "Blocked on the PR, but its review threads couldn't be fully enumerated",
      detail: null,
    };
  }
  const unresolved = result.threads.filter((t) => !t.isResolved).length;
  if (unresolved === 0) return null;
  const foreign = await foreignOpenThreads(result, resolveMullionLogins);
  return {
    message: `Blocked on ${unresolved} unresolved review conversation${unresolved === 1 ? "" : "s"}`,
    detail: foreign.length > 0 ? summarizeBlockedThreads(foreign) : null,
  };
}

/** #4647 — the message and summary for a PR with changes requested whose
 * conversations are also open. Mullion's own count only when its last verdict is
 * not an approving one. Null: none count, or they could not all be read. */
export async function describeChangesRequestedThreads(
  result: PrReviewThreadsResult,
  resolveMullionLogins: (viewerLogin: string | null) => Promise<ReadonlySet<string>>,
  countOwn: boolean,
): Promise<{ message: string; detail: MergeBlockedThreads | null } | null> {
  if (result.truncated || result.threads.every((t) => t.isResolved)) return null;
  const foreign = await foreignOpenThreads(result, resolveMullionLogins);
  const count = countOwn ? result.threads.filter((t) => !t.isResolved).length : foreign.length;
  if (count === 0) return null;
  return {
    message: `${count} review conversation${count === 1 ? " is" : "s are"} still open; changes were requested on the PR`,
    detail: foreign.length > 0 ? summarizeBlockedThreads(foreign) : null,
  };
}

/** Summarise foreign open threads for the task card (capped). */
export function summarizeBlockedThreads(
  threads: PrReviewThreadsResult["threads"],
): MergeBlockedThreads {
  return {
    total: threads.length,
    threads: threads.slice(0, MAX_BLOCKED_THREADS).map((t) => {
      const c = t.comments[0];
      const author = c?.author ?? "unknown";
      const body = c?.body ?? "";
      const m = ALERT_URL_RE.exec(body);
      const isAlert = author.replace(/\[bot\]$/, "") === CODE_SCANNING_AUTHOR || m !== null;
      return {
        author,
        location: c?.path ? (c.line != null ? `${c.path}:${c.line}` : c.path) : null,
        excerpt: firstLine(body),
        url: c?.url ?? null,
        alert: isAlert ? { number: m ? Number(m[1]) : null, url: m ? m[0] : null } : null,
      };
    }),
  };
}

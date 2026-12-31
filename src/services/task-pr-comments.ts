// The reading half of the PR-comment return (#757), read once per auto-approve
// visit for both the flow and the next-step decision (#4511). No DB write.

import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveGitHubToken, resolveMullionReviewLogins } from "./github-integration.js";
import { fetchPullRequestReviewThreads } from "./github-write.js";
import { commandSupportsSeed } from "./task-agent-resolve.js";
import { sanitiseCiUnfixableReason } from "./task-ci-return-hold.js";
import { ALERT_URL_RE, summarizeBlockedThreads } from "./task-merge-human.js";
import { CODE_SCANNING_AUTHOR } from "./trusted-author.js";
import { collectableNits, type CollectedNit } from "./task-collected-nits.js";
import { collectableKindOfComment } from "./task-review-kind.js";
import { hasCurrentApproval } from "./task-review-signals.js";
import { isTrustedPrAuthor, logIgnoredPrComments, resolveTrustedPrLogins } from "./task-trust.js";

type ReviewThreads = Awaited<ReturnType<typeof fetchPullRequestReviewThreads>>;
type ReviewComment = ReviewThreads["threads"][number]["comments"][number];

export type PrCommentRead =
  /** `none` covers a task no comment could return to its worker. `alertThread`
   * names an open code-scanning conversation the worker was already sent back for. */
  | { kind: "none"; alertThread?: string }
  | { kind: "unreadable" }
  | { kind: "truncated" }
  | {
      kind: "read";
      newComments: ReviewComment[];
      newestCommentAt: Date;
      /** Set when every one sits inside an approving review of an approved task
       * and all are collected for a later sweep instead of a round. */
      nits: CollectedNit[] | null;
      /** A thread of theirs also holds an untrusted comment. */
      withheld: boolean;
      alertThread?: string;
    };

/** `path:line — first line` of an unresolved code-scanning conversation the
 * cursor already covers: a round delivered it and it is still open. */
function sentBackAlertThread(result: ReviewThreads, cursor: Date | null): string | undefined {
  const thread = result.threads.find((t) => {
    const first = t.comments[0];
    return (
      !t.isResolved &&
      first?.author?.replace(/\[bot\]$/, "") === CODE_SCANNING_AUTHOR &&
      ALERT_URL_RE.test(first.body) &&
      cursor !== null &&
      new Date(first.createdAt).getTime() <= cursor.getTime()
    );
  });
  if (!thread) return undefined;
  const { location, excerpt } = summarizeBlockedThreads([thread]).threads[0];
  return sanitiseCiUnfixableReason([location, excerpt].filter(Boolean).join(" — "));
}

/**
 * New comments: unresolved threads, newer than `tasks.lastPrReviewCommentAt`,
 * from trusted authors, excluding Mullion's own review posts.
 *
 * The cursor is the whole reason this can't just check "any unresolved thread
 * exists": a GitHub review thread stays unresolved until a human clicks
 * Resolve, so without a cursor the SAME thread would drive a fresh round on
 * every reconcile tick forever.
 *
 * Resolves its own `repoRef` rather than reusing the sweep's CI lookup —
 * deliberately decoupled, so a CI-fetch failure (or a project with no CI runs
 * at all) doesn't also block PR-comment ingestion. Fresh review, PR #784: REST
 * and GraphQL are metered against separate rate-limit buckets, so a REST-side
 * failure is exactly the case where this call would otherwise still succeed.
 */
export async function readNewPrComments(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<PrCommentRead> {
  if (task.prNumber === null) return { kind: "none" };
  if (task.worktreePath === null || task.agentCommand === null) return { kind: "none" };
  if (!commandSupportsSeed(task.agentCommand)) return { kind: "none" };

  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return { kind: "unreadable" };
  // "write", not "read" — deliberately matching postReviewFindingsComment's
  // own scope (task-github-sync.ts), even though this call itself only
  // reads. Fresh review, PR #784: an App installed before the "read" scope
  // (actions/metadata) existed on it 422s a "read" mint specifically and
  // falls back to the PAT (see getInstallationToken's own doc comment,
  // github-app.ts) while a "write" mint for the SAME installation still
  // succeeds — so a "read" token here could authenticate as a genuinely
  // different identity (the PAT owner) than postReviewFindingsComment's
  // "write" token (the App). Matching scopes keeps the PRIMARY identity
  // consistent between the two calls; the reviewer App's own identity
  // (below) is resolved independently and doesn't depend on this.
  const token = await resolveGitHubToken(app, repoRef, "write");
  if (!token) return { kind: "unreadable" };

  let result: ReviewThreads;
  try {
    result = await fetchPullRequestReviewThreads(token, repoRef.owner, repoRef.repo, task.prNumber);
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task reconcile: PR review comment fetch failed — waiting to retry",
    );
    return { kind: "unreadable" };
  }
  if (result.truncated) return { kind: "truncated" };

  const cursor = task.lastPrReviewCommentAt;
  const alertThread = sentBackAlertThread(result, cursor);
  // Unresolved + cursor-filtered only, author identity NOT yet checked —
  // deliberately ordered before resolveMullionReviewLogins below (round 2,
  // self-review): that call is a live, uncached GraphQL round trip (the
  // reviewer App's login never changes, but nothing here caches it), and
  // the ordinary case — nothing new since last tick — should never pay for
  // it. Only a task with an actual candidate comment reaches that call.
  const candidateComments = result.threads
    .filter((t) => !t.isResolved)
    .flatMap((t) => t.comments)
    .filter((c) => c.author !== null)
    .filter((c) => cursor === null || new Date(c.createdAt).getTime() > cursor.getTime());
  if (candidateComments.length === 0) return { kind: "none", alertThread };

  // Only trusted authors' text may reach a worker (task-trust.ts). Everything
  // below, the cursor included, sees trusted comments alone, so an ignored one
  // neither starts a round nor hides a trusted one. A PR it blocks from
  // merging is surfaced by the merge sweep ("blocked-threads").
  const trustedLogins = await resolveTrustedPrLogins(app);
  const trusted = candidateComments.filter((c) => isTrustedPrAuthor(c, trustedLogins));
  logIgnoredPrComments(
    app,
    task.id,
    candidateComments.filter((c) => !trusted.includes(c)),
  );
  if (trusted.length === 0) return { kind: "none", alertThread };

  // Fresh review: a gating review round (#737/#827) posts its findings from
  // the REVIEWER App, a distinct identity from the primary token above —
  // `result.viewerLogin` alone no longer covers "Mullion's own comments."
  // Without this, an unresolved thread from Mullion's own review gets
  // re-ingested here as if a human had posted it, on the very same tick a
  // clean follow-up verdict lands, burning an auto-return round on nothing.
  const mullionLogins = await resolveMullionReviewLogins(app, repoRef, result.viewerLogin);

  // Excludes Mullion's own review posts (primary identity or reviewer App —
  // see resolveMullionReviewLogins). `c.author` is non-null by construction
  // of `candidateComments` above (TypeScript can't see that through the
  // closure, hence the redundant-looking check).
  const newComments = trusted.filter((c) => c.author !== null && !mullionLogins.has(c.author));
  if (newComments.length === 0) return { kind: "none", alertThread };

  // Comments a reviewer posted INSIDE an approving review are suggestions:
  // they are collected, but only on a task Task Master itself currently
  // approves (`hasCurrentApproval`). A reply under an approval belongs to its
  // own COMMENTED review, so it — and any batch mixing the two — takes the
  // ordinary path.
  const approvedBatch =
    hasCurrentApproval(task) && newComments.every((c) => c.reviewState === "APPROVED");

  return {
    kind: "read",
    alertThread,
    newComments,
    newestCommentAt: new Date(Math.max(...newComments.map((c) => new Date(c.createdAt).getTime()))),
    nits: approvedBatch
      ? collectableNits(
          newComments.map((c) => ({
            file: c.path,
            line: c.line,
            kind: collectableKindOfComment(c.body),
            text: c.body,
          })),
        )
      : null,
    withheld: result.threads.some(
      (t) =>
        t.comments.some((c) => newComments.includes(c)) &&
        t.comments.some(
          (c) => !mullionLogins.has(c.author ?? "") && !isTrustedPrAuthor(c, trustedLogins),
        ),
    ),
  };
}

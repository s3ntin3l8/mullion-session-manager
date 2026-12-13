// A pull request's review threads with their resolved state (#757), read in
// full: every page of threads and of each thread's comments, up to a request
// cap. Split out of github-write.ts, which re-exports it.

import { githubGraphQL } from "./github-graphql.js";

/** GitHub's `PullRequestReviewState`. */
export type PrReviewState =
  "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";

export interface PrReviewThreadComment {
  /** Null for a deleted/ghost account — GitHub itself allows this. */
  author: string | null;
  /** The author's GraphQL `__typename` (`User`, `Bot`, ...). */
  authorType?: string;
  /** GitHub's `authorAssociation`. Absent reads as untrusted (task-trust.ts). */
  authorAssociation?: string;
  createdAt: string;
  /** Null on rare malformed data only — a real inline review comment always
   * has one; not worth a runtime guard for a case the schema doesn't
   * actually produce. */
  path: string | null;
  line: number | null;
  body: string;
  /** The comment's permalink on GitHub, when the fetch returned it. */
  url?: string;
  /** State of the review this comment was posted as part of (APPROVED,
   * CHANGES_REQUESTED, COMMENTED, DISMISSED, PENDING), or null when GitHub
   * reports none — a reply in a thread belongs to its own review, so a human
   * answering under an approval reads COMMENTED, not APPROVED. */
  reviewState: PrReviewState | null;
}

export interface PrReviewThread {
  /** GraphQL node id — the argument `resolveReviewThread` below needs. Not
   * a REST comment id and not interchangeable with one. */
  id: string;
  isResolved: boolean;
  comments: PrReviewThreadComment[];
}

export interface PrReviewThreadsResult {
  /** The login of whichever identity `token` authenticates as, normalized
   * (see `stripBotSuffix`) to match `author.login` on that same account's
   * own posted content — a human login for a PAT fallback. NOT the same as
   * "Mullion's own comments": since #737/#827 a gating review round posts
   * from a SECOND, distinct identity (the reviewer App), which this token's
   * own login does not cover. Callers filtering out Mullion's own posts must
   * check against `resolveMullionReviewLogins` (github-integration.ts), not
   * this field alone. */
  viewerLogin: string | null;
  threads: PrReviewThread[];
  /** True when the request cap was reached (or GitHub stopped paging early)
   * before every thread and comment was read. A caller that acts on the
   * absence of a comment must treat this as "unknown", never as "none". */
  truncated: boolean;
}

const REVIEW_THREADS_PAGE_SIZE = 100;
const REVIEW_THREAD_COMMENTS_PAGE_SIZE = 50;
const MORE_COMMENTS_PAGE_SIZE = 100;
/** GraphQL requests one call may spend, both kinds of page together. */
export const MAX_REVIEW_THREAD_REQUESTS = 40;

/**
 * GitHub's `viewer { login }` field appends a `[bot]` suffix for a GitHub
 * App installation token's synthetic viewer identity, but the SAME account's
 * `author { login }` on content it actually posts (a review, a comment) does
 * not carry that suffix — confirmed live, 2026-08-27: an installed reviewer
 * App's `viewer.login` read `"mullion-reviewer[bot]"` while that exact App's
 * own posted review's `author.login` on the same PR read `"mullion-reviewer"`.
 * Every comparison in this file (and `resolveMullionReviewLogins`,
 * github-integration.ts) between a viewer-derived login and an
 * author-derived login needs this normalization, or the two never match
 * despite being the same account — which is exactly what let a reviewer
 * App's own unresolved review threads get re-ingested as human feedback and
 * never auto-resolved (D0/D1, #833/#834) even after those fixes landed.
 */
const BOT_SUFFIX = "[bot]";
export function stripBotSuffix(login: string): string {
  return login.endsWith(BOT_SUFFIX) ? login.slice(0, -BOT_SUFFIX.length) : login;
}

interface CommentNode {
  author: { login: string; __typename?: string } | null;
  authorAssociation?: string;
  createdAt: string;
  path: string | null;
  line: number | null;
  body: string;
  url: string | null;
  pullRequestReview: { state: PrReviewState } | null;
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface CommentConnection {
  totalCount: number;
  pageInfo?: PageInfo;
  nodes: CommentNode[];
}

interface ThreadNode {
  id: string;
  isResolved: boolean;
  comments: CommentConnection;
}

interface ThreadsPage {
  viewer: { login: string } | null;
  repository: {
    pullRequest: {
      reviewThreads: { totalCount: number; pageInfo?: PageInfo; nodes: ThreadNode[] } | null;
    } | null;
  } | null;
}

const COMMENT_FIELDS = `
  author { login __typename }
  authorAssociation
  createdAt
  path
  line
  body
  url
  pullRequestReview { state }`;

const THREADS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $threadsFirst: Int!, $commentsFirst: Int!, $after: String) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: $threadsFirst, after: $after) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          comments(first: $commentsFirst) {
            totalCount
            pageInfo { hasNextPage endCursor }
            nodes {${COMMENT_FIELDS}}
          }
        }
      }
    }
  }
}`;

const THREAD_COMMENTS_QUERY = `query($id: ID!, $commentsFirst: Int!, $after: String) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(first: $commentsFirst, after: $after) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {${COMMENT_FIELDS}}
      }
    }
  }
}`;

function toComment(c: CommentNode): PrReviewThreadComment {
  return {
    author: c.author?.login ?? null,
    ...(c.author?.__typename ? { authorType: c.author.__typename } : {}),
    ...(c.authorAssociation ? { authorAssociation: c.authorAssociation } : {}),
    createdAt: c.createdAt,
    path: c.path,
    line: c.line,
    body: c.body,
    ...(c.url ? { url: c.url } : {}),
    reviewState: c.pullRequestReview?.state ?? null,
  };
}

/**
 * #757 — resolved-vs-unresolved review thread state, REST has no equivalent
 * for. Reads every page, spending at most `MAX_REVIEW_THREAD_REQUESTS`
 * requests; `truncated` says that was not enough. A failed request throws.
 */
export async function fetchPullRequestReviewThreads(
  token: string,
  owner: string,
  repo: string,
  number: number,
): Promise<PrReviewThreadsResult> {
  let requests = 0;
  let viewerLogin: string | null = null;
  let total = 0;
  const nodes: ThreadNode[] = [];
  let after: string | null = null;
  do {
    requests++;
    const data: ThreadsPage = await githubGraphQL<ThreadsPage>(token, THREADS_QUERY, {
      owner,
      repo,
      number,
      threadsFirst: REVIEW_THREADS_PAGE_SIZE,
      commentsFirst: REVIEW_THREAD_COMMENTS_PAGE_SIZE,
      ...(after === null ? {} : { after }),
    });
    viewerLogin ??= data.viewer?.login ? stripBotSuffix(data.viewer.login) : null;
    const page = data.repository?.pullRequest?.reviewThreads;
    if (!page) break;
    total = page.totalCount;
    nodes.push(...page.nodes);
    after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after !== null && requests < MAX_REVIEW_THREAD_REQUESTS);

  let truncated = total > nodes.length;
  const threads: PrReviewThread[] = [];
  for (const thread of nodes) {
    const comments = [...thread.comments.nodes];
    const info = thread.comments.pageInfo;
    let cursor = info?.hasNextPage ? info.endCursor : null;
    while (cursor !== null && requests < MAX_REVIEW_THREAD_REQUESTS) {
      requests++;
      const data: { node: { comments?: CommentConnection } | null } = await githubGraphQL(
        token,
        THREAD_COMMENTS_QUERY,
        { id: thread.id, commentsFirst: MORE_COMMENTS_PAGE_SIZE, after: cursor },
      );
      const page: CommentConnection | undefined = data.node?.comments;
      if (!page) break;
      comments.push(...page.nodes);
      cursor = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
    }
    if (thread.comments.totalCount > comments.length) truncated = true;
    const mapped = comments.map(toComment);
    threads.push({ id: thread.id, isResolved: thread.isResolved, comments: mapped });
  }

  return { viewerLogin, threads, truncated };
}

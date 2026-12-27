// The shared GraphQL POST, split out of github-write.ts so that the review
// thread and review history readers can use it without importing that file.

import { GitHubApiError } from "./github.js";
import {
  githubApiFetch,
  classifyRateLimit,
  classifyGraphQLRateLimit,
  recordGitHubRateLimitResponse,
} from "./github-fetch.js";
import { GitHubWriteScopeError } from "./github-request.js";

/**
 * Minimal GraphQL POST — this repo's first GraphQL call (every other write
 * in this file is REST). Needed because REST's `PATCH /pulls/:number` has
 * no `draft` field: converting a draft PR to ready-for-review is
 * GraphQL-only (`markPullRequestReadyForReview`). Also used by
 * `fetchPullRequestReviewThreads` (github-review-threads.ts, #757) — resolved/unresolved thread
 * state has no REST equivalent either. Deliberately not a general-purpose
 * client library, just a shared low-level POST both callers build their own
 * query/variables against, with the same error-shape posture
 * (`GitHubWriteScopeError` on 403/404, `GitHubApiError` otherwise) as every
 * REST helper in github-write.ts so a caller can handle both uniformly.
 */
export async function githubGraphQL<T>(
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const res = await githubApiFetch("/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const responseBody = await res.text().catch(() => `(no response body — HTTP ${res.status})`);
    // #759 — same classify-before-scope-error ordering as githubRequest
    // above. githubApiFetch already recorded this into the shared budget;
    // this call site still needs to throw its own typed error rather than
    // falling into the write-scope branch below.
    const rateLimit = classifyRateLimit(res);
    if (rateLimit) throw rateLimit;
    if (res.status === 403 || res.status === 404) {
      throw new GitHubWriteScopeError(
        `GitHub rejected this write (HTTP ${res.status}) — the connected token likely lacks write access. ${responseBody}`.trim(),
        res.status,
      );
    }
    throw new GitHubApiError(
      `GitHub GraphQL API error (HTTP ${res.status}): ${responseBody}`,
      res.status,
    );
  }

  // GraphQL's own error-signaling convention: a 200 response can still
  // carry an `errors` array (e.g. a permission error scoped to one field) —
  // unlike REST, a non-2xx status isn't the only failure signal.
  const json = (await res.json()) as {
    data?: T;
    errors?: Array<{ type?: string; message: string }>;
  };
  if (json.errors && json.errors.length > 0) {
    const rateLimit = classifyGraphQLRateLimit(res, json.errors);
    if (rateLimit) {
      recordGitHubRateLimitResponse(`Bearer ${token}`, "POST", "/graphql", res, rateLimit);
      throw rateLimit;
    }
    throw new GitHubApiError(
      `GitHub GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`,
      res.status,
    );
  }
  if (json.data === undefined) {
    throw new GitHubApiError("GitHub GraphQL response had no data", res.status);
  }
  return json.data;
}

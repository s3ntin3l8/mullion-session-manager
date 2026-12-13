// Paging of review threads and their comments, and what `truncated` means.
import { describe, it, expect } from "vitest";
import { fetchPullRequestReviewThreads } from "../../src/services/github-write.js";
import { MAX_REVIEW_THREAD_REQUESTS } from "../../src/services/github-review-threads.js";
import { fetchMock, jsonResponse, useGithubWriteFetch } from "../helpers/github-write-fetch.js";

const comment = (body: string) => ({
  author: { login: "octocat", __typename: "User" },
  authorAssociation: "OWNER",
  createdAt: "2026-08-20T10:00:00Z",
  path: "src/x.ts",
  line: 1,
  body,
  pullRequestReview: null,
});
const page = (bodies: string[], totalCount: number, endCursor: string | null) => ({
  totalCount,
  pageInfo: { hasNextPage: endCursor !== null, endCursor },
  nodes: bodies.map(comment),
});
const threadsPage = (ids: string[], totalCount: number, endCursor: string | null, comments = 1) =>
  jsonResponse(200, {
    data: {
      viewer: { login: "bot" },
      repository: {
        pullRequest: {
          reviewThreads: {
            totalCount,
            pageInfo: { hasNextPage: endCursor !== null, endCursor },
            nodes: ids.map((id) => ({
              id,
              isResolved: false,
              comments: page([`${id}-first`], comments, comments > 1 ? `${id}-c1` : null),
            })),
          },
        },
      },
    },
  });
const sentVariables = (call: number) =>
  JSON.parse((fetchMock.mock.calls[call][1] as RequestInit).body as string).variables;

describe("fetchPullRequestReviewThreads paging", () => {
  useGithubWriteFetch();

  it("reads every page of threads and of a thread's comments", async () => {
    fetchMock
      .mockResolvedValueOnce(threadsPage(["T1"], 2, "p2", 2))
      .mockResolvedValueOnce(threadsPage(["T2"], 2, null))
      .mockResolvedValueOnce(
        jsonResponse(200, { data: { node: { comments: page(["T1-second"], 2, null) } } }),
      );

    const result = await fetchPullRequestReviewThreads("tok", "o", "r", 1);

    expect(result.truncated).toBe(false);
    expect(result.threads.map((t) => t.comments.map((c) => c.body))).toEqual([
      ["T1-first", "T1-second"],
      ["T2-first"],
    ]);
    expect(sentVariables(1)).toMatchObject({ after: "p2" });
    expect(sentVariables(2)).toMatchObject({ id: "T1", after: "T1-c1" });
  });

  it("says it is truncated when the request cap is reached", async () => {
    fetchMock.mockImplementation(async () => threadsPage(["T"], 100_000, "more"));

    const result = await fetchPullRequestReviewThreads("tok", "o", "r", 1);

    expect(result.truncated).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_REVIEW_THREAD_REQUESTS);
  });

  it("says it is truncated when a thread's comments could not all be read", async () => {
    fetchMock
      .mockResolvedValueOnce(threadsPage(["T1"], 1, null, 3))
      .mockResolvedValueOnce(jsonResponse(200, { data: { node: null } }));

    const result = await fetchPullRequestReviewThreads("tok", "o", "r", 1);

    expect(result.truncated).toBe(true);
  });
});

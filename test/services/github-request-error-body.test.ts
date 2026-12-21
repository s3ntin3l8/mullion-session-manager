import { describe, expect, it, vi } from "vitest";
import { GITHUB_FETCH_MAX_RETRIES } from "../../src/services/github-fetch.js";
import { githubRequest } from "../../src/services/github-request.js";
import { githubGraphQL } from "../../src/services/github-write.js";
import { GitHubApiError } from "../../src/services/github.js";
import { fetchMock, textResponse, useGithubWriteFetch } from "../helpers/github-write-fetch.js";

describe.each([
  {
    name: "REST GET",
    status: 404,
    request: () => githubRequest("tok", "owner", "repo", "GET", "/issues/1"),
  },
  {
    name: "REST POST",
    status: 403,
    request: () => githubRequest("tok", "owner", "repo", "POST", "/issues/1", {}),
  },
  {
    name: "GraphQL",
    status: 404,
    request: () => githubGraphQL("tok", "query { viewer { login } }", {}),
  },
  {
    name: "GraphQL",
    status: 500,
    request: () => githubGraphQL("tok", "query { viewer { login } }", {}),
  },
])("$name GitHub request error body (HTTP $status)", ({ request, status }) => {
  useGithubWriteFetch();

  it("reports the status in the fallback when the body read fails", async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new Error("Connection dropped while reading the body"));
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(body, { status }));

    const result = request();
    await expect(result).rejects.toBeInstanceOf(GitHubApiError);
    await expect(result).rejects.toThrow(`(no response body — HTTP ${status})`);
  });

  it("preserves the API's error body verbatim when it can be read", async () => {
    const body = '{\n  "message": "Request failed"\n}';
    fetchMock.mockResolvedValueOnce(textResponse(status, body));

    const result = request();
    await expect(result).rejects.toBeInstanceOf(GitHubApiError);
    await expect(result).rejects.toThrow(body);
  });
});

describe("githubRequest transient failure retries", () => {
  useGithubWriteFetch();

  it("retries a timed-out request and returns the subsequent success", async () => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockRejectedValueOnce(
          new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        )
        .mockResolvedValueOnce(textResponse(200, JSON.stringify({ id: 42 })));

      const promise = githubRequest<{ id: number }>("tok", "owner", "repo", "GET", "/issues/42");
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toEqual({ id: 42 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a 4xx response", async () => {
    fetchMock.mockResolvedValueOnce(textResponse(404, "not found"));
    await expect(githubRequest("tok", "owner", "repo", "GET", "/issues/42")).rejects.toBeInstanceOf(
      GitHubApiError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a timed-out non-idempotent POST", async () => {
    fetchMock.mockRejectedValueOnce(
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    );
    await expect(
      githubRequest("tok", "owner", "repo", "POST", "/issues/42/comments", { body: "hi" }),
    ).rejects.toThrow(/Could not reach GitHub/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a timed-out PUT (merge/update-branch are non-repeatable transitions)", async () => {
    fetchMock.mockRejectedValueOnce(
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    );
    await expect(
      githubRequest("tok", "owner", "repo", "PUT", "/pulls/42/merge", { sha: "abc" }),
    ).rejects.toThrow(/Could not reach GitHub/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws GitHubApiError(0) after exhausting retries on persistent timeouts", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockRejectedValue(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      );
      const promise = githubRequest("tok", "owner", "repo", "GET", "/issues/42");
      const settled = expect(promise).rejects.toThrow(/Could not reach GitHub/);
      await vi.runAllTimersAsync();
      await settled;
      expect(fetchMock).toHaveBeenCalledTimes(GITHUB_FETCH_MAX_RETRIES + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

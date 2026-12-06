import { describe, expect, it } from "vitest";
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

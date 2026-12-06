import { describe, expect, it } from "vitest";
import { githubRequest } from "../../src/services/github-request.js";
import { githubGraphQL } from "../../src/services/github-write.js";
import { GitHubApiError } from "../../src/services/github.js";
import { fetchMock, textResponse, useGithubWriteFetch } from "../helpers/github-write-fetch.js";

describe.each([
  {
    name: "REST",
    request: () => githubRequest("tok", "owner", "repo", "GET", "/issues/1"),
  },
  {
    name: "GraphQL",
    request: () => githubGraphQL("tok", "query { viewer { login } }", {}),
  },
])("$name GitHub request error body", ({ request }) => {
  useGithubWriteFetch();

  it("reports the status in the fallback when the body read fails", async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new Error("Connection dropped while reading the body"));
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 404 }));

    const result = request();
    await expect(result).rejects.toBeInstanceOf(GitHubApiError);
    await expect(result).rejects.toThrow("(no response body — HTTP 404)");
  });

  it("preserves the API's error body verbatim when it can be read", async () => {
    const body = '{\n  "message": "Resource not found"\n}';
    fetchMock.mockResolvedValueOnce(textResponse(404, body));

    const result = request();
    await expect(result).rejects.toBeInstanceOf(GitHubApiError);
    await expect(result).rejects.toThrow(body);
  });
});

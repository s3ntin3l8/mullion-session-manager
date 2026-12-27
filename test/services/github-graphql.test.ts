import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubGraphQL } from "../../src/services/github-graphql.js";
import {
  githubApiFetch,
  GitHubApiError,
  GitHubRateLimitError,
  resetGitHubRateLimitForTests,
} from "../../src/services/github-fetch.js";

// #4418 — GraphQL answers an exceeded rate limit with HTTP 200.
describe("githubGraphQL rate limits on an ok response", () => {
  const fetchMock = vi.fn();
  const call = (token = "tok") => githubGraphQL(token, "query { viewer { login } }", {});
  const answer = (body: unknown, headers: Record<string, string> = {}) =>
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { headers }));
  const spent = () => ({
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600),
  });

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    resetGitHubRateLimitForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetGitHubRateLimitForTests();
  });

  it("pauses only GraphQL for that credential when the primary budget is spent", async () => {
    answer({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }, spent());

    const err = await call().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubRateLimitError);
    expect((err as GitHubRateLimitError).retryAfterMs).toBeGreaterThan(590_000);

    await expect(call()).rejects.toBeInstanceOf(GitHubRateLimitError);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await githubApiFetch("/user", { headers: { Authorization: "Bearer tok" } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("pauses every credential for a secondary limit, waiting for retry-after", async () => {
    answer(
      { errors: [{ message: "You have exceeded a secondary rate limit. Please wait." }] },
      { "retry-after": "120" },
    );

    await expect(call()).rejects.toMatchObject({ retryAfterMs: 120_000 });
    await expect(call("other")).rejects.toBeInstanceOf(GitHubRateLimitError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["Could not resolve to a node", 'Body "secondary rate limit" is invalid'])(
    "throws a plain error and starts no pause for: %s",
    async (message) => {
      answer({ errors: [{ message }] });

      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GitHubApiError);
      expect(err).not.toBeInstanceOf(GitHubRateLimitError);
      await expect(call()).rejects.toThrow(message);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it("returns the data of the last allowed request", async () => {
    answer({ data: { ok: true } }, spent());
    await expect(call()).resolves.toEqual({ ok: true });
  });
});

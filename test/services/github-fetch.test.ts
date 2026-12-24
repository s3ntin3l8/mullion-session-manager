import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  classifyRateLimit,
  GITHUB_FETCH_MAX_RETRIES,
  githubApiFetch,
  GitHubApiError,
  GitHubRateLimitError,
  isGitHubRateLimited,
  githubRateLimitedUntil,
  recordGitHubRateLimit,
  resetGitHubRateLimitForTests,
} from "../../src/services/github-fetch.js";
import { githubCredentialKey } from "../../src/services/github-budget.js";
import { registerGitHubBudgetIdentity } from "../../src/services/github-token-identity.js";

function textResponse(status: number, body: string, headers?: Record<string, string>) {
  return new Response(body, { status, headers });
}

describe("github-fetch service", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    resetGitHubRateLimitForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetGitHubRateLimitForTests();
  });

  describe("classifyRateLimit", () => {
    it("classifies 429 unconditionally, regardless of headers", () => {
      const result = classifyRateLimit(textResponse(429, "rate limited"));
      expect(result).toBeInstanceOf(GitHubRateLimitError);
      expect(result?.statusCode).toBe(429);
    });

    it("returns null for a 403 with neither Retry-After nor X-RateLimit-Remaining: 0", () => {
      expect(classifyRateLimit(textResponse(403, "no access"))).toBeNull();
    });

    it("returns null for a 403 with X-RateLimit-Remaining: 0 but a PAST X-RateLimit-Reset — stale/inconsistent headers are not a live rate limit", () => {
      const pastReset = Math.floor(Date.now() / 1000) - 60;
      const result = classifyRateLimit(
        textResponse(403, "no access", {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(pastReset),
        }),
      );
      expect(result).toBeNull();
    });

    it("returns null for a genuinely unrelated status (200, 404, 500)", () => {
      expect(classifyRateLimit(textResponse(200, "ok"))).toBeNull();
      expect(classifyRateLimit(textResponse(404, "not found"))).toBeNull();
      expect(classifyRateLimit(textResponse(500, "server error"))).toBeNull();
    });

    it("falls back to the default backoff when Retry-After is present but unparseable", () => {
      const result = classifyRateLimit(
        textResponse(429, "rate limited", { "retry-after": "not-a-number-or-date" }),
      );
      expect(result?.retryAfterMs).toBe(60_000);
    });

    it("parses an HTTP-date Retry-After, not just a seconds count", () => {
      const future = new Date(Date.now() + 45_000).toUTCString();
      const result = classifyRateLimit(
        textResponse(429, "rate limited", { "retry-after": future }),
      );
      // Allow a little slack for the time elapsed formatting/parsing the date.
      expect(result?.retryAfterMs).toBeGreaterThan(40_000);
      expect(result?.retryAfterMs).toBeLessThanOrEqual(45_000);
    });
  });

  describe("the shared budget", () => {
    it("isGitHubRateLimited/githubRateLimitedUntil reflect what recordGitHubRateLimit sets", () => {
      expect(isGitHubRateLimited("t")).toBe(false);
      const resumeAt = Date.now() + 10_000;
      recordGitHubRateLimit("Bearer t", resumeAt);
      expect(isGitHubRateLimited("t")).toBe(true);
      expect(githubRateLimitedUntil()).toBe(resumeAt);
    });

    it("recordGitHubRateLimit only ever extends the budget, never shortens it", () => {
      const later = Date.now() + 60_000;
      recordGitHubRateLimit("Bearer t", later);
      recordGitHubRateLimit("Bearer t", later - 59_000);
      expect(githubRateLimitedUntil()).toBe(later);
    });
  });

  describe("pauses per credential", () => {
    const inSeconds = (seconds: number) => String(Math.floor(Date.now() / 1000) + seconds);
    const spent = (seconds: number, status = 403) =>
      textResponse(status, "spent", {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": inSeconds(seconds),
      });
    const send = (token: string | null, path = "/repos/o/r") =>
      githubApiFetch(path, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
    const ok = () => fetchMock.mockImplementation(async () => textResponse(200, "{}"));
    const refused = (token: string | null, path?: string) =>
      expect(send(token, path)).rejects.toBeInstanceOf(GitHubRateLimitError);
    const sent = async (token: string | null, path?: string) =>
      expect((await send(token, path)).status).toBe(200);
    /** A limit on a request with `token`, after which GitHub answers again. */
    async function limit(token: string | null, res: Response, path?: string) {
      fetchMock.mockResolvedValueOnce(res);
      await send(token, path);
      ok();
    }

    it.each([403, 429])(
      "a primary limit (%i) pauses only the credential and resource that hit it",
      async (status) => {
        await limit("a", spent(600, status));

        await refused("a");
        await sent("a", "/graphql");
        await sent("b");
        await sent(null);
      },
    );

    it.each<[string, () => Response]>([
      ["403 with Retry-After", () => textResponse(403, "slow", { "retry-after": "60" })],
      ["429 without budget headers", () => textResponse(429, "slow")],
    ])("a secondary limit (%s) pauses every authenticated credential", async (_title, res) => {
      registerGitHubBudgetIdentity("ghs_first", "installation:1");
      await limit("ghs_first", res());

      await refused("ghs_first");
      await refused("another-installation", "/graphql");
      await sent(null);
    });

    it("a limit on unauthenticated requests pauses only those", async () => {
      await limit(null, textResponse(429, "slow"));

      await refused(null);
      await sent("a");
      expect(githubRateLimitedUntil()).toBeNull();
    });

    it("ends each pause at its own reset", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        await limit("a", spent(60));
        await limit("b", spent(600));
        await limit(null, spent(120));
        const start = Date.now();

        vi.setSystemTime(start + 61_000);
        await sent("a");
        await refused("b");
        await refused(null);

        vi.setSystemTime(start + 121_000);
        await sent(null);
        await refused("b");

        vi.setSystemTime(start + 601_000);
        await sent("b");
        expect(githubRateLimitedUntil()).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the pause of an installation across a new token, and of an App across a new JWT", async () => {
      const jwt = (iss: string, nonce: string) =>
        [{ alg: "RS256" }, { iss, nonce }]
          .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
          .join(".") + `.sig-${nonce}`;
      registerGitHubBudgetIdentity("ghs_old", "installation:2");
      registerGitHubBudgetIdentity("ghs_new", "installation:2");
      await limit("ghs_old", spent(600));
      await limit(jwt("11", "one"), spent(600));

      await refused("ghs_new");
      await refused(jwt("11", "two"));
      await sent(jwt("22", "one"));
      expect(githubCredentialKey(`Bearer ${jwt("11", "one")}`)).toBe("app-jwt:11");
      expect(githubCredentialKey("Bearer secret-token")).not.toContain("secret-token");
    });
  });

  describe("githubApiFetch", () => {
    it("short-circuits with GitHubRateLimitError, without calling fetch, once the budget is set", async () => {
      recordGitHubRateLimit("Bearer t", Date.now() + 10_000);
      await expect(
        githubApiFetch("/repos/o/r", { headers: { Authorization: "Bearer t" } }),
      ).rejects.toBeInstanceOf(GitHubRateLimitError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("records a rate limit into the shared budget even for a caller that doesn't itself throw on 403 — returns the Response as-is per its own contract", async () => {
      fetchMock.mockResolvedValueOnce(
        textResponse(403, "no access", { "x-ratelimit-remaining": "0", "retry-after": "20" }),
      );
      const res = await githubApiFetch("/repos/o/r", { headers: { Authorization: "Bearer t" } });
      // The response is handed back unchanged — 403/404/etc mean different
      // things to different callers, so this function never decides for them.
      expect(res.status).toBe(403);
      // ...but the shared budget still learns about it.
      expect(isGitHubRateLimited("t")).toBe(true);
    });

    it("does not record anything for an ordinary non-rate-limit failure", async () => {
      fetchMock.mockResolvedValueOnce(textResponse(404, "not found"));
      await githubApiFetch("/repos/o/r", { headers: { Authorization: "Bearer t" } });
      expect(isGitHubRateLimited("t")).toBe(false);
    });

    it("still maps a raw network failure to GitHubApiError(msg, 0), unaffected by the rate-limit budget", async () => {
      vi.useFakeTimers();
      try {
        fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
        const promise = githubApiFetch("/repos/o/r");
        const settled = expect(promise).rejects.toSatisfy(
          (err: unknown) => err instanceof GitHubApiError && err.statusCode === 0,
        );
        await vi.runAllTimersAsync();
        await settled;
        expect(fetchMock).toHaveBeenCalledTimes(GITHUB_FETCH_MAX_RETRIES + 1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("retries a timed-out request and returns the subsequent success", async () => {
      vi.useFakeTimers();
      try {
        fetchMock
          .mockRejectedValueOnce(
            new DOMException("The operation was aborted due to timeout", "TimeoutError"),
          )
          .mockResolvedValueOnce(textResponse(200, "ok"));
        const promise = githubApiFetch("/repos/o/r");
        await vi.runAllTimersAsync();
        const res = await promise;
        expect(res.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not retry a 4xx HTTP response", async () => {
      fetchMock.mockResolvedValueOnce(textResponse(404, "not found"));
      const res = await githubApiFetch("/repos/o/r");
      expect(res.status).toBe(404);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("does not retry a non-idempotent POST or PATCH request on network error", async () => {
      fetchMock.mockRejectedValue(new TypeError("fetch failed"));
      await expect(githubApiFetch("/repos/o/r/hooks", { method: "POST" })).rejects.toBeInstanceOf(
        GitHubApiError,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);

      fetchMock.mockClear();
      await expect(
        githubApiFetch("/repos/o/r/hooks/1", { method: "PATCH" }),
      ).rejects.toBeInstanceOf(GitHubApiError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});

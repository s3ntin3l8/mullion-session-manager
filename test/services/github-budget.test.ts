// The request budget and its reserve (#4238), against the real senders with a
// fetch stub that sends the X-RateLimit-* headers.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  backgroundPausedUntil,
  githubReserve,
  resetGitHubBudgetForTests,
  runAtBackgroundPriority,
  setGitHubBudgetLogger,
} from "../../src/services/github-budget.js";
import {
  GitHubRateLimitError,
  githubApiFetch,
  githubRateLimitedUntil,
  resetGitHubRateLimitForTests,
} from "../../src/services/github-fetch.js";
import { githubRequest } from "../../src/services/github-request.js";
import { graphql, resetGraphqlBackoffForTests } from "../../src/services/github-pr-reviews.js";
import {
  registerGitHubBudgetIdentity,
  registerGitHubTokenIdentity,
} from "../../src/services/github-token-identity.js";
import {
  resetGitHubRequestStatsForTests,
  setGitHubRequestStatsLogger,
} from "../../src/services/github-request-stats.js";

let remaining = 100;
let status = 200;
let resetAt = 0;
let sendHeaders = true;
const fetchStub = vi.fn(async () => {
  const headers: Record<string, string> = sendHeaders
    ? {
        "x-ratelimit-limit": "100",
        "x-ratelimit-remaining": String(remaining),
        "x-ratelimit-reset": String(resetAt / 1000),
      }
    : {};
  if (status === 429) headers["retry-after"] = "60";
  return new Response(JSON.stringify({ data: {} }), { status, headers });
});
const log = { info: vi.fn(), warn: vi.fn() };

const read = (token: string) =>
  githubApiFetch("/repos/o/r/pulls?state=open", {
    headers: { Authorization: `Bearer ${token}` },
  });
const inBackground = (token: string) => runAtBackgroundPriority(() => read(token));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  vi.stubGlobal("fetch", fetchStub);
  fetchStub.mockClear();
  log.info.mockClear();
  log.warn.mockClear();
  remaining = 100;
  status = 200;
  sendHeaders = true;
  resetAt = Date.now() + 600_000;
  resetGitHubRateLimitForTests();
  resetGitHubRequestStatsForTests();
  resetGraphqlBackoffForTests();
  setGitHubBudgetLogger(log);
  setGitHubRequestStatsLogger(log);
});

afterEach(() => {
  setGitHubBudgetLogger(undefined);
  setGitHubRequestStatsLogger(undefined);
  resetGitHubBudgetForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("GitHub request budget", () => {
  it("changes nothing without budget headers", async () => {
    sendHeaders = false;
    await inBackground("tok");
    await inBackground("tok");
    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(githubReserve("tok")).toEqual({ level: "ok" });
  });

  it("slows below 25% and refuses only background requests below 10%, without pausing", async () => {
    remaining = 20;
    await read("tok");
    expect(githubReserve("tok").level).toBe("slow");

    remaining = 5;
    await inBackground("tok");
    fetchStub.mockClear();

    await expect(inBackground("tok")).rejects.toBeInstanceOf(GitHubRateLimitError);
    await expect(
      runAtBackgroundPriority(() => githubRequest("tok", "o", "r", "GET", "/pulls/1")),
    ).rejects.toBeInstanceOf(GitHubRateLimitError);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(githubRateLimitedUntil()).toBeNull();
    expect(backgroundPausedUntil()).toBe(resetAt);

    await read("tok");
    await githubRequest("tok", "o", "r", "POST", "/pulls", {});
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("forgets an entry at its reset", async () => {
    remaining = 0;
    await read("tok");
    vi.setSystemTime(resetAt + 1);
    expect(githubReserve("tok")).toEqual({ level: "ok" });
    expect(backgroundPausedUntil()).toBeNull();
  });

  it("keeps two identities apart, and one App installation together", async () => {
    registerGitHubBudgetIdentity("ghs_read", "installation:1");
    registerGitHubBudgetIdentity("ghs_write", "installation:1");
    registerGitHubTokenIdentity("ghs_read", "app:read");
    remaining = 5;
    await read("ghs_read");

    expect(githubReserve("ghs_write").level).toBe("refuse");
    expect(githubReserve("shared").level).toBe("ok");
    await inBackground("shared");
  });

  it("counts GraphQL apart from REST", async () => {
    remaining = 5;
    await graphql("tok", "query", {});
    fetchStub.mockClear();

    await expect(runAtBackgroundPriority(() => graphql("tok", "query", {}))).resolves.toBeNull();
    expect(fetchStub).not.toHaveBeenCalled();
    await inBackground("tok");
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("logs one warning for a refusal and one line when it is over", async () => {
    status = 429;
    remaining = 40;
    await read("secret-token");
    for (let i = 0; i < 5; i++) {
      await expect(read("secret-token")).rejects.toBeInstanceOf(GitHubRateLimitError);
    }

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]![0]).toMatchObject({
      method: "GET",
      path: "/repos/o/r/pulls",
      status: 429,
      resource: "core",
      limit: "100",
      remaining: "40",
      retryAfter: "60",
      resumeAt: "2026-01-01T00:01:00.000Z",
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(log.info.mock.calls).toEqual([
      [{ durationMs: 60_000 }, "[github] GitHub requests are back to normal"],
    ]);
    expect(JSON.stringify([log.warn.mock.calls, log.info.mock.calls])).not.toContain("secret");
  });

  it("warns once when GitHub refuses a GraphQL query", async () => {
    status = 429;
    await graphql("tok", "query", {});
    await graphql("tok", "query", {});
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]![0]).toMatchObject({ path: "/graphql", resource: "graphql" });
  });

  it("keeps no budget for an App JWT, which is signed anew for every call", async () => {
    remaining = 1;
    await read("eyJhbGciOiJSUzI1NiJ9.payload.signature");
    expect(backgroundPausedUntil()).toBeNull();
  });
});

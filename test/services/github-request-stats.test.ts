import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubApiFetch, resetGitHubRateLimitForTests } from "../../src/services/github-fetch.js";
import { githubRequest } from "../../src/services/github-request.js";
import { graphql, resetGraphqlBackoffForTests } from "../../src/services/github-pr-reviews.js";
import {
  githubCredentialKind,
  githubRequestStats,
  githubRouteTemplate,
  recordGitHubRequest,
  resetGitHubRequestStatsForTests,
  runAsGitHubCaller,
  setGitHubRequestStatsLogger,
} from "../../src/services/github-request-stats.js";

const warn = vi.fn();

beforeEach(() => {
  resetGitHubRateLimitForTests();
  resetGitHubRequestStatsForTests();
  resetGraphqlBackoffForTests();
  warn.mockReset();
  setGitHubRequestStatsLogger({ warn });
});

afterEach(() => {
  setGitHubRequestStatsLogger(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("githubRouteTemplate", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567"; // pragma: allowlist secret
  it.each([
    ["/repos/acme/widget", "/repos/:owner/:repo"],
    ["/repos/acme/widget/pulls/42?per_page=1", "/repos/:owner/:repo/pulls/:n"],
    ["/repos/acme/widget/pulls?head=acme:feat/x&state=open", "/repos/:owner/:repo/pulls"],
    [`/repos/acme/widget/commits/${sha}/check-runs`, "/repos/:owner/:repo/commits/:sha/check-runs"],
    [`/repos/acme/widget/compare/main...${sha}`, "/repos/:owner/:repo/compare/:range"],
    ["/repos/acme/widget/git/ref/heads/feat%2Fsecret", "/repos/:owner/:repo/git/ref/heads/:branch"],
    ["/repos/acme/widget/git/refs/heads/feat/secret", "/repos/:owner/:repo/git/refs/heads/:branch"],
    ["/repos/acme/widget/contents", "/repos/:owner/:repo/contents"],
    ["/repos/acme/widget/contents/.github/workflows/a.yml", "/repos/:owner/:repo/contents/:path"],
    ["/repos/acme/widget/releases/tags/v1.2.3", "/repos/:owner/:repo/releases/tags/:tag"],
    [
      "/repos/acme/widget/issues/7/labels/needs%20human",
      "/repos/:owner/:repo/issues/:n/labels/:label",
    ],
    ["/repos/acme/widget/actions/runs/99/jobs", "/repos/:owner/:repo/actions/runs/:n/jobs"],
    ["/repos/issues/pulls/issues/3", "/repos/:owner/:repo/issues/:n"],
    ["/app/installations/12345/access_tokens", "/app/installations/:n/access_tokens"],
    ["/graphql", "/graphql"],
    ["/repos/acme/widget/unheard-of/secret", "/repos/:owner/:repo/:other"],
    ["/orgs/acme/members", "/:other"],
  ])("%s -> %s", (path, template) => {
    expect(githubRouteTemplate(path)).toBe(template);
  });
});

describe("githubCredentialKind", () => {
  it.each([
    [undefined, "none"],
    ["Bearer ghs_abc123", "app"],
    ["Bearer eyJhbGciOi.eyJpc3Mi.c2ln-_", "app-jwt"],
    ["Bearer ghp_abc123", "shared"],
    ["token gho_abc123", "shared"],
  ])("%s -> %s", (header, kind) => {
    expect(githubCredentialKind(header)).toBe(kind);
  });
});

describe("counting at the senders", () => {
  it("counts a 304 apart from other responses", async () => {
    const answers = [new Response("{}"), new Response(null, { status: 304 })];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answers.shift()!),
    );
    const headers = { Authorization: "Bearer ghs_x" };
    await githubApiFetch("/repos/o/r/pulls/1", { headers });
    await githubApiFetch("/repos/o/r/pulls/2", { headers });

    const stats = githubRequestStats();
    expect(stats.requests.map((r) => [r.result, r.count])).toEqual([
      ["response", 1],
      ["304", 1],
    ]);
    expect(stats.byCredential).toEqual({ app: { total: 2, notModified: 1 } });
  });

  it.each([
    ["githubApiFetch", () => githubApiFetch("/repos/o/r")],
    ["githubRequest", () => githubRequest("t", "o", "r", "GET", "")],
  ])("%s counts every retried attempt", async (_name, send) => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("reset"))
      .mockRejectedValueOnce(new Error("reset"))
      .mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await runAsGitHubCaller("task-watcher", send);

    const stats = githubRequestStats();
    expect(stats.total).toBe(3);
    expect(stats.requests).toEqual([
      expect.objectContaining({ caller: "task-watcher", result: "no-response", count: 2 }),
      expect.objectContaining({ caller: "task-watcher", result: "response", count: 1 }),
    ]);
  });

  it("logs the summary once per pause and does not count local refusals", async () => {
    const limited = () => new Response("{}", { status: 429, headers: { "retry-after": "60" } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetchMock = vi.fn(async () => {
      await gate;
      return limited();
    });
    vi.stubGlobal("fetch", fetchMock);
    // Two requests already in flight when the limit hits.
    const authed = () => githubApiFetch("/repos/o/r", { headers: { Authorization: "Bearer t" } });
    const inFlight = [authed(), authed()];
    release();
    await Promise.all(inFlight);
    await expect(authed()).rejects.toThrow("rate limit is in effect");
    await expect(githubRequest("t", "o", "r", "GET", "")).rejects.toThrow("in effect");
    expect(await graphql("t", "query {}", {})).toBeNull();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(githubRequestStats().total).toBe(2);
  });

  it("logs a refusal seen by githubRequest, with its path but no token or query", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 429, headers: { "retry-after": "60" } })),
    );
    await expect(
      githubRequest("ghs_secret", "acme", "widget", "GET", "/git/ref/heads/topsecret?q=1"),
    ).rejects.toThrow("429");

    expect(warn).toHaveBeenCalledTimes(1);
    const line = JSON.stringify(warn.mock.calls[0]);
    for (const leak of ["ghs_secret", "q=1"]) expect(line).not.toContain(leak);
    // The counters stay free of names; only the refused request is named (#4238).
    expect(JSON.stringify((warn.mock.calls[0][0] as { top: unknown }).top)).not.toContain("acme");
    expect(warn.mock.calls[0][0]).toMatchObject({
      path: "/repos/acme/widget/git/ref/heads/topsecret",
      byCredential: { app: { total: 1, notModified: 0 } },
    });
  });

  it("logs a GraphQL rate limit once, and a plain 403 not at all", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 403 })),
    );
    await graphql("t", "query {}", {});
    expect(warn).not.toHaveBeenCalled();

    resetGraphqlBackoffForTests();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ errors: [{ type: "RATE_LIMITED", message: "no" }] })),
    );
    await graphql("t", "query {}", {});
    await graphql("t", "query {}", {});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(githubRequestStats().total).toBe(2);
  });

  it("does not fail a request when counting cannot read its input", () => {
    expect(() =>
      recordGitHubRequest({
        method: "GET",
        path: undefined as unknown as string,
        authorization: null,
        status: 200,
      }),
    ).not.toThrow();
  });
});

describe("the 60 minute window", () => {
  it("drops buckets older than 60 minutes", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T10:00:00Z"));
    const send = () =>
      recordGitHubRequest({ method: "GET", path: "/user", authorization: null, status: 200 });
    send();
    vi.setSystemTime(new Date("2026-01-01T10:30:00Z"));
    send();
    vi.setSystemTime(new Date("2026-01-01T10:59:59Z"));
    expect(githubRequestStats().total).toBe(2);
    vi.setSystemTime(new Date("2026-01-01T11:00:00Z"));
    expect(githubRequestStats().total).toBe(1);
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    expect(githubRequestStats()).toMatchObject({ total: 0, requests: [] });
  });
});

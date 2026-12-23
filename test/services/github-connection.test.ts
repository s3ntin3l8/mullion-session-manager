// Pool replacement after repeated network failures (#4186), against a local
// server that either never answers or replies with a chosen status. Time for
// the reset interval comes from an injected clock.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  getGitHubConnectionState,
  resetGitHubConnectionForTests,
  setGitHubConnectionLogger,
} from "../../src/services/github-connection.js";
import {
  githubApiFetch,
  resetGitHubApiBaseForTests,
  setGitHubApiBase,
} from "../../src/services/github-fetch.js";
import { githubRequest } from "../../src/services/github-request.js";

let server: Server;
// null: accept the request and never answer it.
let status: number | null;
let held: ServerResponse[];
let clock: number;
const log = { info: vi.fn(), warn: vi.fn() };
const realTimeout = AbortSignal.timeout.bind(AbortSignal);

/** Shrinks the callers' request timeout so an unanswered request fails fast. */
const shortTimeouts = () =>
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(100));

// POSTs are never retried, so each call is exactly one attempt.
const post = () => githubRequest("tok", "owner", "repo", "POST", "/issues", {});
const failPosts = async (count: number) => {
  for (let i = 0; i < count; i++) await expect(post()).rejects.toThrow("Could not reach GitHub");
};

beforeAll(async () => {
  server = createServer((_req, res) => {
    if (status === null) {
      held.push(res);
      return;
    }
    res.writeHead(status, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  setGitHubApiBase(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});

afterAll(async () => {
  resetGitHubApiBaseForTests();
  resetGitHubConnectionForTests();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  status = null;
  held = [];
  clock = 1_000_000;
  resetGitHubConnectionForTests({ now: () => clock });
  log.info.mockClear();
  log.warn.mockClear();
  setGitHubConnectionLogger(log);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GitHub connection pool", () => {
  it("replaces the pool after 5 failures and recovers once GitHub answers", async () => {
    status = 200;
    await post();
    status = null;
    clock += 5_000;
    const timeouts = shortTimeouts();

    await failPosts(4);
    expect(getGitHubConnectionState().poolResets).toBe(0);
    await failPosts(1);
    expect(getGitHubConnectionState()).toEqual({
      consecutiveFailures: 5,
      unreachableSince: 1_005_000,
      lastSuccessAt: 1_000_000,
      poolResets: 1,
    });
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      { consecutiveFailures: 5, msSinceLastSuccess: 5_000 },
      expect.any(String),
    );

    timeouts.mockRestore();
    status = 200;
    clock += 2_000;
    await post();
    await post();
    expect(getGitHubConnectionState()).toEqual({
      consecutiveFailures: 0,
      unreachableSince: null,
      lastSuccessAt: 1_007_000,
      poolResets: 1,
    });
    expect(log.info).toHaveBeenCalledExactlyOnceWith({ unreachableMs: 2_000 }, expect.any(String));
  });

  it("resets at most once a minute while failures continue", async () => {
    shortTimeouts();
    await failPosts(5);
    clock += 59_999;
    await failPosts(6);
    expect(getGitHubConnectionState().poolResets).toBe(1);
    clock += 1;
    await failPosts(1);
    expect(getGitHubConnectionState()).toMatchObject({ consecutiveFailures: 12, poolResets: 2 });
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("lifts the once-a-minute limit after a response", async () => {
    const timeouts = shortTimeouts();
    await failPosts(5);
    timeouts.mockRestore();
    status = 200;
    await post();
    status = null;
    shortTimeouts();
    await failPosts(5);
    expect(getGitHubConnectionState().poolResets).toBe(2);
  });

  it("resets once for 10 concurrent failures", async () => {
    shortTimeouts();
    await Promise.all(Array.from({ length: 10 }, () => failPosts(1)));
    // The five that failed after the reset belong to the replaced pool.
    expect(getGitHubConnectionState()).toMatchObject({ consecutiveFailures: 5, poolResets: 1 });
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it("aborts a read in flight on the replaced pool and retries it on the new one", async () => {
    const timeouts = shortTimeouts();
    timeouts.mockImplementationOnce(() => realTimeout(30_000));
    const read = githubApiFetch("/repos/owner/repo");
    await vi.waitFor(() => expect(held).toHaveLength(1));
    // Answer from here on, except the five writes that trip the reset.
    await failPosts(4);
    const last = failPosts(1);
    await vi.waitFor(() => expect(held).toHaveLength(6));
    status = 200;
    await last;
    expect((await read).status).toBe(200);
    expect(getGitHubConnectionState()).toMatchObject({ consecutiveFailures: 0, poolResets: 1 });
  });

  it.each([500, 403])("never resets on HTTP %i responses", async (code) => {
    status = code;
    for (let i = 0; i < 6; i++) {
      await expect(post()).rejects.toThrow(`HTTP ${code}`);
      expect((await githubApiFetch("/repos/owner/repo")).status).toBe(code);
    }
    expect(getGitHubConnectionState()).toMatchObject({
      consecutiveFailures: 0,
      lastSuccessAt: 1_000_000,
      poolResets: 0,
    });
    expect(log.warn).not.toHaveBeenCalled();
  });
});

/**
 * Shared harness for the github-write test suites (test/services/github-write.test.ts,
 * github-write-reviews.test.ts and github-release.test.ts, split from one file in
 * #3703): a stubbed global `fetch` and the response builders the suites feed it.
 *
 * `fetchMock` is a live ESM binding: `useGithubWriteFetch()` reassigns it before
 * every test, and a suite that imports it reads the current mock.
 */
import { vi, beforeEach, afterEach } from "vitest";
import {
  clearReleaseWorkflowCacheForTests,
  clearReleasePrCacheForTests,
} from "../../src/services/github-write.js";
import { resetGitHubRateLimitForTests } from "../../src/services/github-fetch.js";

export function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function textResponse(status: number, body: string, headers?: Record<string, string>) {
  return new Response(body, { status, headers });
}

export let fetchMock: ReturnType<typeof vi.fn>;

/** Registers the per-test fetch stub and module-state resets. Call inside the suite's describe. */
export function useGithubWriteFetch(): void {
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    // #759's rate-limit budget is process-wide module state — reset it so a
    // rate limit recorded by one test never leaks into the next.
    resetGitHubRateLimitForTests();
    clearReleaseWorkflowCacheForTests();
    clearReleasePrCacheForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetGitHubRateLimitForTests();
    clearReleaseWorkflowCacheForTests();
    clearReleasePrCacheForTests();
  });
}

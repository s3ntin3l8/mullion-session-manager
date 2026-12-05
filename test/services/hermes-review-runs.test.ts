import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { applySettingsPatch } from "../../src/services/settings.js";
import { clearHermesKey, setHermesKey } from "../../src/services/hermes-integration.js";
import {
  getHermesReviewStatus,
  getReviewRunForPr,
  listHermesReviews,
  ReviewRunForbiddenError,
  ReviewRunNotFoundError,
  stopHermesReview,
  HermesAuthError,
  HermesNotConfiguredError,
  HermesUnavailableError,
  isValidPromptLocation,
  requestHermesReview,
  resetHermesReviewState,
  ReviewCooldownError,
  testHermesConnection,
} from "../../src/services/hermes-review.js";
import { API, PROMPT_URL, PR, accepted, routeHermesFetch } from "../helpers/hermes-review-relay.js";

const tmpDb = path.join(os.tmpdir(), `hermes-review-runs-test-${process.pid}.db`);

describe("hermes review relay", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let fetchMock: ReturnType<typeof vi.fn>;
  // What the Hermes endpoints do — overridable per test.
  let health: () => Promise<Response>;
  let dispatch: (init: RequestInit) => Promise<Response>;
  // GET/POST /v1/runs/<id>[/stop] — the status and stop endpoints.
  let runEndpoint: (url: string, init: RequestInit) => Promise<Response>;
  let promptResponse: () => Promise<Response>;
  // The check runs on a commit — the in-flight marker (issue #1751, #1757).
  let checkRuns: (init?: RequestInit) => Promise<Response>;
  let createCheckRun: (init: RequestInit) => Promise<Response>;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(() => {
    resetHermesReviewState();
    applySettingsPatch(app, {
      reviewRelay: {
        provider: "hermes",
        apiUrl: API,
        model: "hermes-agent",
        modelProvider: "",
        promptRepo: "acme/.github",
        promptPath: "review.md",
        cooldownMinutes: 10,
      },
    });
    setHermesKey(app, "sekret-key"); // pragma: allowlist secret
    health = async () => new Response("ok", { status: 200 });
    dispatch = async () => accepted();
    runEndpoint = async () => new Response("{}", { status: 404 });
    promptResponse = async () => new Response("REVIEW PROMPT BODY", { status: 200 });
    checkRuns = async () => new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
    createCheckRun = async () => new Response(JSON.stringify({ id: 4242 }), { status: 201 });
    fetchMock = vi.fn((url: string, init?: RequestInit) =>
      routeHermesFetch(url, init, {
        health,
        dispatch,
        runEndpoint,
        promptResponse,
        checkRuns,
        createCheckRun,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearHermesKey(app);
  });

  const calls = (suffix: string) =>
    fetchMock.mock.calls.filter(([url]) => String(url).endsWith(suffix));

  describe("run status, list and stop", () => {
    const run = (over: Record<string, unknown>) =>
      new Response(JSON.stringify({ object: "hermes.run", run_id: "run_1", ...over }), {
        status: 200,
      });

    it("reports not_found when no run is tracked for the PR", async () => {
      await expect(getHermesReviewStatus(app, PR)).resolves.toMatchObject({
        provider: "hermes",
        status: "not_found",
      });
      expect(calls("/v1/runs/run_1")).toHaveLength(0);
    });

    it("returns Hermes' status, bounded output, error and shutdown flag", async () => {
      await requestHermesReview(app, PR);
      runEndpoint = async (url, init) => {
        expect(url).toBe(`${API}/v1/runs/run_1`);
        expect(init.method).toBe("GET");
        return run({
          status: "completed",
          output: "x".repeat(10_000),
          error: "",
          shutdown_requested_at: 1,
        });
      };
      const status = await getHermesReviewStatus(app, PR);
      expect(status).toMatchObject({
        provider: "hermes",
        runId: "run_1",
        status: "completed",
        shuttingDown: true,
        headSha: "abc1234",
        repo: "acme/widgets",
      });
      expect((status as { output: string }).output).toHaveLength(4_000);
      expect((status as { error?: string }).error).toBeUndefined();
    });

    it("maps an expired run (404) to not_found but keeps the run's identity", async () => {
      await requestHermesReview(app, PR);
      await expect(getHermesReviewStatus(app, PR)).resolves.toMatchObject({
        runId: "run_1",
        status: "not_found",
      });
    });

    it("reports an unreadable 200 as unknown, not as an expired run", async () => {
      await requestHermesReview(app, PR);
      runEndpoint = async () => new Response("<html>bad gateway</html>", { status: 200 });
      await expect(getHermesReviewStatus(app, PR)).resolves.toMatchObject({
        runId: "run_1",
        status: "unknown",
      });
    });

    it("fails status with Unavailable on a Hermes 500 and Auth on 401", async () => {
      await requestHermesReview(app, PR);
      runEndpoint = async () => new Response("boom", { status: 500 });
      await expect(getHermesReviewStatus(app, PR)).rejects.toBeInstanceOf(HermesUnavailableError);
      runEndpoint = async () => new Response("no", { status: 401 });
      await expect(getHermesReviewStatus(app, PR)).rejects.toBeInstanceOf(HermesAuthError);
    });

    it("lists recent runs newest first, degrading to unknown when one can't be read", async () => {
      dispatch = async () => accepted("run_a");
      await requestHermesReview(app, PR);
      dispatch = async () => accepted("run_b");
      await requestHermesReview(app, { ...PR, prNumber: 8 });
      runEndpoint = async (url) =>
        url.endsWith("run_a")
          ? new Response("boom", { status: 500 })
          : run({ run_id: "run_b", status: "running" });
      const runs = await listHermesReviews(app);
      expect(runs.map((r) => [r.runId, r.status])).toEqual([
        ["run_b", "running"],
        ["run_a", "unknown"],
      ]);
    });

    it("evicts the oldest runs beyond the tracking cap", async () => {
      applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
      for (let i = 0; i < 205; i += 1) {
        dispatch = async () => accepted(`run_${i}`);
        await requestHermesReview(app, { ...PR, prNumber: i + 1 });
      }
      expect(getReviewRunForPr("acme", "widgets", 1)).toBeNull();
      expect(getReviewRunForPr("acme", "widgets", 205)?.runId).toBe("run_204");
    });

    it("stops a tracked run (operator, no session)", async () => {
      await requestHermesReview(app, { ...PR, sessionId: 5 });
      runEndpoint = async (url, init) => {
        expect(url).toBe(`${API}/v1/runs/run_1/stop`);
        expect(init.method).toBe("POST");
        return new Response('{"run_id":"run_1","status":"stopping"}', { status: 200 });
      };
      await expect(stopHermesReview(app, "run_1")).resolves.toEqual({
        runId: "run_1",
        status: "stopping",
      });
    });

    it("keeps the original owner when a replay returns an already-tracked run id", async () => {
      applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
      await requestHermesReview(app, { ...PR, sessionId: 5 });
      const firstDispatchedAt = getReviewRunForPr("acme", "widgets", 7)?.dispatchedAt;
      await new Promise((r) => setTimeout(r, 5));
      await requestHermesReview(app, { ...PR, sessionId: 6 }); // Hermes replays run_1
      expect(getReviewRunForPr("acme", "widgets", 7)?.sessionId).toBe(5);
      expect(getReviewRunForPr("acme", "widgets", 7)?.dispatchedAt).toBe(firstDispatchedAt);
      runEndpoint = async () => new Response('{"status":"stopping"}', { status: 200 });
      await expect(stopHermesReview(app, "run_1", 6)).rejects.toBeInstanceOf(
        ReviewRunForbiddenError,
      );
    });

    it("lets a session stop only its own run", async () => {
      await requestHermesReview(app, { ...PR, sessionId: 5 });
      runEndpoint = async () => new Response('{"status":"stopping"}', { status: 200 });
      await expect(stopHermesReview(app, "run_1", 6)).rejects.toBeInstanceOf(
        ReviewRunForbiddenError,
      );
      await expect(stopHermesReview(app, "run_1", 5)).resolves.toMatchObject({
        status: "stopping",
      });
    });

    it("refuses an unknown run without calling Hermes, and maps a Hermes 404", async () => {
      await expect(stopHermesReview(app, "run_nope")).rejects.toBeInstanceOf(
        ReviewRunNotFoundError,
      );
      expect(calls("/stop")).toHaveLength(0);
      await requestHermesReview(app, PR);
      await expect(stopHermesReview(app, "run_1")).rejects.toBeInstanceOf(ReviewRunNotFoundError);
    });

    it("fails stop with Unavailable on a Hermes 500", async () => {
      await requestHermesReview(app, PR);
      runEndpoint = async () => new Response("boom", { status: 500 });
      await expect(stopHermesReview(app, "run_1")).rejects.toBeInstanceOf(HermesUnavailableError);
    });
  });

  describe("review fixes", () => {
    it("never puts the configured URL in an error a session can see", async () => {
      health = () => Promise.reject(new Error(`connect ECONNREFUSED ${API}`));
      const err = (await requestHermesReview(app, PR).catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(HermesUnavailableError);
      expect(err.message).not.toContain("192.168.2.6");
      expect((err as HermesUnavailableError).detail).toContain("192.168.2.6");
    });

    it("hides the URL for a dispatch connection failure too", async () => {
      dispatch = () => Promise.reject(new Error(`connect ECONNREFUSED ${API}`));
      const err = (await requestHermesReview(app, PR).catch((e: unknown) => e)) as Error;
      expect(err.message).not.toContain("192.168.2.6");
    });

    it("the operator-only connection test still shows the URL", async () => {
      health = () => Promise.reject(new Error("connect timed out"));
      await expect(testHermesConnection(app)).rejects.toThrow(/192\.168\.2\.6/);
    });

    it("fetches the prompt without following redirects", async () => {
      await requestHermesReview(app, PR);
      const [, init] = fetchMock.mock.calls.find(([url]) => url === PROMPT_URL)!;
      expect((init as RequestInit).redirect).toBe("error");
    });

    it("refuses an oversized prompt", async () => {
      promptResponse = async () => new Response("x".repeat(200_001), { status: 200 });
      await expect(requestHermesReview(app, PR)).rejects.toThrow(/too large/);
      expect(calls("/health")).toHaveLength(0);
    });

    it.each([
      ["owner/repo/extra", "p.md"],
      ["owner", "p.md"],
      ["../etc", "p.md"],
      ["owner/repo", "../secret.md"],
      ["owner/repo", "a/../b.md"],
      ["owner/repo", "p.md?x=1"],
      ["owner/repo", "p.md#frag"],
      ["owner/re po", "p.md"],
    ])("rejects an invalid prompt location %s %s", async (promptRepo, promptPath) => {
      expect(isValidPromptLocation(promptRepo, promptPath)).toBe(false);
      applySettingsPatch(app, { reviewRelay: { promptRepo, promptPath } });
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesNotConfiguredError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("accepts a normal nested prompt path", () => {
      expect(isValidPromptLocation("s3ntin3l8/.github", "prompts/hermes-review-prompt.md")).toBe(
        true,
      );
    });

    it("bounds the prompt by bytes read, not by what's forwarded (streamed body)", async () => {
      let pulled = 0;
      const chunk = new Uint8Array(50_000).fill(120);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(chunk);
          if (pulled > 100) controller.close();
        },
      });
      promptResponse = async () => new Response(stream, { status: 200 });
      await expect(requestHermesReview(app, PR)).rejects.toThrow(/too large/);
      // Stopped reading shortly after the 200KB cap, not the whole stream.
      expect(pulled).toBeLessThan(10);
    });

    it("keeps the API's own error text as server-side detail for a rejected dispatch", async () => {
      dispatch = async () => new Response('{"error":"model not found: nope"}', { status: 400 });
      const err = (await requestHermesReview(app, PR).catch(
        (e: unknown) => e,
      )) as HermesUnavailableError;
      expect(err).toBeInstanceOf(HermesUnavailableError);
      expect(err.message).toContain("HTTP 400");
      expect(err.message).not.toContain("model not found");
      expect(err.detail).toContain("model not found: nope");
    });

    it("only one of two concurrent requests for the same PR dispatches", async () => {
      const results = await Promise.allSettled([
        requestHermesReview(app, PR),
        requestHermesReview(app, PR),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(ReviewCooldownError);
      expect(calls("/v1/runs")).toHaveLength(1);
    });
  });
});

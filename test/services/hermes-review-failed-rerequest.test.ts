import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { applySettingsPatch, DEFAULT_SETTINGS } from "../../src/services/settings.js";
import { clearHermesKey, setHermesKey } from "../../src/services/hermes-integration.js";
import {
  requestHermesReview,
  resetHermesReviewState,
  ReviewAlreadyLandedError,
  ReviewCooldownError,
  ReviewInFlightError,
} from "../../src/services/hermes-review.js";
import { API, PR, accepted, routeHermesFetch } from "../helpers/hermes-review-relay.js";

const tmpDb = path.join(os.tmpdir(), `hermes-review-failed-test-${process.pid}.db`);

// A run that ended without posting a review does not block a new request for
// the same head (#4097); one that is queued or running, or a head whose review
// landed, still does.
describe("re-requesting a review after a failed run", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let dispatch: (init: RequestInit) => Promise<Response>;
  let runStatus: string;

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
        ...DEFAULT_SETTINGS.reviewRelay,
        provider: "hermes",
        apiUrl: API,
        model: "hermes-agent",
        promptRepo: "acme/.github",
        promptPath: "review.md",
        cooldownMinutes: 10,
      },
    });
    setHermesKey(app, "sekret-key"); // pragma: allowlist secret
    dispatch = async () => accepted("run_first");
    runStatus = "running";
    fetchMock = vi.fn((url: string, init?: RequestInit) =>
      routeHermesFetch(url, init, {
        health: async () => new Response("ok", { status: 200 }),
        dispatch,
        runEndpoint: async () =>
          new Response(JSON.stringify({ run_id: "run_first", status: runStatus }), { status: 200 }),
        promptResponse: async () => new Response("REVIEW PROMPT BODY", { status: 200 }),
        checkRuns: async () => new Response(JSON.stringify({ check_runs: [] }), { status: 200 }),
        createCheckRun: async () => new Response(JSON.stringify({ id: 4242 }), { status: 201 }),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearHermesKey(app);
  });

  const keys = () =>
    fetchMock.mock.calls
      .filter(([u]) => String(u).endsWith("/v1/runs"))
      .map(
        ([, init]) =>
          (init as RequestInit & { headers: Record<string, string> }).headers["Idempotency-Key"],
      );

  describe.each(["failed", "cancelled", "interrupted"])("a %s run on the head", (ended) => {
    it("does not block a new request: no cooldown, and a fresh run under the failed run's key", async () => {
      // Hermes holds the failed run under the base key (with its body): only
      // the key derived from the failed run starts a new one.
      dispatch = async (init) =>
        (init.headers as Record<string, string>)["Idempotency-Key"].includes("#run_first")
          ? accepted("run_again")
          : accepted("run_first");
      runStatus = ended;
      await requestHermesReview(app, PR);

      const again = await requestHermesReview(app, PR);
      expect(again.runId).toBe("run_again");
      expect(keys()).toEqual([
        "hermes-review:acme/widgets#7@..abc1234",
        "hermes-review:acme/widgets#7@..abc1234#run_first",
      ]);
    });
  });

  it("re-requests when only the head's ledger marker knows the failed run (no tracked record)", async () => {
    // A run the repository's workflow dispatched (or a record lost in a
    // restart): Hermes still holds it under the base key with another body.
    const marker = {
      id: 99,
      name: DEFAULT_SETTINGS.reviewRelay.ledgerName,
      external_id: "run_old",
      status: "completed",
      conclusion: "failure",
      started_at: "2026-12-21T00:00:00Z",
    };
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      routeHermesFetch(url, init, {
        health: async () => new Response("ok", { status: 200 }),
        dispatch: async (i) =>
          (i.headers as Record<string, string>)["Idempotency-Key"].endsWith("#run_old")
            ? accepted("run_new")
            : new Response("{}", { status: 409 }),
        runEndpoint: async () =>
          new Response(JSON.stringify({ run_id: "run_old", status: "failed" }), { status: 200 }),
        promptResponse: async () => new Response("REVIEW PROMPT BODY", { status: 200 }),
        checkRuns: async () =>
          new Response(JSON.stringify({ check_runs: [marker] }), { status: 200 }),
        createCheckRun: async () => new Response(JSON.stringify({ id: 4242 }), { status: 201 }),
      }),
    );
    const res = await requestHermesReview(app, { ...PR, githubToken: "gh-token" });
    expect(res.runId).toBe("run_new");
    expect(keys()).toEqual(["hermes-review:acme/widgets#7@..abc1234#run_old"]);
  });

  it("still refuses while the run is queued or running, with the run id", async () => {
    for (const status of ["queued", "running"]) {
      resetHermesReviewState();
      runStatus = status;
      await requestHermesReview(app, PR);
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(ReviewInFlightError);
    }
  });

  it("still refuses a head whose review landed", async () => {
    runStatus = "failed";
    await expect(
      requestHermesReview(app, { ...PR, resolveBase: async () => PR.headSha }),
    ).rejects.toBeInstanceOf(ReviewAlreadyLandedError);
  });

  it("keeps the cooldown after a completed run, which may have landed a review", async () => {
    runStatus = "completed";
    await requestHermesReview(app, PR);
    await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(ReviewCooldownError);
  });

  it("does not lift a newer head's cooldown because an older head's run failed", async () => {
    runStatus = "failed";
    await requestHermesReview(app, PR);
    runStatus = "completed";
    const head = { ...PR, headSha: "def5678" };
    await requestHermesReview(app, head);
    await expect(requestHermesReview(app, head)).rejects.toBeInstanceOf(ReviewCooldownError);
  });

  it("closes the failed run's open marker once the new run has its own", async () => {
    dispatch = async (init) =>
      (init.headers as Record<string, string>)["Idempotency-Key"].includes("#run_first")
        ? accepted("run_again")
        : accepted("run_first");
    runStatus = "failed";
    const withMarker = { ...PR, markerWriteToken: "app-token" };
    await requestHermesReview(app, withMarker); // writes marker 4242 for run_first
    const inner = fetchMock.getMockImplementation() as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      String(url).endsWith("/check-runs/4242") && init?.method === "PATCH"
        ? Promise.resolve(new Response("{}", { status: 200 }))
        : inner(url, init),
    );
    const again = await requestHermesReview(app, withMarker);
    expect(again.runId).toBe("run_again");
    const patches = fetchMock.mock.calls.filter(
      ([u, i]) => String(u).endsWith("/check-runs/4242") && i?.method === "PATCH",
    );
    expect(patches).toHaveLength(1);
    expect(JSON.parse(patches[0][1].body as string)).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
  });

  it("keys a retry after a completed run under that run, so the base key's body cannot conflict", async () => {
    applySettingsPatch(app, {
      reviewRelay: {
        ...DEFAULT_SETTINGS.reviewRelay,
        provider: "hermes",
        apiUrl: API,
        model: "hermes-agent",
        promptRepo: "acme/.github",
        promptPath: "review.md",
        cooldownMinutes: 0,
      },
    });
    dispatch = async (init) =>
      (init.headers as Record<string, string>)["Idempotency-Key"].includes("#run_first")
        ? accepted("run_again")
        : accepted("run_first");
    runStatus = "completed";
    await requestHermesReview(app, PR);
    const again = await requestHermesReview(app, PR);
    expect(again.runId).toBe("run_again");
    expect(keys()).toEqual([
      "hermes-review:acme/widgets#7@..abc1234",
      "hermes-review:acme/widgets#7@..abc1234#run_first",
    ]);
  });
});

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { applySettingsPatch, DEFAULT_SETTINGS } from "../../src/services/settings.js";
import {
  clearHermesKey,
  getHermesIntegration,
  getHermesKey,
  setHermesKey,
} from "../../src/services/hermes-integration.js";
import {
  getRelayStatus,
  getRunForTarget,
  buildRelayMessage,
  TRIAGE_COMMENT_MARKER,
  BUILTIN_TRIAGE_PROMPT,
  HermesNotConfiguredError,
  HermesUnavailableError,
  requestHermesReview,
  requestRelay,
  resetHermesReviewState,
  ReviewAlreadyLandedError,
  ReviewCooldownError,
  ReviewInFlightError,
  reviewIdempotencyKey,
  reviewSessionId,
  testHermesConnection,
} from "../../src/services/hermes-review.js";
import {
  API,
  TRIAGE_PROMPT_URL,
  PR,
  ISSUE,
  accepted,
  routeHermesFetch,
} from "../helpers/hermes-review-relay.js";

const tmpDb = path.join(os.tmpdir(), `hermes-review-test-${process.pid}.db`);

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
      // Start from the schema defaults so a field a test patches can't leak into the next one.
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

  describe("key storage", () => {
    it("stores the key and only ever summarizes it", () => {
      expect(getHermesKey(app)).toBe("sekret-key"); // pragma: allowlist secret
      const summary = getHermesIntegration(app);
      expect(summary.hasKey).toBe(true);
      expect(summary.updatedAt).toBeInstanceOf(Date);
      expect(JSON.stringify(summary)).not.toContain("sekret-key");
    });

    it("clearing removes the key", () => {
      clearHermesKey(app);
      expect(getHermesKey(app)).toBeNull();
      expect(getHermesIntegration(app)).toEqual({ hasKey: false, updatedAt: null });
    });

    it("replacing the key overwrites the stored one", () => {
      setHermesKey(app, "second-key"); // pragma: allowlist secret
      expect(getHermesKey(app)).toBe("second-key"); // pragma: allowlist secret
    });
  });

  describe("buildRelayMessage", () => {
    it("builds a generic header requiring a bot identity, then appends the prompt", () => {
      const msg = buildRelayMessage("pull_request", "acme", "widgets", 7, "PROMPT");
      expect(msg).toContain("Target: pr #7 in repo acme/widgets");
      expect(msg).toContain("GitHub App bot identity");
      expect(msg).toContain("never with a personal user token");
      expect(msg).not.toContain("app-token.sh");
      expect(msg).toContain("Do NOT ask the human for secrets.");
      expect(msg).toContain("Honor a maximum of 30 agent turns.");
      expect(msg.endsWith("PROMPT")).toBe(true);
    });

    it("names an issue target as an issue, not a pr (#1629)", () => {
      const msg = buildRelayMessage("issue", "acme", "widgets", 7, "PROMPT");
      expect(msg).toContain("Target: issue #7 in repo acme/widgets");
      expect(msg).not.toContain("Target: pr #7");
      expect(msg.endsWith("PROMPT")).toBe(true);
    });

    it("asks for the comment heading the route matches the triage on (#1629)", () => {
      // The route prefers a comment carrying this marker over another bot's;
      // if the prompt stopped asking for it, that match would silently
      // degrade to the fallback.
      expect(BUILTIN_TRIAGE_PROMPT).toContain(TRIAGE_COMMENT_MARKER);
    });

    it("asks a triage to post a comment, not a review (#1629)", () => {
      // A triage has no verdict to submit — telling it to "post the review"
      // would ask for one.
      const triage = buildRelayMessage("issue", "acme", "widgets", 7, "PROMPT");
      expect(triage).toContain("Post the comment as your GitHub App bot identity");
      expect(triage).not.toContain("Post the review as");
      const review = buildRelayMessage("pull_request", "acme", "widgets", 7, "PROMPT");
      expect(review).toContain("Post the review as your GitHub App bot identity");
    });

    it("names the head commit for a pull request with no base", () => {
      const msg = buildRelayMessage("pull_request", "acme", "widgets", 7, "PROMPT", {
        headSha: "head111",
      });
      expect(msg).toContain("Review the pull request at commit head111 — that exact commit");
      expect(msg).not.toContain("FOLLOW-UP");
      expect(msg.indexOf("Target:")).toBeLessThan(msg.indexOf("at commit"));
    });

    it("names the follow-up range, with the in-session history note", () => {
      const msg = buildRelayMessage("pull_request", "acme", "widgets", 7, "PROMPT", {
        headSha: "head111",
        baseSha: "base000",
      });
      expect(msg).toContain("the range base000..head111");
      expect(msg).toContain("If base000 is not an ancestor of head111");
      expect(msg).toContain("Earlier rounds are in the history of this session");
      expect(msg).not.toContain("This is a NEW session");
    });

    it("tells a fresh session to read the earlier rounds itself", () => {
      const msg = buildRelayMessage("pull_request", "acme", "widgets", 7, "PROMPT", {
        headSha: "head111",
        baseSha: "base000",
        freshSession: true,
      });
      expect(msg).toContain("This is a NEW session");
      expect(msg).not.toContain("Earlier rounds are in the history of this session");
    });

    it("leaves an issue triage without a commit or range", () => {
      const msg = buildRelayMessage("issue", "acme", "widgets", 7, "PROMPT", {
        headSha: "head111",
        baseSha: "base000",
      });
      expect(msg).not.toContain("at commit");
      expect(msg).not.toContain("FOLLOW-UP");
    });

    it("names no commit when the head is unknown", () => {
      const msg = buildRelayMessage("pull_request", "acme", "widgets", 7, "PROMPT", {
        baseSha: "base000",
      });
      expect(msg).not.toContain("at commit");
      expect(msg).not.toContain("undefined");
    });
  });

  describe("issue triage (#1629)", () => {
    it("dispatches an issue triage with the triage prompt and target", async () => {
      applySettingsPatch(app, {
        reviewRelay: { triagePromptRepo: "acme/.github", triagePromptPath: "triage.md" },
      });
      await requestRelay(app, ISSUE);

      const [post] = calls("/v1/runs");
      const init = post[1] as RequestInit;
      const body = JSON.parse(init.body as string) as { input: string };
      expect(body.input).toContain("Target: issue #7 in repo acme/widgets");
      expect(body.input).toContain("REVIEW PROMPT BODY");
      expect(fetchMock).toHaveBeenCalledWith(TRIAGE_PROMPT_URL, expect.anything());
    });

    it("falls back to the built-in triage prompt", async () => {
      applySettingsPatch(app, {
        reviewRelay: { triagePromptRepo: "", triagePromptPath: "triage.md" },
      });
      await requestRelay(app, ISSUE);
      const [post] = calls("/v1/runs");
      const init = post[1] as RequestInit;
      const body = JSON.parse(init.body as string) as { input: string };
      expect(body.input).toContain("## Triage");
      expect(body.input).toContain(BUILTIN_TRIAGE_PROMPT.trim().slice(0, 40));
    });

    it("uses its own idempotency key namespace", async () => {
      await requestRelay(app, ISSUE);
      const init = calls("/v1/runs")[0][1] as RequestInit;
      const headers = init.headers as Record<string, string>;
      expect(headers["Idempotency-Key"]).toContain("mullion-triage:acme/widgets#7");
    });

    it("keeps a triage and a review of the same number apart", async () => {
      // Distinct run ids, as Hermes assigns — a replayed run id means the
      // SAME request, so two targets never share one.
      dispatch = async () => accepted("run_triage");
      await requestRelay(app, ISSUE);
      dispatch = async () => accepted("run_review");
      await requestHermesReview(app, PR);
      // Same number, different kinds — each has its own run, and neither
      // displaces the other in the run index.
      expect(getRunForTarget("issue", "acme", "widgets", 7)).toMatchObject({ kind: "issue" });
      expect(getRunForTarget("pull_request", "acme", "widgets", 7)).toMatchObject({
        kind: "pull_request",
      });
    });

    it("throttles a repeat triage of the same issue, but not a review of a PR with that number", async () => {
      await requestRelay(app, ISSUE);
      const err = await requestRelay(app, ISSUE).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ReviewCooldownError);
      expect((err as Error).message).toContain("triage");
      // A review of PR #7 is a different target — it is not throttled.
      await expect(requestHermesReview(app, PR)).resolves.toMatchObject({ runId: "run_1" });
    });

    it("reports the triage's status under its own kind", async () => {
      dispatch = async () => accepted("run_triage");
      runEndpoint = async () =>
        new Response(JSON.stringify({ status: "running" }), { status: 200 });
      await requestRelay(app, ISSUE);
      const status = await getRelayStatus(app, ISSUE);
      expect(status).toMatchObject({ kind: "issue", status: "running" });
      const missing = await getRelayStatus(app, { ...ISSUE, number: 99 });
      expect(missing).toMatchObject({ status: "not_found", kind: "issue" });
    });

    it("rejects an invalid triage prompt location", async () => {
      applySettingsPatch(app, {
        reviewRelay: { triagePromptRepo: "acme/../evil", triagePromptPath: "triage.md" },
      });
      await expect(requestRelay(app, ISSUE)).rejects.toBeInstanceOf(HermesNotConfiguredError);
    });
  });

  describe("the review protocol (issue #1749)", () => {
    // The shared workflow (s3ntin3l8/.github) derives the session id and the
    // key with the same rules, from the same inputs — the literals below are
    // what both sides must agree on, or the two entry points stop
    // deduplicating against each other.
    it("names a session per pull request, with only safe characters in it", () => {
      expect(reviewSessionId("acme", "widgets", 7)).toBe("hermes-review-acme-widgets-7");
      // A session id becomes a file name on Hermes' side: a "/" or a ".." in it
      // would be rejected as an unsafe session id.
      expect(reviewSessionId("acme", "group/widgets", 7)).toBe(
        "hermes-review-acme-group-widgets-7",
      );
      expect(reviewSessionId("acme", "wid..gets", 7)).toBe("hermes-review-acme-wid--gets-7");
    });

    it("names the idempotency key after the review range", () => {
      expect(reviewIdempotencyKey("acme", "widgets", 7, "base123", "head456")).toBe(
        "hermes-review:acme/widgets#7@base123..head456",
      );
      // The first round of a PR has no base: the range is empty on the left.
      expect(reviewIdempotencyKey("acme", "widgets", 7, undefined, "head456")).toBe(
        "hermes-review:acme/widgets#7@..head456",
      );
    });

    it("dispatches in that session, so the rounds of a PR keep their history", async () => {
      await requestHermesReview(app, PR);
      const [, init] = calls("/v1/runs")[0];
      const body = JSON.parse((init as RequestInit).body as string);
      expect(body.session_id).toBe("hermes-review-acme-widgets-7");
    });

    it("refuses a second request while a review of the PR is still running", async () => {
      dispatch = async () => accepted("run_live");
      runEndpoint = async () =>
        new Response(JSON.stringify({ run_id: "run_live", status: "running" }), { status: 200 });
      await requestHermesReview(app, PR);
      const posts = calls("/v1/runs").length;

      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(ReviewInFlightError);
      // No second dispatch: the refusal IS the answer (wait for the run).
      expect(calls("/v1/runs")).toHaveLength(posts);
    });

    it("says which run is already working, so the caller can wait for it", async () => {
      dispatch = async () => accepted("run_live");
      runEndpoint = async () =>
        new Response(JSON.stringify({ run_id: "run_live", status: "running" }), { status: 200 });
      await requestHermesReview(app, PR);
      await expect(requestHermesReview(app, PR)).rejects.toThrow(/run_live/);
    });

    it("does not treat a finished review as in flight", async () => {
      applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
      dispatch = async () => accepted("run_done");
      runEndpoint = async () =>
        new Response(JSON.stringify({ run_id: "run_done", status: "completed" }), { status: 200 });
      await requestHermesReview(app, PR);
      await requestHermesReview(app, PR);
      expect(calls("/v1/runs")).toHaveLength(2);
    });

    it("treats a status it has never seen as live, not as finished", async () => {
      // Hermes parks a run in `waiting_for_approval` while the agent waits for
      // a tool approval — a status missing from a "live" list reads as
      // finished, and a second review is dispatched.
      applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
      dispatch = async () => accepted("run_parked");
      runEndpoint = async () =>
        new Response(JSON.stringify({ run_id: "run_parked", status: "waiting_for_approval" }), {
          status: 200,
        });
      await requestHermesReview(app, PR);
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(ReviewInFlightError);
    });

    describe("beforeDispatch", () => {
      it("runs before the base is read, and a throw dispatches nothing", async () => {
        const order: string[] = [];
        const refusal = new Error("refused by the caller");
        await expect(
          requestHermesReview(app, {
            ...PR,
            beforeDispatch: async () => {
              order.push("beforeDispatch");
              throw refusal;
            },
            resolveBase: async () => {
              order.push("resolveBase");
              return "base123";
            },
          }),
        ).rejects.toBe(refusal);
        // The caller's refusal comes first, so a refused request never pays for the base.
        expect(order).toEqual(["beforeDispatch"]);
        expect(calls("/v1/runs")).toHaveLength(0);
      });

      it("gives the cooldown slot back when it throws", async () => {
        await expect(
          requestHermesReview(app, {
            ...PR,
            beforeDispatch: async () => {
              throw new Error("refused");
            },
          }),
        ).rejects.toThrow("refused");
        // The refusal did not use up the commit's cooldown: asking again dispatches.
        await expect(requestHermesReview(app, PR)).resolves.toMatchObject({ runId: "run_1" });
      });

      it("is not run for a request the relay refuses first", async () => {
        await requestHermesReview(app, PR);
        runEndpoint = async () =>
          new Response(JSON.stringify({ run_id: "run_1", status: "running" }), { status: 200 });
        const beforeDispatch = vi.fn(async () => undefined);
        // The first request's run is still going: the in-flight refusal wins.
        await expect(requestHermesReview(app, { ...PR, beforeDispatch })).rejects.toBeInstanceOf(
          ReviewInFlightError,
        );
        expect(beforeDispatch).not.toHaveBeenCalled();
      });
    });

    it("refuses a commit that has already been reviewed — there is nothing new to review", async () => {
      // The range would be empty (the last landed review is on this very
      // commit), and an empty range is a key the previous round never used:
      // dispatching it is how the same diff got reviewed twice.
      applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
      await expect(
        requestHermesReview(app, { ...PR, resolveBase: async () => PR.headSha }),
      ).rejects.toBeInstanceOf(ReviewAlreadyLandedError);
      // Nothing was dispatched: the refusal IS the answer.
      expect(calls("/v1/runs")).toHaveLength(0);
    });

    it("refuses a head whose content is the reviewed commit's, though the SHA differs", async () => {
      // A rebase or a recreated branch that changed nothing: same tree, new
      // SHA. The reviewed commit is read from the ledger (s3ntin3l8/.github#129),
      // so it is not the head even though nothing changed.
      applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
      await expect(
        requestHermesReview(app, {
          ...PR,
          resolveBase: async () => "reviewed-sha",
          sameContent: async (base, head) => base === "reviewed-sha" && head === PR.headSha,
        }),
      ).rejects.toBeInstanceOf(ReviewAlreadyLandedError);
      expect(calls("/v1/runs")).toHaveLength(0);
    });

    it("dispatches when the head's content differs from the reviewed commit's", async () => {
      // "Update branch" merged code nobody reviewed into the head: the range
      // is the reviewed commit..head, under the shared idempotency key.
      applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
      await requestHermesReview(app, {
        ...PR,
        resolveBase: async () => "reviewed-sha",
        sameContent: async () => false,
      });
      const [, init] = calls("/v1/runs")[0];
      expect((init as RequestInit).headers).toMatchObject({
        "Idempotency-Key": `hermes-review:acme/widgets#7@reviewed-sha..${PR.headSha}`,
      });
    });

    it("words the in-flight refusal for an issue triage", async () => {
      applySettingsPatch(app, {
        reviewRelay: { triagePromptRepo: "acme/.github", triagePromptPath: "triage.md" },
      });
      await requestRelay(app, ISSUE);
      runEndpoint = async () =>
        new Response(JSON.stringify({ run_id: "run_1", status: "running" }), { status: 200 });
      await expect(requestRelay(app, ISSUE)).rejects.toThrow(/triage of this issue/);
    });

    it("starts a fresh attempt when the range's previous run failed (#1750)", async () => {
      // Hermes replays the run a key names, so a failed run would make every
      // retry replay it — "ask again" would do nothing. A retry therefore goes
      // under a deeper key, derived from the run that failed.
      applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
      let calls = 0;
      // The first attempt finds the range's run, and it FAILED; the second
      // attempt (under the deeper key) is fresh.
      dispatch = async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(
            JSON.stringify({ run_id: "run_failed", status: "failed", replayed: true }),
            { status: 202, headers: { "Idempotency-Replayed": "true" } },
          );
        }
        return accepted("run_second");
      };
      const run = await requestHermesReview(app, PR);
      // The second attempt went under a deeper key — and it was dispatched.
      const keys = fetchMock.mock.calls
        .filter(([u]) => String(u).endsWith("/v1/runs"))
        .map(
          ([, init]) =>
            (init as RequestInit & { headers: Record<string, string> }).headers["Idempotency-Key"],
        );
      expect(keys[0]).toBe("hermes-review:acme/widgets#7@..abc1234");
      expect(keys[1]).toBe("hermes-review:acme/widgets#7@..abc1234#run_failed");
      expect(run.replayed).toBe(false);
      expect(run.runId).toBe("run_second");
    });

    it("refuses a range whose run is still working, without a second dispatch", async () => {
      applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
      dispatch = async () =>
        new Response(JSON.stringify({ run_id: "run_live", status: "running", replayed: true }), {
          status: 202,
          headers: { "Idempotency-Replayed": "true" },
        });
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(ReviewInFlightError);
      expect(calls("/v1/runs")).toHaveLength(1);
    });

    it("does not treat an unreadable run status as in flight", async () => {
      applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
      dispatch = async () => accepted("run_x");
      runEndpoint = async () => new Response("nope", { status: 500 });
      await requestHermesReview(app, PR);
      await expect(requestHermesReview(app, PR)).resolves.toMatchObject({ runId: "run_x" });
    });
  });

  describe("testHermesConnection", () => {
    it("passes when /health is OK (no key needed)", async () => {
      clearHermesKey(app);
      await expect(testHermesConnection(app)).resolves.toBeUndefined();
    });

    it("fails when no URL is set", async () => {
      applySettingsPatch(app, { reviewRelay: { apiUrl: "" } });
      await expect(testHermesConnection(app)).rejects.toBeInstanceOf(HermesNotConfiguredError);
    });

    it("fails when the server is down", async () => {
      health = () => Promise.reject(new Error("connect timed out"));
      await expect(testHermesConnection(app)).rejects.toBeInstanceOf(HermesUnavailableError);
    });
  });
});

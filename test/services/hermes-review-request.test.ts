import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { applySettingsPatch } from "../../src/services/settings.js";
import { clearHermesKey, setHermesKey } from "../../src/services/hermes-integration.js";
import {
  assertReviewerConfigured,
  getHermesReviewStatus,
  getReviewRunForPr,
  ReviewConflictError,
  BUILTIN_REVIEW_PROMPT,
  HermesAuthError,
  HermesNotConfiguredError,
  HermesUnavailableError,
  requestHermesReview,
  resetHermesReviewState,
  cooldownEntryCount,
  ReviewAlreadyLandedError,
  ReviewCooldownError,
} from "../../src/services/hermes-review.js";
import { API, PROMPT_URL, PR, accepted, routeHermesFetch } from "../helpers/hermes-review-relay.js";

const tmpDb = path.join(os.tmpdir(), `hermes-review-request-test-${process.pid}.db`);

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

  describe("requestHermesReview", () => {
    it("dispatches: health check, then an authenticated POST carrying the prompt", async () => {
      await requestHermesReview(app, PR);

      expect(calls("/health")).toHaveLength(1);
      const [post] = calls("/v1/runs");
      expect(post).toBeDefined();
      const init = post[1] as RequestInit;
      expect(init.method).toBe("POST");
      const headers = init.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer sekret-key");
      // The key names the review RANGE, not the request: a repeat request for
      // the same range must not dispatch a second review of the same diff.
      expect(headers["Idempotency-Key"]).toBe("hermes-review:acme/widgets#7@..abc1234");
      expect(init.redirect).toBe("manual");
      const body = JSON.parse(init.body as string);
      // The profile default sends no model: the gateway's own default applies.
      expect(body).not.toHaveProperty("model");
      expect(body.input).toContain("Target: pr #7 in repo acme/widgets");
      expect(body.input).toContain("REVIEW PROMPT BODY");
    });

    describe("which model the run asks for (#1775)", () => {
      const dispatchedBody = async () => {
        await requestHermesReview(app, PR);
        const [post] = calls("/v1/runs");
        return JSON.parse((post[1] as RequestInit).body as string);
      };

      it("sends neither model nor provider for the profile default, whatever is stored", async () => {
        // "hermes-agent" is only the API server's alias under ITS launch
        // profile (a `-p review-bot` gateway advertises `review-bot`), so on
        // the wire it would be a literal model id again; no model is the
        // gateway default. A stale provider must not turn it into an override.
        applySettingsPatch(app, {
          reviewRelay: { model: "hermes-agent", modelProvider: "openrouter" },
        });
        const body = await dispatchedBody();
        expect(body).not.toHaveProperty("model");
        expect(body).not.toHaveProperty("provider");
      });

      it("qualifies an override with its provider", async () => {
        applySettingsPatch(app, {
          reviewRelay: { model: "claude-sonnet-5-5", modelProvider: "anthropic" },
        });
        const body = await dispatchedBody();
        expect(body).toMatchObject({ model: "claude-sonnet-5-5", provider: "anthropic" });
      });

      it("sends a bare custom model when no provider is stored", async () => {
        applySettingsPatch(app, { reviewRelay: { model: "my-model", modelProvider: "" } });
        const body = await dispatchedBody();
        expect(body.model).toBe("my-model");
        expect(body).not.toHaveProperty("provider");
      });
    });

    it("a retry of the same range reuses the key, and so does a later request for it", async () => {
      const keyOf = (i: number) =>
        (fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/v1/runs"))[i][1] as RequestInit)
          .headers as Record<string, string>;
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        dispatch = () => Promise.reject(new Error("connect ECONNREFUSED"));
        await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesUnavailableError);
        dispatch = async () => accepted();
        await requestHermesReview(app, PR); // the retry
        expect(keyOf(1)["Idempotency-Key"]).toBe(keyOf(0)["Idempotency-Key"]);
        vi.setSystemTime(Date.now() + 11 * 60_000); // past the 10-minute window
        await requestHermesReview(app, PR);
        // The key does NOT roll with the cooldown any more: it names the range,
        // so a later request for the same range replays the existing run
        // instead of dispatching a second review of the same diff.
        expect(keyOf(2)["Idempotency-Key"]).toBe(keyOf(1)["Idempotency-Key"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("returns the run id Hermes assigned and indexes it for the PR", async () => {
      dispatch = async () => accepted("run_abc");
      await expect(requestHermesReview(app, { ...PR, sessionId: 5 })).resolves.toEqual({
        runId: "run_abc",
        status: "queued",
        replayed: false,
      });
      expect(getReviewRunForPr("ACME", "Widgets", 7)).toMatchObject({
        runId: "run_abc",
        headSha: "abc1234",
        sessionId: 5,
      });
    });

    it("treats a timeout on the POST as a failure and frees the cooldown slot", async () => {
      dispatch = () =>
        Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesUnavailableError);
      dispatch = async () => accepted();
      await expect(requestHermesReview(app, PR)).resolves.toMatchObject({ runId: "run_1" });
    });

    it("fails when Hermes answers 202 without a run id", async () => {
      dispatch = async () => new Response("{}", { status: 202 });
      await expect(requestHermesReview(app, PR)).rejects.toThrow(/no run id/);
      dispatch = async () => new Response("not json", { status: 202 });
      await expect(requestHermesReview(app, PR)).rejects.toThrow(/no run id/);
    });

    it("maps a 409 idempotency conflict to ReviewConflictError", async () => {
      dispatch = async () =>
        new Response('{"error":{"code":"idempotency_key_conflict"}}', { status: 409 });
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(ReviewConflictError);
    });

    it("does not call any other 409 (ownership/identity refusal, odd body) a pending review", async () => {
      for (const body of ['{"error":{"code":"permission_denied"}}', "not json", "{}"]) {
        resetHermesReviewState();
        dispatch = async () => new Response(body, { status: 409 });
        const err = await requestHermesReview(app, PR).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(HermesUnavailableError);
        expect(err).not.toBeInstanceOf(ReviewConflictError);
        expect((err as Error).message).toContain("HTTP 409");
      }
    });

    // admission_conflict: the session is stuck — the gateway paused it on an
    // earlier conflict and never recovers (NousResearch/hermes-agent#142731).
    // not_found: Hermes' idle-session prune deleted it and fenced its id for
    // good. Either way it refuses every later round, so the relay starts over
    // in a fresh session, under a key that moves with it (the body carries
    // the session id).
    it.each(["admission_conflict", "not_found"])(
      "retries a refused (%s) review session in a fresh one",
      async (code) => {
        let n = 0;
        const refusal = `{"error":{"code":"${code}"}}`;
        dispatch = async () =>
          ++n === 1 ? new Response(refusal, { status: 409 }) : accepted("run_fresh");
        await expect(requestHermesReview(app, PR)).resolves.toMatchObject({ runId: "run_fresh" });
        const posts = calls("/v1/runs");
        const bodyOf = (i: number) => JSON.parse((posts[i][1] as RequestInit).body as string);
        const keyOf = (i: number) =>
          (posts[i][1] as RequestInit & { headers: Record<string, string> }).headers[
            "Idempotency-Key"
          ];
        expect(bodyOf(0).session_id).toBe("hermes-review-acme-widgets-7");
        expect(bodyOf(1).session_id).toBe("hermes-review-acme-widgets-7-2");
        expect(keyOf(0)).toBe("hermes-review:acme/widgets#7@..abc1234");
        expect(keyOf(1)).toBe("hermes-review:acme/widgets#7@..abc1234#session-2");
      },
    );

    it("names the range in a follow-up dispatch, and the NEW session after a refusal", async () => {
      let n = 0;
      dispatch = async () => {
        n += 1;
        if (n === 1) {
          return new Response('{"error":{"code":"admission_conflict"}}', { status: 409 });
        }
        return accepted("run_fresh");
      };
      await requestHermesReview(app, { ...PR, resolveBase: async () => "base123" });
      const inputs = calls("/v1/runs").map(
        ([, init]) => JSON.parse((init as RequestInit).body as string).input as string,
      );
      expect(inputs).toHaveLength(2);
      expect(inputs[0]).toContain("the range base123..abc1234");
      expect(inputs[0]).toContain("Earlier rounds are in the history of this session");
      expect(inputs[1]).toContain("the range base123..abc1234");
      expect(inputs[1]).toContain("This is a NEW session");
      expect(inputs[0]).not.toContain("could not be read");
      // No GitHub account is connected here, so the history says it is missing.
      expect(inputs[1]).toContain("could not be read");
    });

    it("gives up when every session is refused by the stuck session", async () => {
      // The session budget is its own: a stuck session is not a failed
      // attempt at the range, so it must not eat the range's attempts.
      dispatch = async () =>
        new Response('{"error":{"code":"admission_conflict"}}', { status: 409 });
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesUnavailableError);
      expect(calls("/v1/runs")).toHaveLength(3);
    });

    it("still dispatches after two stuck sessions", async () => {
      // The range's attempts and the session's attempts are separate budgets:
      // two refused sessions must leave an attempt for the dispatch itself.
      let n = 0;
      dispatch = async () => {
        n += 1;
        if (n <= 2) {
          return new Response('{"error":{"code":"admission_conflict"}}', { status: 409 });
        }
        return accepted("run_third");
      };
      await expect(requestHermesReview(app, PR)).resolves.toMatchObject({ runId: "run_third" });
      const bodies = calls("/v1/runs").map(([, init]) =>
        JSON.parse((init as RequestInit).body as string),
      );
      expect(bodies.map((b) => b.session_id)).toEqual([
        "hermes-review-acme-widgets-7",
        "hermes-review-acme-widgets-7-2",
        "hermes-review-acme-widgets-7-3",
      ]);
    });

    it("continues in the session the previous round moved to", async () => {
      // A round whose own session was stuck moves to a fresh one and records
      // it on its in-flight marker. The next round continues THERE, instead
      // of starting from the stuck base id (which would be refused at the
      // door, every round). The shared workflow reads the same marker.
      checkRuns = async () =>
        new Response(
          JSON.stringify({
            check_runs: [
              {
                id: 1,
                name: "Hermes review",
                external_id: "run_prev",
                status: "completed",
                output: { summary: "session: hermes-review-acme-widgets-7-2" },
              },
            ],
          }),
          { status: 200 },
        );
      await requestHermesReview(app, {
        ...PR,
        githubToken: "gh-token",
        resolveBase: async () => "base123",
      });
      const [post] = calls("/v1/runs");
      const body = JSON.parse((post[1] as RequestInit).body as string);
      expect(body.session_id).toBe("hermes-review-acme-widgets-7-2");
    });

    it("takes the NEWEST marker on the base commit, not the oldest", async () => {
      // The check-runs endpoint answers newest first, so the newest marker is
      // the FIRST one — taking the last would send the next round back into
      // the stuck session the fresh one was left to avoid. Two markers on one
      // commit: the stuck base id, then the one the round actually used.
      checkRuns = async () =>
        new Response(
          JSON.stringify({
            check_runs: [
              {
                id: 900,
                name: "Hermes review",
                external_id: "run_new",
                status: "completed",
                output: { summary: "session: hermes-review-acme-widgets-7-2" },
              },
              {
                id: 800,
                name: "Hermes review",
                external_id: "run_old",
                status: "completed",
                output: { summary: "session: hermes-review-acme-widgets-7" },
              },
            ],
          }),
          { status: 200 },
        );
      await requestHermesReview(app, {
        ...PR,
        githubToken: "gh-token",
        resolveBase: async () => "base123",
      });
      const [post] = calls("/v1/runs");
      const body = JSON.parse((post[1] as RequestInit).body as string);
      expect(body.session_id).toBe("hermes-review-acme-widgets-7-2");
    });

    it("ignores a remembered session that is not this pull request's", async () => {
      // Only an id of the exact shape this code generates is honoured: a
      // malformed id, or one belonging to another pull request, must not be
      // used — it would put this pull request's rounds in another one's
      // conversation.
      for (const summary of [
        "session: hermes-review-acme-widgets-9-2",
        "session: not-a-session-id",
        "session: hermes-review-acme-widgets-7-2-3",
        "no session here",
      ]) {
        resetHermesReviewState();
        checkRuns = async () =>
          new Response(
            JSON.stringify({
              check_runs: [{ id: 1, name: "Hermes review", output: { summary } }],
            }),
            { status: 200 },
          );
        await requestHermesReview(app, {
          ...PR,
          githubToken: "gh-token",
          resolveBase: async () => "base123",
        });
        const [post] = calls("/v1/runs");
        const body = JSON.parse((post[1] as RequestInit).body as string);
        expect(body.session_id).toBe("hermes-review-acme-widgets-7");
      }
    });

    describe("the ledger setting", () => {
      // The settings live in a DB shared by the tests of this file: put them back.
      afterEach(() => {
        applySettingsPatch(app, {
          reviewRelay: { ledgerName: "Hermes review", cooldownMinutes: 10 },
        });
      });

      it("writes the marker under the configured ledger name", async () => {
        // reviewRelay.ledgerName mirrors the workflow's hermes-review-ledger-name.
        applySettingsPatch(app, { reviewRelay: { ledgerName: "Custom ledger" } });
        let written: Record<string, unknown> = {};
        createCheckRun = async (init: RequestInit) => {
          written = JSON.parse(init.body as string) as Record<string, unknown>;
          return new Response(JSON.stringify({ id: 4242 }), { status: 201 });
        };
        await requestHermesReview(app, {
          ...PR,
          githubToken: "gh-token",
          markerWriteToken: "app-token",
        });
        expect(written.name).toBe("Custom ledger");
      });

      it("writes no marker and reads no remembered session when the ledger is off", async () => {
        // An empty ledger name is the workflow's hermes-review-ledger: off.
        applySettingsPatch(app, { reviewRelay: { ledgerName: "" } });
        let wrote = false;
        createCheckRun = async () => {
          wrote = true;
          return new Response(JSON.stringify({ id: 1 }), { status: 201 });
        };
        let reads = 0;
        checkRuns = async () => {
          reads += 1;
          return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
        };
        const result = await requestHermesReview(app, {
          ...PR,
          githubToken: "gh-token",
          markerWriteToken: "app-token",
          resolveBase: async () => "base123",
        });
        expect(wrote).toBe(false);
        expect(reads).toBe(0);
        expect(result.marker).toBeUndefined();
      });

      it("finds the remembered session on the markers named by the ledger", async () => {
        checkRuns = async () =>
          new Response(
            JSON.stringify({
              check_runs: [
                {
                  id: 900,
                  name: "Custom ledger",
                  external_id: "run_new",
                  status: "completed",
                  output: { summary: "session: hermes-review-acme-widgets-7-2" },
                },
              ],
            }),
            { status: 200 },
          );
        const sessionOf = async () => {
          await requestHermesReview(app, {
            ...PR,
            githubToken: "gh-token",
            resolveBase: async () => "base123",
          });
          const post = calls("/v1/runs").at(-1);
          return JSON.parse((post?.[1] as RequestInit).body as string).session_id;
        };
        // Under the default name the marker is not ours: the base session.
        expect(await sessionOf()).toBe("hermes-review-acme-widgets-7");
        applySettingsPatch(app, {
          reviewRelay: { ledgerName: "Custom ledger", cooldownMinutes: 0 },
        });
        expect(await sessionOf()).toBe("hermes-review-acme-widgets-7-2");
      });
    });

    it("writes the in-flight marker, with the session the round runs in", async () => {
      // The marker is what the shared workflow reads to see that a review of
      // this pull request is already running — and which session it runs in.
      let written: Record<string, unknown> = {};
      createCheckRun = async (init: RequestInit) => {
        written = JSON.parse(init.body as string) as Record<string, unknown>;
        return new Response(JSON.stringify({ id: 4242 }), { status: 201 });
      };
      const result = await requestHermesReview(app, {
        ...PR,
        githubToken: "gh-token",
        markerWriteToken: "app-token",
      });
      expect(written.name).toBe("Hermes review");
      expect(written.head_sha).toBe("abc1234");
      expect(written.external_id).toBe("run_1");
      expect(written.status).toBe("in_progress");
      expect((written.output as { summary: string }).summary).toBe(
        "session: hermes-review-acme-widgets-7",
      );
      expect(result.marker).toEqual({ written: true, checkRunId: 4242 });
    });

    it("writes the marker with the App token, never the read token (#1790)", async () => {
      let auth = "";
      createCheckRun = async (init: RequestInit) => {
        auth = String((init.headers as Record<string, string>).Authorization ?? "");
        return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      };
      await requestHermesReview(app, {
        ...PR,
        githubToken: "user-token",
        markerWriteToken: "app-token",
      });
      expect(auth).toContain("app-token");
      expect(auth).not.toContain("user-token");
    });

    it("skips the marker and says why when there is no App checks token (#1790)", async () => {
      let posted = false;
      createCheckRun = async () => {
        posted = true;
        return new Response("{}", { status: 201 });
      };
      const result = await requestHermesReview(app, {
        ...PR,
        githubToken: "user-token",
        markerUnavailable: "permission-not-granted",
      });
      expect(posted).toBe(false);
      expect(result.marker).toMatchObject({ written: false, reason: "permission-not-granted" });
      expect((result.marker as { message: string }).message).toContain("Checks: Read & write");
    });

    it("never skips the marker silently when a caller gives neither a token nor a reason (#1790)", async () => {
      const result = await requestHermesReview(app, { ...PR, githubToken: "user-token" });
      expect(result.marker).toMatchObject({ written: false, reason: "app-not-configured" });
    });

    it("still reads the remembered session with the read token when no marker can be written", async () => {
      let readAuth = "";
      checkRuns = async (init?: RequestInit) => {
        readAuth = String(((init?.headers ?? {}) as Record<string, string>).Authorization ?? "");
        return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
      };
      await requestHermesReview(app, {
        ...PR,
        githubToken: "user-token",
        resolveBase: async () => "base123",
        markerUnavailable: "not-installed",
      });
      expect(readAuth).toContain("user-token");
    });

    it("reports a refused marker write as write-failed, and the review still dispatches (#1790)", async () => {
      createCheckRun = async () =>
        new Response(JSON.stringify({ message: "You must authenticate via a GitHub App" }), {
          status: 403,
        });
      const result = await requestHermesReview(app, {
        ...PR,
        githubToken: "user-token",
        markerWriteToken: "app-token",
      });
      expect(result.runId).toBe("run_1");
      expect(result.marker).toMatchObject({ written: false, reason: "write-failed" });
    });

    it("exposes the marker result on the run status (#1790)", async () => {
      await requestHermesReview(app, {
        ...PR,
        githubToken: "user-token",
        markerUnavailable: "mint-failed",
      });
      const status = await getHermesReviewStatus(app, {
        owner: PR.owner,
        repo: PR.repo,
        prNumber: PR.prNumber,
      });
      // The status is the run-status arm of the union — the other arm is the
      // "not_found" placeholder, which carries no marker at all. A run was
      // just requested, so it is the run status; narrow to it before reading
      // the marker off it.
      if (!("marker" in status)) throw new Error("expected a run status, not a not_found one");
      expect(status.marker).toMatchObject({ written: false, reason: "mint-failed" });
    });

    it("retries a replayed run that completed without landing a review", async () => {
      // A replay means the range already has a run. What the request means
      // then depends on that run: still working -> refused as in flight (with
      // its run id); failed -> retried under a deeper key; completed -> ALSO
      // retried, because a completed run is not evidence that a review landed
      // (Hermes reports "completed" for a run that posted nothing). The
      // empty-range check is what refuses an already-reviewed commit.
      let n = 0;
      dispatch = async () => {
        n += 1;
        if (n === 1) {
          return new Response('{"run_id":"run_old","status":"completed"}', {
            status: 202,
            headers: { "Idempotency-Replayed": "true" },
          });
        }
        return accepted("run_second");
      };
      const run = await requestHermesReview(app, PR);
      expect(run.runId).toBe("run_second");
      const keys = fetchMock.mock.calls
        .filter(([u]) => String(u).endsWith("/v1/runs"))
        .map(
          ([, init]) =>
            (init as RequestInit & { headers: Record<string, string> }).headers["Idempotency-Key"],
        );
      expect(keys[0]).toBe("hermes-review:acme/widgets#7@..abc1234");
      expect(keys[1]).toBe("hermes-review:acme/widgets#7@..abc1234#run_old");
    });

    it("refuses a range whose review already landed", async () => {
      // The commit the previous round covered IS the head: the range is
      // empty, so there is nothing to review. This is the only "already
      // landed" refusal — a replayed run does not make one.
      await expect(
        requestHermesReview(app, { ...PR, resolveBase: async () => PR.headSha }),
      ).rejects.toBeInstanceOf(ReviewAlreadyLandedError);
    });

    it("keys a request by its range, not by the clock, even with the cooldown off", async () => {
      applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
      await requestHermesReview(app, PR);
      await requestHermesReview(app, PR);
      const keys = fetchMock.mock.calls
        .filter(([u]) => String(u).endsWith("/v1/runs"))
        .map(
          ([, init]) =>
            (init as RequestInit & { headers: Record<string, string> }).headers["Idempotency-Key"],
        );
      expect(keys).toHaveLength(2);
      // The key used to carry a time bucket, so a request after the cooldown
      // window dispatched a SECOND review of the same diff — the pile-up. It
      // names the range now, so the second request replays the first run.
      expect(keys[0]).toBe(keys[1]);
    });

    it("passes Retry-After through on 429/503 from Hermes", async () => {
      dispatch = async () =>
        new Response("busy", { status: 429, headers: { "Retry-After": "30" } });
      const err = (await requestHermesReview(app, PR).catch(
        (e: unknown) => e,
      )) as HermesUnavailableError;
      expect(err).toBeInstanceOf(HermesUnavailableError);
      expect(err.retryAfterSeconds).toBe(30);
    });

    it("tolerates a trailing slash on the configured URL", async () => {
      applySettingsPatch(app, { reviewRelay: { apiUrl: `${API}///` } });
      await requestHermesReview(app, PR);
      expect(calls("/v1/runs")).toHaveLength(1);
    });

    it("fails with HermesUnavailableError when the POST can't connect", async () => {
      dispatch = () => Promise.reject(new Error("connect ECONNREFUSED"));
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesUnavailableError);
    });

    it("fails with HermesAuthError on 401/403", async () => {
      dispatch = async () => new Response("no", { status: 401 });
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesAuthError);
      resetHermesReviewState();
      dispatch = async () => new Response("no", { status: 403 });
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesAuthError);
    });

    it("fails with HermesUnavailableError on another error status", async () => {
      dispatch = async () => new Response("boom", { status: 500 });
      await expect(requestHermesReview(app, PR)).rejects.toThrow(/HTTP 500/);
    });

    it("does not POST when the health check fails", async () => {
      health = () => Promise.reject(new Error("connect timed out"));
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesUnavailableError);
      expect(calls("/v1/runs")).toHaveLength(0);
    });

    it("does not POST when health returns a non-2xx", async () => {
      health = async () => new Response("down", { status: 503 });
      await expect(requestHermesReview(app, PR)).rejects.toThrow(/unreachable/);
      expect(calls("/v1/runs")).toHaveLength(0);
    });

    it("does not start a cooldown for a failed dispatch", async () => {
      dispatch = () => Promise.reject(new Error("connect ECONNREFUSED"));
      await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesUnavailableError);
      dispatch = async () => accepted();
      await expect(requestHermesReview(app, PR)).resolves.toMatchObject({ runId: "run_1" });
    });

    it("fails when the prompt can't be fetched (network and HTTP error)", async () => {
      promptResponse = () => Promise.reject(new Error("dns"));
      await expect(requestHermesReview(app, PR)).rejects.toThrow(/review prompt/);
      promptResponse = async () => new Response("nope", { status: 404 });
      await expect(requestHermesReview(app, PR)).rejects.toThrow(/HTTP 404/);
      expect(calls("/health")).toHaveLength(0);
    });

    it("caches the prompt across requests", async () => {
      await requestHermesReview(app, PR);
      await requestHermesReview(app, { ...PR, prNumber: 8 });
      expect(fetchMock.mock.calls.filter(([url]) => url === PROMPT_URL)).toHaveLength(1);
    });

    it("uses the built-in prompt without fetching when no prompt repo is set", async () => {
      applySettingsPatch(app, { reviewRelay: { promptRepo: "" } });
      await requestHermesReview(app, PR);
      expect(fetchMock.mock.calls.some(([url]) => url === PROMPT_URL)).toBe(false);
      const post = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/v1/runs"));
      const content = JSON.parse(String(post![1].body)).input as string;
      expect(content).toContain(BUILTIN_REVIEW_PROMPT);
    });

    it("assertReviewerConfigured says no reviewer for provider none, and returns the key otherwise", () => {
      expect(assertReviewerConfigured(app)).toBe("sekret-key"); // pragma: allowlist secret
      applySettingsPatch(app, { reviewRelay: { provider: "none" } });
      expect(() => assertReviewerConfigured(app)).toThrow(/No reviewer is configured/);
    });

    it("pins the review body shape in the built-in prompt", () => {
      expect(BUILTIN_REVIEW_PROMPT).toContain("**Verdict:**");
      expect(BUILTIN_REVIEW_PROMPT).toContain("### Critical");
    });

    describe("configuration", () => {
      it.each([
        ["no API URL", () => applySettingsPatch(app, { reviewRelay: { apiUrl: "" } })],
        ["provider none", () => applySettingsPatch(app, { reviewRelay: { provider: "none" } })],
        ["no key", () => clearHermesKey(app)],
      ])("refuses with %s", async (_label, mutate) => {
        mutate();
        await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesNotConfiguredError);
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it("refuses a non-http(s) URL", async () => {
        applySettingsPatch(app, { reviewRelay: { apiUrl: "ftp://192.168.2.6:21" } });
        await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesNotConfiguredError);
      });

      it("refuses a link-local / cloud-metadata URL", async () => {
        applySettingsPatch(app, { reviewRelay: { apiUrl: "http://169.254.169.254" } });
        await expect(requestHermesReview(app, PR)).rejects.toBeInstanceOf(HermesNotConfiguredError);
        expect(fetchMock).not.toHaveBeenCalled();
      });
    });

    describe("cooldown", () => {
      it("refuses a repeat request for the same commit with a retry-after", async () => {
        await requestHermesReview(app, PR);
        const err = await requestHermesReview(app, PR).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ReviewCooldownError);
        expect((err as ReviewCooldownError).retryAfterSeconds).toBeGreaterThan(0);
        expect((err as ReviewCooldownError).retryAfterSeconds).toBeLessThanOrEqual(600);
        expect(calls("/v1/runs")).toHaveLength(1);
      });

      it("names the commit it is throttling", async () => {
        await requestHermesReview(app, PR);
        const err = await requestHermesReview(app, PR).catch((e: unknown) => e);
        expect((err as Error).message).toContain("abc123");
      });

      it("is per commit: a new head SHA is reviewed right away (#1703)", async () => {
        await requestHermesReview(app, PR);
        // A new commit on the same PR is a different review — the cooldown
        // must not hold it back.
        await expect(
          requestHermesReview(app, { ...PR, headSha: "def5678" }),
        ).resolves.toMatchObject({ runId: "run_1" });
        expect(calls("/v1/runs")).toHaveLength(2);
      });

      it("refuses a target without a head commit rather than collapsing every commit into one key", async () => {
        // An empty sha would make the cooldown key PR-wide again — silently
        // restoring the behavior this change removes.
        await expect(requestHermesReview(app, { ...PR, headSha: "" })).rejects.toBeInstanceOf(
          HermesNotConfiguredError,
        );
        expect(calls("/v1/runs")).toHaveLength(0);
      });

      it("sweeps expired cooldown entries so the map cannot grow without bound", async () => {
        // The cooldown is keyed by commit now, so its key space is every
        // commit ever reviewed. A swept entry and an expired-but-still-present
        // one behave the same, so the only observable difference is the map's
        // size — the test has to look at it.
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          const base = Date.now();
          for (let i = 0; i < 1_100; i += 1) {
            vi.setSystemTime(base + i);
            await requestHermesReview(app, { ...PR, headSha: `sha${i}` });
          }
          expect(cooldownEntryCount()).toBeGreaterThan(1_000);

          // Well past the cooldown window: the next request sweeps.
          vi.setSystemTime(base + 11 * 60_000);
          await requestHermesReview(app, { ...PR, headSha: "fresh" });
          // Every entry older than the window is gone; only the fresh one
          // remains.
          expect(cooldownEntryCount()).toBeLessThanOrEqual(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it("is per commit and case-insensitive on the repo", async () => {
        await requestHermesReview(app, PR);
        await expect(requestHermesReview(app, { ...PR, prNumber: 8 })).resolves.toMatchObject({
          runId: "run_1",
        });
        // The same commit on the same PR, whatever the repo's casing.
        await expect(
          requestHermesReview(app, {
            owner: "ACME",
            repo: "Widgets",
            prNumber: 7,
            headSha: PR.headSha.toUpperCase(),
          }),
        ).rejects.toBeInstanceOf(ReviewCooldownError);
      });

      it("expires after the configured window", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          await requestHermesReview(app, PR);
          vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
          await expect(requestHermesReview(app, PR)).resolves.toMatchObject({ runId: "run_1" });
        } finally {
          vi.useRealTimers();
        }
      });

      it("is disabled by a 0-minute cooldown", async () => {
        applySettingsPatch(app, { reviewRelay: { cooldownMinutes: 0 } });
        await requestHermesReview(app, PR);
        await expect(requestHermesReview(app, PR)).resolves.toMatchObject({ runId: "run_1" });
      });
    });
  });
});

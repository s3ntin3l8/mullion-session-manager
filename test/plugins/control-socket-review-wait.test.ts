import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import type { InjectOptions } from "fastify";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  ask,
  waitUntil,
  cleanupControlSocketEnv,
  enableControlSocketAuthEnv,
  createRealSession,
  fullScopeSocket,
  sessionScopeSocket,
  makeConnectionState,
} from "../helpers/control-socket.js";
import { MAX_WAITS_PER_CONNECTION } from "../../src/plugins/control-socket-core.js";
import { reviewWaitOps } from "../../src/plugins/control-socket-review-wait.js";
import { reviewWaiterCount, type ReviewRunRecord } from "../../src/services/hermes-review.js";
import type { GitHubPRsStatus, RelayReviewState } from "../../src/shared/types.js";

const ptyMock = createControlSocketPtyMock();
vi.mock("../../src/services/hook-adapters/codex-trust.js", () => ({
  getCodexHookTrust: () => "pending" as const,
}));
vi.mock("../../src/services/bundle-sync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isBundleSyncedFor: () => false,
}));
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockControlSocketChildProcess(await importOriginal<typeof ChildProcess>()),
);

// The run index and the poller's cache are the wait's only per-tick sources;
// both are stood in for here, so the op is driven without Hermes or GitHub.
const runs = vi.hoisted(() => new Map<string, unknown>());
const adopted = vi.hoisted(() => {
  const fn = vi.fn((run: { runId: string }) => {
    if (!runs.has(run.runId)) runs.set(run.runId, { ...run, kind: "pull_request", adopted: true });
    return runs.get(run.runId);
  });
  return { fn };
});
const cache = vi.hoisted(() => ({ value: null as unknown }));
const fullState = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("../../src/services/hermes-review.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getReviewRunById: (id: string) => runs.get(id) ?? null,
  getReviewRunForPr: () => [...runs.values()].at(-1) ?? null,
  // A stand-in that only records what it is handed: the run's lifetime in the
  // real index (adopted, dropped when the wait ends) is
  // test/services/hermes-review-ledger.test.ts's business.
  adoptLedgerRun: adopted.fn,
}));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPRsStatus: () => cache.value,
}));
vi.mock("../../src/services/relay-review-state.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRelayReviewState: async () => fullState.value,
}));

const { buildApp } = await import("../../src/app.js");

const record = (sessionId: number, runId = "run_1"): ReviewRunRecord => ({
  runId,
  kind: "pull_request",
  owner: "acme",
  repo: "widgets",
  prNumber: 7,
  headSha: "abc",
  sessionId,
  dispatchedAt: 0,
});

const prsWith = (relayReview: RelayReviewState): GitHubPRsStatus =>
  ({
    prs: [{ number: 7, relayReview }],
    prSummary: { total: 1, pass: 0, fail: 0, pending: 0, unknown: 0 },
  }) as unknown as GitHubPRsStatus;

describe("reviews.wait", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  // What the injected reviews.status route answers, keyed by nothing: one per test.
  let statusReply: { statusCode: number; body: unknown } | null;
  let statusUrls: string[];

  beforeEach(() => {
    enableControlSocketAuthEnv();
    runs.clear();
    cache.value = null;
    fullState.value = null;
    statusReply = null;
    statusUrls = [];
  });

  afterEach(async () => {
    if (app) await app.close();
    app = null;
    ptyMock.spawnedPtys.length = 0;
    cleanupControlSocketEnv();
  });

  async function setup() {
    app = await buildApp();
    await app.ready();
    const real = app.inject.bind(app);
    vi.spyOn(app, "inject").mockImplementation(((opts: InjectOptions) => {
      const url = typeof opts === "object" ? String(opts.url ?? "") : "";
      if (statusReply && /\/api\/sessions\/\d+\/review-request/.test(url)) {
        statusUrls.push(url);
        const reply = statusReply;
        return Promise.resolve({
          statusCode: reply.statusCode,
          payload: JSON.stringify(reply.body),
        });
      }
      return real(opts);
    }) as typeof app.inject);
    return app;
  }

  it("400s a full-scope request that names no session, and a bad timeout", async () => {
    await setup();
    expect(await ask(await fullScopeSocket(app!), "reviews.wait", {})).toMatchObject({
      ok: false,
      status: 400,
      error: "'sessionId' is required",
    });
    const { hookToken } = await createRealSession(app!, ptyMock);
    expect(
      await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", { timeoutMs: -1 }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(
      await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", { runId: 5 }),
    ).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses a session-scoped caller that names another session", async () => {
    await setup();
    const { hookToken } = await createRealSession(app!, ptyMock);
    const { sessionId: other } = await createRealSession(app!, ptyMock);
    const reply = await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", {
      sessionId: other,
      runId: "run_1",
    });
    expect(reply).toMatchObject({ ok: false, status: 403 });
  });

  it("403s a stranger's run on a PR reviews.status would not resolve for it", async () => {
    await setup();
    const { hookToken } = await createRealSession(app!, ptyMock);
    const { sessionId: other } = await createRealSession(app!, ptyMock);
    runs.set("run_1", record(other));
    statusReply = { statusCode: 403, body: { message: "not a registered project" } };
    const reply = await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", {
      runId: "run_1",
    });
    expect(reply).toMatchObject({
      ok: false,
      status: 403,
      error: "this review run is not one this session may wait on",
    });
    expect(statusUrls[0]).toMatch(/\?prNumber=7&repo=acme%2Fwidgets$/);
  });

  it("passes any other status-route failure through, and waits once it resolves", async () => {
    await setup();
    const { hookToken } = await createRealSession(app!, ptyMock);
    const { sessionId: other } = await createRealSession(app!, ptyMock);
    runs.set("run_1", record(other));
    statusReply = { statusCode: 502, body: { message: "GitHub is unreachable" } };
    expect(
      await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", { runId: "run_1" }),
    ).toMatchObject({ ok: false, status: 502, error: "GitHub is unreachable" });

    statusReply = { statusCode: 200, body: { runId: "run_1" } };
    cache.value = prsWith({ state: "landed", runId: "run_1", verdict: "APPROVED" });
    expect(
      await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", { runId: "run_1" }),
    ).toMatchObject({ ok: true, result: { state: "landed", verdict: "APPROVED" } });
  });

  it("answers not_found for a run the index does not know", async () => {
    await setup();
    const { hookToken } = await createRealSession(app!, ptyMock);
    statusReply = { statusCode: 404, body: { message: "No open PR" } };
    expect(
      await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", { runId: "nope" }),
    ).toEqual({ id: 1, ok: true, status: 200, result: { state: "not_found", runId: "nope" } });
  });

  it("resolves the caller's own run landing, with the full review text", async () => {
    await setup();
    const { hookToken, sessionId } = await createRealSession(app!, ptyMock);
    runs.set("run_1", { ...record(sessionId), lastRunStatus: "completed" });
    cache.value = prsWith({ state: "landed", runId: "run_1", verdict: "COMMENTED" });
    fullState.value = {
      state: "landed",
      runId: "run_1",
      verdict: "COMMENTED",
      author: "bot[bot]",
      body: "looks fine",
      htmlUrl: "https://example.test/r",
    };
    const reply = await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", {
      runId: "run_1",
    });
    expect(reply).toEqual({
      id: 1,
      ok: true,
      status: 200,
      result: {
        state: "landed",
        runId: "run_1",
        verdict: "COMMENTED",
        author: "bot[bot]",
        htmlUrl: "https://example.test/r",
        body: "looks fine",
        runStatus: "completed",
      },
    });
    // The caller's own run needs no status-route check.
    expect(statusUrls).toEqual([]);
  });

  it("times out pending when nothing lands", async () => {
    await setup();
    const { hookToken, sessionId } = await createRealSession(app!, ptyMock);
    runs.set("run_1", record(sessionId));
    const reply = await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", {
      runId: "run_1",
      timeoutMs: 20,
    });
    expect(reply.result).toEqual({
      state: "pending",
      timedOut: true,
      runId: "run_1",
      landedSignal: "unavailable",
    });
  });

  describe("without a runId (resolved like reviews.status)", () => {
    it("passes the target fields to the status route and answers a landed review at once", async () => {
      await setup();
      const { hookToken } = await createRealSession(app!, ptyMock);
      statusReply = {
        statusCode: 200,
        body: {
          runId: "run_1",
          status: "completed",
          repo: "acme/widgets",
          prNumber: 7,
          github: {
            checked: true,
            review: { author: "bot[bot]", state: "APPROVED", body: "ok", bodyTruncated: true },
          },
        },
      };
      const reply = await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", {
        prNumber: 7,
        repo: "acme/widgets",
      });
      expect(reply.result).toEqual({
        state: "landed",
        runId: "run_1",
        verdict: "APPROVED",
        author: "bot[bot]",
        body: "ok",
        bodyTruncated: true,
        runStatus: "completed",
      });
      expect(statusUrls[0]).toMatch(/\?prNumber=7&repo=acme%2Fwidgets$/);
    });

    it("answers failed, untracked and not_found without waiting", async () => {
      await setup();
      const { hookToken } = await createRealSession(app!, ptyMock);
      const askOnce = async () =>
        (await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", {})).result;

      statusReply = {
        statusCode: 200,
        body: { runId: "run_1", status: "failed", repo: "acme/widgets", prNumber: 7 },
      };
      expect(await askOnce()).toEqual({ state: "failed", runId: "run_1", runStatus: "failed" });

      // A ledger answer with no start time cannot be paired with a review.
      statusReply = {
        statusCode: 200,
        body: {
          runId: "r9",
          status: "running",
          source: "ledger",
          repo: "acme/widgets",
          prNumber: 7,
          github: { checked: false },
        },
      };
      expect(await askOnce()).toEqual({
        state: "untracked",
        runId: "r9",
        runStatus: "running",
        github: { checked: false },
      });

      statusReply = { statusCode: 200, body: { status: "not_found", repo: "acme/widgets" } };
      expect(await askOnce()).toEqual({ state: "not_found" });
    });

    it("adopts a review the repository's workflow started and waits on it", async () => {
      await setup();
      const { hookToken } = await createRealSession(app!, ptyMock);
      statusReply = {
        statusCode: 200,
        body: {
          runId: "run_wf",
          status: "running",
          source: "ledger",
          repo: "acme/widgets",
          prNumber: 7,
          headSha: "abc",
          dispatchedAt: "2026-11-30T10:00:00.000Z",
          github: { checked: true, review: null },
        },
      };
      cache.value = prsWith({ state: "landed", runId: "run_wf", verdict: "COMMENTED" });
      const reply = await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", {});
      expect(reply.result).toMatchObject({
        state: "landed",
        runId: "run_wf",
        verdict: "COMMENTED",
      });
      // What the op adopts the run with (the ledger answer's fields).
      expect(adopted.fn).toHaveBeenCalledWith({
        runId: "run_wf",
        owner: "acme",
        repo: "widgets",
        prNumber: 7,
        headSha: "abc",
        dispatchedAt: Date.parse("2026-11-30T10:00:00.000Z"),
      });
    });

    it("answers a workflow review that already finished at once, without adopting it", async () => {
      await setup();
      const { hookToken } = await createRealSession(app!, ptyMock);
      adopted.fn.mockClear();
      statusReply = {
        statusCode: 200,
        body: {
          runId: "run_done",
          status: "completed",
          source: "ledger",
          repo: "acme/widgets",
          prNumber: 7,
          headSha: "abc",
          dispatchedAt: "2026-11-30T10:00:00.000Z",
          github: { checked: true, review: null },
        },
      };
      const reply = await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", {
        timeoutMs: 600_000,
      });
      expect(reply.result).toEqual({
        state: "untracked",
        runId: "run_done",
        runStatus: "completed",
        github: { checked: true, review: null },
      });
      expect(adopted.fn).not.toHaveBeenCalled();
    });

    it("finds an unknown run id through the session's PR (a refused request's run)", async () => {
      await setup();
      const { hookToken } = await createRealSession(app!, ptyMock);
      const ledger = {
        runId: "run_wf",
        status: "running",
        source: "ledger",
        repo: "acme/widgets",
        prNumber: 7,
        headSha: "abc",
        dispatchedAt: "2026-11-30T10:00:00.000Z",
      };
      statusReply = { statusCode: 200, body: ledger };
      cache.value = prsWith({ state: "landed", runId: "run_wf", verdict: "APPROVED" });
      const reply = await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", {
        runId: "run_wf",
        prNumber: 7,
      });
      expect(reply.result).toMatchObject({ state: "landed", runId: "run_wf" });
      expect(statusUrls[0]).toMatch(/\?prNumber=7$/);

      // Another run is the PR's: the id is unknown.
      statusReply = { statusCode: 200, body: { ...ledger, runId: "run_other" } };
      expect(
        (await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", { runId: "run_x" }))
          .result,
      ).toEqual({ state: "not_found", runId: "run_x" });
      // GitHub down is an error, not an answer about the run.
      statusReply = { statusCode: 502, body: { message: "GitHub is unreachable" } };
      expect(
        await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", { runId: "run_x" }),
      ).toMatchObject({ ok: false, status: 502 });
      // The PR cannot be resolved: unknown too, not an error.
      statusReply = { statusCode: 404, body: { message: "No open PR" } };
      expect(
        (await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", { runId: "run_x" }))
          .result,
      ).toEqual({ state: "not_found", runId: "run_x" });
    });

    it("waits on the run the status route named, and reports it superseded", async () => {
      await setup();
      const { hookToken, sessionId } = await createRealSession(app!, ptyMock);
      runs.set("run_1", record(sessionId));
      runs.set("run_2", record(sessionId, "run_2"));
      statusReply = {
        statusCode: 200,
        body: { runId: "run_1", status: "running", repo: "acme/widgets", prNumber: 7 },
      };
      const reply = await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", {});
      expect(reply.result).toEqual({ state: "superseded", runId: "run_1", supersededBy: "run_2" });
    });

    it("passes a status-route error through", async () => {
      await setup();
      const { hookToken } = await createRealSession(app!, ptyMock);
      statusReply = { statusCode: 404, body: { message: "No open PR found for branch x" } };
      expect(
        await ask(await sessionScopeSocket(app!, hookToken), "reviews.wait", { branch: "x" }),
      ).toMatchObject({ ok: false, status: 404, error: "No open PR found for branch x" });
    });
  });

  it("full scope may wait on any session's run", async () => {
    await setup();
    const { sessionId } = await createRealSession(app!, ptyMock);
    const { sessionId: other } = await createRealSession(app!, ptyMock);
    runs.set("run_1", record(other));
    cache.value = prsWith({ state: "landed", runId: "run_1", verdict: "APPROVED" });
    const reply = await ask(await fullScopeSocket(app!), "reviews.wait", {
      sessionId,
      runId: "run_1",
    });
    expect(reply).toMatchObject({ ok: true, result: { state: "landed" } });
    expect(statusUrls).toEqual([]);
  });
  it("caps pending waits per connection even for a burst, and releases the waiter", async () => {
    await setup();
    const { hookToken, sessionId } = await createRealSession(app!, ptyMock);
    runs.set("run_1", record(sessionId));
    const socket = await sessionScopeSocket(app!, hookToken);
    const frames: Record<string, unknown>[] = [];
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        frames.push(JSON.parse(buffer.slice(0, nl)));
        buffer = buffer.slice(nl + 1);
      }
    });
    // Sent together, so none is past the first await when the next arrives.
    const lines = [1, 2, 3, 4, 5]
      .map((id) =>
        JSON.stringify({ id, op: "reviews.wait", body: { runId: "run_1", timeoutMs: 300 } }),
      )
      .join("\n");
    socket.write(`${lines}\n`);
    await waitUntil(() => frames.length === 5);
    expect(frames.filter((f) => f.status === 429)).toHaveLength(1);
    expect(frames.filter((f) => f.ok === true)).toHaveLength(4);
    expect(reviewWaiterCount("run_1")).toBe(0);
    socket.destroy();
  });

  it("stops the wait and releases the run when the caller hangs up", async () => {
    await setup();
    const { hookToken, sessionId } = await createRealSession(app!, ptyMock);
    runs.set("run_1", record(sessionId));
    const socket = await sessionScopeSocket(app!, hookToken);
    socket.write(
      `${JSON.stringify({ id: 1, op: "reviews.wait", body: { runId: "run_1", timeoutMs: 600_000 } })}\n`,
    );
    await waitUntil(() => reviewWaiterCount("run_1") === 1);
    socket.destroy();
    await waitUntil(() => reviewWaiterCount("run_1") === 0);
  });

  it("does not start a wait when the caller hung up while the target resolved", async () => {
    await setup();
    const { hookToken } = await createRealSession(app!, ptyMock);
    runs.set("run_1", record(999));
    const socket = await sessionScopeSocket(app!, hookToken);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    statusReply = { statusCode: 200, body: {} };
    const inject = vi.mocked(app!.inject);
    const real = inject.getMockImplementation() as unknown as (o: InjectOptions) => unknown;
    let entered = false;
    inject.mockImplementation(((opts: InjectOptions) => {
      entered = true;
      return gate.then(() => real(opts));
    }) as unknown as typeof inject);
    socket.write(`${JSON.stringify({ id: 1, op: "reviews.wait", body: { runId: "run_1" } })}\n`);
    // The op is parked inside its status read: hang up now.
    await waitUntil(() => entered);
    const closed = new Promise((r) => socket.once("close", r));
    socket.destroy();
    await closed;
    await new Promise((r) => setImmediate(r));
    release();
    await waitUntil(() => statusUrls.length === 1);
    await new Promise((r) => setImmediate(r));
    expect(reviewWaiterCount("run_1")).toBe(0);
  });
  it("has its own wait budget: a connection's full session-wait cap does not refuse it", async () => {
    await setup();
    const { sessionId } = await createRealSession(app!, ptyMock);
    const { conn } = makeConnectionState("session", String(sessionId));
    conn.activeWaits = MAX_WAITS_PER_CONNECTION;
    statusReply = { statusCode: 404, body: { message: "No open PR" } };
    const replies: unknown[] = [];
    await reviewWaitOps["reviews.wait"].handler({
      app: app!,
      conn,
      id: 1,
      body: { runId: "nope" },
      reply: (r) => void replies.push(r),
    });
    expect(replies).toEqual([
      { ok: true, status: 200, result: { state: "not_found", runId: "nope" } },
    ]);
    expect(conn.activeWaits).toBe(MAX_WAITS_PER_CONNECTION);
    expect(conn.activeReviewWaits).toBe(0);
  });
});

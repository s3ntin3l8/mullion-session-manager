import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { integrations, projects } from "../../src/db/schema.js";
import { GITHUB_PROVIDER } from "../../src/services/github-integration.js";
import {
  clearSubscribersForTests,
  subscribeToProject,
} from "../../src/services/github-ws-broadcast.js";
import {
  TEST_SECRET,
  createMatchingGitRepo,
  signPayload,
  useWebhooksDb,
} from "../helpers/webhooks-routes.js";

// The webhook delivery itself: signature verification, the integration gate,
// ping/unknown events and the review-activity browser nudge. Task ingest,
// the merge signal and dependency-aware claiming have their own
// webhooks-*.test.ts suites (#3705).

describe("webhook routes", () => {
  useWebhooksDb("core");

  it("rejects requests without x-hub-signature-256 header", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: { "content-type": "application/json" },
      payload: { action: "opened" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "missing signature" });
    await app.close();
  });

  it("rejects requests with an invalid signature", async () => {
    const app = await buildApp();
    const payload = JSON.stringify({ action: "opened" });
    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=invalid",
      },
      payload,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "invalid signature" });
    await app.close();
  });

  it("accepts requests with a valid signature and returns 200", async () => {
    const app = await buildApp();
    const payload = JSON.stringify({ action: "opened", pull_request: { id: 1 } });
    const sig = signPayload(payload, TEST_SECRET);
    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
      },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await app.close();
  });

  it("keeps the cached PR status and pulls the next poll forward instead of clearing the cache", async () => {
    const app = await buildApp();
    // The poller plugin installs its own tracker on ready; wait for it so ours wins.
    await app.ready();
    const cwd = createMatchingGitRepo("acme", "widgets");
    app.db.insert(projects).values({ name: "pr-cache-p", cwd }).run();
    const { setRepoPRsStatus, getPRsStatus } = await import("../../src/services/github.js");
    const { ActivityTracker } = await import("../../src/services/github-activity-tracker.js");
    const status = { prs: [], prSummary: { total: 0, pass: 0, fail: 0, pending: 0, unknown: 0 } };
    setRepoPRsStatus("acme", "widgets", status);
    const tracker = new ActivityTracker();
    const pull = vi.fn();
    tracker.onPullForward(pull);
    app.githubActivityTracker = tracker;

    const payload = JSON.stringify({
      action: "synchronize",
      repository: { full_name: "acme/widgets" },
      pull_request: { number: 9 },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signPayload(payload, TEST_SECRET),
        "x-github-event": "pull_request",
      },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(getPRsStatus("acme", "widgets")).toEqual(status);
    expect(pull).toHaveBeenCalledTimes(1);
    expect(tracker.hasDirty()).toBe(true);

    // A repo no project resolves to is not marked: nothing would ever clear it.
    tracker.clearDirty();
    const orphan = JSON.stringify({
      action: "synchronize",
      repository: { full_name: "nobody/nothing" },
      pull_request: { number: 1 },
    });
    await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signPayload(orphan, TEST_SECRET),
        "x-github-event": "pull_request",
      },
      payload: orphan,
    });
    expect(tracker.hasDirty()).toBe(false);
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("does not pull the poller forward for events that cannot change the PR list", async () => {
    const app = await buildApp();
    await app.ready();
    const cwd = createMatchingGitRepo("acme", "widgets");
    app.db.insert(projects).values({ name: "pr-cache-gate-p", cwd }).run();
    const { ActivityTracker } = await import("../../src/services/github-activity-tracker.js");
    const tracker = new ActivityTracker();
    const pull = vi.fn();
    tracker.onPullForward(pull);
    app.githubActivityTracker = tracker;
    const send = async (event: string, body: Record<string, unknown>) => {
      const payload = JSON.stringify({ repository: { full_name: "acme/widgets" }, ...body });
      return app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": event,
        },
        payload,
      });
    };
    expect((await send("issues", { action: "opened", issue: { number: 3 } })).statusCode).toBe(200);
    expect(
      (await send("issue_comment", { action: "created", issue: { number: 3 } })).statusCode,
    ).toBe(200);
    expect(pull).not.toHaveBeenCalled();
    // …but a comment on a PR can change its comment count.
    await send("issue_comment", { action: "created", issue: { number: 3, pull_request: {} } });
    expect(pull).toHaveBeenCalledTimes(1);
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Finding AS6 — the HMAC must be verified over the exact bytes GitHub
  // signed, not a JSON.stringify(JSON.parse(...)) reconstruction of them.
  // Deliberately pretty-printed with extra whitespace and a unicode escape
  // in a string value: JSON.parse then JSON.stringify would collapse the
  // whitespace and normalize "café" to a literal "café", producing
  // different bytes than what was actually signed — the old
  // reconstruct-from-parsed-body code would have 401'd this even though the
  // signature below is computed correctly over the exact wire bytes.
  it("verifies the HMAC over the exact raw bytes, not a re-serialized reconstruction", async () => {
    const app = await buildApp();
    const payload = '{\n  "action": "opened",\n  "note": "caf\\u00e9"\n}';
    const sig = signPayload(payload, TEST_SECRET);
    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
      },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await app.close();
  });

  // Finding AS6 — an empty body used to make request.body undefined, and
  // JSON.stringify(undefined) is the *value* undefined, not a string, so
  // crypto.createHmac(...).update(undefined) threw a 500 instead of the
  // intended 401. A genuinely empty body can never carry a valid signature
  // (the caller doesn't know the secret), so this must 401, not 500.
  it("returns 401 (not 500) for an empty POST body", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=not-a-real-signature",
      },
      payload: "",
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "invalid signature" });
    await app.close();
  });

  it("accepts known GitHub event types (x-github-event header)", async () => {
    const app = await buildApp();
    const payload = JSON.stringify({ action: "synchronize" });
    const sig = signPayload(payload, TEST_SECRET);
    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
        "x-github-event": "pull_request",
      },
      payload,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("accepts unknown event types gracefully", async () => {
    const app = await buildApp();
    const payload = JSON.stringify({ zen: "anything" });
    const sig = signPayload(payload, TEST_SECRET);
    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
        "x-github-event": "ping",
      },
      payload,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("returns 401 when no webhook secret is configured", async () => {
    // Overwrite the DB row to have no secret.
    const seedApp = await buildApp();
    seedApp.db
      .update(integrations)
      .set({ webhookSecretEnc: null })
      .where(eq(integrations.provider, GITHUB_PROVIDER))
      .run();
    await seedApp.close();

    const app = await buildApp();
    const payload = JSON.stringify({ action: "opened" });
    const sig = signPayload(payload, TEST_SECRET);
    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
      },
      payload,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "webhook not configured" });
    await app.close();
  });

  // #490b — a stale secret surviving a disable (or a hook that was
  // force-disabled without a matching unregister) must not keep verifying
  // deliveries; getWebhookSecret now returns null once webhookEnabled is
  // false, even with a secret still stored.
  it("returns 401 once webhooks are disabled, even though a secret is still stored", async () => {
    const seedApp = await buildApp();
    seedApp.db
      .update(integrations)
      .set({ webhookEnabled: false })
      .where(eq(integrations.provider, GITHUB_PROVIDER))
      .run();
    await seedApp.close();

    const app = await buildApp();
    const payload = JSON.stringify({ action: "opened" });
    const sig = signPayload(payload, TEST_SECRET);
    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
      },
      payload,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "webhook not configured" });
    await app.close();
  });

  // Issue #523 — with in-app auth (MULLION_AUTH_TOKEN/MULLION_SESSION_SECRET)
  // enabled, authPlugin's onRequest hook used to 401 every delivery before it
  // ever reached this route's own HMAC check (GitHub can't send a session
  // cookie or bearer header). This file's own beforeEach/afterAll only manage
  // DATABASE_URL/MULLION_WEBHOOK_BASE_URL, so this describe block sets and
  // clears the auth env itself, in its own beforeEach/afterEach — the wider
  // authPlugin path-predicate coverage (including the exact-match-vs-prefix
  // reasoning, and the neighboring /api/integrations/github/webhooks/status
  // route staying gated) lives in test/plugins/auth.test.ts; this file only
  // proves the HMAC ladder itself still runs, since it's the one place with
  // a real seeded secret and signPayload already available.
  describe("with in-app auth enabled (issue #523)", () => {
    beforeEach(() => {
      process.env.MULLION_AUTH_TOKEN = "test-auth-token-0123456789"; // pragma: allowlist secret
      process.env.MULLION_SESSION_SECRET = "test-session-secret-0123456789"; // pragma: allowlist secret
    });

    afterEach(() => {
      delete process.env.MULLION_AUTH_TOKEN;
      delete process.env.MULLION_SESSION_SECRET;
    });

    it("accepts a correctly-signed payload with no session/bearer credential", async () => {
      const app = await buildApp();
      const payload = JSON.stringify({ action: "opened", pull_request: { id: 1 } });
      const sig = signPayload(payload, TEST_SECRET);
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": sig,
        },
        payload,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      await app.close();
    });

    it("still rejects a bad signature — the exemption didn't disable HMAC verification", async () => {
      const app = await buildApp();
      const payload = JSON.stringify({ action: "opened" });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": "sha256=invalid",
        },
        payload,
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: "invalid signature" });
      await app.close();
    });
  });

  // #1015 (archive) — the ONLY place a PR merged directly on github.com
  // (not through Mullion's own merge-on-approve sweep) is ever observed.
  describe("review-activity events nudge the browser", () => {
    function subscribedSocket(projectId: number) {
      const send = vi.fn();
      subscribeToProject(String(projectId), {
        readyState: 1,
        OPEN: 1,
        bufferedAmount: 0,
        send,
        on: vi.fn(),
        close: vi.fn(),
      } as unknown as Parameters<typeof subscribeToProject>[1]);
      return send;
    }

    async function deliver(
      app: Awaited<ReturnType<typeof buildApp>>,
      event: string,
      body: Record<string, unknown>,
    ) {
      const payload = JSON.stringify({ repository: { full_name: "acme/widgets-review" }, ...body });
      return app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": event,
        },
        payload,
      });
    }

    it.each(["pull_request_review", "pull_request_review_comment", "pull_request_review_thread"])(
      "broadcasts a pr sync for %s",
      async (event) => {
        const cwd = createMatchingGitRepo("acme", "widgets-review");
        const app = await buildApp();
        const [project] = app.db
          .insert(projects)
          .values({ name: `webhook-review-${event}`, cwd })
          .returning()
          .all();
        const send = subscribedSocket(project.id);

        const res = await deliver(app, event, { action: "submitted" });
        expect(res.statusCode).toBe(200);
        expect(send).toHaveBeenCalledTimes(1);
        expect(JSON.parse(send.mock.calls[0][0] as string)).toMatchObject({
          type: "pr",
          action: "sync",
          projectId: String(project.id),
          pr: { event },
        });

        clearSubscribersForTests();
        await app.close();
        fs.rmSync(cwd, { recursive: true, force: true });
      },
    );

    it("broadcasts issue_comment only when the comment is on a PR", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-review");
      const app = await buildApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-review-issue-comment", cwd })
        .returning()
        .all();
      const send = subscribedSocket(project.id);

      await deliver(app, "issue_comment", { action: "created", issue: { number: 1 } });
      expect(send).not.toHaveBeenCalled();

      await deliver(app, "issue_comment", {
        action: "created",
        issue: { number: 2, pull_request: { url: "x" } },
      });
      expect(send).toHaveBeenCalledTimes(1);

      clearSubscribersForTests();
      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });
  });
});

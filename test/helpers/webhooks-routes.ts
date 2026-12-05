/**
 * Shared harness for the webhook-route suites (test/routes/webhooks.test.ts
 * and the `webhooks-*.test.ts` suites split out of it, issue #3705): the
 * webhook env and seeded webhook secret, the HMAC signer and signed
 * `deliver()`, the matching-origin git repo fixture, and the small waiters
 * and fakes the task-ingest and dependency suites share.
 */
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { beforeAll, afterAll, beforeEach, onTestFinished } from "vitest";
// The `ws` WebSocket — the very type the broadcast channels take — NOT the
// global (undici) WebSocket, which is a different shape.
import type { WebSocket } from "@fastify/websocket";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { integrations } from "../../src/db/schema.js";
import { GITHUB_PROVIDER } from "../../src/services/github-integration.js";
import { gitEnv } from "../../src/services/git-env.js";

// #490a (Hermes review, PR #510) — the closed/unlabeled task sync is
// deliberately fire-and-forget in the route handler (see webhooks.ts's own
// comment on why: avoiding GitHub's ~10s webhook delivery timeout), so
// `app.inject()` resolving no longer guarantees the sync has finished. This
// polls the assertion instead of checking it immediately, the same
// "wait, don't assume synchronous completion" shape ws-tasks.test.ts's own
// waitUntil uses for its live-event assertions.
export async function waitUntil(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!check()) throw new Error("condition never became true within timeout");
}

// #490a — a minimal fake WS socket for asserting a live /ws/tasks frame was
// broadcast during a webhook delivery, same shape as task-events.test.ts's
// own fakeSocket.
export function fakeTaskEventSocket(): WebSocket & { messages: unknown[] } {
  const messages: unknown[] = [];
  return {
    readyState: 1,
    OPEN: 1,
    bufferedAmount: 0,
    send: (data: string) => messages.push(JSON.parse(data)),
    on: () => {},
    messages,
  } as unknown as WebSocket & { messages: unknown[] };
}

// #490a — shared by the "closed" and "unlabeled" tests, both of which need
// a real connected PAT for resolveGitHubToken to hand a token to the
// GitHub write client (spied on per-test, never a real network call).
export async function connectPat(app: Awaited<ReturnType<typeof buildApp>>, token: string) {
  const originalFetch = global.fetch;
  global.fetch = (async () =>
    new Response(JSON.stringify({ login: "octocat" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const { setPat } = await import("../../src/services/github-integration.js");
  await setPat(app, token);
  global.fetch = originalFetch;
}

export const TEST_SECRET = "test-webhook-secret-123"; // pragma: allowlist secret

export function signPayload(payload: string, secret: string): string {
  return `sha256=${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`;
}

function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
}

// #490 — a real git repo with an `origin` remote matching the payload's
// `owner/repo`, so `resolveRepoRef` (parseGitRemote under the hood) finds
// this project as a match, the same way task-watcher's own tests do. Called
// from a test body; the repo is removed when that test finishes.
export function createMatchingGitRepo(owner: string, repo: string): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "webhooks-route-test-repo-"));
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["remote", "add", "origin", `https://github.com/${owner}/${repo}.git`]);
  fs.writeFileSync(path.join(cwd, "a.txt"), "a");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "initial", "--no-verify"]);
  onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

/**
 * POSTs a GitHub webhook delivery: `payload` is sent as-is when a string
 * (the exact signed bytes) and JSON-encoded otherwise; `event` becomes the
 * `x-github-event` header when given. The delivery is signed with
 * TEST_SECRET unless `signature` overrides it (`null`: no signature header).
 */
export function deliver(
  app: Pick<FastifyInstance, "inject">,
  event: string | undefined,
  payload: string | object,
  signature?: string | null,
) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const sig = signature === undefined ? signPayload(body, TEST_SECRET) : signature;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sig !== null) headers["x-hub-signature-256"] = sig;
  if (event) headers["x-github-event"] = event;
  return app.inject({ method: "POST", url: "/api/webhooks/github", headers, payload: body });
}

/** Seeds the integrations row: webhooks enabled, verified with TEST_SECRET. */
export function seedWebhookSecret(app: FastifyInstance): void {
  const secretEnc = app.encryption.encryptString(TEST_SECRET);
  app.db
    .insert(integrations)
    .values({ provider: GITHUB_PROVIDER, webhookEnabled: true, webhookSecretEnc: secretEnc })
    .onConflictDoUpdate({
      target: integrations.provider,
      set: { webhookEnabled: true, webhookSecretEnc: secretEnc },
    })
    .run();
}

/**
 * Registered on the calling describe: the webhook base URL, and an
 * integrations row seeded with TEST_SECRET before every test (in the per-file
 * database test/setup.ts provides).
 */
export function useWebhooksDb(): void {
  beforeAll(() => {
    process.env.MULLION_WEBHOOK_BASE_URL = "https://hooks.example.com";
  });

  afterAll(() => {
    delete process.env.MULLION_WEBHOOK_BASE_URL;
  });

  beforeEach(async () => {
    const app = await buildApp();
    seedWebhookSecret(app);
    await app.close();
  });
}

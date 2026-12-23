/**
 * Shared harness for the github-integration test suites
 * (test/services/github-integration.test.ts and
 * github-integration-app-status.test.ts, split from one file in #3703): the
 * per-file SQLite database, the stubbed global `fetch`, the reset of the
 * `integrations` rows after every test, and the key fixtures.
 *
 * What does NOT live here: the `vi.mock("../../src/services/github-app.js")`
 * call and its hoisted mock functions. A `vi.mock` factory is hoisted above
 * every import in its file and can only close over bindings that file owns,
 * so each suite keeps its own and passes the mocks in.
 *
 * `fetchMock` is a live ESM binding: the harness reassigns it before every
 * test, and a suite that imports it reads the current mock.
 */
import { vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { closeDb, getSqlite } from "../../src/db/client.js";
import { buildTeardownApp } from "./app.js";
import {
  disconnect,
  clearGitHubApp,
  GITHUB_REVIEWER_PROVIDER,
} from "../../src/services/github-integration.js";

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

// A fake PEM, never a real key.
export const FAKE_APP_PRIVATE_KEY =
  "-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----"; // pragma: allowlist secret

export let fetchMock: ReturnType<typeof vi.fn>;

let shared: { app: FastifyInstance; sqlite: ReturnType<typeof getSqlite> } | undefined;

/**
 * One app for every test of the file that needs nothing but a clean
 * `integrations` table (reset after each test). Never close it. A test that
 * sets env vars the app reads at build time builds its own with buildApp():
 * closing that one closes the process's database connection too, so the
 * shared app is rebuilt here on the next call. It has its own SESSIONS_DIR, so
 * the two never fight over hooks.sock.
 */
export async function suiteApp(): Promise<FastifyInstance> {
  if (shared && shared.sqlite === getSqlite()) return shared.app;
  await shared?.app.close();
  const app = await buildTeardownApp("gh-suite");
  shared = { app, sqlite: getSqlite() };
  return app;
}

/**
 * Registers the suite's lifecycle: a per-file database (named by `slug`), a
 * fresh `fetch` stub and reset github-app mocks before every test, and the
 * `integrations` reset after it. Call inside the suite's describe.
 */
export function useGithubIntegrationSuite(
  slug: string,
  mocks: {
    getInstallationToken: ReturnType<typeof vi.fn>;
    clearInstallationTokenCacheForApp: ReturnType<typeof vi.fn>;
  },
): void {
  const tmpDb = path.join(os.tmpdir(), `${slug}-test-${process.pid}.db`);

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(async () => {
    await shared?.app.close();
    shared = undefined;
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    mocks.getInstallationToken.mockReset();
    mocks.clearInstallationTokenCacheForApp.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    // `integrations` is a singleton row per provider (like `settings`), and
    // a suite's tests share one tmpDb across `it`s (see beforeAll) — reset
    // it after every test so an earlier test's connected state can't leak
    // into a later one that expects to start disconnected. disconnect()
    // alone isn't enough for full isolation any more (Hermes review, PR
    // #504: it deliberately only clears the PAT columns now, not the App
    // ones), so this also clears the App config directly.
    const app = await suiteApp();
    disconnect(app);
    clearGitHubApp(app);
    // #737 — a second, independent `integrations` row; leaking it between
    // tests would let a reviewer-App configuration from one test silently
    // survive into a later one that expects it unconfigured.
    clearGitHubApp(app, GITHUB_REVIEWER_PROVIDER);
  });
}

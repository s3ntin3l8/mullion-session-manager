import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  agentAuth,
} from "../helpers/internal-routes.js";

const ptyHarness = createInternalPtyHarness();
const childProcessHarness = createInternalChildProcessHarness();
const bundleSyncHarness = createBundleSyncHarness();

vi.mock("node-pty", () => ptyHarness.mockModule());
vi.mock("node:child_process", async (importOriginal) =>
  childProcessHarness.mockModule(await importOriginal()),
);
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncHarness.mockModule());
const { buildApp } = await import("../../src/app.js");

// Issue #4176 — POST /internal/sessions/:id/usage.
describe("internal route: a session's token usage", () => {
  const env = createInternalAgentEnv();
  beforeAll(() => env.setup());
  afterAll(() => env.teardown());
  beforeEach(() => {
    ptyHarness.reset();
    childProcessHarness.reset();
    bundleSyncHarness.reset();
  });

  it("answers a UsageResult, and 400s a body without the state", async () => {
    const app = await buildApp();
    const post = (payload: object) =>
      app.inject({
        method: "POST",
        url: "/internal/sessions/801/usage",
        headers: agentAuth(app),
        payload,
      });
    expect((await post({ state: null })).json()).toMatchObject({
      ok: false,
      error: "the session is not running",
    });
    expect((await post({})).statusCode).toBe(400);
    await app.close();
  });
});

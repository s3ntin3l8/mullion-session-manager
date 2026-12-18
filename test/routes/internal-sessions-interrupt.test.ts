import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  agentAuth,
  waitUntil,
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
const { clearAgentsCacheForTests } = await import("../../src/services/agent-detect.js");

const { fakePtyChildren } = ptyHarness;

describe("POST /internal/sessions/:id/interrupt (the agent half of sessions.interrupt)", () => {
  const env = createInternalAgentEnv();
  beforeAll(() => env.setup());
  afterAll(() => env.teardown());
  beforeEach(() => {
    ptyHarness.reset();
    childProcessHarness.reset();
    bundleSyncHarness.reset();
    clearAgentsCacheForTests();
  });

  async function spawn(app: Awaited<ReturnType<typeof buildApp>>, id: string, command: string) {
    const before = fakePtyChildren.length;
    await app.inject({
      method: "POST",
      url: "/internal/sessions",
      headers: agentAuth(app),
      payload: { id, cwd: "/tmp", command, cols: 80, rows: 24 },
    });
    await waitUntil(() => fakePtyChildren.length > before);
    return fakePtyChildren[fakePtyChildren.length - 1];
  }
  const interrupt = (app: Awaited<ReturnType<typeof buildApp>>, id: string) =>
    app.inject({
      method: "POST",
      url: `/internal/sessions/${id}/interrupt`,
      headers: agentAuth(app),
      payload: {},
    });

  it("types Esc into the local PTY and answers {interrupted: true}", async () => {
    const app = await buildApp();
    const pty = await spawn(app, "9301", "claude");
    pty.writeSpy.mockClear();
    const res = await interrupt(app, "9301");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ interrupted: true });
    expect(pty.writeSpy.mock.calls.map((c) => String(c[0]))).toEqual(["\u001b"]);
    await app.close();
  });

  it("answers 422 {status: 501} for an agent with no interrupt sequence", async () => {
    const app = await buildApp();
    const pty = await spawn(app, "9302", "bash");
    pty.writeSpy.mockClear();
    const res = await interrupt(app, "9302");
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ status: 501, error: expect.stringMatching(/not supported/) });
    expect(pty.writeSpy).not.toHaveBeenCalled();
    await app.close();
  });

  it("answers 422 {status: 409} for a session this agent is not running", async () => {
    const app = await buildApp();
    const res = await interrupt(app, "9303");
    expect(res.statusCode).toBe(422);
    expect(res.json().status).toBe(409);
    await app.close();
  });
});

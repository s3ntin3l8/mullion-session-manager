import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import {
  agentAuth,
  createBundleSyncHarness,
  createInternalAgentEnv,
} from "../helpers/internal-routes.js";

const bundleSyncHarness = createBundleSyncHarness();
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncHarness.mockModule());
const { buildApp } = await import("../../src/app.js");
const { PtyManager } = await import("../../src/services/pty-manager.js");
const { computeBackgroundPool, getAvailableHostCores } =
  await import("../../src/services/host-resources.js");

// Issue #4205 — the agent side of the per-host background share.
describe("PUT /internal/background-pool", () => {
  const env = createInternalAgentEnv();
  const apply = vi.spyOn(PtyManager.prototype, "applyBackgroundPool");
  beforeAll(() => {
    env.setup();
    apply.mockResolvedValue(undefined);
  });
  afterAll(() => {
    env.teardown();
  });

  it("needs the channel credential, validates, and applies this host's own limits", async () => {
    const app = await buildApp();
    await app.ready();
    const put = (payload: object, headers: Record<string, string> = agentAuth(app)) =>
      app.inject({ method: "PUT", url: "/internal/background-pool", headers, payload });
    apply.mockClear();

    expect((await put({ cpuPercent: 50, memoryPercent: 50 }, {})).statusCode).toBe(401);
    for (const bad of [
      {},
      { cpuPercent: 50 },
      { cpuPercent: 9, memoryPercent: 50 },
      { cpuPercent: 50, memoryPercent: 101 },
      { cpuPercent: "50", memoryPercent: 50 },
      { cpuPercent: 50.5, memoryPercent: 50 },
      { cpuPercent: null, memoryPercent: 50 },
      { cpuPercent: 50, memoryPercent: 50, borrowPercent: 9 },
      { cpuPercent: 50, memoryPercent: 50, borrowPercent: "90" },
    ]) {
      expect((await put(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(apply).not.toHaveBeenCalled();

    expect((await put({ cpuPercent: 20, memoryPercent: 80 })).statusCode).toBe(204);
    expect(apply).toHaveBeenCalledWith(
      computeBackgroundPool({
        totalCores: getAvailableHostCores(),
        totalMemoryBytes: os.totalmem(),
        cpuPercent: 20,
        memoryPercent: 80,
      }),
    );
    await app.close();
  });
});

// Issue #4563 — what a host reports as its load inside a Linux container, where
// os.loadavg() can count the whole physical server.
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const container = vi.hoisted(() => ({ on: false }));
vi.mock("../../src/services/host-container.js", () => ({
  inLinuxContainer: () => container.on,
}));

const { buildApp } = await import("../../src/app.js");
const { warmSqliteBinding } = await import("../helpers/app.js");

describe("GET /api/hosts capacity in a container (#4563)", () => {
  const platform = process.platform;
  const setPlatform = (value: NodeJS.Platform) =>
    Object.defineProperty(process, "platform", { value, configurable: true });

  beforeEach(async () => {
    // Before the stub: the native binding is picked by platform on first use.
    await warmSqliteBinding();
    setPlatform("linux");
    // Every core busy three quarters of the time since boot.
    const times = { user: 3000, nice: 0, sys: 0, irq: 0, idle: 1000 };
    vi.spyOn(os, "cpus").mockReturnValue(
      Array.from({ length: 4 }, () => ({ times }) as os.CpuInfo),
    );
    vi.spyOn(os, "availableParallelism").mockReturnValue(4);
    vi.spyOn(os, "loadavg").mockReturnValue([1000, 1000, 1000]);
  });

  afterEach(() => {
    setPlatform(platform);
    container.on = false;
    vi.restoreAllMocks();
  });

  async function localCapacity() {
    const app = await buildApp();
    try {
      const res = await app.inject({ method: "GET", url: "/api/hosts" });
      return res.json().find((host: { id: string }) => host.id === "local").capacity;
    } finally {
      await app.close();
    }
  }

  it("reports the busy cores as the load with a container marker present", async () => {
    container.on = true;
    expect(await localCapacity()).toMatchObject({ loadAverage1m: 3, loadSource: "busy-cores" });
  });

  it("reports the load average without one", async () => {
    expect(await localCapacity()).toMatchObject({ loadAverage1m: 1000, loadSource: "loadavg" });
  });
});

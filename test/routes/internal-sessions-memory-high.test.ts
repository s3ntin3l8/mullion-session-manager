// MULLION_SESSION_MEMORY_HIGH reaches a manual session's scope end to end.
//
// Mirrors test/routes/internal-sessions-cpu-quota.test.ts: a `.env` fixture →
// app.config → the pty plugin (setHostMemoryHigh) → PtyManager → Session →
// buildLaunchPlan → the scope backend's `systemd-run` argv.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  agentAuth,
  waitUntil,
} from "../helpers/internal-routes.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const ptyHarness = createInternalPtyHarness();
const childProcessHarness = createInternalChildProcessHarness();
const bundleSyncHarness = createBundleSyncHarness();

vi.mock("node-pty", () => ptyHarness.mockModule());
vi.mock("node:child_process", async (importOriginal) =>
  childProcessHarness.mockModule(await importOriginal()),
);
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncHarness.mockModule());
const { buildApp } = await import("../../src/app.js");
const { setDotenvPathForTests } = await import("../../src/plugins/env.js");
const { setSystemdMajorVersionForTests } = await import("../../src/services/scope/systemd.js");
const { spawn: childProcessSpawn } = await import("node:child_process");

const { fakePtyChildren } = ptyHarness;

describe("MULLION_SESSION_MEMORY_HIGH reaches a manual session's scope", () => {
  const env = createInternalAgentEnv();
  let dir: string;

  beforeAll(() => {
    env.setup();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-memory-high-"));
    setSystemdMajorVersionForTests(255);
  });

  afterAll(() => {
    setSystemdMajorVersionForTests(undefined);
    env.teardown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    setDotenvPathForTests(null);
    vi.mocked(childProcessSpawn).mockClear();
  });

  /** The argv of the last `systemd-run` the scope backend spawned. */
  function lastSystemdRunArgs(): string[] {
    const calls = vi.mocked(childProcessSpawn).mock.calls;
    const run = [...calls].reverse().find(([file]) => file === "systemd-run");
    expect(run, "the scope backend should have spawned systemd-run").toBeDefined();
    return (run?.[1] ?? []) as string[];
  }

  it("applies MemoryHigh set in .env", async () => {
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, "MULLION_SESSION_MEMORY_HIGH=4G\n");
    setDotenvPathForTests(envPath);

    const app = await buildApp();
    const before = fakePtyChildren.length;
    const spawnRes = await app.inject({
      method: "POST",
      url: "/internal/sessions",
      headers: agentAuth(app),
      payload: { id: "903", cwd: "/tmp", command: "bash", cols: 80, rows: 24 },
    });
    expect(spawnRes.statusCode).toBe(201);
    await waitUntil(() => fakePtyChildren.length > before);

    expect(lastSystemdRunArgs()).toContain("MemoryHigh=4G");

    await app.inject({
      method: "POST",
      url: "/internal/sessions/903/terminate",
      headers: agentAuth(app),
    });
    await app.close();
  });

  it("applies no MemoryHigh when .env sets none", async () => {
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, "MULLION_SESSION_MEMORY_HIGH=\n");
    setDotenvPathForTests(envPath);

    const app = await buildApp();
    const before = fakePtyChildren.length;
    const spawnRes = await app.inject({
      method: "POST",
      url: "/internal/sessions",
      headers: agentAuth(app),
      payload: { id: "904", cwd: "/tmp", command: "bash", cols: 80, rows: 24 },
    });
    expect(spawnRes.statusCode).toBe(201);
    await waitUntil(() => fakePtyChildren.length > before);

    expect(lastSystemdRunArgs().join(" ")).not.toContain("MemoryHigh=");

    await app.inject({
      method: "POST",
      url: "/internal/sessions/904/terminate",
      headers: agentAuth(app),
    });
    await app.close();
  });
});

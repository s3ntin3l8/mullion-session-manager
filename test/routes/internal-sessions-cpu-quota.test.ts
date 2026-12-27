// The CPU quota a manual session's scope runs under, end to end.
//
// MULLION_SESSION_CPU_QUOTA (src/plugins/env.ts) is the cgroup v2 `CPUQuota`
// override for manual session scopes. It used to be read straight out of
// `process.env` by buildLaunchPlan — but env.ts loads `.env` itself
// (`dotenv: false`) and deliberately never writes it into `process.env`, so a
// quota set in `.env` — which is exactly where `.env.example` tells operators
// to put it — reached nothing and was silently dropped: the session ran at
// 100% burst capacity instead.
//
// The fix threads the value in from app.config instead. This file asserts the
// whole chain through the real entry point: a `.env` fixture → app.config →
// the pty plugin → PtyManager → Session → buildLaunchPlan → the scope
// backend's `systemd-run` argv. A unit test at any one of those seams would
// pass while the chain was broken somewhere else.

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
import { WebSocket } from "ws";
import { attachStreamQuery } from "../../src/services/agent-channel-streams.js";
import {
  computeTaskMasterCpuQuota,
  getAvailableHostCores,
} from "../../src/services/host-resources.js";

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
const { spawn: childProcessSpawn } = await import("node:child_process");

const { fakePtyChildren } = ptyHarness;

describe("MULLION_SESSION_CPU_QUOTA reaches a manual session's scope", () => {
  const env = createInternalAgentEnv();
  let dir: string;

  beforeAll(() => {
    env.setup();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-cpu-quota-"));
  });

  afterAll(() => {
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

  it("applies a quota set in .env — the environment the operator is told to use", async () => {
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, "MULLION_SESSION_CPU_QUOTA=350%\n");
    setDotenvPathForTests(envPath);

    const app = await buildApp();
    const before = fakePtyChildren.length;
    const spawnRes = await app.inject({
      method: "POST",
      url: "/internal/sessions",
      headers: agentAuth(app),
      payload: { id: "901", cwd: "/tmp", command: "bash", cols: 80, rows: 24 },
    });
    expect(spawnRes.statusCode).toBe(201);
    await waitUntil(() => fakePtyChildren.length > before);

    // The systemd backend renders the constraint as `-p CPUQuota=350%`.
    expect(lastSystemdRunArgs()).toContain("CPUQuota=350%");

    await app.inject({
      method: "POST",
      url: "/internal/sessions/901/terminate",
      headers: agentAuth(app),
    });
    await app.close();
  });

  it("applies no quota when .env sets none", async () => {
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, "MULLION_SESSION_CPU_QUOTA=\n");
    setDotenvPathForTests(envPath);

    const app = await buildApp();
    const before = fakePtyChildren.length;
    const spawnRes = await app.inject({
      method: "POST",
      url: "/internal/sessions",
      headers: agentAuth(app),
      payload: { id: "902", cwd: "/tmp", command: "bash", cols: 80, rows: 24 },
    });
    expect(spawnRes.statusCode).toBe(201);
    await waitUntil(() => fakePtyChildren.length > before);

    expect(lastSystemdRunArgs().join(" ")).not.toContain("CPUQuota=");

    await app.inject({
      method: "POST",
      url: "/internal/sessions/902/terminate",
      headers: agentAuth(app),
    });
    await app.close();
  });

  it("runs a `background: true` session at worker priority, capped by the lower quota", async () => {
    const worker = computeTaskMasterCpuQuota(getAvailableHostCores());
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, "MULLION_SESSION_CPU_QUOTA=100%\n");
    setDotenvPathForTests(envPath);

    const app = await buildApp();
    for (const [id, background] of [
      ["903", true],
      ["904", undefined],
    ] as const) {
      const before = fakePtyChildren.length;
      const spawnRes = await app.inject({
        method: "POST",
        url: "/internal/sessions",
        headers: agentAuth(app),
        payload: { id, cwd: "/tmp", command: "bash", cols: 80, rows: 24, background },
      });
      expect(spawnRes.statusCode).toBe(201);
      await waitUntil(() => fakePtyChildren.length > before);

      const args = lastSystemdRunArgs();
      expect(args).toContain(`CPUWeight=${background ? 25 : 100}`);
      expect(args).toContain(`IOWeight=${background ? 25 : 100}`);
      // 100% is below any worker quota (the floor is two cores).
      expect(args).toContain("CPUQuota=100%");
      expect(worker).toBeGreaterThan(100);

      await app.inject({
        method: "POST",
        url: `/internal/sessions/${id}/terminate`,
        headers: agentAuth(app),
      });
    }
    await app.close();
  });

  it("launches at worker priority when a primary's attach query says so", async () => {
    const app = await buildApp();
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const query = attachStreamQuery({
      id: "905",
      cwd: "/tmp",
      command: "bash",
      cols: 80,
      rows: 24,
      background: true,
      githubAuthMode: "task",
    });
    const ws = new WebSocket(
      `${address.replace("http", "ws")}/internal/ws/attach?${new URLSearchParams(query)}`,
      { headers: agentAuth(app) },
    );
    await waitUntil(() =>
      vi.mocked(childProcessSpawn).mock.calls.some(([f]) => f === "systemd-run"),
    );

    expect(lastSystemdRunArgs()).toContain("CPUWeight=25");
    // #4628 — the relaunch stays on the task credential chain.
    expect(app.pty.get("905")).toMatchObject({ githubAuthMode: "task" });
    if (ws.readyState === ws.CONNECTING) await new Promise((r) => ws.once("open", r));
    ws.close();
    await app.inject({
      method: "POST",
      url: "/internal/sessions/905/terminate",
      headers: agentAuth(app),
    });
    await app.close();
  });
});

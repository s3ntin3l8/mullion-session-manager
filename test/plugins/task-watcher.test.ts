import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildTestApp } from "../helpers/app.js";

// When the plugin runs the task worktree sweep (#2220). What the sweep does is
// test/services/task-worktree-sweep.test.ts's subject.
const sweep = vi.fn().mockResolvedValue(undefined);
vi.mock("../../src/services/task-worktree-sweep.js", () => ({
  createTaskWorktreeSweep: () => sweep,
}));

const { closeDb } = await import("../../src/db/client.js");
const config = await import("../../src/services/task-config.js");
const { TASK_WORKTREE_FIRST_SWEEP_DELAY_MS, TASK_WORKTREE_SWEEP_INTERVAL_MS } =
  await import("../../src/plugins/task-watcher.js");

const tmpDb = path.join(os.tmpdir(), `task-watcher-plugin-test-${process.pid}.db`);

describe("taskWatcherPlugin: task worktree sweep timers", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_ROLE = "primary";
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_ROLE;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sweeps shortly after boot, then every interval, only while Task Master is enabled", async () => {
    const app = await buildTestApp();
    vi.useFakeTimers({
      toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"],
    });
    await app.ready();
    expect(sweep).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(TASK_WORKTREE_FIRST_SWEEP_DELAY_MS);
    expect(sweep).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(
      TASK_WORKTREE_SWEEP_INTERVAL_MS - TASK_WORKTREE_FIRST_SWEEP_DELAY_MS,
    );
    expect(sweep).toHaveBeenCalledTimes(2);

    const real = config.resolveTaskMasterConfig(app);
    vi.spyOn(config, "resolveTaskMasterConfig").mockReturnValue({ ...real, enabled: false });
    await vi.advanceTimersByTimeAsync(TASK_WORKTREE_SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(2);
  });
});

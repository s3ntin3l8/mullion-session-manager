import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  applyBackgroundShare,
  BORROW_WATCHDOG_MS,
  followResourceManager,
} from "../../src/services/background-pool.js";
import { BackgroundPoolWriter } from "../../src/services/background-pool-writer.js";
import { getAvailableHostCores } from "../../src/services/host-resources.js";
import { SystemdScopeBackend } from "../../src/services/scope/systemd.js";
import { backgroundCpuCores } from "../../src/shared/background-pool.js";
import type { BackgroundPoolLimits } from "../../src/services/scope/types.js";

// Issue #4345 — the background pool's CPU limit follows the resource manager.
// No real systemctl runs: the runner is mocked.
const runSystemctl = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/systemctl-runner.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runSystemctl,
}));

const guaranteed = backgroundCpuCores(getAvailableHostCores(), 70);
const borrowed = guaranteed + 3;
const share = { cpuPercent: 70, memoryPercent: 70 };
const ok = { code: 0, errored: false, timedOut: false };
const failed = { code: 1, errored: false, timedOut: false };

/** The CPUQuota of every `set-property` so far, in cores. */
const quotas = () =>
  runSystemctl.mock.calls.map(([args]) => {
    const quota = (args as string[]).find((arg) => arg.startsWith("CPUQuota="))!;
    return Number.parseInt(quota.slice("CPUQuota=".length), 10) / 100;
  });

const settle = () => vi.advanceTimersByTimeAsync(0);

function host() {
  const backend = new SystemdScopeBackend({ sessionsDir: os.tmpdir(), instanceId: "test" });
  let cores: number | null = null;
  let sample: () => void = () => {};
  const log = { warn: vi.fn(), debug: vi.fn() };
  const app = {
    pty: {
      applyBackgroundPool: (limits: BackgroundPoolLimits) => backend.applyBackgroundPool(limits),
    },
    resourceManager: {
      evaluate: () => {},
      current: () => (cores === null ? null : { coresForAll: cores }),
    },
    log,
  } as unknown as FastifyInstance;
  const stop = followResourceManager(app, {
    onSample: (listener) => {
      sample = listener;
      return () => {
        sample = () => {};
      };
    },
  });
  return {
    app,
    log,
    stop,
    async decide(next: number | null) {
      cores = next;
      sample();
      await settle();
    },
  };
}

describe("the background CPU limit follows the resource manager", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    runSystemctl.mockReset().mockResolvedValue(ok);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts guaranteed, applies each change once and goes back without a reading", async () => {
    const { app, decide } = host();
    await applyBackgroundShare(app, share);
    await decide(guaranteed);
    await decide(borrowed);
    await decide(borrowed);
    await decide(null);
    expect(quotas()).toEqual([guaranteed, borrowed, guaranteed]);
  });

  it("ends with the newest of two quick changes", async () => {
    const { app, decide } = host();
    await applyBackgroundShare(app, share);
    const finish: Array<() => void> = [];
    runSystemctl.mockImplementation(() => new Promise((resolve) => finish.push(() => resolve(ok))));
    await decide(borrowed);
    await decide(borrowed + 1);
    await decide(borrowed + 2);
    expect(quotas()).toEqual([guaranteed, borrowed]);
    finish.shift()!();
    await settle();
    finish.shift()!();
    await settle();
    expect(quotas()).toEqual([guaranteed, borrowed, borrowed + 2]);
  });

  it("logs a failure once and tries again with the next sample", async () => {
    const { app, log, decide } = host();
    await applyBackgroundShare(app, share);
    runSystemctl.mockResolvedValue(failed);
    await decide(borrowed);
    await decide(borrowed);
    expect(log.warn).toHaveBeenCalledTimes(1);
    runSystemctl.mockResolvedValue(ok);
    await decide(borrowed);
    await decide(borrowed);
    expect(quotas()).toEqual([guaranteed, borrowed, borrowed, borrowed]);
  });

  it("gives borrowed cores back when the samples stop, retrying a failure", async () => {
    const { app, decide } = host();
    await applyBackgroundShare(app, share);
    await decide(borrowed);
    runSystemctl.mockResolvedValueOnce(failed);
    await vi.advanceTimersByTimeAsync(BORROW_WATCHDOG_MS * 3);
    expect(quotas()).toEqual([guaranteed, borrowed, guaranteed, guaranteed]);
  });

  it("still counts as borrowed while a newer borrowing follows a give-back", async () => {
    const { app, decide } = host();
    await applyBackgroundShare(app, share);
    await decide(borrowed);
    const finish: Array<() => void> = [];
    runSystemctl.mockImplementation(() => new Promise((resolve) => finish.push(() => resolve(ok))));
    await decide(guaranteed);
    await decide(borrowed);
    finish.shift()!();
    await settle();
    finish.shift()!();
    await settle();
    await vi.advanceTimersByTimeAsync(BORROW_WATCHDOG_MS);
    expect(quotas()).toEqual([guaranteed, borrowed, guaranteed, borrowed, guaranteed]);
  });

  it("goes back to the guaranteed value when stopped", async () => {
    const { app, decide, stop } = host();
    await applyBackgroundShare(app, share);
    await decide(borrowed);
    await stop();
    await vi.advanceTimersByTimeAsync(BORROW_WATCHDOG_MS * 2);
    expect(quotas()).toEqual([guaranteed, borrowed, guaranteed]);
  });

  it("does not write when stopped without having borrowed", async () => {
    const { app, stop } = host();
    await applyBackgroundShare(app, share);
    await stop();
    expect(quotas()).toEqual([guaranteed]);
  });
});

describe("BackgroundPoolWriter", () => {
  it("skips a value that returned to the applied one while it waited", async () => {
    const releases: Array<() => void> = [];
    const apply = vi.fn(() => new Promise<void>((resolve) => releases.push(resolve)));
    const writer = new BackgroundPoolWriter(apply);
    const limits = (cpuQuotaPercent: number) => ({ cpuQuotaPercent, memoryHighBytes: 1 });
    const all = [writer.write(limits(100)), writer.write(limits(200)), writer.write(limits(100))];
    releases[0]();
    await Promise.all(all);
    expect(apply).toHaveBeenCalledTimes(1);
  });
});

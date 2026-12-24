import { describe, it, expect } from "vitest";
import type { Host } from "../api/index.js";
import { WORKER_SLOT_WAIT_PREFIX } from "../../../src/shared/constants.js";
import { makeHost, makeTask } from "../test/fixtures.js";
import { CAPACITY_STALE_AFTER_MS } from "../hostCapacity.js";
import { computeTaskSlots, countTaskSlots } from "./taskSlots.js";

const NOW = Date.parse("2026-10-01T09:00:00Z");
const GiB = 1024 ** 3;
const config = { maxConcurrent: 4, autoClaimPaused: false };

function host(
  id: string,
  load: number,
  { ageMs = 0, platform = "linux", ...over }: Partial<Host> & { ageMs?: number } = {},
): Host {
  return makeHost({
    id,
    name: id,
    health: "online",
    capacity: {
      platform: platform ?? "linux",
      logicalCores: 8,
      loadAverage1m: load,
      memory: { totalBytes: 32 * GiB, freeBytes: 8 * GiB },
      sessions: { tracked: 0, alive: 0 },
      sampledAt: new Date(NOW - ageMs).toISOString(),
    },
    ...over,
  });
}
const running = (id: number, workerHostId: string | null) =>
  makeTask({ id, status: "in_progress", workerHostId });
const only = (h: Host) => computeTaskSlots([], [h], config, NOW).hosts[0];

describe("computeTaskSlots", () => {
  it("counts in_progress tasks only, and the rows add up to the total", () => {
    const tasks = [
      running(1, "a"),
      running(2, "a"),
      running(3, "local"),
      running(4, null),
      running(5, "deleted-host"),
      makeTask({ id: 6, status: "reviewing" }),
      makeTask({ id: 7, status: "claimed" }),
    ];
    const hosts = [host("a", 1, { maxConcurrentTasks: 2 }), host("local", 1, { isLocal: true })];
    const slots = computeTaskSlots(tasks, hosts, config, NOW);

    expect(slots).toMatchObject({ used: 5, max: 4, waiting: 1 });
    expect(slots.hosts.map((h) => [h.name, h.used, h.limit])).toEqual([
      ["This machine", 1, null],
      ["a", 2, 2],
    ]);
    expect(slots.unknownHost.map((t) => t.id)).toEqual([4, 5]);
    const rows = slots.hosts.reduce((n, h) => n + h.used, 0) + slots.unknownHost.length;
    expect(rows).toBe(slots.used);
  });

  it("lists claimed tasks in queue order with their stored reason or the default", () => {
    const reason = `${WORKER_SLOT_WAIT_PREFIX}a`;
    const tasks = [
      makeTask({ id: 1, status: "claimed", boardOrder: 2 }),
      makeTask({ id: 2, status: "claimed", boardOrder: 1, failureReason: reason }),
    ];
    const slots = computeTaskSlots(tasks, [], config, NOW);
    expect(slots.waitingTasks.map((w) => [w.task.id, w.reason])).toEqual([
      [2, reason],
      [1, "Waiting for a free slot"],
    ]);
    expect(slots.waitingForHost).toBe(true);
    expect(countTaskSlots([tasks[0]], config).waitingForHost).toBe(false);
  });

  it("shows load per core, with the bar stopping at full over 100%", () => {
    expect(only(host("a", 2)).cpu).toEqual({ percent: 25, text: "25%" });
    expect(only(host("a", 12)).cpu).toEqual({ percent: 100, text: "150%" });
    expect(only(host("a", 0)).cpu).toEqual({ percent: 0, text: "0%" });
    expect(only(host("a", 2)).memory).toEqual({ percent: 75, text: "8.0 GB free of 32.0 GB" });
  });

  it("says unknown for a missing report and for a Windows host's zero load", () => {
    const unknown = { percent: null, text: "unknown" };
    const missing = only(host("a", 1, { capacity: null }));
    expect(missing).toMatchObject({ cpu: unknown, memory: unknown, staleAge: null });
    const windows = only(host("a", 0, { platform: "win32" }));
    expect(windows.cpu).toEqual(unknown);
    expect(windows.memory.percent).toBe(75);
    expect(only(host("a", 4, { platform: "win32" })).cpu.text).toBe("50%");
  });

  it("marks a reading past the threshold stale", () => {
    expect(only(host("a", 1, { ageMs: CAPACITY_STALE_AFTER_MS })).staleAge).toBeNull();
    expect(only(host("a", 1, { ageMs: CAPACITY_STALE_AFTER_MS + 60_000 })).staleAge).toBe(
      "3 min ago",
    );
  });
});

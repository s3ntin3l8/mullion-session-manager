import { describe, it, expect } from "vitest";
import type { Host, Task } from "../api/index.js";
import type { HostResources } from "../../../src/shared/types.js";
import { WORKER_SLOT_WAIT_PREFIX } from "../../../src/shared/constants.js";
import { makeHost, makeTask } from "../test/fixtures.js";
import { CAPACITY_STALE_AFTER_MS } from "../hostCapacity.js";
import {
  computeHostSlots,
  computeTaskSlots,
  countTaskSlots,
  hostDot,
  hostReasons,
  hostStatusText,
  shownHostDots,
} from "./taskSlots.js";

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
      makeTask({ id: 7, status: "ready", queuedAt: "2026-01-01T00:00:00.000Z" }),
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

  it("counts a part working on an unknown host under the unknown host", () => {
    const part = (hostId: string) => ({ sessionId: 1, key: "k", title: "t", hostId });
    const tasks = [
      { ...running(1, null), workingParts: [part("gone")] },
      { ...running(2, "a"), workingParts: [part("gone"), part("a")] },
    ];
    const slots = computeTaskSlots(tasks, [host("a", 1)], config, NOW);

    expect(slots.unknownHost.map((t) => t.id)).toEqual([1, 2]);
    expect(slots.unknownUsed).toBe(3);
    expect(slots.hosts[0].used + slots.unknownUsed).toBe(slots.used);
  });

  it("lists claimed tasks in queue order with their stored reason or the default", () => {
    const reason = `${WORKER_SLOT_WAIT_PREFIX}a`;
    const tasks = [
      makeTask({ id: 1, status: "ready", queuedAt: "2026-01-01T00:00:00.000Z", boardOrder: 2 }),
      makeTask({
        id: 2,
        status: "ready",
        queuedAt: "2026-01-01T00:00:00.000Z",
        boardOrder: 1,
        failureReason: reason,
      }),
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

  const reporting = (busyCores1m: number | null, load: number, loadSource = "loadavg") => {
    const base = host("a", load);
    return {
      ...base,
      capacity: { ...base.capacity!, busyCores1m, loadSource: loadSource as "loadavg" },
    };
  };

  it("shows usage under CPU and the load per core apart from it (#4563)", () => {
    expect(only(reporting(4.72, 10.4))).toMatchObject({
      cpu: { percent: 59, text: "59%" },
      load: "1.3 per core",
      cpuFromLoad: false,
    });
    expect(only(reporting(2, 2, "busy-cores"))).toMatchObject({
      cpu: { text: "25%" },
      load: null,
      cpuFromLoad: false,
    });
  });

  it("says unknown, not 0%, for a null busy-cores reading (#4563)", () => {
    expect(only(reporting(null, 4))).toMatchObject({
      cpu: { percent: null, text: "unknown" },
      load: "0.5 per core",
    });
  });

  it.each([
    ["CPU at 95%", reporting(7.6, 1), true],
    ["CPU under 95%", reporting(7.5, 1), false],
    ["a load of 1 per core", reporting(1, 8), true],
    ["busy cores as the load, under 95%", reporting(7.5, 8, "busy-cores"), false],
    ["no CPU reading and a low load", reporting(null, 1), false],
  ])("warns about %s: %#", (_name, input, overloaded) => {
    expect(hostDot(only(input)).overloaded).toBe(overloaded);
  });

  it("marks a reading past the threshold stale", () => {
    expect(only(host("a", 1, { ageMs: CAPACITY_STALE_AFTER_MS })).staleAge).toBeNull();
    expect(only(host("a", 1, { ageMs: CAPACITY_STALE_AFTER_MS + 60_000 })).staleAge).toBe(
      "3 min ago",
    );
  });
});

const dotsOf = (...hosts: Host[]) => computeHostSlots([], hosts, NOW).map(hostDot);
const calm = { autoClaimPaused: false, waitingForHost: false };

describe("hostDot", () => {
  it.each([
    ["offline", host("a", 1, { health: "offline" }), "grey", "offline"],
    ["parked", host("a", 1, { drained: true }), "grey", "parked"],
    ["degraded", host("a", 1, { health: "degraded", ageMs: 0 }), "amber", "connection degraded"],
    ["needing a re-pair", host("a", 1, { needsRepair: true }), "amber", "needs re-pair"],
    ["overloaded at 100% per core", host("a", 8), "amber", "overloaded"],
    ["overloaded past the cap", host("a", 20), "amber", "overloaded"],
    ["stale", host("a", 1, { ageMs: CAPACITY_STALE_AFTER_MS + 1 }), "amber", "stale reading"],
    ["without a reading", host("a", 0, { capacity: null }), "green", null],
    ["a Windows host", host("a", 0, { platform: "win32" }), "green", null],
    ["a burst host offline", host("a", 1, { health: "offline", role: "burst" }), "grey", "offline"],
    ["healthy", host("a", 7.9), "green", null],
  ])("is right for a host %s", (_, input, tone, reason) => {
    expect(dotsOf(input)[0]).toMatchObject({ tone, reason });
  });

  it("does not call an offline host's last reading an overload", () => {
    expect(dotsOf(host("a", 20, { health: "offline" }))[0].overloaded).toBe(false);
  });
});

describe("hostStatusText", () => {
  const off = (id: string, over: Partial<Host> = {}) => host(id, 1, { health: "offline", ...over });

  it("shows only the first that applies", () => {
    const dots = dotsOf(off("macbook"), host("desktop", 20));
    const both = { autoClaimPaused: true, waitingForHost: true };
    expect(hostStatusText(dots, both)).toBe("macbook offline");
    const busy = dotsOf(host("desktop", 20));
    expect(hostStatusText(busy, both)).toBe("Auto-claim paused");
    expect(hostStatusText(busy, { ...calm, waitingForHost: true })).toBe("Waiting for a host");
    expect(hostStatusText(busy, calm)).toBe("desktop overloaded");
    expect(hostStatusText(dotsOf(host("desktop", 1)), calm)).toBeNull();
  });

  it("counts several hosts, and never a burst host that is offline", () => {
    expect(hostStatusText(dotsOf(off("a"), off("b")), calm)).toBe("2 hosts offline");
    expect(hostStatusText(dotsOf(host("a", 8), host("b", 9)), calm)).toBe("2 hosts overloaded");
    expect(hostStatusText(dotsOf(off("a", { role: "burst" })), calm)).toBeNull();
  });

  it("names every host that is not green", () => {
    const dots = dotsOf(off("macbook"), host("desktop", 20), host("fine", 1));
    expect(hostReasons(dots)).toEqual(["macbook offline", "desktop overloaded"]);
  });
});

describe("shownHostDots", () => {
  it("keeps the 5 that most need attention, in the sheet's order", () => {
    const dots = dotsOf(
      host("local", 1, { isLocal: true }),
      host("b", 1),
      host("burst", 1, { health: "offline", role: "burst" }),
      host("d", 1),
      host("e", 20),
      host("f", 1),
      host("g", 1, { health: "offline" }),
    );
    expect(shownHostDots(dots).map((d) => d.id)).toEqual(["local", "b", "burst", "e", "g"]);
  });
});

describe("cores for tasks (#4349)", () => {
  const session = { busyCores: 9.8, share: 16, workers: 16, working: true };
  const resources: HostResources = {
    coresForAll: 25,
    guaranteedCores: 19,
    borrowCores: 28,
    otherBusyCores: 1,
    sessions: {
      "11": session,
      "12": { busyCores: 4.4, share: 9, workers: 9, working: true },
      "13": { busyCores: 0, share: 8, workers: 8, working: false },
    },
  };
  const tasks = [11, 12, 13, 14, null].map((sessionId, i) =>
    makeTask({ id: i + 1, status: "in_progress", workerHostId: "a", sessionId }),
  );
  const row = (over: Partial<HostResources> | null, ageMs = 0) => {
    const base = host("a", 1, { ageMs });
    const capacity =
      over === null ? base.capacity : { ...base.capacity!, resources: { ...resources, ...over } };
    return computeTaskSlots(tasks, [{ ...base, capacity }], config, NOW).hosts[0];
  };

  it("names what is borrowed, and each task's use and share", () => {
    const { cores, taskShares } = row({});
    expect(cores).toBe("Tasks use 14.2 of 25 cores (19 guaranteed, 6 borrowed)");
    // A task with no session, or none the host reports, has no entry.
    expect([...taskShares]).toEqual([
      [1, "9.8 of 16 cores · 16 test workers"],
      [2, "4.4 of 9 cores · 9 test workers"],
      [3, "waiting"],
    ]);
  });

  it("leaves out the parentheses without borrowing", () => {
    expect(row({ coresForAll: 19 }).cores).toBe("Tasks use 14.2 of 19 cores");
    // Nor where the borrowed amount would read "0".
    expect(row({ coresForAll: 19.04 }).cores).toBe("Tasks use 14.2 of 19 cores");
  });

  it("shows the share and leaves out an unknown use", () => {
    const { cores, taskShares } = row({
      sessions: { "11": { ...session, busyCores: null, share: 1, workers: 1 } },
    });
    expect(cores).toBe("Tasks may use 25 cores (19 guaranteed, 6 borrowed)");
    expect(taskShares.get(1)).toBe("share 1 core · 1 test worker");
  });

  it("says nothing for a host without the field", () => {
    const { cores, taskShares } = row(null);
    expect(cores).toBeNull();
    expect(taskShares.size).toBe(0);
  });

  it("keeps the texts of an old reading, which the row marks stale", () => {
    const old = row({}, CAPACITY_STALE_AFTER_MS + 60_000);
    expect(old.staleAge).not.toBeNull();
    expect(old.cores).toContain("Tasks use 14.2");
    expect(old.taskShares.get(1)).toContain("9.8 of 16 cores");
  });
});

describe("a feature build's slots (#4629)", () => {
  const part = (sessionId: number, hostId: string) => ({
    sessionId,
    key: `p${sessionId}`,
    title: `Part ${sessionId}`,
    hostId,
  });
  const build = {
    id: 1,
    status: "in_progress",
    featureMode: true,
    featureWorkerIdle: true,
    workerHostId: "local",
    workingParts: [part(5, "local"), part(6, "mini")],
  } as unknown as Task;

  it("counts the working children and not the waiting orchestrator", () => {
    expect(countTaskSlots([build], { maxConcurrent: 4 }).used).toBe(2);
    const working = { ...build, featureWorkerIdle: false } as Task;
    expect(countTaskSlots([working], { maxConcurrent: 4 }).used).toBe(3);
  });

  it("lists a build under each host its children work on", () => {
    const hosts = [
      { id: "local", name: "local", isLocal: true },
      { id: "mini", name: "mini", isLocal: false },
    ] as unknown as Host[];
    const rows = computeHostSlots([build], hosts, NOW);
    expect(rows.map((r) => [r.used, r.running.map((t) => t.id)])).toEqual([
      [1, [1]],
      [1, [1]],
    ]);
    expect(rows[1]!.children.get(1)).toEqual([part(6, "mini")]);
  });
});

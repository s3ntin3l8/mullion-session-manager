import { describe, expect, it, vi } from "vitest";
import type { PathLike, Stats, StatsFs } from "node:fs";
import {
  filesystemSeverity,
  memorySeverity,
  parseMemAvailableBytes,
  sampleSystemStats,
  type StatsDependencies,
} from "../../src/services/system-stats.js";

const GIB = 1024 ** 3;
const KIB = 1024;

function dependencies(
  devices: Record<string, number>,
  volumes: Record<string, { blocks: number; bavail: number; bsize: number }>,
  overrides: Partial<StatsDependencies> = {},
): StatsDependencies {
  const stat = vi.fn(async (target: PathLike): Promise<Stats> => {
    const device = devices[String(target)];
    if (device === undefined) throw new Error("EACCES");
    return { dev: device } as Stats;
  });
  const statfs = vi.fn(async (target: PathLike): Promise<StatsFs> => {
    const volume = volumes[String(target)];
    if (!volume) throw new Error("EACCES");
    return volume as StatsFs;
  });
  return {
    cpus: () => Array.from({ length: 8 }, () => ({}) as ReturnType<StatsDependencies["cpus"]>[0]),
    loadavg: () => [1.25, 0, 0],
    totalmem: () => 64 * GIB,
    freemem: () => 16 * GIB,
    stat,
    statfs,
    readFile: vi.fn(
      async () =>
        `MemTotal:       ${64 * 1024 * 1024} kB\nMemAvailable:   ${16 * 1024 * 1024} kB\n`,
    ),
    platform: "linux",
    now: () => new Date("2026-09-13T12:00:00.000Z"),
    ...overrides,
  };
}

describe("system resource sampling", () => {
  it("classifies exact boundaries conservatively without treating them as below", () => {
    expect(filesystemSeverity(20 * GIB, 100 * GIB)).toBe("normal");
    expect(filesystemSeverity(15 * GIB, 100 * GIB)).toBe("warning");
    expect(filesystemSeverity(5 * GIB, 100 * GIB)).toBe("warning");
    expect(filesystemSeverity(4 * GIB, 100 * GIB)).toBe("critical");

    expect(memorySeverity(10 * GIB, 100 * GIB)).toBe("normal");
    expect(memorySeverity(9 * GIB, 100 * GIB)).toBe("warning");
    expect(memorySeverity(5 * GIB, 100 * GIB)).toBe("warning");
    expect(memorySeverity(4 * GIB, 100 * GIB)).toBe("critical");
    expect(memorySeverity(0, 0)).toBe("normal");
  });

  it("parses MemAvailable from /proc/meminfo in bytes", () => {
    expect(
      parseMemAvailableBytes("MemTotal:       32768000 kB\nMemAvailable:    2097152 kB\n"),
    ).toBe(2097152 * KIB);
    expect(
      parseMemAvailableBytes("MemTotal:       32768000 kB\nMemFree:         1024000 kB\n"),
    ).toBeNull();
  });

  it("reports CPU/RAM, warning and critical volumes, deduplicates devices, and retains inaccessible paths", async () => {
    const deps = dependencies(
      { "/home": 1, "/cwd": 1, "/warn": 2, "/critical": 3 },
      {
        "/home": { blocks: 100, bavail: 50, bsize: GIB },
        "/warn": { blocks: 100, bavail: 14, bsize: GIB },
        "/critical": { blocks: 100, bavail: 4, bsize: GIB },
      },
    );
    const result = await sampleSystemStats(
      [
        { label: "Home", path: "/home" },
        { label: "Working directory", path: "/cwd" },
        { label: "Projects", path: "/warn" },
        { label: "Data", path: "/critical" },
        { label: "Missing", path: "/missing" },
      ],
      deps,
    );

    expect(result.sampledAt).toBe("2026-09-13T12:00:00.000Z");
    expect(result.cpu).toEqual({ logicalCores: 8, loadAverage1m: 1.25 });
    expect(result.memory).toEqual({
      totalBytes: 64 * GIB,
      freeBytes: 16 * GIB,
      availableBytes: 16 * GIB,
      severity: "normal",
    });
    expect(result.filesystems).toHaveLength(4);
    expect(result.filesystems[0]).toMatchObject({
      labels: ["Home", "Working directory"],
      paths: ["/home", "/cwd"],
      severity: "normal",
    });
    expect(result.filesystems[1]).toMatchObject({ severity: "warning" });
    expect(result.filesystems[2]).toMatchObject({ severity: "critical" });
    expect(result.filesystems[3]).toEqual({
      labels: ["Missing"],
      paths: ["/missing"],
      available: false,
      error: "Path is inaccessible",
    });
    expect(deps.statfs).toHaveBeenCalledTimes(3);
  });

  it("classifies Linux memory severity from /proc/meminfo MemAvailable", async () => {
    const warnDeps = dependencies(
      {},
      {},
      {
        totalmem: () => 100 * GIB,
        freemem: () => 1 * GIB,
        readFile: vi.fn(async () => `MemAvailable:   ${8 * 1024 * 1024} kB\n`),
      },
    );
    const warnResult = await sampleSystemStats([], warnDeps);
    expect(warnResult.memory).toEqual({
      totalBytes: 100 * GIB,
      freeBytes: 1 * GIB,
      availableBytes: 8 * GIB,
      severity: "warning",
    });

    const critDeps = dependencies(
      {},
      {},
      {
        totalmem: () => 100 * GIB,
        freemem: () => 1 * GIB,
        readFile: vi.fn(async () => `MemAvailable:   ${4 * 1024 * 1024} kB\n`),
      },
    );
    const critResult = await sampleSystemStats([], critDeps);
    expect(critResult.memory).toEqual({
      totalBytes: 100 * GIB,
      freeBytes: 1 * GIB,
      availableBytes: 4 * GIB,
      severity: "critical",
    });
  });

  it("reports normal memory severity on non-Linux platforms and when /proc/meminfo cannot be read", async () => {
    const readFile = vi.fn(async () => `MemAvailable:   ${1 * 1024 * 1024} kB\n`);
    const macDeps = dependencies(
      {},
      {},
      {
        platform: "darwin",
        totalmem: () => 100 * GIB,
        freemem: () => 1 * GIB,
        readFile,
      },
    );
    const macResult = await sampleSystemStats([], macDeps);
    expect(macResult.memory).toEqual({
      totalBytes: 100 * GIB,
      freeBytes: 1 * GIB,
      severity: "normal",
    });
    expect(readFile).not.toHaveBeenCalled();

    const errDeps = dependencies(
      {},
      {},
      {
        platform: "linux",
        totalmem: () => 100 * GIB,
        freemem: () => 1 * GIB,
        readFile: vi.fn(async () => {
          throw new Error("ENOENT");
        }),
      },
    );
    const errResult = await sampleSystemStats([], errDeps);
    expect(errResult.memory).toEqual({
      totalBytes: 100 * GIB,
      freeBytes: 1 * GIB,
      severity: "normal",
    });
  });
});

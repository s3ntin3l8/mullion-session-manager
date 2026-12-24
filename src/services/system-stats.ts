import type { PathLike, Stats, StatsFs } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import type { ResourceSeverity } from "../shared/types.js";
import { hostLoad1m } from "./host-load.js";
export type { ResourceSeverity } from "../shared/types.js";

export interface MonitoredPath {
  label: string;
  path: string;
}

export interface FilesystemStat {
  labels: string[];
  paths: string[];
  available: boolean;
  totalBytes?: number;
  freeBytes?: number;
  freePercent?: number;
  severity?: ResourceSeverity;
  error?: string;
}

export interface StatsDependencies {
  cpus: typeof os.cpus;
  loadavg: typeof os.loadavg;
  totalmem: typeof os.totalmem;
  freemem: typeof os.freemem;
  // Only the specific signatures the sampler calls — not the overloaded Node
  // APIs, which no single-signature test double could satisfy.
  stat: (path: PathLike) => Promise<Stats>;
  statfs: (path: PathLike) => Promise<StatsFs>;
  readFile: (path: PathLike, encoding: "utf8") => Promise<string>;
  platform: NodeJS.Platform;
  now: () => Date;
}

const defaultDependencies: StatsDependencies = {
  cpus: os.cpus,
  loadavg: () => [hostLoad1m()],
  totalmem: os.totalmem,
  freemem: os.freemem,
  stat: fs.stat,
  statfs: fs.statfs,
  readFile: fs.readFile,
  platform: process.platform,
  now: () => new Date(),
};

const GIB = 1024 ** 3;
const KIB = 1024;

export function filesystemSeverity(freeBytes: number, totalBytes: number): ResourceSeverity {
  const freePercent = totalBytes > 0 ? (freeBytes / totalBytes) * 100 : 0;
  if (freePercent < 5 || freeBytes < 5 * GIB) return "critical";
  if (freePercent < 15 || freeBytes < 20 * GIB) return "warning";
  return "normal";
}

export function memorySeverity(availableBytes: number, totalBytes: number): ResourceSeverity {
  if (totalBytes <= 0) return "normal";
  const availablePercent = (availableBytes / totalBytes) * 100;
  if (availablePercent < 5) return "critical";
  if (availablePercent < 10) return "warning";
  return "normal";
}

export function parseMemAvailableBytes(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
  if (!match) return null;
  const kib = Number(match[1]);
  return Number.isFinite(kib) ? kib * KIB : null;
}

export async function sampleSystemStats(
  monitoredPaths: MonitoredPath[],
  dependencies: StatsDependencies = defaultDependencies,
) {
  const filesystems = new Map<string, FilesystemStat>();
  const unavailable: FilesystemStat[] = [];

  for (const target of monitoredPaths) {
    try {
      const stat = await dependencies.stat(target.path);
      const key = String(stat.dev);
      const existing = filesystems.get(key);
      if (existing) {
        if (!existing.paths.includes(target.path)) existing.paths.push(target.path);
        if (!existing.labels.includes(target.label)) existing.labels.push(target.label);
        continue;
      }
      const volume = await dependencies.statfs(target.path);
      const totalBytes = Number(volume.blocks) * Number(volume.bsize);
      const freeBytes = Number(volume.bavail) * Number(volume.bsize);
      filesystems.set(key, {
        labels: [target.label],
        paths: [target.path],
        available: true,
        totalBytes,
        freeBytes,
        freePercent: totalBytes > 0 ? (freeBytes / totalBytes) * 100 : 0,
        severity: filesystemSeverity(freeBytes, totalBytes),
      });
    } catch {
      unavailable.push({
        labels: [target.label],
        paths: [target.path],
        available: false,
        error: "Path is inaccessible",
      });
    }
  }

  const totalBytes = dependencies.totalmem();
  const freeBytes = dependencies.freemem();
  let availableBytes: number | undefined;
  let severity: ResourceSeverity = "normal";
  if (dependencies.platform === "linux") {
    try {
      const meminfo = await dependencies.readFile("/proc/meminfo", "utf8");
      const parsed = parseMemAvailableBytes(meminfo);
      if (parsed !== null) {
        availableBytes = parsed;
        severity = memorySeverity(parsed, totalBytes);
      }
    } catch {
      // If /proc/meminfo cannot be read, leave severity as normal rather than
      // treating os.freemem() (which excludes reclaimable cache) as available.
    }
  }

  return {
    sampledAt: dependencies.now().toISOString(),
    cpu: {
      logicalCores: dependencies.cpus().length,
      loadAverage1m: dependencies.loadavg()[0] ?? 0,
    },
    memory: {
      totalBytes,
      freeBytes,
      ...(availableBytes === undefined ? {} : { availableBytes }),
      severity,
    },
    filesystems: [...filesystems.values(), ...unavailable],
  };
}

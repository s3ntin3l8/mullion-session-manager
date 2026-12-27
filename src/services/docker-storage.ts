import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  DockerStorageStatus,
  DockerPruneMode,
  DockerUsageRow,
  DockerVolumesSummary,
} from "../shared/types.js";
export type {
  DockerStorageStatus,
  DockerPruneMode,
  DockerUsageRow,
  DockerVolumesSummary,
  DockerVolumeTotal,
} from "../shared/types.js";

const OUTPUT_LIMIT_BYTES = 1024 * 1024;
const VERBOSE_OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 30_000;
// A prune deletes what it frees, which on a host with gigabytes of images and
// build cache takes minutes, not seconds: under the 30 s read timeout an
// aggressive `system prune --all` was killed mid-run and reported as a failure.
// The cleanup runs as a background job, so a long wait blocks nothing.
export const PRUNE_TIMEOUT_MS = 15 * 60_000;
const SAFE_CONTAINER_AGE_MS = 168 * 60 * 60 * 1000;
// Build cache is cheap to regenerate and piles up fastest, so safe cleanup
// frees it after a day instead of a week (issue #1607). Today's cache stays.
const SAFE_BUILD_CACHE_AGE_MS = 24 * 60 * 60 * 1000;
// On the containerd image store `until=` compares against the image's local
// record time (last tag/untag), and an image only becomes dangling when a newer
// build takes its tag, so an age filter on images never matches. Dangling
// images are therefore pruned at any age; everything except build cache keeps
// the 7-day window.
export const DOCKER_SAFE_PRUNE_STEPS: ReadonlyArray<readonly string[]> = [
  ["image", "prune", "--force"],
  ["container", "prune", "--force", "--filter", "until=168h"],
  ["network", "prune", "--force", "--filter", "until=168h"],
  ["builder", "prune", "--force", "--filter", "until=24h"],
];
// Never --volumes: volumes hold data. --all also removes unused tagged images.
// Volumes are only ever touched by the separate, opted-in step below.
export const DOCKER_PRUNE_AGGRESSIVE_ARGS = ["system", "prune", "--all", "--force"] as const;
// Exactly this, never --all (named volumes) and never --filter. Docker 23+
// removes only anonymous volumes with it; older engines also remove unused
// NAMED volumes, hence the version gate in pruneDockerStorage.
export const DOCKER_VOLUME_PRUNE_ARGS = ["volume", "prune", "--force"] as const;
const DOCKER_SERVER_VERSION_ARGS = ["version", "--format", "{{.Server.Version}}"] as const;
const MIN_ANONYMOUS_ONLY_VOLUME_PRUNE_MAJOR = 23;
const DOCKER_USAGE_ARGS = ["system", "df", "--format", "{{json .}}"] as const;
const DOCKER_VERBOSE_USAGE_ARGS = ["system", "df", "-v", "--format", "{{json .}}"] as const;
const DOCKER_DANGLING_IMAGES_ARGS = [
  "images",
  "--filter",
  "dangling=true",
  "--no-trunc",
  "--format",
  "{{.ID}}",
] as const;

export interface DockerPruneResult {
  output: string;
  reclaimedBytes: number;
  /** Set when a multi-step cleanup stopped early; earlier steps still freed space. */
  error?: string;
  /** Something the cleanup chose not to do, shown next to the figure. */
  note?: string;
}

export interface PruneDockerOptions {
  /** Also run `docker volume prune --force` (aggressive only, Docker 23+ only). */
  pruneVolumes?: boolean;
}

export type SpawnDocker = (
  command: string,
  args: readonly string[],
) => ChildProcessWithoutNullStreams;

function parseSize(value: unknown): number {
  if (typeof value !== "string") return 0;
  const match = value.trim().match(/^([\d.]+)\s*([kmgtp]?i?b)/i);
  if (!match) return 0;
  const multipliers: Record<string, number> = {
    b: 1,
    kb: 1000,
    kib: 1024,
    mb: 1000 ** 2,
    mib: 1024 ** 2,
    gb: 1000 ** 3,
    gib: 1024 ** 3,
    tb: 1000 ** 4,
    tib: 1024 ** 4,
    pb: 1000 ** 5,
    pib: 1024 ** 5,
  };
  return Math.round(Number(match[1]) * (multipliers[match[2].toLowerCase()] ?? 1));
}

export function parseDockerUsage(output: string): DockerUsageRow[] {
  return output
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .map((row) => ({
      type: String(row.Type ?? "Unknown"),
      totalCount: Number(row.TotalCount ?? 0),
      activeCount: Number(row.Active ?? 0),
      sizeBytes: parseSize(row.Size),
      reclaimableBytes: parseSize(row.Reclaimable),
    }));
}

export function parseReclaimed(output: string): number {
  // `builder prune` prints "Total:\t<size>"; the other prunes print "Total reclaimed space: <size>".
  const match = output.match(/^Total(?: reclaimed space)?:\s*(.+)$/im);
  return match ? parseSize(match[1]) : 0;
}

// Docker prints "2026-10-14 09:10:26 +0200 CEST" (images/containers) and
// "2026-10-08 09:38:53.402492998 +0000 UTC" (build cache).
function parseDockerDate(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = value.match(
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)? ([+-]\d{2})(\d{2})/,
  );
  if (!match) return null;
  const time = Date.parse(`${match[1]}T${match[2]}${match[3]}:${match[4]}`);
  return Number.isNaN(time) ? null : time;
}

/**
 * Mirrors the "safe" cleanup against `docker system df -v` output: dangling
 * images at any age, plus stopped containers older than 7 days and unused
 * regular build cache older than 24 hours. Summing per-image unique sizes slightly understates
 * layers shared between dangling images, so treat the result as an estimate.
 */
export function estimateSafePrune(
  verboseJson: string,
  danglingImageIds: ReadonlySet<string>,
  now: number = Date.now(),
): number {
  const df = JSON.parse(verboseJson) as Record<string, Array<Record<string, unknown>> | undefined>;
  const isOld = (value: unknown, ageMs: number) => {
    const time = parseDockerDate(value);
    return time !== null && now - time > ageMs;
  };
  let total = 0;
  for (const image of df.Images ?? []) {
    if (danglingImageIds.has(String(image.ID)) && String(image.Containers) === "0") {
      total += parseSize(image.UniqueSize);
    }
  }
  for (const container of df.Containers ?? []) {
    if (container.State !== "running" && isOld(container.CreatedAt, SAFE_CONTAINER_AGE_MS)) {
      total += parseSize(container.Size);
    }
  }
  for (const entry of df.BuildCache ?? []) {
    if (
      entry.CacheType === "regular" &&
      String(entry.InUse) === "false" &&
      isOld(entry.LastUsedAt || entry.CreatedAt, SAFE_BUILD_CACHE_AGE_MS)
    ) {
      total += parseSize(entry.Size);
    }
  }
  return total;
}

/**
 * Mirrors the aggressive cleanup (`system prune --all`) against `system df -v`
 * output: every unused image, stopped container and unused build-cache entry,
 * but never volumes. The summary rows' `Reclaimable` understates this on the
 * containerd image store (a 6.6 GB build cache reported 1.1 GB reclaimable,
 * though the prune frees all of it), so the per-entry sizes are summed instead.
 * That counts every unused entry, not only dangling cache: `system prune --all`
 * is what the aggressive tier runs, and on this store it removes all of them.
 */
export function estimateAggressivePrune(verboseJson: string): number {
  const df = JSON.parse(verboseJson) as Record<string, Array<Record<string, unknown>> | undefined>;
  let total = 0;
  for (const image of df.Images ?? []) {
    if (String(image.Containers) === "0") total += parseSize(image.UniqueSize);
  }
  for (const container of df.Containers ?? []) {
    if (container.State !== "running") total += parseSize(container.Size);
  }
  for (const entry of df.BuildCache ?? []) {
    if (String(entry.InUse) === "false") total += parseSize(entry.Size);
  }
  return total;
}

const ANONYMOUS_VOLUME_NAME = /^[0-9a-f]{64}$/;

/**
 * Splits the `Volumes` entries of `docker system df -v` output into anonymous
 * unused, anonymous in use and named. A malformed entry (not an object, no
 * name, no usable link count) is skipped rather than guessed at, since the
 * unused-anonymous figure is what a later cleanup would act on.
 */
export function parseDockerVolumes(verboseJson: string): DockerVolumesSummary {
  const df = JSON.parse(verboseJson) as Record<string, unknown> | null;
  const entries = Array.isArray(df?.Volumes) ? (df.Volumes as unknown[]) : [];
  const summary: DockerVolumesSummary = {
    anonymousUnused: { count: 0, bytes: 0 },
    named: { count: 0, bytes: 0 },
    inUse: { count: 0, bytes: 0 },
  };
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const volume = entry as Record<string, unknown>;
    if (typeof volume.Name !== "string" || volume.Name === "") continue;
    const bytes = parseSize(volume.Size);
    if (!ANONYMOUS_VOLUME_NAME.test(volume.Name)) {
      summary.named.count += 1;
      summary.named.bytes += bytes;
      continue;
    }
    const links = Number(volume.Links);
    if (
      (typeof volume.Links !== "number" && typeof volume.Links !== "string") ||
      volume.Links === "" ||
      !Number.isInteger(links) ||
      links < 0
    ) {
      continue;
    }
    const bucket = links === 0 ? summary.anonymousUnused : summary.inUse;
    bucket.count += 1;
    bucket.bytes += bytes;
  }
  return summary;
}

interface RunDockerOptions {
  outputLimitBytes?: number;
  timeoutMs?: number;
}

/** What a Docker command that ran out of time rejects with. */
export const DOCKER_TIMEOUT_ERROR = "Docker command timed out";

async function runDocker(
  args: readonly string[],
  spawnDocker: SpawnDocker = (command, commandArgs) => spawn(command, commandArgs),
  { outputLimitBytes = OUTPUT_LIMIT_BYTES, timeoutMs = COMMAND_TIMEOUT_MS }: RunDockerOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnDocker("docker", args);
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(stdout);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(DOCKER_TIMEOUT_ERROR));
    }, timeoutMs);
    timer.unref();
    const outText = new StringDecoder("utf8");
    const errText = new StringDecoder("utf8");
    const append = (current: string, chunk: Buffer, text: StringDecoder) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > outputLimitBytes) {
        child.kill("SIGKILL");
        finish(new Error("Docker output exceeded the 1 MiB limit"));
        return current;
      }
      return current + text.write(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk, outText);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk, errText);
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code === 0) finish();
      else finish(new Error(stderr.trim() || `Docker exited with code ${String(code)}`));
    });
  });
}

async function estimateTiers(spawnDocker?: SpawnDocker): Promise<{
  safeBytes: number;
  aggressiveBytes: number;
  volumes: DockerVolumesSummary;
} | null> {
  try {
    const [verbose, dangling] = await Promise.all([
      runDocker(DOCKER_VERBOSE_USAGE_ARGS, spawnDocker, {
        outputLimitBytes: VERBOSE_OUTPUT_LIMIT_BYTES,
      }),
      runDocker(DOCKER_DANGLING_IMAGES_ARGS, spawnDocker),
    ]);
    const ids = new Set(
      dangling
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    return {
      safeBytes: estimateSafePrune(verbose, ids),
      aggressiveBytes: estimateAggressivePrune(verbose),
      volumes: parseDockerVolumes(verbose),
    };
  } catch {
    return null;
  }
}

export async function inspectDockerStorage(
  spawnDocker?: SpawnDocker,
  options: { countVolumes?: boolean } = {},
): Promise<DockerStorageStatus> {
  try {
    const [usage, tiers] = await Promise.all([
      runDocker(DOCKER_USAGE_ARGS, spawnDocker),
      estimateTiers(spawnDocker),
    ]);
    // Unused anonymous volumes join the aggressive figure only when the cleanup
    // would really remove them: opted in, and an engine the prune is safe on.
    const volumeBytes =
      options.countVolumes === true && tiers && (await dockerVolumePruneAllowed(spawnDocker))
        ? tiers.volumes.anonymousUnused.bytes
        : 0;
    const rows = parseDockerUsage(usage);
    const rowsAggressive = rows
      .filter((row) => row.type !== "Local Volumes")
      .reduce((sum, row) => sum + row.reclaimableBytes, 0);
    return {
      available: true,
      rows,
      totalSizeBytes: rows.reduce((sum, row) => sum + row.sizeBytes, 0),
      reclaimableBytes: rows.reduce((sum, row) => sum + row.reclaimableBytes, 0),
      estimates: {
        safeBytes: tiers?.safeBytes ?? null,
        // The larger of the two: the rows are all there is when the verbose call
        // fails, and the per-entry sum corrects them where they understate.
        aggressiveBytes: Math.max(rowsAggressive, tiers?.aggressiveBytes ?? 0) + volumeBytes,
      },
      ...(tiers ? { volumes: tiers.volumes } : {}),
    };
  } catch (error) {
    return {
      available: false,
      rows: [],
      totalSizeBytes: 0,
      reclaimableBytes: 0,
      estimates: { safeBytes: null, aggressiveBytes: 0 },
      error: error instanceof Error ? error.message : "Docker is unavailable",
    };
  }
}

// This guard relies on this service being loaded once through Node's ESM
// module cache; keep every route importing this canonical .js specifier.
let pruneRunning = false;

/** The engine's major version, or null when it can't be read or isn't a number. */
export function parseDockerMajorVersion(output: string): number | null {
  const match = output.trim().match(/^v?(\d+)\.\d+/);
  return match ? Number(match[1]) : null;
}

// Fails closed: anything but a readable version of 23 or newer is a no.
async function volumePruneBlockedReason(spawnDocker?: SpawnDocker): Promise<string | null> {
  let raw = "";
  let major: number | null = null;
  try {
    raw = (await runDocker(DOCKER_SERVER_VERSION_ARGS, spawnDocker)).trim();
    major = parseDockerMajorVersion(raw);
  } catch {
    // Treated as an unknown version below.
  }
  if (major !== null && major >= MIN_ANONYMOUS_ONLY_VOLUME_PRUNE_MAJOR) return null;
  return `Docker volume cleanup skipped: needs Docker Engine ${MIN_ANONYMOUS_ONLY_VOLUME_PRUNE_MAJOR}+ (found ${major !== null ? raw : "unknown"})`;
}

/**
 * Whether the aggressive estimate may count the unused anonymous volumes: the
 * same version gate the prune applies, so the figure never promises space the
 * prune would refuse to free.
 */
export async function dockerVolumePruneAllowed(spawnDocker?: SpawnDocker): Promise<boolean> {
  return (await volumePruneBlockedReason(spawnDocker)) === null;
}

export async function pruneDockerStorage(
  mode: DockerPruneMode = "safe",
  spawnDocker?: SpawnDocker,
  options: PruneDockerOptions = {},
): Promise<DockerPruneResult> {
  if (pruneRunning) throw new Error("DOCKER_PRUNE_IN_PROGRESS");
  pruneRunning = true;
  try {
    const steps = mode === "aggressive" ? [DOCKER_PRUNE_AGGRESSIVE_ARGS] : DOCKER_SAFE_PRUNE_STEPS;
    let output = "";
    let reclaimedBytes = 0;
    let completedSteps = 0;
    for (const args of steps) {
      let stepOutput: string;
      try {
        stepOutput = await runDocker(args, spawnDocker, { timeoutMs: PRUNE_TIMEOUT_MS });
      } catch (error) {
        if (completedSteps === 0) throw error;
        return {
          output,
          reclaimedBytes,
          error: error instanceof Error ? error.message : "Docker cleanup failed",
        };
      }
      completedSteps += 1;
      output += stepOutput;
      reclaimedBytes += parseReclaimed(stepOutput);
    }
    if (mode !== "aggressive" || options.pruneVolumes !== true) return { output, reclaimedBytes };

    const blocked = await volumePruneBlockedReason(spawnDocker);
    if (blocked) return { output, reclaimedBytes, note: blocked };
    try {
      const volumeOutput = await runDocker(DOCKER_VOLUME_PRUNE_ARGS, spawnDocker, {
        timeoutMs: PRUNE_TIMEOUT_MS,
      });
      output += volumeOutput;
      reclaimedBytes += parseReclaimed(volumeOutput);
    } catch (error) {
      return {
        output,
        reclaimedBytes,
        error: error instanceof Error ? error.message : "Docker volume cleanup failed",
      };
    }
    return { output, reclaimedBytes };
  } finally {
    pruneRunning = false;
  }
}

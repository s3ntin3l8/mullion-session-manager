import type { FastifyInstance } from "fastify";
import type { OrphanRemovalSnapshot, SessionMemoryUsage } from "../shared/types.js";
import os from "node:os";
import path from "node:path";
import { LOCAL_HOST_ID } from "../shared/constants.js";
import { claudeSessionsDirsFor } from "../services/claude-scratch.js";
import { getStoredSettings } from "../services/settings.js";
import { expandHome, parseProjectsRootsEnv } from "../services/project-config.js";
import {
  DOCKER_TIMEOUT_ERROR,
  inspectDockerStorage,
  pruneDockerStorage,
} from "../services/docker-storage.js";
import {
  ANDROID_PRUNE_IN_PROGRESS,
  inspectAndroidImages,
  pruneAndroidImages,
} from "../services/android-storage.js";
import { inspectTempStorage, npmCachePath, pruneTempStorage } from "../services/temp-storage.js";
import {
  cacheDirPaths,
  inspectCacheStorage,
  type CacheStorageOptions,
  pruneCacheStorage,
} from "../services/cache-storage.js";
import {
  defaultOpencodeDbPath,
  describeHolders,
  inspectOpencodeStorage,
  pruneOpencodeStorage,
} from "../services/opencode-storage.js";
import {
  DEV_WORKTREE_DIRS,
  inspectDevWorktrees,
  inspectOrphanRecoveries,
  pruneDevWorktrees,
  removeOrphanedDevWorktree,
  type DevWorktreeOptions,
} from "../services/dev-worktrees.js";
import {
  artifactIdsFromOptIns,
  inspectWorktreeArtifacts,
  pruneWorktreeArtifacts,
  type WorktreeArtifactOptions,
} from "../services/worktree-artifacts.js";
import { findMergedPullRequestByHead } from "../services/github-write.js";
import { getGitHubConnectionState } from "../services/github-connection.js";
import {
  getLocalProject,
  listActiveLocalSessionEnvs,
  listActiveLocalSessionLabels,
  listLocalProjects,
} from "../services/session-host.js";
import { resolveGitHubToken } from "../services/github-integration.js";
import { resolveRepoRef } from "../services/host-git.js";
import {
  canonicalWorktreePath,
  sessionsUsingWorktree,
  worktreeInUse,
  worktreeBusy,
  listResumableTaskWorktrees,
} from "../services/worktree-usage.js";
import { sampleSystemStats, type MonitoredPath } from "../services/system-stats.js";
import { githubRateLimitedUntil } from "../services/github-fetch.js";
import { backgroundPausedUntil } from "../services/github-budget.js";
import { createMeasuredProbe } from "../services/measured-probe.js";
import { inspectSpaceReport } from "../services/space-report.js";
import { createOrphanRemovalJob } from "../services/orphan-removal-job.js";
import {
  CLEANUP_IN_PROGRESS,
  createCleanupRunner,
  type CleanupMode,
  type CleanupStepPlan,
  type CleanupStepResult,
} from "../services/disk-cleanup-job.js";

const STATS_CACHE_MS = 10_000;
const SESSION_MEMORY_LIMIT = 5;
// `docker system df -v` is quick enough to keep fresh.
const DOCKER_INSPECT_CACHE_MS = 30_000;
// The temp, cache, opencode, worktree and space measurements walk the disk
// (minutes, for a large tree), so they are held for half an hour: coming back
// to the page later shows the figures at once instead of starting over. The
// Refresh button (`?refresh=1`) is how a user asks for a new one sooner. The
// clock runs from when a measurement finishes, never from when it started.
const SLOW_INSPECT_CACHE_MS = 30 * 60_000;
// Slow probes are measured once shortly after boot so the first visit to the
// page isn't a cold start.
const WARM_UP_DELAY_MS = 20_000;
// A run slower than this is logged at warn: it names the probe that makes the
// page slow.
const SLOW_RUN_WARN_MS = 10_000;
const refreshRequested = (query: { refresh?: string }) => query.refresh === "1";
const REFRESH_QUERY = {
  schema: { querystring: { type: "object", properties: { refresh: { type: "string" } } } },
};
const PRUNE_RATE_LIMIT = { max: 3, timeWindow: "1 minute" };
// A cleanup only skips a source on a measurement this fresh. An older one (a
// daemon that has since come up, opencode that has since exited) is ignored and
// the source simply runs: each prune re-checks its own safety.
const SKIP_DECISION_MAX_AGE_MS = 60_000;

function databaseDirectory(databaseUrl: string): string {
  const dbPath = databaseUrl.replace(/^file:/, "");
  return path.dirname(path.resolve(dbPath));
}

function monitoredPaths(app: FastifyInstance): MonitoredPath[] {
  const configuredRoots = getStoredSettings(app.db).projectRoots;
  const roots =
    configuredRoots.length > 0
      ? configuredRoots.map(expandHome)
      : parseProjectsRootsEnv(app.config.PROJECTS_ROOTS);
  return [
    { label: "Home", path: os.homedir() },
    { label: "Mullion data", path: databaseDirectory(app.config.DATABASE_URL) },
    { label: "Sessions", path: path.resolve(app.config.SESSIONS_DIR) },
    { label: "Working directory", path: process.cwd() },
    ...roots.map((root) => ({ label: `Projects: ${root}`, path: path.resolve(root) })),
  ];
}

async function topSessionMemory(app: FastifyInstance): Promise<SessionMemoryUsage[]> {
  const rows = listActiveLocalSessionLabels(app);
  const usage = await app.pty.sampleSessionMemory(rows.map((row) => String(row.id)));
  return rows
    .flatMap(({ id, name, projectName }) => {
      const bytes = usage.get(String(id));
      return bytes === undefined ? [] : [{ id, name: name ?? `Session ${id}`, projectName, bytes }];
    })
    .sort((a, b) => b.bytes - a.bytes || a.id - b.id)
    .slice(0, SESSION_MEMORY_LIMIT);
}

// A session started with its own CLAUDE_CONFIG_DIR registers there, not under
// the server's, while the tmp dir is shared. Only active sessions can vouch
// for anything (and only local ones: a remote host's config dir is a path on
// another machine), and a dir that is gone just means nothing registers there.
function claudeSessionsDirs(app: FastifyInstance): string[] {
  return claudeSessionsDirsFor(listActiveLocalSessionEnvs(app));
}

const MERGED_PR_CACHE_MS = 10 * 60_000;
const MERGED_PR_CACHE_MAX = 500;

export async function systemResourcesRoute(app: FastifyInstance) {
  // The preview polls; a merged PR doesn't un-merge, and an unmerged one is
  // unlikely to merge between two looks, so each (repo, branch, commit) is
  // asked about GitHub at most once per window, answers of "no" included.
  const mergedPrCache = new Map<string, { at: number; pr: number | null }>();

  async function mergedPullRequest(
    project: { cwd: string },
    branch: string,
    tipSha: string,
    defaultBranch: string,
  ): Promise<number | null> {
    const key = `${project.cwd}\0${branch}\0${tipSha}\0${defaultBranch}`;
    const hit = mergedPrCache.get(key);
    if (hit && Date.now() - hit.at < MERGED_PR_CACHE_MS) return hit.pr;
    let pr: number | null = null;
    try {
      const repoRef = await resolveRepoRef(app, { cwd: project.cwd, hostId: LOCAL_HOST_ID });
      const token = repoRef ? await resolveGitHubToken(app, repoRef, "read") : null;
      // Nothing to ask without a GitHub remote and a token: not cached, since
      // either can appear later.
      if (!repoRef || !token) return null;
      const found = await findMergedPullRequestByHead(
        token,
        repoRef.owner,
        repoRef.repo,
        `${repoRef.owner}:${branch}`,
      );
      // Only if it merged exactly this commit (later commits on the branch are
      // work the merged PR doesn't contain), and into the default branch (a
      // merge into another feature branch isn't "elsewhere" yet).
      if (found?.headSha === tipSha && found.baseRef === defaultBranch) pr = found.number;
    } catch {
      // Rate limited, offline, a bad token: unknown, not "no". Answering null
      // without remembering it means the next look asks again.
      return null;
    }
    if (mergedPrCache.size >= MERGED_PR_CACHE_MAX) {
      const oldest = mergedPrCache.keys().next().value;
      if (oldest !== undefined) mergedPrCache.delete(oldest);
    }
    mergedPrCache.set(key, { at: Date.now(), pr });
    return pr;
  }

  // Local projects only: a remote host's worktrees are on another machine.
  function devWorktreeOptions(): DevWorktreeOptions {
    const rows = listLocalProjects(app);
    return {
      app,
      projects: rows,
      inUse: (_project, worktreePath) => worktreeInUse(app, worktreePath),
      mergedPr: mergedPullRequest,
    };
  }

  // Rebuildable build output inside kept worktrees (#3949). The two roots are
  // fixed in the service; what comes from here is who counts as using one.
  function worktreeArtifactOptions(): WorktreeArtifactOptions {
    return {
      projects: listLocalProjects(app),
      inUse: (_project, worktreePath) => worktreeBusy(app, worktreePath),
      mergedPr: mergedPullRequest,
      idleDays: getStoredSettings(app.db).diskCleanup.worktreeArtifactIdleDays,
    };
  }

  let cached: { expiresAt: number; value: Awaited<ReturnType<typeof sampleSystemStats>> } | null =
    null;
  let memoryInFlight: Promise<SessionMemoryUsage[]> | undefined;

  app.get<{ Querystring: { refresh?: string; sessionMemory?: string } }>(
    "/api/system-stats",
    {
      schema: {
        querystring: {
          type: "object",
          properties: { refresh: { type: "string" }, sessionMemory: { type: "string" } },
        },
        response: {
          200: {
            type: "object",
            additionalProperties: true,
            required: ["github"],
            properties: {
              github: {
                type: "object",
                required: ["unreachableSince", "rateLimit"],
                properties: {
                  unreachableSince: { type: ["integer", "null"] },
                  rateLimit: {
                    type: "object",
                    required: ["limitedUntil", "backgroundPausedUntil"],
                    properties: {
                      limitedUntil: { type: ["integer", "null"] },
                      backgroundPausedUntil: { type: ["integer", "null"] },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request) => {
      if (refreshRequested(request.query) || !cached || cached.expiresAt <= Date.now()) {
        const value = await sampleSystemStats(monitoredPaths(app));
        cached = { expiresAt: Date.now() + STATS_CACHE_MS, value };
      }
      // Read on every request: an outage must not wait out the stats cache.
      const { unreachableSince } = getGitHubConnectionState();
      const rateLimit = {
        limitedUntil: githubRateLimitedUntil(),
        backgroundPausedUntil: backgroundPausedUntil(),
      };
      const stats = { ...cached.value, github: { unreachableSince, rateLimit } };
      if (request.query.sessionMemory !== "1" || stats.memory.severity === "normal") return stats;

      memoryInFlight ??= topSessionMemory(app)
        .catch((error: unknown) => {
          app.log.debug({ err: error }, "could not sample session memory");
          return [];
        })
        .finally(() => {
          memoryInFlight = undefined;
        });
      return { ...stats, memory: { ...stats.memory, topSessions: await memoryInFlight } };
    },
  );

  // Logs how long each run took, so a slow probe is visible in production.
  const logRun =
    (name: string) =>
    ({ durationMs, error }: { durationMs: number; error?: string }) => {
      const fields = { probe: name, durationMs, ...(error === undefined ? {} : { error }) };
      if (durationMs >= SLOW_RUN_WARN_MS) app.log.warn(fields, "slow storage measurement");
      else app.log.debug(fields, "storage measurement");
    };

  const docker = createMeasuredProbe(
    () =>
      inspectDockerStorage(undefined, {
        countVolumes: getStoredSettings(app.db).diskCleanup.optIns.includes("docker-volumes"),
      }),
    {
      ttlMs: DOCKER_INSPECT_CACHE_MS,
      onRun: logRun("docker"),
    },
  );
  const temp = createMeasuredProbe(
    () => inspectTempStorage({ claudeSessionsDirs: claudeSessionsDirs(app) }),
    { ttlMs: SLOW_INSPECT_CACHE_MS, onRun: logRun("temp") },
  );
  const opencode = createMeasuredProbe(() => inspectOpencodeStorage(), {
    ttlMs: SLOW_INSPECT_CACHE_MS,
    onRun: logRun("opencode"),
  });
  const worktrees = createMeasuredProbe(() => inspectDevWorktrees(devWorktreeOptions()), {
    ttlMs: SLOW_INSPECT_CACHE_MS,
    onRun: logRun("worktrees"),
  });
  const worktreeArtifacts = createMeasuredProbe(
    () => inspectWorktreeArtifacts(worktreeArtifactOptions()),
    { ttlMs: SLOW_INSPECT_CACHE_MS, onRun: logRun("worktree-artifacts") },
  );
  // The project-local caches (`turbo`) need the local project rows and the
  // saved age limit; the rest of the allowlist needs nothing from the app.
  const cacheOptions = (): CacheStorageOptions => ({
    projects: listLocalProjects(app),
    maxAgeDays: getStoredSettings(app.db).diskCleanup.turboMaxAgeDays,
  });
  const caches = createMeasuredProbe(() => inspectCacheStorage(cacheOptions()), {
    ttlMs: SLOW_INSPECT_CACHE_MS,
    onRun: logRun("caches"),
  });

  const androidOptions = () => ({
    sdkRoot: app.config.DEVICE_ANDROID_SDK_ROOT,
    sdkmanagerPath: app.config.DEVICE_SDKMANAGER_PATH,
  });
  const androidImages = createMeasuredProbe(() => inspectAndroidImages(androidOptions()), {
    ttlMs: SLOW_INSPECT_CACHE_MS,
    onRun: logRun("android-images"),
  });

  // What the "where the space is" report marks as something cleanup can handle.
  const spaceCovered = () => [
    ...cacheDirPaths().map(({ path: dir, label }) => ({ path: dir, label })),
    // The directory the temp tier actually empties, not all of ~/.npm.
    { path: npmCachePath(), label: "npm cache" },
    { path: path.dirname(defaultOpencodeDbPath()), label: "opencode database" },
    // Per-session files, swept on terminate and by the orphan sweep.
    { path: path.resolve(app.config.SESSIONS_DIR), label: "session cleanup" },
    ...(app.config.DEVICE_ANDROID_SDK_ROOT
      ? [
          {
            path: path.join(path.resolve(app.config.DEVICE_ANDROID_SDK_ROOT), "system-images"),
            label: "Android system images",
          },
        ]
      : []),
    ...devWorktreeOptions().projects.flatMap((project) =>
      DEV_WORKTREE_DIRS.map((dir) => ({
        path: path.join(project.cwd, dir),
        label: "developer worktrees",
      })),
    ),
  ];
  const space = createMeasuredProbe(
    async () => {
      const report = await inspectSpaceReport({ covered: spaceCovered() });
      if (report.truncated) {
        app.log.warn(
          { probe: "space", root: report.root },
          "space report stopped at its entry cap",
        );
      }
      return report;
    },
    { ttlMs: SLOW_INSPECT_CACHE_MS, onRun: logRun("space") },
  );

  const probeRoutes = [
    ["docker", docker],
    ["temp", temp],
    ["opencode", opencode],
    ["worktrees", worktrees],
    ["caches", caches],
    ["worktree-artifacts", worktreeArtifacts],
    ["android-images", androidImages],
    ["space", space],
  ] as const;
  for (const [name, probe] of probeRoutes) {
    app.get<{ Querystring: { refresh?: string } }>(
      `/api/storage/${name}`,
      REFRESH_QUERY,
      async (request) => probe.read({ refresh: refreshRequested(request.query) }),
    );
  }

  // Production only: under test, or `make dev`'s restarts, a boot-time
  // measurement would walk the real disk each time.
  if (app.config.NODE_ENV === "production") {
    let warmUp: NodeJS.Timeout | undefined;
    app.addHook("onReady", async () => {
      warmUp = setTimeout(() => {
        // Measuring starts on read; nobody waits for the answer.
        // Not the space report: a whole-home walk isn't worth starting unasked.
        for (const [name, probe] of probeRoutes) {
          if (name !== "docker" && name !== "space") void probe.read();
        }
      }, WARM_UP_DELAY_MS);
      warmUp.unref();
    });
    app.addHook("onClose", async () => clearTimeout(warmUp));
  }

  // The disk walk can outlast a proxy timeout. Keep the job and its result on
  // the server so another tab or a reloaded page can find it.
  const orphanRemoval = createOrphanRemovalJob();
  const orphanRegistryDir = path.join(app.config.SESSIONS_DIR, "orphan-recoveries");
  app.get("/api/storage/worktrees/remove-orphan", async (): Promise<OrphanRemovalSnapshot> => {
    // Do not expose an in-flight quarantine as a recovery if a job starts
    // while the persistent index is being read.
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = orphanRemoval.status();
      if (before.state === "running") return { job: before, recoveries: [] };
      const scan = await inspectOrphanRecoveries(orphanRegistryDir);
      const after = orphanRemoval.status();
      if (before === after) return { job: after, ...scan };
    }
    return { job: orphanRemoval.status(), recoveries: [] };
  });
  app.post<{ Body: { projectId: number; path: string } }>(
    "/api/storage/worktrees/remove-orphan",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          required: ["projectId", "path"],
          additionalProperties: false,
          properties: {
            projectId: { type: "integer", minimum: 1 },
            path: { type: "string", minLength: 1, maxLength: 4096 },
          },
        },
      },
    },
    async (request, reply) => {
      const project = getLocalProject(app, request.body.projectId);
      if (!project) return reply.notFound("Local project not found");
      const job = orphanRemoval.start(project.id, request.body.path, async () => {
        try {
          const result = await removeOrphanedDevWorktree(
            project,
            request.body.path,
            async (target) => {
              if (worktreeInUse(app, target)) return true;
              const resumable = listResumableTaskWorktrees(app);
              for (const worktreePath of resumable) {
                if (!worktreePath) continue;
                // Resolve aliases too; inability to check is not evidence of safety.
                const taskPath = await canonicalWorktreePath(worktreePath);
                if (taskPath === target || taskPath.startsWith(target + path.sep)) return true;
              }
              const usage = await sessionsUsingWorktree(app, target, LOCAL_HOST_ID);
              return usage.active.length > 0 || usage.alive.length > 0 || usage.unknown.length > 0;
            },
            orphanRegistryDir,
          );
          if (!result.removed && result.recoveryPath) {
            app.log.warn(
              { projectId: project.id, path: request.body.path, recoveryPath: result.recoveryPath },
              "orphan removal requires manual recovery",
            );
          }
          return result;
        } finally {
          worktrees.invalidate();
          space.invalidate();
          cached = null;
        }
      });
      if (!job) return reply.conflict("An orphan removal is already running");
      return reply.code(202).send(job);
    },
  );

  // A source's own "already running" guard surfaces as a code, not a sentence.
  const PRUNE_ERRORS: Record<string, string> = {
    DOCKER_PRUNE_IN_PROGRESS: "Docker cleanup is already running",
    TEMP_PRUNE_IN_PROGRESS: "Temp file cleanup is already running",
    CACHE_PRUNE_IN_PROGRESS: "Cache cleanup is already running",
    OPENCODE_PRUNE_IN_PROGRESS: "opencode database cleanup is already running",
    DEV_WORKTREE_PRUNE_IN_PROGRESS: "Developer worktree cleanup is already running",
    WORKTREE_ARTIFACT_PRUNE_IN_PROGRESS: "Worktree build output cleanup is already running",
    [ANDROID_PRUNE_IN_PROGRESS]: "Android system image cleanup is already running",
  };

  // Runs one source's prune and drops its measurement afterwards, success or
  // not: the figures on screen are stale either way.
  const step = (
    probe: { invalidate(): void },
    prune: () => Promise<CleanupStepResult>,
  ): (() => Promise<CleanupStepResult>) => {
    return async () => {
      try {
        return await prune();
      } catch (error) {
        const message = error instanceof Error ? error.message : "Cleanup failed";
        throw new Error(PRUNE_ERRORS[message] ?? message, { cause: error });
      } finally {
        probe.invalidate();
        // The report spans every source, so any cleanup makes it stale.
        space.invalidate();
      }
    };
  };

  // Which sources take part, and why one doesn't, is decided here from what the
  // server has already measured (never from the client, and never by starting a
  // new measurement). A source nobody has measured yet still runs: each prune
  // re-checks its own safety.
  function cleanupPlans(
    mode: CleanupMode,
    requestedCacheDirs?: string[],
    requestedOptIns?: string[],
  ): CleanupStepPlan[] {
    const plans: CleanupStepPlan[] = [];
    const dockerSeen = docker.peek(SKIP_DECISION_MAX_AGE_MS);
    // Same two-sided rule as the caches, but stricter: with no request list at
    // all nothing runs, so a stored opt-in alone can never delete a volume.
    // Safe mode never prunes volumes, whatever is stored.
    const pruneVolumes =
      mode === "aggressive" &&
      requestedOptIns?.includes("docker-volumes") === true &&
      getStoredSettings(app.db).diskCleanup.optIns.includes("docker-volumes");
    plans.push({
      source: "docker",
      label: "Docker",
      // A read that only ran out of time says the engine is slow, not missing:
      // the prune has its own, longer bound and reports a real failure itself.
      skip:
        dockerSeen && !dockerSeen.available && dockerSeen.error !== DOCKER_TIMEOUT_ERROR
          ? `Docker unavailable: ${dockerSeen.error ?? "not installed, or permission denied"}`
          : null,
      run: step(docker, () => pruneDockerStorage(mode, undefined, { pruneVolumes })),
    });
    const tempSeen = temp.peek(SKIP_DECISION_MAX_AGE_MS);
    plans.push({
      source: "temp",
      label: "Temp files",
      skip:
        tempSeen && !tempSeen.available
          ? `Temp files unavailable: ${tempSeen.error ?? "could not be scanned"}`
          : null,
      run: step(temp, () =>
        pruneTempStorage(mode, { claudeSessionsDirs: claudeSessionsDirs(app) }),
      ),
    });
    if (mode !== "aggressive") return plans;

    // Both sides must agree: the client sends the ids it is showing as ticked
    // (settings are saved on a short debounce, so the stored set can briefly lag
    // an untick), and only ids that are ALSO in the stored opt-in set are
    // emptied. Neither a request nor a stale store can widen the other.
    const stored = getStoredSettings(app.db).diskCleanup.cacheDirs;
    const cacheIds =
      requestedCacheDirs === undefined
        ? stored
        : stored.filter((id) => requestedCacheDirs.includes(id));
    if (cacheIds.length > 0) {
      plans.push({
        source: "caches",
        label: "Caches",
        skip: null,
        run: step(caches, () => pruneCacheStorage(cacheIds, cacheOptions())),
      });
    }
    // Same two-sided rule as volumes: nothing without a request list, and
    // an id only the request or only the stored settings carries does nothing.
    if (
      requestedOptIns?.includes("android-system-images") === true &&
      getStoredSettings(app.db).diskCleanup.optIns.includes("android-system-images")
    ) {
      const androidSeen = androidImages.peek(SKIP_DECISION_MAX_AGE_MS);
      plans.push({
        source: "android-images",
        label: "Android system images",
        skip:
          androidSeen && !androidSeen.available
            ? `Android system images unavailable: ${androidSeen.error}`
            : null,
        run: step(androidImages, () => pruneAndroidImages(androidOptions())),
      });
    }
    // Same two-sided rule as volumes, per directory type: a type only runs when
    // the request AND the saved settings both carry its id, and ticking one
    // never enables another. No request list at all runs nothing.
    const storedOptIns = getStoredSettings(app.db).diskCleanup.optIns;
    const artifactIds = artifactIdsFromOptIns(
      (requestedOptIns ?? []).filter((id) => storedOptIns.includes(id as never)),
    );
    if (artifactIds.length > 0) {
      plans.push({
        source: "worktree-artifacts",
        label: "Worktree build output",
        skip: null,
        run: step(worktreeArtifacts, () =>
          pruneWorktreeArtifacts(artifactIds, worktreeArtifactOptions()),
        ),
      });
    }
    // The VACUUM is skipped whenever opencode has the database open; the prune
    // re-checks that itself, so this only decides what to tell the user.
    const opencodeSeen = opencode.peek(SKIP_DECISION_MAX_AGE_MS);
    if (!opencodeSeen || (opencodeSeen.available && opencodeSeen.reclaimableBytes > 0)) {
      const blocked = !opencodeSeen
        ? null
        : opencodeSeen.compacting
          ? "It is already being compacted"
          : opencodeSeen.inUse
            ? `opencode is running${describeHolders(opencodeSeen.holders)}`
            : opencodeSeen.holdersUnknown
              ? "Can't tell whether opencode is running"
              : null;
      plans.push({
        source: "opencode",
        label: "opencode database",
        skip: blocked,
        // Freeing nothing with an explanation means it chose not to act (opencode
        // is running, nothing to reclaim, ...): show that as the reason, not as
        // a quiet "freed 0 B".
        run: step(opencode, async () => {
          const result = await pruneOpencodeStorage();
          return result.reclaimedBytes === 0 && result.output && !result.error
            ? { reclaimedBytes: 0, skipped: result.output }
            : result;
        }),
      });
    }
    // Always, whatever the preview says: it may be loading, failed, or as of the
    // last fetch, and fetching is the first thing the cleanup does. Which
    // worktrees are stale is decided from git and GitHub, never by the client.
    plans.push({
      source: "worktrees",
      label: "Developer worktrees",
      skip: null,
      run: step(worktrees, () => pruneDevWorktrees(devWorktreeOptions())),
    });
    return plans;
  }

  const cleanup = createCleanupRunner({
    onFinished: () => {
      // Free space changed whatever each source reported.
      cached = null;
    },
  });

  app.post<{
    Body?: { mode?: CleanupMode; cacheDirs?: string[]; optIns?: string[] } | null;
  }>(
    "/api/storage/cleanup",
    {
      config: { rateLimit: PRUNE_RATE_LIMIT },
      schema: {
        body: {
          type: ["object", "null"],
          properties: {
            mode: { type: "string", enum: ["safe", "aggressive"] },
            cacheDirs: { type: "array", items: { type: "string" }, maxItems: 20 },
            optIns: { type: "array", items: { type: "string" }, maxItems: 20 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      // Before building the plan (settings reads, measurement lookups): a second
      // click or tab shouldn't pay for work that is about to be refused.
      if (cleanup.status().state === "running")
        return reply.conflict("A cleanup is already running");
      try {
        const job = cleanup.start(
          request.body?.mode ?? "safe",
          cleanupPlans(request.body?.mode ?? "safe", request.body?.cacheDirs, request.body?.optIns),
        );
        return reply.code(202).send(job);
      } catch (error) {
        if (error instanceof Error && error.message === CLEANUP_IN_PROGRESS) {
          return reply.conflict("A cleanup is already running");
        }
        throw error;
      }
    },
  );

  app.get("/api/storage/cleanup", async () => cleanup.status());
}

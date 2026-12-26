import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { projects } from "../db/schema.js";
import { sql } from "drizzle-orm";
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import { getRemoteHostClient } from "../services/remote-host-client.js";
import { isHostTransientError } from "../services/remote-host-errors.js";
import { getStoredSettings } from "../services/settings.js";
import { runGitFetch } from "../services/git-fetch.js";
import { isCloneBusy, markCloneBusy, releaseClone } from "../services/git-clone-busy.js";
import {
  clearFetchBackoff,
  isFetchBackedOff,
  recordFetchSuccess,
  recordFetchTimeout,
} from "../services/git-fetch-backoff.js";
import { parseHostCwds } from "../services/placement.js";
import { parseHostCwdsMeta } from "../services/host-cwds-meta.js";
import { resolveRepoRef } from "../services/host-git.js";
import { resolveGitHubToken } from "../services/github-integration.js";
import { runAsGitHubCaller } from "../services/github-request-stats.js";

let fetchTimer: ReturnType<typeof setInterval> | undefined;

/** At most this many clones are fetched at once, across overlapping ticks too, so one
 * slow clone holds one slot. A project that finds no free slot waits for the next tick. */
const MAX_PARALLEL_FETCHES = 4;
let activeFetches = 0;
/** Projects with a fetch task running: a tick never starts a second on top of it. */
const running = new Set<number>();

type FetchResult = { success: boolean; error?: string; skipped?: boolean; timedOut?: boolean };

/** Logs and backs off a timed-out fetch, resets the backoff on success. A
 * `skipped` result (the clone was busy) is neither. */
function settleResult(
  app: FastifyInstance,
  where: { projectId: number; hostId: string; cwd: string },
  result: FetchResult,
  failMsg: string,
): void {
  if (result.skipped) return;
  if (result.success) {
    recordFetchSuccess(where.hostId, where.cwd);
  } else if (result.timedOut) {
    const retryInMs = recordFetchTimeout(where.hostId, where.cwd);
    app.log.warn(
      { projectId: where.projectId, hostId: where.hostId, retryInMs },
      "git fetch timed out; retrying later with backoff",
    );
  } else {
    app.log.warn(
      { projectId: where.projectId, hostId: where.hostId, error: result.error },
      failMsg,
    );
  }
}

async function sweep(app: FastifyInstance) {
  const settings = getStoredSettings(app.db);
  const intervalSeconds = settings.sessions.gitAutoFetchIntervalSeconds;

  const projectRows = app.db
    .select()
    .from(projects)
    .where(sql`${projects.autoFetch} IS NOT false`)
    .all();

  const queue = projectRows.filter(
    (p) => p.autoFetch === true || (p.autoFetch === null && intervalSeconds > 0),
  );
  const tasks: Promise<void>[] = [];
  // Tasks are not awaited one after another: a clone that needs minutes must not
  // hold up the other projects. A project still being fetched is skipped.
  const worker = async () => {
    for (let p = queue.shift(); p; p = queue.shift()) {
      if (running.has(p.id)) continue;
      if (activeFetches >= MAX_PARALLEL_FETCHES) return;
      running.add(p.id);
      activeFetches++;
      try {
        await fetchProject(app, p);
      } catch (err) {
        app.log.error({ err, projectId: p.id }, "git fetch sweep failed for project");
      } finally {
        running.delete(p.id);
        activeFetches--;
      }
    }
  };
  // Counted once: each worker() shifts the queue as it starts, so a loop bound that
  // re-reads queue.length would start too few workers.
  const workers = Math.min(MAX_PARALLEL_FETCHES, queue.length);
  for (let i = 0; i < workers; i++) tasks.push(worker());
  await Promise.all(tasks);
}

async function fetchProject(app: FastifyInstance, project: typeof projects.$inferSelect) {
  // The clone is the resource, not the project — and the repair (issue
  // #1896) claims the same clone through the same registry, so a sweep
  // can never land inside a repair's fetch window.
  if (!isCloneBusy(project.hostId, project.cwd) && !isFetchBackedOff(project.hostId, project.cwd)) {
    markCloneBusy(project.hostId, project.cwd);
    try {
      const where = { projectId: project.id, hostId: project.hostId, cwd: project.cwd };
      if (project.hostId === LOCAL_HOST_ID) {
        settleResult(app, where, await runGitFetch(project.cwd), "git fetch failed");
      } else {
        const client = getRemoteHostClient(app, project.hostId);
        settleResult(app, where, await client.git.fetch(project.cwd), "git fetch failed");
      }
    } catch (err) {
      app.log.warn({ err, projectId: project.id, hostId: project.hostId }, "git fetch failed");
    } finally {
      releaseClone(project.hostId, project.cwd);
    }
  }
  await fetchManagedCheckouts(app, project);
}

/** Fetches the Mullion-managed checkouts of `project` on its OTHER hosts.
 * Only hostIds in `hostCwdsMeta.managed`: a user-mapped or auto-detected
 * entry is the user's own clone and is never touched. */
async function fetchManagedCheckouts(
  app: FastifyInstance,
  project: typeof projects.$inferSelect,
): Promise<void> {
  const managed = parseHostCwdsMeta(project.hostCwdsMeta).managed;
  if (managed.length === 0) return;
  const hostCwds = parseHostCwds(project.hostCwds);

  // Resolved lazily and once per project: a private repo needs a git-read token,
  // and it crosses only the signed channel to an agent.
  let token: string | undefined;
  let tokenResolved = false;
  const readToken = async () => {
    if (tokenResolved) return token;
    tokenResolved = true;
    try {
      const ref = await resolveRepoRef(app, project);
      token = ref ? ((await resolveGitHubToken(app, ref, "git-read")) ?? undefined) : undefined;
    } catch (err) {
      app.log.debug({ err, projectId: project.id }, "no read token for managed-checkout fetch");
    }
    return token;
  };

  for (const hostId of managed) {
    const cwd = hostCwds[hostId];
    if (!cwd || hostId === project.hostId) continue;
    if (hostId !== LOCAL_HOST_ID) {
      // An offline host is skipped quietly and retried on the next tick.
      if (app.hostHeartbeatTracker?.getHealth(hostId)?.status !== "online") {
        app.log.debug({ projectId: project.id, hostId }, "managed checkout host offline; skipping");
        continue;
      }
    }
    if (isCloneBusy(hostId, cwd) || isFetchBackedOff(hostId, cwd)) continue;
    markCloneBusy(hostId, cwd);
    try {
      const t = await readToken();
      const result =
        hostId === LOCAL_HOST_ID
          ? await runGitFetch(cwd, t)
          : await getRemoteHostClient(app, hostId).git.fetch(cwd, t);
      settleResult(
        app,
        { projectId: project.id, hostId, cwd },
        result,
        "git fetch failed (managed checkout)",
      );
    } catch (err) {
      if (isHostTransientError(err)) {
        app.log.debug(
          { projectId: project.id, hostId },
          "managed checkout host unreachable or busy",
        );
      } else {
        app.log.warn({ err, projectId: project.id, hostId }, "git fetch failed (managed checkout)");
      }
    } finally {
      releaseClone(hostId, cwd);
    }
  }
}

export const gitFetcherPlugin = fp(async (app: FastifyInstance) => {
  if (app.config.MULLION_ROLE !== "primary") return;

  function armTimer(intervalSeconds: number) {
    if (fetchTimer) clearInterval(fetchTimer);
    if (intervalSeconds <= 0) return;
    fetchTimer = setInterval(() => {
      runAsGitHubCaller("git-fetcher", () => sweep(app)).catch((err) => {
        app.log.error({ err }, "git fetch sweep failed");
      });
    }, intervalSeconds * 1000);
    fetchTimer.unref();
  }

  app.decorate("reconfigureGitFetcher", (intervalSeconds: number) => {
    armTimer(intervalSeconds);
  });

  app.addHook("onReady", async () => {
    const settings = getStoredSettings(app.db);
    armTimer(settings.sessions.gitAutoFetchIntervalSeconds);
  });

  app.addHook("onClose", () => {
    if (fetchTimer) clearInterval(fetchTimer);
    clearFetchBackoff();
  });
});

declare module "fastify" {
  interface FastifyInstance {
    reconfigureGitFetcher: (intervalSeconds: number) => void;
  }
}

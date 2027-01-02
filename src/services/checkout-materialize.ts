import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { projects } from "../db/schema.js";
import { MAX_HOST_CWDS } from "../shared/constants.js";
import { cloneHostCheckout } from "./host-git.js";
import { hostUpdatingReason, isHostHeld, startBackgroundHostStep } from "./host-holds.js";
import { getHostRow, LOCAL_HOST_ID } from "./host-registry.js";
import { addCheckout, projectCwdOnHost } from "./project-checkouts.js";
import { cloneNameFromRemote, cloneUrlFromRemote, warmProjectOriginUrl } from "./project-origin.js";
import { startSetupAfterClone } from "./setup-recipe.js";

// Lazy checkout materialization: clone a git project onto a host the first time
// something is placed there. A clone can take minutes, so it is a background
// job — never held inside an HTTP request or a Task Master claim tick. The job
// map is in memory (a restart forgets a running clone; the next placement just
// starts it again, and the clone endpoint reuses a finished checkout).
//
// After a successful clone, `runJob` starts the per-project setup recipe (#2245).

export type MaterializeState = "cloning" | "done" | "failed";

export interface MaterializeJob {
  projectId: number;
  hostId: string;
  state: MaterializeState;
  /** Set once `done`: the project's folder there. */
  cwd?: string;
  /** Set once `failed`. */
  reason?: string;
  detail?: string;
  /** Failed while the host was held for an update: not a failed attempt. */
  duringUpdate?: boolean;
  startedAt: number;
  finishedAt?: number;
}

/** How long a finished job stays readable (a polling launcher, a task tick). */
const FINISHED_TTL_MS = 10 * 60_000;
const MAX_JOBS = 500;

const jobs = new Map<string, MaterializeJob>();

function jobKey(projectId: number, hostId: string): string {
  return `${projectId}\0${hostId}`;
}

function prune(now: number): void {
  for (const [key, job] of jobs) {
    if (job.finishedAt !== undefined && now - job.finishedAt >= FINISHED_TTL_MS) jobs.delete(key);
  }
  while (jobs.size > MAX_JOBS) {
    const oldest = jobs.keys().next().value;
    if (oldest === undefined) break;
    jobs.delete(oldest);
  }
}

export function getMaterializeJob(projectId: number, hostId: string): MaterializeJob | undefined {
  prune(Date.now());
  return jobs.get(jobKey(projectId, hostId));
}

/** Drops a FAILED job and returns it, so a failure is reported to one caller once. */
export function takeFailedMaterialize(projectId: number, hostId: string): MaterializeJob | null {
  const job = jobs.get(jobKey(projectId, hostId));
  if (job?.state !== "failed") return null;
  jobs.delete(jobKey(projectId, hostId));
  return job.duringUpdate ? null : job;
}

export function clearMaterializeJobsForTests(): void {
  jobs.clear();
}

async function runJob(app: FastifyInstance, job: MaterializeJob): Promise<void> {
  const fail = (reason: string, detail: string): void => {
    job.state = "failed";
    job.reason = reason;
    job.detail = detail;
    // A forced update takes the host from under a running clone.
    job.duringUpdate = isHostHeld(job.hostId);
    job.finishedAt = Date.now();
    app.log.warn(
      { projectId: job.projectId, hostId: job.hostId, reason, detail },
      "[checkout-materialize] clone failed",
    );
  };
  try {
    const [project] = app.db.select().from(projects).where(eq(projects.id, job.projectId)).all();
    if (!project) return fail("failed", "the project no longer exists");
    const url = await warmProjectOriginUrl(app, project);
    const cloneUrl = url === null ? null : cloneUrlFromRemote(url);
    const name = url === null ? null : cloneNameFromRemote(url);
    if (cloneUrl === null || name === null) {
      return fail("failed", "the project has no git origin Mullion can clone over https");
    }
    const result = await cloneHostCheckout(app, job.hostId, { url: cloneUrl, name });
    if (!result.ok) {
      return fail(result.reason, `could not reach the host (${result.reason})`);
    }
    if (!result.value.ok) return fail(result.value.reason, result.value.detail);
    // A folder the user set while the clone ran wins: `written.cwd` is theirs.
    const written = addCheckout(app.db, job.projectId, job.hostId, result.value.cwd, "managed");
    if (!("cwd" in written)) {
      const detail =
        written.result === "limit"
          ? `a project can map at most ${MAX_HOST_CWDS} hosts`
          : "the project or the host no longer exists";
      return fail("failed", detail);
    }
    job.state = "done";
    job.cwd = written.cwd;
    job.finishedAt = Date.now();
    app.log.info(
      { projectId: job.projectId, hostId: job.hostId, cwd: written.cwd },
      "[checkout-materialize] checkout ready",
    );
    // Install dependencies in the fresh checkout; fire-and-forget, never fails the job.
    startSetupAfterClone(app, project, job.hostId, written.cwd);
  } catch (err) {
    fail("failed", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Starts the clone of `projectId` onto `hostId`, or joins the one already
 * running. A host the project already has a path on is `done` at once. On a
 * host held for an update nothing is started or stored: the returned job is
 * `failed` with reason `host-updating`. A running clone is a step the update
 * waits for. Never throws and never waits for the clone: poll
 * `getMaterializeJob`.
 */
export function startMaterialize(
  app: FastifyInstance,
  projectId: number,
  hostId: string,
): MaterializeJob {
  const key = jobKey(projectId, hostId);
  const [project] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();
  const now = Date.now();
  const existing = jobs.get(key);
  if (existing?.state === "cloning") return existing;
  const cwd = project ? projectCwdOnHost(app.db, project, hostId) : null;
  if (cwd !== null) {
    const done: MaterializeJob = {
      projectId,
      hostId,
      state: "done",
      cwd,
      startedAt: now,
      finishedAt: now,
    };
    jobs.set(key, done);
    return done;
  }
  const job: MaterializeJob = { projectId, hostId, state: "cloning", startedAt: now };
  if (!project) {
    job.state = "failed";
    job.reason = "failed";
    job.detail = "the project no longer exists";
    job.finishedAt = now;
    jobs.set(key, job);
    return job;
  }
  if (hostId !== LOCAL_HOST_ID && !getHostRow(app, hostId)) {
    job.state = "failed";
    job.reason = "failed";
    job.detail = `unknown host ${hostId}`;
    job.finishedAt = now;
    jobs.set(key, job);
    return job;
  }
  // Stored before the run starts, so a second caller joins it.
  jobs.set(key, job);
  if (!startBackgroundHostStep(hostId, "cloning", () => runJob(app, job))) {
    jobs.delete(key);
    const detail = hostUpdatingReason(getHostRow(app, hostId)?.name || hostId);
    return { ...job, state: "failed", reason: "host-updating", detail, finishedAt: now };
  }
  return job;
}

/** Words for a hold or a refusal that waits on a clone. */
export function describePreparing(hostId: string): string {
  return `preparing checkout on ${hostId}`;
}

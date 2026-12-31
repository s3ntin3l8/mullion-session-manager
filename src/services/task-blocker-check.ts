// Issue #2364 — the dependency gate task-start-check.ts asks, with the one
// GitHub read it may make.
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import type { DispatchTaskOutcome } from "./task-claim-types.js";
import { GitHubRateLimitError } from "./github-fetch.js";
import {
  getConfiguredAppId,
  getToken,
  hasTransientMintFailure,
  resolveGitHubToken,
} from "./github-integration.js";
import { resolveRepoRefResult } from "./host-git.js";
import {
  BLOCKED_HOLD_PREFIX,
  isBlockedHoldDetail,
  UNKNOWN_BLOCKERS_DETAIL,
} from "./task-blocked-hold.js";
import { dependencyGate, parseBlockedBy, refreshTaskBlockers } from "./task-dependencies.js";
import { broadcastTaskEvent } from "./task-events.js";

type Refusal = Extract<DispatchTaskOutcome, { ok: false }>;

export interface BlockerReads {
  /** The repository and token the caller already resolved. */
  known?: { owner: string; repo: string; token: string };
  /** Asked before a read; false keeps the stored answer (a per-sweep cap). */
  mayRead?: () => boolean;
}

// A blocked hold re-reads GitHub at most this often; the webhook refresh and
// the watcher's display pass keep the stored blockers current in between.
const BLOCKED_HOLD_RECHECK_MS = 5 * 60 * 1000;

// #4218 — a task whose blockers could not be read waits too, and is re-checked
// at most this often. Keyed per app, so a test's app never sees another's.
const UNKNOWN_BLOCKERS_RETRY_MS = 60 * 1000;
const unknownCheckedAt = new WeakMap<FastifyInstance, Map<number, number>>();

function blockedHoldDetail(blockedBy: string | null): string {
  const blockers = parseBlockedBy(blockedBy) ?? [];
  const names = blockers.map((b) => (b.number > 0 ? `#${b.number}` : b.title));
  return `${BLOCKED_HOLD_PREFIX}${names.join(", ")} to close`;
}

/** Writes a blocker hold's text on a claimed task; no give-up clock, no slot. */
function holdForBlockers(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  projectId: number,
  detail: string,
): Refusal {
  if (task.failureReason !== detail) {
    const written = app.db
      .update(tasks)
      .set({ failureReason: detail })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "claimed")))
      .run();
    if (written.changes > 0) {
      app.log.info({ taskId: task.id }, `task dispatch: ${detail} — holding the task`);
      broadcastTaskEvent({ taskId: task.id, projectId, kind: "dispatch", ts: Date.now() });
    }
  }
  return { ok: false, reason: "blocked-held", detail };
}

/**
 * Reads a task's blockers from GitHub. "impossible" means the project has no
 * repository or no token, so no later attempt can succeed either; "failed"
 * covers everything that may work next time.
 */
async function readBlockers(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect & { issueNumber: number },
  project: typeof projects.$inferSelect,
  known: BlockerReads["known"],
): Promise<"done" | "failed" | "impossible"> {
  try {
    let repo = known;
    if (!repo) {
      // With no GitHub connection at all, nothing needs to be asked of the host.
      if (getConfiguredAppId(app) === null && getToken(app) === null) return "impossible";
      const resolved = await resolveRepoRefResult(app, project);
      if (!resolved.ok) return "failed";
      if (!resolved.value) return "impossible";
      const token = await resolveGitHubToken(app, resolved.value);
      if (!token) return hasTransientMintFailure(resolved.value) ? "failed" : "impossible";
      repo = { ...resolved.value, token };
    }
    await refreshTaskBlockers(app, {
      taskId: task.id,
      projectId: project.id,
      issueNumber: task.issueNumber,
      dependencyCount: task.dependencyCount,
      ...repo,
    });
    return "done";
  } catch (err) {
    // The pause was logged once where it started (#4238).
    if (err instanceof GitHubRateLimitError) return "failed";
    app.log.warn({ err, taskId: task.id }, "task dispatch: blocker refresh failed");
    return "failed";
  }
}

/**
 * Issue #2364 — the dependency gate of a `ready` or queued task.
 * Returns a "blocked-held" outcome while the issue has an open blocker, else
 * null (it may start). Blockers that were never observed are read first;
 * while that fails the task is held too (#4218), retried once a minute, unless
 * it can never succeed (no repository or token), which dispatches with a warning.
 */
export async function blockedHold(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  reads: BlockerReads = {},
): Promise<Refusal | null> {
  let current = task;
  let gate = dependencyGate(current);
  const stale =
    current.blockedByCheckedAt === null ||
    Date.now() - current.blockedByCheckedAt.getTime() >= BLOCKED_HOLD_RECHECK_MS;
  // A queued task's unread blockers are read now, a `ready` one's once stale.
  const due = stale || (gate === "unresolved" && current.status === "claimed");
  if (gate !== "clear" && current.issueNumber !== null) {
    let attempts = unknownCheckedAt.get(app);
    if (!attempts) unknownCheckedAt.set(app, (attempts = new Map()));
    const lastFailed = attempts.get(task.id);
    const justFailed =
      gate === "unresolved" &&
      lastFailed !== undefined &&
      Date.now() - lastFailed < UNKNOWN_BLOCKERS_RETRY_MS;
    let read: Awaited<ReturnType<typeof readBlockers>> = "failed";
    if (due && !justFailed && reads.mayRead?.() !== false) {
      const issue = { ...current, issueNumber: current.issueNumber };
      read = await readBlockers(app, issue, project, reads.known);
      const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      if (row) current = row;
      gate = dependencyGate(current);
      if (gate === "unresolved" && read !== "impossible") attempts.set(task.id, Date.now());
      else attempts.delete(task.id);
    }
    if (gate === "unresolved") {
      if (read !== "impossible") {
        return holdForBlockers(app, task, project.id, UNKNOWN_BLOCKERS_DETAIL);
      }
      app.log.warn(
        { taskId: task.id },
        "task dispatch: blockers cannot be checked (no repository or token) — dispatching anyway",
      );
    }
  }
  if (gate === "blocked") {
    return holdForBlockers(app, task, project.id, blockedHoldDetail(current.blockedBy));
  }
  // Gate is clear (or can never be checked): drop a hold text left by an earlier
  // sweep. (Capacity and quota waits also start "Waiting for ", but they are not
  // this gate's to drop — task-worker-slots.ts, task-project-slots.ts,
  // task-review-cap.ts and task-runway-hold.ts own them.)
  if (task.failureReason && isBlockedHoldDetail(task.failureReason)) {
    app.db
      .update(tasks)
      .set({ failureReason: null })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "claimed")))
      .run();
    broadcastTaskEvent({
      taskId: task.id,
      projectId: project.id,
      kind: "dispatch",
      ts: Date.now(),
    });
  }
  return null;
}

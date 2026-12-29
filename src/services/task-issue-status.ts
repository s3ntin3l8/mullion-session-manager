// Mirrors a task's state onto its GitHub issue's status (GitHub's issue
// statuses, a preview feature: Backlog, Todo, In progress, In review, then
// Done / Not planned / Duplicate once closed). Labels and comments
// (task-github-sync.ts) are unchanged; this runs next to them.
//
// Two directions, deliberately asymmetric:
// - Mullion → GitHub, on every transition (a transition listener, so every
//   path that moves a task, from the board drag to the reconciler, is covered
//   without each one calling in). `done` and `failed` write nothing: closing
//   the issue is what makes GitHub show Done, and a failed task keeps its
//   last status.
// - GitHub → Mullion, only Backlog ↔ Todo, and only for a task no worker has
//   picked up yet: it acts like dragging the card on the Mullion board.
//   Any other change made on GitHub is left standing until the task's next
//   transition writes Mullion's status again.
//
// `tasks.githubStatusSeen` is the echo guard: the status Mullion last wrote
// or saw. A poll only treats a status as a human's move when it differs from
// that, so GitHub's default Backlog on a fresh issue never demotes a newly
// imported `ready` task, and Mullion's own write is never read back as one.
//
// Best effort, like the rest of the GitHub sync: a failure is logged, never
// thrown, and never recorded in `githubSyncError`. A repo without issue
// statuses (the preview is off, or a GHES without it) is remembered for an
// hour so it costs one GraphQL call per hour, not one per transition.
import type { FastifyInstance } from "fastify";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { projects, tasks } from "../db/schema.js";
import { githubGraphQL } from "./github-write.js";
import { resolveGitHubToken } from "./github-integration.js";
import { resolveRepoRef } from "./host-git.js";
import { isIssueUrl } from "./task-feature-hold.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import {
  recordTaskTransition,
  registerTaskTransitionListener,
  type TaskStatus,
} from "./task-state.js";

export type IssueStatusKey =
  "backlog" | "todo" | "in_progress" | "in_review" | "done" | "not_planned" | "duplicate";

/** A status as GitHub reports it: REST's `status` on an issue, or a GraphQL
 * `PlanningStatus` flattened to its category key. */
export interface IssueStatus {
  category: string;
  name: string;
}

/**
 * GitHub's categories are coarser than its statuses: In progress and In
 * review are both `started`, so the name tells them apart. A repo's statuses
 * are fixed today, but a `started` status whose name doesn't mention review
 * reads as In progress, the safe default.
 */
export function issueStatusKeyOf(status: IssueStatus): IssueStatusKey | null {
  switch (status.category) {
    case "backlog":
      return "backlog";
    case "planned":
      return "todo";
    case "started":
      return /review/i.test(status.name) ? "in_review" : "in_progress";
    case "completed":
      return "done";
    case "not_planned":
      return "not_planned";
    case "duplicate":
      return "duplicate";
    default:
      return null;
  }
}

/** The status an issue should show for a task in `status`; null where Mullion
 * leaves the status alone (see the header). */
export function desiredIssueStatusKey(status: TaskStatus): IssueStatusKey | null {
  switch (status) {
    case "backlog":
      return "backlog";
    case "ready":
      return "todo";
    case "claimed":
    case "in_progress":
      return "in_progress";
    case "reviewing":
      return "in_review";
    default:
      return null;
  }
}

/** The repo's status that stands for `key`: the first one with that key, so
 * In review falls back to In progress if a repo has no review status. */
export function pickIssueStatus<T extends IssueStatus>(
  statuses: readonly T[],
  key: IssueStatusKey,
): T | undefined {
  return (
    statuses.find((s) => issueStatusKeyOf(s) === key) ??
    (key === "in_review" ? statuses.find((s) => issueStatusKeyOf(s) === "in_progress") : undefined)
  );
}

const UNAVAILABLE_TTL_MS = 60 * 60_000;
const unavailableRepos = new Map<string, number>();

/** Test-only: the "no issue statuses here" memo is module-level. */
export function resetIssueStatusStateForTests(): void {
  unavailableRepos.clear();
  chains.clear();
  lastWriteAt.clear();
  lastFailureAt.clear();
}

function repoAvailable(repoKey: string): boolean {
  const until = unavailableRepos.get(repoKey);
  if (until === undefined) return true;
  if (Date.now() < until) return false;
  unavailableRepos.delete(repoKey);
  return true;
}

interface IssueStatusLookup {
  repository: {
    // Null when the repo has no issue statuses, or this token can't see them.
    planningStatuses: {
      nodes: Array<{ id: string; name: string; category: { key: string } }>;
    } | null;
    issue: { id: string; state: "OPEN" | "CLOSED"; status: { id: string } | null } | null;
  } | null;
}

/**
 * Sets the issue's status to the repo's status for `key`. Returns what the
 * issue shows afterwards (the key, also when it already showed it), or null
 * when nothing could be set: a repo without issue statuses, an issue that
 * isn't there, or a closed one (an open-category status would reopen it, and a
 * task whose issue a human closed mid-work is left alone). Throws on a GitHub
 * error.
 */
export async function setIssueStatus(
  token: string,
  owner: string,
  repo: string,
  issueNumber: number,
  key: IssueStatusKey,
): Promise<IssueStatusKey | null> {
  const repoKey = `${owner}/${repo}`.toLowerCase();
  if (!repoAvailable(repoKey)) return null;
  let lookup: IssueStatusLookup;
  try {
    lookup = await githubGraphQL<IssueStatusLookup>(
      token,
      `query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          planningStatuses(first: 50) { nodes { id name category { key } } }
          issue(number: $number) { id state status { id } }
        }
      }`,
      { owner, repo, number: issueNumber },
    );
  } catch (err) {
    // A schema without issue statuses fails the whole query ("Field
    // 'planningStatuses' doesn't exist"): pause the repo. Anything else (a
    // rate limit, a 502, a transferred issue) is one task's failure, backed
    // off per task by the caller rather than switching the repo off.
    if (err instanceof Error && /planningStatus/i.test(err.message)) {
      unavailableRepos.set(repoKey, Date.now() + UNAVAILABLE_TTL_MS);
    }
    throw err;
  }
  const statuses = (lookup.repository?.planningStatuses?.nodes ?? []).map((s) => ({
    id: s.id,
    name: s.name,
    category: s.category.key,
  }));
  if (statuses.length === 0) {
    unavailableRepos.set(repoKey, Date.now() + UNAVAILABLE_TTL_MS);
    return null;
  }
  const issue = lookup.repository?.issue;
  const target = pickIssueStatus(statuses, key);
  if (!issue || issue.state === "CLOSED" || !target) return null;
  if (issue.status?.id !== target.id) {
    await githubGraphQL(
      token,
      `mutation($issueId: ID!, $statusId: ID!) {
        setIssueStatus(input: { issueId: $issueId, statusId: $statusId }) { issue { id } }
      }`,
      { issueId: issue.id, statusId: target.id },
    );
  }
  return issueStatusKeyOf(target);
}

// One write at a time per task, each reading the task's status when it runs
// rather than the transition that queued it: a claim followed at once by
// in_progress would otherwise race two writes, and the older could land last.
const chains = new Map<number, Promise<void>>();
// When each task's status was last written or recorded, for
// reconcileIssueStatus's stale-snapshot check.
const lastWriteAt = new Map<number, number>();
// When each task's last write failed, so the poll doesn't retry it every tick
// (a token that can read but not set status would otherwise cost two calls
// per task per minute). A transition still tries at once.
const lastFailureAt = new Map<number, number>();
const FAILURE_BACKOFF_MS = 15 * 60_000;
// GitHub's issue list can lag a GraphQL write by a little; a status older
// than this past Mullion's write could still be the pre-write one.
const REST_LAG_GRACE_MS = 2 * 60_000;

// Test files build many short-lived apps against one database, so a write
// queued by one must not run after it closes and touch a later app's rows.
const closedApps = new WeakSet<FastifyInstance>();

/** Call once per app from buildApp, before it starts (`addHook` throws after),
 * like registerDispatchCleanup. */
export function registerIssueStatusCleanup(app: FastifyInstance): void {
  app.addHook("onClose", () => {
    closedApps.add(app);
  });
}

/**
 * Brings the issue's status in line with the task's current status. Skipped
 * when `githubStatusSeen` already says the issue shows it, unless `force`
 * (the poll saw it showing something else). Never throws; the returned
 * promise is for tests.
 */
export function queueIssueStatusSync(
  app: FastifyInstance,
  taskId: number,
  force = false,
): Promise<void> {
  if (closedApps.has(app)) return Promise.resolve();
  const prev = chains.get(taskId) ?? Promise.resolve();
  const next = prev
    .then(() => syncIssueStatusNow(app, taskId, force))
    .catch((err: unknown) => {
      lastFailureAt.set(taskId, Date.now());
      app.log.warn(
        { taskId, err },
        "[task-issue-status] could not set the GitHub issue status; the task is unaffected",
      );
    })
    .finally(() => {
      if (chains.get(taskId) === next) chains.delete(taskId);
    });
  chains.set(taskId, next);
  return next;
}

async function syncIssueStatusNow(
  app: FastifyInstance,
  taskId: number,
  force: boolean,
): Promise<void> {
  if (closedApps.has(app)) return;
  const task = app.db
    .select({
      projectId: tasks.projectId,
      status: tasks.status,
      issueNumber: tasks.issueNumber,
      githubStatusSeen: tasks.githubStatusSeen,
      cwd: projects.cwd,
      hostId: projects.hostId,
      projectCreatedAt: projects.createdAt,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
    .get();
  if (!task || task.issueNumber === null) return;
  const desired = desiredIssueStatusKey(task.status as TaskStatus);
  if (desired === null || (!force && desired === task.githubStatusSeen)) return;
  const repoRef = await resolveRepoRef(app, {
    cwd: task.cwd,
    hostId: task.hostId || LOCAL_HOST_ID,
  });
  if (!repoRef) return;
  if (await olderProjectTracksIssue(app, taskId, task, repoRef)) return;
  const token = await resolveGitHubToken(app, repoRef);
  if (!token) return;
  const shown = await setIssueStatus(token, repoRef.owner, repoRef.repo, task.issueNumber, desired);
  if (shown === null || closedApps.has(app)) return;
  // Recorded only while the task still wants it; a transition that landed
  // meanwhile queued its own write behind this one.
  app.db
    .update(tasks)
    .set({ githubStatusSeen: shown })
    .where(and(eq(tasks.id, taskId), eq(tasks.status, task.status)))
    .run();
  lastWriteAt.set(taskId, Date.now());
}

/**
 * #2233: when several projects share a repo, the oldest imports its issues,
 * but a younger one can still hold a task for the same issue from before.
 * Only the oldest project's task speaks for the issue's status; otherwise
 * the two would overwrite each other, and the owner's poll would read the
 * other's write as a human's move. Only duplicates cost a repo resolution.
 */
async function olderProjectTracksIssue(
  app: FastifyInstance,
  taskId: number,
  task: { projectId: number; issueNumber: number | null; projectCreatedAt: Date },
  repoRef: { owner: string; repo: string },
): Promise<boolean> {
  const others = app.db
    .select({
      projectId: projects.id,
      cwd: projects.cwd,
      hostId: projects.hostId,
      createdAt: projects.createdAt,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.issueNumber, task.issueNumber!), ne(tasks.id, taskId)))
    .all()
    .filter(
      (o) =>
        o.projectId !== task.projectId &&
        (o.createdAt < task.projectCreatedAt ||
          (o.createdAt.getTime() === task.projectCreatedAt.getTime() &&
            o.projectId < task.projectId)),
    );
  const mine = `${repoRef.owner}/${repoRef.repo}`.toLowerCase();
  for (const other of others) {
    const ref = await resolveRepoRef(app, {
      cwd: other.cwd,
      hostId: other.hostId || LOCAL_HOST_ID,
    });
    if (ref && `${ref.owner}/${ref.repo}`.toLowerCase() === mine) return true;
  }
  return false;
}

/**
 * #4854 — a feature build's write to a sub-issue, which need not have a task.
 * A null `key` takes it out of review: to the status of its own task, else to
 * Backlog. Its task, if any, records the write, so that the poll does not read
 * it as a person's move; the task itself is not changed.
 */
export function queueSubIssueStatus(
  app: FastifyInstance,
  issue: { token: string; repo: string; number: number; projectId: number },
  key: IssueStatusKey | null,
): Promise<void> {
  const own = app.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.issueNumber, issue.number), isNull(tasks.supersededAt)))
    .all()
    .filter((t) => isIssueUrl(t.htmlUrl, issue.repo, issue.number));
  const lead = own.find((t) => t.projectId === issue.projectId) ?? own[0];
  const write = async () => {
    if (closedApps.has(app)) return;
    const status = lead && app.db.select().from(tasks).where(eq(tasks.id, lead.id)).get()?.status;
    const theirs = status ? desiredIssueStatusKey(status as TaskStatus) : null;
    const wanted = key ?? theirs ?? "backlog";
    const [owner, repo] = issue.repo.split("/") as [string, string];
    const shown = await setIssueStatus(issue.token, owner, repo, issue.number, wanted);
    if (shown === null || !lead || closedApps.has(app)) return;
    const ids = own.map((t) => t.id);
    app.db.update(tasks).set({ githubStatusSeen: shown }).where(inArray(tasks.id, ids)).run();
    for (const id of ids) lastWriteAt.set(id, Date.now());
  };
  if (!lead) return write();
  // In the task's own chain, behind a write one of its transitions queued.
  const next = (chains.get(lead.id) ?? Promise.resolve()).then(write);
  const settled = next
    .catch(() => {})
    .finally(() => {
      if (chains.get(lead.id) === settled) chains.delete(lead.id);
    });
  chains.set(lead.id, settled);
  return next;
}

registerTaskTransitionListener((app, { taskId, to }) => {
  if (desiredIssueStatusKey(to) !== null) void queueIssueStatusSync(app, taskId);
  else if (to === "done") {
    // Usually the last move, but done -> reviewing is legal (a red check after
    // approve). Dropping these is still safe: the next write re-seeds them, and
    // `chains` covers a write in flight.
    lastWriteAt.delete(taskId);
    lastFailureAt.delete(taskId);
  }
});

/**
 * The GitHub → Mullion half, for one issue a poll just saw; call after
 * `upsertIssueTask`.
 * - `status` is the issue's status, null when it has none yet (common: GitHub
 *   gives one to some new issues, not all).
 * - `trusted` is the issue author's standing (task-trust.ts): an untrusted
 *   author's task never moves this way, the same as its import.
 * - `observedAt` is when the issue list was fetched. A write since then makes
 *   the snapshot stale: its status predates Mullion's own write, so it must
 *   not read as a human's move (a board drag would otherwise be undone).
 */
export function reconcileIssueStatus(
  app: FastifyInstance,
  projectId: number,
  repoRef: { owner: string; repo: string },
  issueNumber: number,
  status: IssueStatus | null,
  trusted: boolean,
  observedAt: number,
): void {
  // No GraphQL lookup (and, for a remote host, no repo resolution) per task
  // per tick for a repo already known to lack issue statuses.
  if (!repoAvailable(`${repoRef.owner}/${repoRef.repo}`.toLowerCase())) return;
  const observed = status ? issueStatusKeyOf(status) : null;
  if (status && observed === null) return; // a category this code doesn't know
  const row = app.db
    .select({
      id: tasks.id,
      status: tasks.status,
      githubStatusSeen: tasks.githubStatusSeen,
      sessionId: tasks.sessionId,
      archivedAt: tasks.archivedAt,
      proposalState: tasks.proposalState,
    })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, issueNumber)))
    .get();
  if (!row || row.archivedAt !== null) return;
  const desired = desiredIssueStatusKey(row.status as TaskStatus);

  // First sight (an import, a task from before this sync) or an issue with no
  // status at all: what GitHub shows is its default, not anyone's choice.
  if (observed === null || row.githubStatusSeen === null) {
    if (desired !== null && observed !== desired) {
      const failedAt = lastFailureAt.get(row.id);
      if (failedAt === undefined || Date.now() - failedAt >= FAILURE_BACKOFF_MS) {
        void queueIssueStatusSync(app, row.id, true);
      }
    } else if (observed !== null) recordSeen(app, row.id, observed);
    return;
  }
  if (observed === row.githubStatusSeen) return;

  // Changed on GitHub since Mullion last wrote or saw it: a human's move.
  if (chains.has(row.id) || (lastWriteAt.get(row.id) ?? 0) >= observedAt - REST_LAG_GRACE_MS) {
    return;
  }
  const to: TaskStatus | null =
    observed === "todo" ? "ready" : observed === "backlog" ? "backlog" : null;
  if (
    trusted &&
    to !== null &&
    to !== row.status &&
    (row.status === "backlog" || row.status === "ready") &&
    row.sessionId === null &&
    // A proposal waits for a human Approve, like the board drag's 409.
    row.proposalState !== "proposed"
  ) {
    const moved = app.db
      .update(tasks)
      .set({ status: to, githubStatusSeen: observed })
      .where(and(eq(tasks.id, row.id), eq(tasks.status, row.status), isNull(tasks.sessionId)))
      .run();
    if (moved.changes > 0) {
      recordTaskTransition(app, {
        taskId: row.id,
        projectId,
        from: row.status as TaskStatus,
        to,
        via: "github-issue-status",
        context: { issueNumber },
      });
      return;
    }
  }
  // Any other change is left standing and only remembered; the task's next
  // transition writes Mullion's status again.
  recordSeen(app, row.id, observed);
}

function recordSeen(app: FastifyInstance, taskId: number, key: IssueStatusKey): void {
  app.db.update(tasks).set({ githubStatusSeen: key }).where(eq(tasks.id, taskId)).run();
}

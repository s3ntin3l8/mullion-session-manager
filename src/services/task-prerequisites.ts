// #4218 — what a task still waits for: its open blockers, their blockers, and so
// on, matched to Mullion's own tasks, prerequisites first.
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import type {
  TaskPrerequisite,
  TaskPrerequisiteList,
  TaskPrerequisiteState,
} from "../shared/types.js";
import {
  dependencyGate,
  parseBlockedBy,
  refreshTaskBlockers,
  type StoredBlocker,
} from "./task-dependencies.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveGitHubToken } from "./github-integration.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { commandSupportsSeed, resolveAgentCommand } from "./task-agent-resolve.js";
import { proposalBlocksRun } from "./task-proposal.js";
import { getStoredSettings } from "./settings.js";
import { isParkResume } from "./task-file-overlap.js";

export const MAX_PREREQUISITES = 50;
const MAX_REFRESHES = 10;
// A batch gets each task's own limits, up to these totals.
const MAX_BATCH_PREREQUISITES = 500;
const MAX_BATCH_REFRESHES = 100;

type TaskRecord = typeof tasks.$inferSelect;
type ProjectRecord = typeof projects.$inferSelect;

// Which task stands for an issue when several projects track it: the one that
// is furthest towards running.
const STATUS_PREFERENCE = [
  "in_progress",
  "reviewing",
  "claimed",
  "ready",
  "backlog",
  "done",
  "failed",
  "cancelled",
];

const blockerKey = (b: StoredBlocker) => `${b.owner}/${b.repo}#${b.number}`.toLowerCase();

function classify(
  app: FastifyInstance,
  task: TaskRecord,
  project: ProjectRecord,
): { state: TaskPrerequisiteState; reason: string | null } {
  const unavailable = (reason: string) => ({ state: "unavailable" as const, reason });
  switch (task.status) {
    case "claimed":
    case "in_progress":
    case "reviewing":
      return { state: "underway", reason: null };
    case "failed":
      return unavailable("The task failed");
    case "cancelled":
      return unavailable("The task was cancelled");
    case "done":
      return unavailable("The task is done, but the issue is still open");
  }
  if (proposalBlocksRun(task)) return unavailable("A proposal waiting for approval");
  if (task.status === "backlog") return { state: "backlog", reason: null };
  if (task.queuedAt !== null || task.resumeQueued) return { state: "underway", reason: null };
  // Would the auto-claim sweep take it without help? (dispatchQueuedTasks)
  const resumesPark = isParkResume(task);
  const paused = getStoredSettings(app.db).taskMaster.autoClaimPaused;
  const automatic =
    project.autoClaim !== false &&
    (!paused || resumesPark) &&
    commandSupportsSeed(
      resolveAgentCommand(app, {
        taskAgent: task.agent,
        issueBody: task.body,
        projectDefaultAgent: project.defaultAgent,
      }),
    );
  return { state: automatic ? "automatic" : "queueable", reason: null };
}

/** Null when there is no such task. */
export async function listTaskPrerequisites(
  app: FastifyInstance,
  taskId: number,
): Promise<TaskPrerequisiteList | null> {
  const [root] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  return root ? walkPrerequisites(app, [root]) : null;
}

/**
 * The merged list for several tasks (a batch claim): each prerequisite once, in
 * run order, without the tasks asked about. Unknown ids are ignored.
 */
export async function listPrerequisitesOfTasks(
  app: FastifyInstance,
  taskIds: readonly number[],
): Promise<TaskPrerequisiteList> {
  const rows = app.db
    .select()
    .from(tasks)
    .where(inArray(tasks.id, [...taskIds]))
    .all();
  const byId = new Map(rows.map((r) => [r.id, r]));
  return walkPrerequisites(
    app,
    taskIds.flatMap((id) => byId.get(id) ?? []),
  );
}

async function walkPrerequisites(
  app: FastifyInstance,
  roots: readonly TaskRecord[],
): Promise<TaskPrerequisiteList> {
  const projectRows = new Map(
    app.db
      .select()
      .from(projects)
      .all()
      .map((p) => [p.id, p]),
  );
  const repoRefs = new Map<number, Promise<GitHubRepoRef | null>>();
  const repoRefOf = (project: ProjectRecord) => {
    let ref = repoRefs.get(project.id);
    if (!ref) {
      ref = resolveRepoRef(app, project).catch(() => null);
      repoRefs.set(project.id, ref);
    }
    return ref;
  };

  const maxListed = Math.min(MAX_PREREQUISITES * roots.length, MAX_BATCH_PREREQUISITES);
  const maxRefreshes = Math.min(MAX_REFRESHES * roots.length, MAX_BATCH_REFRESHES);
  let refreshes = 0;
  /** The task's open blockers, read from GitHub first if never observed. */
  async function blockersOf(
    task: TaskRecord,
  ): Promise<{ blockers: StoredBlocker[]; unknown: boolean }> {
    let row = task;
    const project = projectRows.get(row.projectId);
    if (dependencyGate(row) === "unresolved" && refreshes < maxRefreshes && project) {
      const ref = await repoRefOf(project);
      const token = ref ? await resolveGitHubToken(app, ref).catch(() => null) : null;
      if (ref && token && row.issueNumber !== null) {
        refreshes++;
        await refreshTaskBlockers(app, {
          taskId: row.id,
          projectId: project.id,
          owner: ref.owner,
          repo: ref.repo,
          issueNumber: row.issueNumber,
          dependencyCount: row.dependencyCount,
          token,
        });
        [row = row] = app.db.select().from(tasks).where(eq(tasks.id, row.id)).all();
      }
    }
    const gate = dependencyGate(row);
    return {
      blockers: gate === "blocked" ? (parseBlockedBy(row.blockedBy) ?? []) : [],
      unknown: gate === "unresolved",
    };
  }

  async function findTask(blocker: StoredBlocker, preferProject: number) {
    if (blocker.number <= 0) return undefined;
    const candidates = app.db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.issueNumber, blocker.number),
          isNull(tasks.archivedAt),
          isNull(tasks.supersededAt),
        ),
      )
      .all();
    const matches: TaskRecord[] = [];
    for (const task of candidates) {
      const project = projectRows.get(task.projectId);
      if (!project) continue;
      const ref = await repoRefOf(project);
      if (!ref) continue;
      if (`${ref.owner}/${ref.repo}#${blocker.number}`.toLowerCase() === blockerKey(blocker)) {
        matches.push(task);
      }
    }
    const rank = (t: TaskRecord) =>
      STATUS_PREFERENCE.indexOf(t.status) * 2 + (t.projectId === preferProject ? 0 : 1);
    return matches.sort((a, b) => rank(a) - rank(b) || a.id - b.id)[0];
  }

  const rootIds = new Set(roots.map((r) => r.id));
  const walked = new Set<number>();
  // Requested tasks met on the way: walked through, never listed.
  const requested = new Set<string>();
  const seen = new Set<string>();
  const entries: TaskPrerequisite[] = [];
  let truncated = false;

  /** Appends `blockers` and theirs, deepest first. Returns what they are. */
  async function walk(blockers: StoredBlocker[], projectId: number): Promise<void> {
    for (const blocker of blockers) {
      const key = blockerKey(blocker);
      if (seen.has(key)) continue;
      const task = await findTask(blocker, projectId);
      // A task that was asked about is no prerequisite of the request. What it
      // waits for still is, and comes before what waits for it. One already
      // being walked is a cycle back to it.
      if (task && rootIds.has(task.id)) {
        requested.add(key);
        if (!walked.has(task.id)) await walkRoot(task);
        continue;
      }
      if (seen.size >= maxListed) {
        truncated = true;
        return;
      }
      seen.add(key);
      const project = task ? projectRows.get(task.projectId) : undefined;
      let own: StoredBlocker[] = [];
      let unknown = false;
      if (task) {
        const read = await blockersOf(task);
        own = read.blockers;
        unknown = read.unknown;
        await walk(own, task.projectId);
      }
      entries.push({
        key,
        issueNumber: blocker.number,
        title: task?.title ?? blocker.title,
        htmlUrl: task?.htmlUrl ?? blocker.htmlUrl,
        projectId: project?.id ?? null,
        projectName: project?.name ?? null,
        taskId: task?.id ?? null,
        waitsFor: own.map((b) => ({ key: blockerKey(b), issueNumber: b.number })),
        blockersUnknown: unknown,
        ...(task && project
          ? classify(app, task, project)
          : {
              state: "unavailable" as const,
              reason: blocker.number > 0 ? "No task for this issue" : blocker.title,
            }),
      });
    }
  }

  let blockersUnknown = false;
  async function walkRoot(root: TaskRecord): Promise<void> {
    walked.add(root.id);
    const own = await blockersOf(root);
    blockersUnknown ||= own.unknown;
    await walk(own.blockers, root.projectId);
  }

  for (const root of roots) {
    if (!walked.has(root.id)) await walkRoot(root);
  }
  // A batch keeps the edges to the requested tasks: they order the claims.
  const listed = new Set(entries.map((e) => e.key));
  if (roots.length > 1) for (const key of requested) listed.add(key);
  return {
    prerequisites: entries.map((e) => ({
      ...e,
      waitsFor: e.waitsFor.filter((w) => listed.has(w.key)),
    })),
    truncated,
    blockersUnknown,
  };
}

// #4619 — starting and ending a feature build: one task that builds a whole
// epic. People only (routes/task-batch-routes.ts); task-feature-hold.ts holds
// the sub-issues.
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { parseParentIssueUrl } from "./github.js";
import { fetchAllPages } from "./github-pagination.js";
import { githubRequest } from "./github-request.js";
import { addLabels } from "./github-write.js";
import { resolveGitHubToken } from "./github-integration.js";
import { resolveRepoRef } from "./host-git.js";
import { proposalBlocksRun } from "./task-proposal.js";
import { isTrustedAuthor, resolveTrustedLogins } from "./task-trust.js";
import { isIssueUrl } from "./task-feature-hold.js";
import { noteFeatureBuildStopped } from "./task-feature-sub-issues.js";
import { upsertIssueTask } from "./task-watcher.js";
import { enqueueTask } from "./task-claim.js";
import { unclaimTask } from "./task-unclaim.js";
import { recordTaskTransition } from "./task-state.js";
import { nextBoardOrder } from "./task-store.js";
import { broadcastTaskEvent } from "./task-events.js";

export type FeatureModeOutcome =
  | { ok: true; taskId: number }
  | { ok: false; reason: "not-found" | "refused" | "github"; detail: string };

type Db = Pick<FastifyInstance["db"], "select">;
type Task = typeof tasks.$inferSelect;

interface RawIssue {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  state: string;
  pull_request?: unknown;
  user?: { login: string } | null;
  author_association?: string;
  parent_issue_url?: string | null;
  sub_issues_summary?: { total?: number; completed?: number } | null;
  issue_dependencies_summary?: { total_blocked_by?: number } | null;
}

const BUSY_STATUSES = ["claimed", "in_progress", "reviewing"];

const refused = (detail: string) => ({ ok: false, reason: "refused", detail }) as const;

/** The epic's task, if there is one. A superseded copy is never it. */
function findEpicTask(db: Db, repo: string, number: number): Task | undefined {
  const found = db
    .select()
    .from(tasks)
    .where(and(eq(tasks.issueNumber, number), isNull(tasks.supersededAt)))
    .all()
    .filter((t) => isIssueUrl(t.htmlUrl, repo, number));
  return (
    found.find((t) => t.featureMode) ?? found.find((t) => t.archivedAt === null) ?? found.at(0)
  );
}

/** The tasks of the epic's direct sub-issues, by stored parent or by issue page. */
function subIssueTasks(
  repo: string,
  number: number,
  urls: readonly string[],
): ReturnType<typeof or> {
  return or(
    and(
      eq(tasks.parentIssueNumber, number),
      sql`lower(${tasks.parentIssueRepo}) = ${repo.toLowerCase()}`,
    ),
    inArray(
      sql`lower(${tasks.htmlUrl})`,
      urls.map((u) => u.toLowerCase()),
    ),
  );
}

/** Why the epic cannot start as a feature build now, going by the database. */
function refusal(
  db: Db,
  repo: string,
  number: number,
  urls: readonly string[],
): ReturnType<typeof refused> | null {
  const epic = findEpicTask(db, repo, number);
  if (epic?.featureMode) return refused(`#${number} is already in feature mode`);
  if (epic) {
    if (epic.status !== "backlog" && epic.status !== "ready") {
      return refused(`The task of #${number} is ${epic.status}; it must be in Backlog or Ready`);
    }
    if (proposalBlocksRun(epic)) {
      return refused(`The task of #${number} was filed by Mullion and needs a human Approve first`);
    }
  }
  const busy = db
    .select({ id: tasks.id, issueNumber: tasks.issueNumber })
    .from(tasks)
    .where(and(subIssueTasks(repo, number, urls), inArray(tasks.status, BUSY_STATUSES)))
    .all();
  if (busy.length === 0) return null;
  const names = busy.map((t) => `#${t.issueNumber ?? t.id}`).join(", ");
  return refused(`Sub-issues are already being worked on: ${names}`);
}

/** The project the epic belongs to: its task's, else the first one on the repo. */
async function findProject(app: FastifyInstance, repo: string, number: number) {
  const epic = findEpicTask(app.db, repo, number);
  const all = app.db.select().from(projects).orderBy(projects.id).all();
  const ordered = epic ? all.filter((p) => p.id === epic.projectId) : all;
  for (const project of ordered) {
    const ref = await resolveRepoRef(app, project);
    if (ref && `${ref.owner}/${ref.repo}`.toLowerCase() === repo.toLowerCase()) {
      return { project, ref };
    }
  }
  return null;
}

export async function startFeatureBuild(
  app: FastifyInstance,
  repo: string,
  number: number,
): Promise<FeatureModeOutcome> {
  const found = await findProject(app, repo, number);
  if (!found) {
    return { ok: false, reason: "not-found", detail: `No project is connected to ${repo}` };
  }
  const { project, ref } = found;
  const token = await resolveGitHubToken(app, ref);
  if (!token) return { ok: false, reason: "github", detail: "No GitHub token available" };

  const get = <T>(path: string) => githubRequest<T>(token, ref.owner, ref.repo, "GET", path);
  let issue: RawIssue;
  let subIssues: RawIssue[];
  try {
    issue = await get<RawIssue>(`/issues/${number}`);
    subIssues = await fetchAllPages<RawIssue>(
      (page) => get<RawIssue[]>(`/issues/${number}/sub_issues?per_page=100&page=${page}`),
      { pageSize: 100, maxPages: 10 },
    );
  } catch (err) {
    app.log.warn({ err, repo, number }, "feature mode: could not read the epic");
    return { ok: false, reason: "github", detail: `Could not read ${repo}#${number} from GitHub` };
  }
  if (issue.pull_request) return refused(`#${number} is a pull request, not an epic`);
  if (issue.state === "closed") return refused(`#${number} is closed`);
  const open = subIssues.filter((s) => s.state === "open");
  if (open.length === 0) return refused(`#${number} has no open sub-issue`);
  const urls = subIssues.map((s) => s.html_url);

  const early = refusal(app.db, repo, number, urls);
  if (early) return early;

  if (!findEpicTask(app.db, repo, number)) {
    const author = issue.user?.login ?? null;
    if (!isTrustedAuthor(issue.author_association, author, resolveTrustedLogins(app))) {
      return refused(`The author of #${number} is not trusted by Task Master`);
    }
    // Before any write: a failure here must leave nothing held.
    try {
      await addLabels(token, ref.owner, ref.repo, number, [app.config.MULLION_TASK_LABEL]);
    } catch (err) {
      app.log.warn({ err, repo, number }, "feature mode: could not add the task label");
      return { ok: false, reason: "github", detail: `Could not add the task label to #${number}` };
    }
    upsertIssueTask(app, project.id, {
      number,
      title: issue.title,
      body: issue.body ?? null,
      htmlUrl: issue.html_url,
      authorLogin: author,
      authorAssociation: issue.author_association,
      dependencyCount: issue.issue_dependencies_summary?.total_blocked_by,
      parent: parseParentIssueUrl(issue.parent_issue_url),
      subIssues: { total: subIssues.length, completed: subIssues.length - open.length },
    });
  }

  // One transaction with the checks repeated: a sub-issue claimed meanwhile
  // refuses the start, and one claimed afterwards sees the flag.
  const marked = app.db.transaction((tx) => {
    const late = refusal(tx, repo, number, urls);
    if (late) return late;
    const epic = findEpicTask(tx, repo, number);
    if (!epic) return refused(`No task could be created for #${number}`);
    // A task ingested by a webhook, or linked since the last poll, has no
    // parent stored yet; the hold reads it.
    tx.update(tasks)
      .set({ parentIssueRepo: `${ref.owner}/${ref.repo}`, parentIssueNumber: number })
      .where(
        inArray(
          sql`lower(${tasks.htmlUrl})`,
          urls.map((u) => u.toLowerCase()),
        ),
      )
      .run();
    tx.update(tasks)
      .set({
        featureMode: true,
        subIssueTotal: subIssues.length,
        subIssueCompleted: subIssues.length - open.length,
        ...(epic.status === "backlog"
          ? { status: "ready", boardOrder: nextBoardOrder(tx, "ready") }
          : {}),
      })
      .where(eq(tasks.id, epic.id))
      .run();
    return { ok: true, epic } as const;
  });
  if (!marked.ok) return marked;
  const { epic } = marked;
  if (epic.status === "backlog") {
    recordTaskTransition(app, {
      taskId: epic.id,
      projectId: epic.projectId,
      from: "backlog",
      to: "ready",
      via: "feature-mode",
    });
  }

  // No await since the transaction, so no sweep can take the task first.
  const queued = await enqueueTask(app, epic.id, { auto: false });
  if (!queued.ok) {
    release(app, epic.id);
    return refused(queued.detail ?? queued.reason);
  }
  return { ok: true, taskId: epic.id };
}

/** Clears the flag and parks an unstarted epic task, so no worker takes it alone. */
function release(app: FastifyInstance, taskId: number): void {
  const parked = app.db.transaction((tx) => {
    tx.update(tasks).set({ featureMode: false }).where(eq(tasks.id, taskId)).run();
    return tx
      .update(tasks)
      .set({ status: "backlog", boardOrder: nextBoardOrder(tx, "backlog") })
      .where(and(eq(tasks.id, taskId), eq(tasks.status, "ready"), isNull(tasks.sessionId)))
      .returning()
      .all();
  });
  const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  if (!task) return;
  if (parked.length > 0) {
    recordTaskTransition(app, {
      taskId,
      projectId: task.projectId,
      from: "ready",
      to: "backlog",
      via: "feature-mode-ended",
    });
  } else {
    broadcastTaskEvent({ taskId, projectId: task.projectId, kind: "queue", ts: Date.now() });
  }
}

/** Ends the feature build of an epic whose task is not running. */
export function stopFeatureBuild(
  app: FastifyInstance,
  repo: string,
  number: number,
): FeatureModeOutcome {
  const epic = findEpicTask(app.db, repo, number);
  if (!epic?.featureMode) {
    return { ok: false, reason: "not-found", detail: `#${number} is not in feature mode` };
  }
  const running =
    epic.status === "in_progress" ||
    epic.status === "reviewing" ||
    (epic.status === "claimed" && epic.sessionId !== null);
  if (running) return refused(`The feature build of #${number} is running (${epic.status})`);
  if (epic.status === "claimed") {
    const unclaimed = unclaimTask(app, epic.id);
    if (!unclaimed.ok) return refused(`The feature build of #${number} has just started`);
  }
  release(app, epic.id);
  noteFeatureBuildStopped(app, epic);
  return { ok: true, taskId: epic.id };
}

// Issue #4170 — follow-up issues a Task Master worker files. The `gh` wrapper
// reports each created issue over the worker session's hook socket
// (recordCreatedIssue); the watcher's ingest links it to the filing task
// (linkFollowUp) and, with `taskMaster.autoApproveFollowUps` on, approves it.
import type { FastifyInstance } from "fastify";
import { and, eq, inArray, lt } from "drizzle-orm";
import { projects, taskIssueOrigins, tasks } from "../db/schema.js";
import { readSceneNames } from "../cli/scene-names.mjs";
import { LOCAL_HOST_ID } from "./host-registry.js";
import type { TaskIssue } from "./github.js";
import { hasManualDirective } from "./issue-body-directives.js";
import { lintIssue } from "./issue-lint.js";
import { getStoredSettings } from "./settings.js";
import {
  AUTO_APPROVED_FOLLOW_UP,
  AUTO_APPROVED_NIT_SWEEP,
  approveProposal,
} from "./task-proposal-approve.js";
import { ACTIVE_TASK_STATUSES } from "./task-state.js";

// How far apart GitHub's `created_at` and the report may be. The report follows
// `gh issue create` at once, so this is clock skew plus slack. It is what stops
// a worker claiming an older issue (someone else's proposal) as its follow-up.
const REPORT_BEFORE_CREATED_MS = 2 * 60 * 1000;
const REPORT_AFTER_CREATED_MS = 10 * 60 * 1000;
// A report whose issue never gets ingested (no task label) is dropped after this.
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

const issueKey = (url: string) => url.toLowerCase().replace(/\/+$/, "");

/** A session says it created `url`. Recorded only when that session is the
 * worker of a running task; the session id comes from the hook handshake, so a
 * session can only ever name its own task. The first report of a URL wins. */
export function recordCreatedIssue(app: FastifyInstance, sessionId: string, url: string): void {
  // An agent-role process has no database (remote hosts are not supported).
  if (!app.db) return;
  const task = app.db
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(eq(tasks.sessionId, Number(sessionId)), inArray(tasks.status, [...ACTIVE_TASK_STATUSES])),
    )
    .get();
  if (!task) return;
  app.db
    .delete(taskIssueOrigins)
    .where(lt(taskIssueOrigins.reportedAt, new Date(Date.now() - PENDING_TTL_MS)))
    .run();
  app.db
    .insert(taskIssueOrigins)
    .values({ issueUrl: issueKey(url), originTaskId: task.id, reportedAt: new Date() })
    .onConflictDoNothing()
    .run();
}

function lintErrors(app: FastifyInstance, projectId: number, issue: TaskIssue) {
  const project = app.db
    .select({ cwd: projects.cwd, hostId: projects.hostId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const taskLabel = app.config.MULLION_TASK_LABEL;
  return lintIssue(
    // Ingest only ever sees labeled issues.
    { title: issue.title, body: issue.body ?? "", labels: [taskLabel] },
    {
      taskLabel,
      // Only a local checkout can be read here.
      sceneNames: project?.hostId === LOCAL_HOST_ID ? readSceneNames(project.cwd) : undefined,
    },
  ).filter((finding) => finding.severity === "error");
}

/** The origin task was written or approved by a human, not by a rule. */
function humanBacked(app: FastifyInstance, taskId: number): boolean {
  const origin = app.db
    .select({ proposalState: tasks.proposalState, approvedVia: tasks.approvedVia })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  if (!origin) return false;
  if (origin.proposalState === null) return true;
  const byRule: (string | null)[] = [AUTO_APPROVED_FOLLOW_UP, AUTO_APPROVED_NIT_SWEEP];
  return origin.proposalState === "approved" && !byRule.includes(origin.approvedVia);
}

/** Called by ingest for a proposal. Links it to the task that filed it, once;
 * the approval rule runs only at that moment, so a later edit (which
 * re-proposes) is never approved again. */
export function linkFollowUp(app: FastifyInstance, projectId: number, issue: TaskIssue): void {
  const row = app.db
    .select({
      id: tasks.id,
      status: tasks.status,
      proposalState: tasks.proposalState,
      originTaskId: tasks.originTaskId,
      proposalLintFindings: tasks.proposalLintFindings,
    })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, issue.number)))
    .get();
  if (!row || row.proposalState !== "proposed" || row.status !== "backlog") return;
  const enabled = getStoredSettings(app.db).taskMaster.autoApproveFollowUps;

  let originTaskId = row.originTaskId;
  const newlyLinked = originTaskId === null;
  if (originTaskId === null) {
    const key = issueKey(issue.htmlUrl);
    const pending = app.db
      .select()
      .from(taskIssueOrigins)
      .where(eq(taskIssueOrigins.issueUrl, key))
      .get();
    if (!pending) return;
    app.db.delete(taskIssueOrigins).where(eq(taskIssueOrigins.issueUrl, key)).run();
    const age = pending.reportedAt.getTime() - Date.parse(issue.createdAt ?? "");
    // NaN (no created_at) fails both comparisons, so it is not linked.
    if (!(age >= -REPORT_BEFORE_CREATED_MS && age <= REPORT_AFTER_CREATED_MS)) return;
    originTaskId = pending.originTaskId;
    app.db.update(tasks).set({ originTaskId }).where(eq(tasks.id, row.id)).run();
  }
  if (!enabled || !humanBacked(app, originTaskId)) return;

  const errors = lintErrors(app, projectId, issue);
  const stored = errors.length > 0 ? JSON.stringify(errors.map((e) => e.message)) : null;
  if (stored !== row.proposalLintFindings) {
    app.db.update(tasks).set({ proposalLintFindings: stored }).where(eq(tasks.id, row.id)).run();
  }
  if (!newlyLinked || errors.length > 0 || hasManualDirective(issue.body)) return;
  approveProposal(app, row.id, { via: AUTO_APPROVED_FOLLOW_UP });
}

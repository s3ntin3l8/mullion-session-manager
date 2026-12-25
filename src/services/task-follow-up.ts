// Issue #4170 — follow-up issues a Task Master worker files. The `gh` wrapper
// reports each created issue over the worker session's hook socket
// (recordCreatedIssue); the watcher's ingest links it to the filing task
// (linkFollowUp) and, with `taskMaster.autoApproveFollowUps` on, approves it.
import type { FastifyInstance } from "fastify";
import { and, eq, inArray, lt } from "drizzle-orm";
import { projects, sessions, taskIssueOrigins, tasks } from "../db/schema.js";
import { readSceneNames } from "../cli/scene-names.mjs";
import { publishCreatedIssue, type CreatedIssueReport } from "./created-issue-reports.js";
import { viaRemote } from "./host-git.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { parseHookMessage } from "./hook-protocol.js";
import type { TaskIssue } from "./github.js";
import { hasManualDirective } from "./issue-body-directives.js";
import { lintIssue } from "./issue-lint.js";
import { resolveTaskPriority } from "../shared/task-priority.js";
import { getStoredSettings } from "./settings.js";
import { AUTO_APPROVED_NIT_SWEEP, approveProposal } from "./task-proposal-approve.js";
import { proposalContentSha } from "./task-proposal.js";
import { resolveSessionHostId } from "./session-host.js";
import { AUTO_APPROVED_FOLLOW_UP } from "../shared/constants.js";
import { ACTIVE_TASK_STATUSES } from "./task-state.js";

// How far apart GitHub's `created_at` and the report may be. The report follows
// `gh issue create` at once, so both bounds are small. A report ahead of the
// issue is only clock skew: any wider and a worker could claim the next issue
// number ahead of time. One behind it is delivery time: any wider and a worker
// could claim an existing issue (someone else's proposal) as its follow-up.
const CLOCK_SKEW_MS = 10 * 1000;
const REPORT_AFTER_CREATED_MS = 30 * 1000;
// A report whose issue never gets ingested (no task label) is dropped after this.
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

const issueKey = (url: string) => url.toLowerCase();

/** A session says it created `url`. Recorded only when that session is the
 * worker of a running task; the session id comes from the hook handshake, so a
 * session can only ever name its own task. Each task's claim is kept: one task's
 * report must not be able to shut out another's. */
export function recordCreatedIssue(app: FastifyInstance, sessionId: string, url: string): void {
  // An agent-role process has no database: the primary records it.
  if (!app.db) {
    publishCreatedIssue(app, Number(sessionId), url);
    return;
  }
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

/** recordCreatedIssue for a report an agent host forwarded. A host may only
 * speak for the sessions that run on it; the URL is checked again because it
 * did not come through this process's own hook parser. */
export function recordRemoteCreatedIssue(
  app: FastifyInstance,
  sourceHostId: string,
  { sessionId, url }: CreatedIssueReport,
): void {
  // Called from a websocket message handler, where a throw would reach the process.
  try {
    if (!parseHookMessage(JSON.stringify({ kind: "issue_created", url })).ok) return;
    const session = app.db
      .select({ projectId: sessions.projectId, hostId: sessions.hostId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    if (!session || resolveSessionHostId(app, session) !== sourceHostId) {
      app.log.warn(
        { sourceHostId, sessionId },
        "[task-follow-up] dropped a created-issue report for a session this host does not own",
      );
      return;
    }
    recordCreatedIssue(app, String(sessionId), url);
  } catch (err) {
    app.log.error({ err, sourceHostId, sessionId }, "failed to record a created-issue report");
  }
}

function lintErrors(app: FastifyInstance, issue: TaskIssue, sceneNames: string[] | undefined) {
  const taskLabel = app.config.MULLION_TASK_LABEL;
  return lintIssue(
    // Ingest only ever sees labeled issues.
    { title: issue.title, body: issue.body ?? "", labels: [taskLabel] },
    { taskLabel, sceneNames },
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

/** The one task of `projectId` that may have filed the issue. A claim from
 * another project never counts, and two claimants cannot be told apart, so
 * neither is linked (the rows stay, so a later claim cannot win by default). */
function claimedOrigin(app: FastifyInstance, projectId: number, issue: TaskIssue): number | null {
  const key = issueKey(issue.htmlUrl);
  const created = Date.parse(issue.createdAt ?? "");
  const claims = app.db
    .select({
      originTaskId: taskIssueOrigins.originTaskId,
      reportedAt: taskIssueOrigins.reportedAt,
    })
    .from(taskIssueOrigins)
    .innerJoin(tasks, eq(tasks.id, taskIssueOrigins.originTaskId))
    .where(and(eq(taskIssueOrigins.issueUrl, key), eq(tasks.projectId, projectId)))
    .all()
    .filter((claim) => {
      const age = claim.reportedAt.getTime() - created;
      // NaN (no created_at) fails both comparisons, so it is not linked.
      return age >= -CLOCK_SKEW_MS && age <= REPORT_AFTER_CREATED_MS;
    });
  if (claims.length !== 1) return null;
  const { originTaskId } = claims[0];
  app.db
    .delete(taskIssueOrigins)
    .where(and(eq(taskIssueOrigins.issueUrl, key), eq(taskIssueOrigins.originTaskId, originTaskId)))
    .run();
  return originTaskId;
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
    originTaskId = claimedOrigin(app, projectId, issue);
    if (originTaskId === null) return;
    app.db.update(tasks).set({ originTaskId }).where(eq(tasks.id, row.id)).run();
  }
  if (!enabled || !humanBacked(app, originTaskId)) return;
  // #4490 — `Priority: high` goes ahead of every project, so a person decides.
  if (resolveTaskPriority(issue.body) === "high") return;

  const project = app.db
    .select({ cwd: projects.cwd, hostId: projects.hostId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (!project) return;
  if (project.hostId === LOCAL_HOST_ID) {
    judge(app, row.id, issue, readSceneNames(project.cwd), newlyLinked);
  } else {
    void judgeRemote(app, project, row.id, issue, newlyLinked);
  }
}

/** judge() for a project on an agent host, whose scene names only that host can
 * read. When it cannot, the proposal stays waiting for Approve. */
async function judgeRemote(
  app: FastifyInstance,
  project: { cwd: string; hostId: string },
  taskId: number,
  issue: TaskIssue,
  mayApprove: boolean,
): Promise<void> {
  try {
    const read = await viaRemote(
      app,
      project.hostId,
      (client) => client.files.sceneNames(project.cwd),
      "project-files",
    );
    if (!read.ok) {
      app.log.warn(
        { hostId: project.hostId, taskId, reason: read.reason, detail: read.detail },
        "[task-follow-up] could not read the project's scene names; the proposal waits for Approve",
      );
      return;
    }
    // The setting or the issue may have changed while the host was answering.
    if (!getStoredSettings(app.db).taskMaster.autoApproveFollowUps) return;
    const now = app.db
      .select({ title: tasks.title, body: tasks.body, proposalState: tasks.proposalState })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    if (
      now?.proposalState !== "proposed" ||
      proposalContentSha(now.title, now.body) !== proposalContentSha(issue.title, issue.body)
    ) {
      return;
    }
    judge(app, taskId, issue, read.value, mayApprove);
  } catch (err) {
    app.log.error({ err, taskId }, "failed to judge a remote project's follow-up");
  }
}

/** Stores the lint errors and, only when the link was just made, approves. */
function judge(
  app: FastifyInstance,
  taskId: number,
  issue: TaskIssue,
  sceneNames: string[] | undefined,
  mayApprove: boolean,
): void {
  const row = app.db
    .select({ proposalLintFindings: tasks.proposalLintFindings })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  if (!row) return;
  const errors = lintErrors(app, issue, sceneNames);
  const stored = errors.length > 0 ? JSON.stringify(errors.map((e) => e.message)) : null;
  if (stored !== row.proposalLintFindings) {
    app.db.update(tasks).set({ proposalLintFindings: stored }).where(eq(tasks.id, taskId)).run();
  }
  if (!mayApprove || errors.length > 0 || hasManualDirective(issue.body)) return;
  approveProposal(app, taskId, { via: AUTO_APPROVED_FOLLOW_UP });
}

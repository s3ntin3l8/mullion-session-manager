import type { FastifyInstance } from "fastify";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { projects, tasks } from "../db/schema.js";
import { FILE_OVERLAP_HOLD_PREFIX, RATE_LIMIT_PARK_REASON } from "../shared/constants.js";
import { getDefaultBaseRef } from "./git-diff.js";
import { isAncestorOf, resolveCommitSha } from "./git-refs.js";
import { listBranchChangedFiles } from "./git-worktree.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { stripFencedCode } from "./issue-body-directives.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { getStoredSettings } from "./settings.js";
import { broadcastTaskEvent } from "./task-events.js";

/**
 * #4158 — auto-claim holds a ready task whose issue names a file that an
 * in-flight task names or has changed, so two workers do not edit the same
 * file at once. Only `autoClaimReadyTasks` asks; a manual claim never does.
 */

// An extension starts with a letter, so `filelength@v0.3.0` is no file.
const FILE_EXTENSION_RE = /\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const INLINE_CODE_RE = /`([^`\n]+)`/g;

/**
 * The repo-relative file paths an issue names: backticked tokens that contain
 * a `/` and end in a file extension, outside fenced code. A `:line` suffix is
 * dropped. URLs, absolute paths, globs and `..` paths are not repo files.
 */
export function extractNamedPaths(body: string | null): string[] {
  if (!body) return [];
  const paths = new Set<string>();
  for (const [, code] of stripFencedCode(body).matchAll(INLINE_CODE_RE)) {
    const token = code
      .trim()
      .replace(/:\d+(?:[-:]\d+)?$/, "")
      .replace(/^(?:\.\/)+/, "");
    if (!token.includes("/") || !FILE_EXTENSION_RE.test(token)) continue;
    if (/[\s*?{}<>$\\]|:\/\/|^[/~]|^[A-Za-z]:/.test(token)) continue;
    if (token.split("/").includes("..")) continue;
    paths.add(token);
  }
  return [...paths];
}

// What each in-flight task's branch changed, for the head it was read at.
const changedFilesCache = new Map<number, { key: string; files: string[] }>();

/**
 * The files the task's branch has changed. A branch rebased onto a newer
 * default branch also contains everyone else's commits since `baseSha`, so
 * while `baseSha` is on the default branch the diff starts from there.
 */
async function branchChangedFiles(
  taskId: number,
  worktreePath: string,
  baseSha: string,
): Promise<string[]> {
  const head = await resolveCommitSha(worktreePath, "HEAD");
  if (head === null) return [];
  const key = `${worktreePath}\0${baseSha}\0${head}`;
  const cached = changedFilesCache.get(taskId);
  if (cached?.key === key) return cached.files;

  const defaultRef = getDefaultBaseRef(worktreePath);
  const from =
    defaultRef !== null && (await isAncestorOf(worktreePath, baseSha, defaultRef))
      ? defaultRef
      : baseSha;
  const files = await listBranchChangedFiles(worktreePath, from);
  // A failed diff is not cached: the next sweep asks again.
  if (files === null) return [];
  changedFilesCache.set(taskId, { key, files });
  return files;
}

interface Holder {
  taskId: number;
  projectId: number;
  issueNumber: number | null;
  files: Set<string>;
}

async function loadHolders(app: FastifyInstance): Promise<Holder[]> {
  const inFlight = app.db
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      issueNumber: tasks.issueNumber,
      body: tasks.body,
      sessionId: tasks.sessionId,
      worktreePath: tasks.worktreePath,
      baseSha: tasks.baseSha,
      hostId: projects.hostId,
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(inArray(tasks.status, ["claimed", "in_progress", "reviewing"]), isNull(tasks.archivedAt)),
    )
    .orderBy(tasks.id)
    .all();

  const ids = new Set(inFlight.map((t) => t.id));
  for (const id of changedFilesCache.keys()) {
    if (!ids.has(id)) changedFilesCache.delete(id);
  }

  const holders: Holder[] = [];
  for (const task of inFlight) {
    const files = new Set(extractNamedPaths(task.body));
    // A worktree on a remote host is not read: only its named paths count.
    const local =
      resolveTaskWorkerHost(app, task, { hostId: task.hostId || LOCAL_HOST_ID }) === LOCAL_HOST_ID;
    if (local && task.worktreePath && task.baseSha) {
      for (const file of await branchChangedFiles(task.id, task.worktreePath, task.baseSha)) {
        files.add(file);
      }
    }
    if (files.size > 0) {
      holders.push({
        taskId: task.id,
        projectId: task.projectId,
        issueNumber: task.issueNumber,
        files,
      });
    }
  }
  return holders;
}

export function fileOverlapHoldReason(
  holder: { taskId: number; issueNumber: number | null },
  files: string[],
): string {
  const issue = holder.issueNumber === null ? "" : ` (issue #${holder.issueNumber})`;
  const more = files.length > 1 ? ` (+${files.length - 1} more)` : "";
  return `${FILE_OVERLAP_HOLD_PREFIX}task #${holder.taskId}${issue} is changing ${files[0]}${more}`;
}

export interface FileOverlapCandidate {
  id: number;
  projectId: number;
  issueNumber: number | null;
  body: string | null;
}

/**
 * Writes (or with `null` clears) a ready task's hold reason. A rate-limit
 * park's marker is never overwritten, and only a hold reason is cleared.
 */
function recordHold(app: FastifyInstance, task: FileOverlapCandidate, reason: string | null): void {
  const current = app.db
    .select({ status: tasks.status, failureReason: tasks.failureReason })
    .from(tasks)
    .where(eq(tasks.id, task.id))
    .get();
  if (current?.status !== "ready" || current.failureReason === reason) return;
  if (current.failureReason === RATE_LIMIT_PARK_REASON) return;
  if (reason === null && !current.failureReason?.startsWith(FILE_OVERLAP_HOLD_PREFIX)) return;
  app.db.update(tasks).set({ failureReason: reason }).where(eq(tasks.id, task.id)).run();
  broadcastTaskEvent({
    taskId: task.id,
    projectId: task.projectId,
    kind: "dispatch",
    ts: Date.now(),
  });
}

/**
 * One claim pass's view of who holds which file. With the setting off it holds
 * nothing, and `check` still clears reasons an earlier pass left.
 */
export async function createFileOverlapGate(
  app: FastifyInstance,
  candidates: FileOverlapCandidate[],
): Promise<{
  check(task: FileOverlapCandidate): boolean;
  claimed(task: FileOverlapCandidate): void;
}> {
  const enabled = getStoredSettings(app.db).taskMaster.avoidFileOverlap;
  // No git calls at all while no candidate names a file.
  const holders =
    enabled && candidates.some((c) => extractNamedPaths(c.body).length > 0)
      ? await loadHolders(app)
      : [];

  return {
    /** True when the task must wait; records why on its row. */
    check(task) {
      let reason: string | null = null;
      const named = extractNamedPaths(task.body);
      for (const holder of holders) {
        if (holder.projectId !== task.projectId) continue;
        const shared = named.filter((path) => holder.files.has(path));
        if (shared.length > 0) {
          reason = fileOverlapHoldReason(holder, shared);
          break;
        }
      }
      recordHold(app, task, reason);
      return reason !== null;
    },
    /** A task this pass just claimed holds its named files from now on. */
    claimed(task) {
      if (!enabled) return;
      holders.push({
        taskId: task.id,
        projectId: task.projectId,
        issueNumber: task.issueNumber,
        files: new Set(extractNamedPaths(task.body)),
      });
    },
  };
}

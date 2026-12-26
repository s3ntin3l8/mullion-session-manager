import type { FastifyInstance } from "fastify";
import { and, eq, inArray, isNull, type SQL } from "drizzle-orm";
import { projects, tasks } from "../db/schema.js";
import { FILE_OVERLAP_HOLD_PREFIX, RATE_LIMIT_PARK_REASON } from "../shared/constants.js";
import { readBranchChanges, type BranchChanges } from "./git-branch-changes.js";
import { resolveHostBranchChanges } from "./host-git.js";
import { parseHostCwds } from "./host-cwds.js";
import { isBlockedHoldDetail } from "./task-blocked-hold.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { stripFencedCode } from "./issue-body-directives.js";
import { matchesPathPattern } from "./path-pattern.js";
import { projectCwdOnHost } from "./placement.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { getStoredSettings } from "./settings.js";
import { broadcastTaskEvent } from "./task-events.js";

/**
 * #4158 — a task whose issue names a file that another task names or has
 * changed by more than a few lines waits, so two workers do not edit the same
 * file at once. Asked twice: by `autoClaimReadyTasks` before it queues a ready
 * task (`createFileOverlapGate`), and by dispatch before it starts a queued
 * task (`createStartedOverlapGate`, #4354).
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

// A file the branch changed by at most this many lines holds nothing: such a
// conflict is unlikely, and the automatic rebase handles it.
const SMALL_CHANGE_MAX_LINES = 30;
// Files that conflict however small the change: two branches that each add a
// migration always collide there.
const ALWAYS_COUNTED_PATTERNS = ["**/_journal.json", "**/migrations/**"];

type Changed = Pick<BranchChanges, "changedLines"> & { files: string[] };

/** The changed files large enough to hold another task. An unknown size counts. */
function holdingFiles({ files, changedLines }: Changed): string[] {
  return files.filter((file) => {
    const lines = changedLines?.[file];
    return (
      typeof lines !== "number" ||
      lines > SMALL_CHANGE_MAX_LINES ||
      ALWAYS_COUNTED_PATTERNS.some((pattern) => matchesPathPattern(file, pattern))
    );
  });
}

// What each in-flight task's branch changed, for the head it was read at.
type ChangedFilesCache = Map<number, Changed & { key: string }>;
const changedFilesCaches = new WeakMap<FastifyInstance, ChangedFilesCache>();

function changedFilesCacheFor(app: FastifyInstance): ChangedFilesCache {
  let cache = changedFilesCaches.get(app);
  if (!cache) {
    cache = new Map();
    changedFilesCaches.set(app, cache);
  }
  return cache;
}

interface Holder {
  /** The issue this task is parked on, or null (`parkedOn`). */
  parkedOn: number | null;
  taskId: number;
  projectId: number;
  issueNumber: number | null;
  files: Set<string>;
  /** The branch diff could not be read, so `files` may be short. */
  unreadable: boolean;
}

function selectHolderRows(app: FastifyInstance, where: SQL | undefined) {
  return app.db
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      issueNumber: tasks.issueNumber,
      body: tasks.body,
      status: tasks.status,
      startedAt: tasks.startedAt,
      sessionId: tasks.sessionId,
      worktreePath: tasks.worktreePath,
      branchName: tasks.branchName,
      baseSha: tasks.baseSha,
      resumeQueued: tasks.resumeQueued,
      failureReason: tasks.failureReason,
      needsHumanReason: tasks.needsHumanReason,
      ciBlockerIssue: tasks.ciBlockerIssue,
      hostId: projects.hostId,
      cwd: projects.cwd,
      hostCwds: projects.hostCwds,
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(where)
    .orderBy(tasks.id)
    .all();
}

/** The issue a task in review waits on before its CI can pass, or null. */
function parkedOn(row: {
  status: string;
  needsHumanReason: string | null;
  ciBlockerIssue: number | null;
}): number | null {
  const parked = row.status === "reviewing" && row.needsHumanReason === "ci-unfixable";
  return parked ? row.ciBlockerIssue : null;
}

/**
 * #4530 — a task is a CI fix when a task of its project is parked on its issue.
 * Parked tasks do not hold it: they wait for it.
 */
function isCiFix(
  task: FileOverlapCandidate,
  inFlight: { projectId: number; parkedOn: number | null }[],
): boolean {
  return (
    task.issueNumber !== null &&
    inFlight.some((t) => t.projectId === task.projectId && t.parkedOn === task.issueNumber)
  );
}

/**
 * The files the task's branch changed, read on the host its worktree is on.
 * `null` when a reachable host could not read them. An agent that is
 * unreachable, or too old to be asked, answers none: only the named paths
 * count then.
 */
async function branchChangedFiles(
  app: FastifyInstance,
  task: ReturnType<typeof selectHolderRows>[number],
  baseSha: string,
): Promise<Changed | null> {
  const cache = changedFilesCacheFor(app);
  const cached = cache.get(task.id);
  const projectHostId = task.hostId || LOCAL_HOST_ID;
  const hostId = resolveTaskWorkerHost(app, task, { hostId: projectHostId });
  const cwd = projectCwdOnHost(
    { hostId: projectHostId, cwd: task.cwd },
    hostId,
    parseHostCwds(task.hostCwds),
  );
  if (cwd === null) return { files: [] };
  const query = {
    cwd,
    worktreePath: task.worktreePath,
    branch: task.branchName,
    baseSha,
    knownKey: cached?.key,
  };

  let changes: BranchChanges | null;
  if (hostId === LOCAL_HOST_ID) {
    changes = await readBranchChanges(query);
  } else {
    const result = await resolveHostBranchChanges(app, hostId, query);
    if (!result.ok) {
      app.log.debug(
        { taskId: task.id, hostId, detail: result.detail },
        "[task-file-overlap] the host did not report changed files; using the named paths",
      );
      return { files: [] };
    }
    changes = result.value.changes;
  }
  // A failed diff is not cached: the next sweep asks again.
  if (changes === null) return null;
  if (changes.files === null) return cached ?? { files: [] };
  const read = { key: changes.key, files: changes.files, changedLines: changes.changedLines };
  cache.set(task.id, read);
  return read;
}

async function holderFor(
  app: FastifyInstance,
  task: ReturnType<typeof selectHolderRows>[number],
): Promise<Holder> {
  const files = new Set(extractNamedPaths(task.body));
  let unreadable = false;
  // A fresh claim has no branch yet; only a kept one (`resumeQueued`) does.
  const hasBranch = task.status !== "claimed" || task.resumeQueued;
  if (hasBranch && task.baseSha && (task.worktreePath || task.branchName)) {
    let changed = await branchChangedFiles(app, task, task.baseSha);
    if (changed === null) {
      unreadable = true;
      app.log.warn(
        { taskId: task.id },
        "[task-file-overlap] could not read the branch's changed files; holding tasks that name files",
      );
      changed = changedFilesCacheFor(app).get(task.id) ?? { files: [] };
    }
    for (const file of holdingFiles(changed)) files.add(file);
  }
  return {
    parkedOn: parkedOn(task),
    taskId: task.id,
    projectId: task.projectId,
    issueNumber: task.issueNumber,
    files,
    unreadable,
  };
}

/**
 * #4374 — a queued fresh claim that waits for a GitHub blocker edits nothing,
 * maybe for a long time, so auto-claim does not count it. It is checked again
 * where it starts (`createStartedOverlapGate`).
 */
function isBlockedQueued(task: ReturnType<typeof selectHolderRows>[number]): boolean {
  return (
    task.status === "claimed" &&
    !task.resumeQueued &&
    task.failureReason !== null &&
    isBlockedHoldDetail(task.failureReason)
  );
}

async function loadHolders(app: FastifyInstance): Promise<Holder[]> {
  const inFlight = selectHolderRows(
    app,
    and(inArray(tasks.status, ["claimed", "in_progress", "reviewing"]), isNull(tasks.archivedAt)),
  );

  const cache = changedFilesCacheFor(app);
  const ids = new Set(inFlight.map((t) => t.id));
  for (const id of cache.keys()) {
    if (!ids.has(id)) cache.delete(id);
  }

  const holders: Holder[] = [];
  for (const task of inFlight) {
    if (!isBlockedQueued(task)) holders.push(await holderFor(app, task));
  }
  return holders;
}

export function fileOverlapHoldReason(
  holder: { taskId: number; issueNumber: number | null },
  files: string[],
): string {
  const issue = holder.issueNumber === null ? "" : ` (issue #${holder.issueNumber})`;
  const more = files.length > 1 ? ` (+${files.length - 1} more)` : "";
  const what =
    files.length === 0
      ? "has branch changes that could not be read"
      : `is changing ${files[0]}${more}`;
  return `${FILE_OVERLAP_HOLD_PREFIX}task #${holder.taskId}${issue} ${what}`;
}

/** The named files that can cause a hold. */
function countedPaths(body: string | null, ignore: string[]): string[] {
  return extractNamedPaths(body).filter(
    (path) => !ignore.some((pattern) => matchesPathPattern(path, pattern)),
  );
}

/** Why a task naming `named` must wait for this holder, or null. */
function holderReason(holder: Holder, named: string[]): string | null {
  const shared = named.filter((path) => holder.files.has(path));
  if (shared.length === 0 && !(holder.unreadable && named.length > 0)) return null;
  return fileOverlapHoldReason(holder, shared);
}

export interface FileOverlapCandidate {
  id: number;
  projectId: number;
  issueNumber: number | null;
  body: string | null;
  /** A queued retry or resume; with `queuedAt`, narrows who holds it at start. */
  resumeQueued?: boolean;
  queuedAt?: Date | null;
}

/**
 * A rate-limit park waiting to be resumed: its marker is on the row, or a file
 * hold has replaced it (`resumeQueued` then tells it from a fresh task whose
 * old reset lingers).
 */
export function isParkResume(row: {
  failureReason: string | null;
  rateLimitUntil: Date | null;
  resumeQueued: boolean;
}): boolean {
  if (row.rateLimitUntil === null) return false;
  if (row.failureReason === RATE_LIMIT_PARK_REASON) return true;
  return row.resumeQueued && !!row.failureReason?.startsWith(FILE_OVERLAP_HOLD_PREFIX);
}

/**
 * Writes (or with `null` clears) a ready task's hold reason. A park's marker
 * stays until its reset has passed and comes back when the hold ends; only a
 * hold reason is cleared.
 */
function recordHold(app: FastifyInstance, task: FileOverlapCandidate, reason: string | null): void {
  const current = app.db
    .select({
      status: tasks.status,
      failureReason: tasks.failureReason,
      rateLimitUntil: tasks.rateLimitUntil,
      resumeQueued: tasks.resumeQueued,
    })
    .from(tasks)
    .where(eq(tasks.id, task.id))
    .get();
  if (current?.status !== "ready") return;
  if (
    current.failureReason === RATE_LIMIT_PARK_REASON &&
    current.rateLimitUntil !== null &&
    current.rateLimitUntil.getTime() > Date.now()
  ) {
    return;
  }
  if (reason === null && !current.failureReason?.startsWith(FILE_OVERLAP_HOLD_PREFIX)) return;
  const next = reason ?? (isParkResume(current) ? RATE_LIMIT_PARK_REASON : null);
  if (current.failureReason === next) return;
  app.db.update(tasks).set({ failureReason: next }).where(eq(tasks.id, task.id)).run();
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
  claimed(task: FileOverlapCandidate): Promise<void>;
  /** When the holders were read, as `enqueueTask` options. */
  asOf: { overlapCheckedAt: Date };
}> {
  const { avoidFileOverlap, fileOverlapIgnore } = getStoredSettings(app.db).taskMaster;
  // No git calls at all while no candidate names such a file.
  const active =
    avoidFileOverlap && candidates.some((c) => countedPaths(c.body, fileOverlapIgnore).length > 0);
  // Taken before the holders are read: a start during the read is a later one.
  const asOf = { overlapCheckedAt: new Date() };
  const holders = active ? await loadHolders(app) : [];

  return {
    asOf,
    /** True when the task must wait; records why on its row. */
    check(task) {
      let reason: string | null = null;
      const named = countedPaths(task.body, fileOverlapIgnore);
      const ciFix = isCiFix(task, holders);
      for (const holder of holders) {
        if (holder.projectId !== task.projectId) continue;
        if (ciFix && holder.parkedOn !== null) continue;
        reason = holderReason(holder, named);
        if (reason !== null) break;
      }
      recordHold(app, task, reason);
      return reason !== null;
    },
    /** A task this pass just claimed holds its files from now on. */
    async claimed(task) {
      if (!active) return;
      const [row] = selectHolderRows(app, eq(tasks.id, task.id));
      if (row && !isBlockedQueued(row)) holders.push(await holderFor(app, row));
    },
  };
}

/**
 * Writes (or with `null` clears) a queued task's hold reason. A hold is a plain
 * wait: it ends any give-up clock, and only a hold reason is ever cleared. A
 * retry's wait for its host is left standing: only a positive "the branch is on
 * origin" may withdraw its confirmation (#3232, task-retry-host.ts).
 */
export function recordQueuedOverlapHold(
  app: FastifyInstance,
  task: { id: number; projectId: number },
  reason: string | null,
): void {
  const current = app.db
    .select({ status: tasks.status, failureReason: tasks.failureReason })
    .from(tasks)
    .where(eq(tasks.id, task.id))
    .get();
  if (current?.status !== "claimed" || current.failureReason === reason) return;
  if (reason === null && !current.failureReason?.startsWith(FILE_OVERLAP_HOLD_PREFIX)) return;
  app.db
    .update(tasks)
    .set({
      failureReason: reason,
      dispatchHeld: false,
      dispatchFailingSince: null,
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "claimed")))
    .run();
  if (reason !== null) app.log.info({ taskId: task.id }, `task dispatch: ${reason}`);
  broadcastTaskEvent({
    taskId: task.id,
    projectId: task.projectId,
    kind: "dispatch",
    ts: Date.now(),
  });
}

export interface StartedOverlapGate {
  /**
   * The hold reason from what has been read so far, `null` when the task may
   * start, `undefined` while a started task's files are still unread. Reads no
   * git, so dispatch can ask it inside its reservation transaction.
   */
  peek(task: FileOverlapCandidate): string | null | undefined;
  /** Reads what is missing, then answers. */
  check(task: FileOverlapCandidate): Promise<string | null>;
}

/**
 * #4354 — the holds for queued tasks, one per dispatch sweep. Only **started**
 * tasks (`in_progress`, `reviewing`) hold, so queued tasks never wait for each
 * other. Who has started is asked again every time, so a task dispatched
 * earlier in the sweep counts and a finished one releases; each holder's files
 * are read once.
 *
 * #4567 — a queued retry or resume waits only for a task that started after it
 * was queued. One already running then was counted by auto-claim, or a manual
 * retry chose to run next to it; one that started later was not counted (it
 * was queued, such as for a GitHub blocker).
 *
 * #4530 — as at auto-claim, parked tasks do not hold a CI fix.
 */
export function createStartedOverlapGate(app: FastifyInstance): StartedOverlapGate {
  const reads = new Map<number, Promise<void>>();
  const holders = new Map<number, Holder>();
  const holderRows = (task: FileOverlapCandidate) => {
    const { projectId, resumeQueued, queuedAt } = task;
    let started = selectHolderRows(
      app,
      and(
        eq(tasks.projectId, projectId),
        inArray(tasks.status, ["in_progress", "reviewing"]),
        isNull(tasks.archivedAt),
      ),
    );
    const inFlight = started.map((row) => ({ projectId, parkedOn: parkedOn(row) }));
    if (isCiFix(task, inFlight)) started = started.filter((row) => parkedOn(row) === null);
    if (!resumeQueued) return started;
    // Both columns hold whole seconds: a tie counts as started later.
    return started.filter((row) => queuedAt && row.startedAt && row.startedAt >= queuedAt);
  };
  const namedBy = (task: FileOverlapCandidate) => {
    const { avoidFileOverlap, fileOverlapIgnore } = getStoredSettings(app.db).taskMaster;
    return avoidFileOverlap ? countedPaths(task.body, fileOverlapIgnore) : [];
  };

  const peek: StartedOverlapGate["peek"] = (task) => {
    const named = namedBy(task);
    if (named.length === 0) return null;
    for (const row of holderRows(task)) {
      const holder = holders.get(row.id);
      if (!holder) return undefined;
      const reason = holderReason(holder, named);
      if (reason !== null) return reason;
    }
    return null;
  };

  return {
    peek,
    async check(task) {
      for (;;) {
        const answer = peek(task);
        if (answer !== undefined) return answer;
        for (const row of holderRows(task)) {
          let read = reads.get(row.id);
          if (!read) {
            read = holderFor(app, row).then((holder) => void holders.set(row.id, holder));
            reads.set(row.id, read);
          }
          await read;
        }
      }
    },
  };
}

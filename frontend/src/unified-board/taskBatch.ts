// The board's batch actions: which selected tasks each applies to, and running
// them through the single-task routes. The rules stay in those routes.
import { api, RateLimitedError } from "../api/index.js";
import type { AppSettings, Project, Task, TaskPrerequisite } from "../api/index.js";
import { describeError } from "../lib/describeError.js";
import { commandModelCli } from "../models/modelCatalogs.js";
import { useDashboardStore } from "../store/index.js";
import {
  canArchive,
  canChooseHost,
  canClaim,
  canDoNext,
  canMoveToBacklog,
  canMoveToReady,
  canReorderQueue,
  canRetry,
  canUnclaim,
  isAgentConfigEditable,
  isReviewerEditable,
  resolveTaskAgents,
} from "../taskActionRules.js";
import { orderTasksForColumn } from "../tasksBoard.js";

export type BatchActionKind =
  | "claim"
  | "unclaim"
  | "backlog"
  | "ready"
  | "doNext"
  | "undoNext"
  | "bottom"
  | "worker"
  | "reviewer"
  | "model"
  | "host"
  | "retry"
  | "archive";

export const BATCH_ACTIONS: { kind: BatchActionKind; label: string }[] = [
  { kind: "claim", label: "Claim" },
  { kind: "unclaim", label: "Back to Ready" },
  { kind: "backlog", label: "Move to Backlog" },
  { kind: "ready", label: "Move to Ready" },
  { kind: "doNext", label: "Do next" },
  { kind: "undoNext", label: "Remove Do next" },
  { kind: "bottom", label: "Bottom of queue" },
  { kind: "worker", label: "Set worker" },
  { kind: "reviewer", label: "Set reviewer" },
  { kind: "model", label: "Set model" },
  { kind: "host", label: "Set host" },
  { kind: "retry", label: "Retry" },
  { kind: "archive", label: "Archive" },
];

/** More tasks than this asks for confirmation first. */
export const CONFIRM_ABOVE = 20;
const CONCURRENCY = 4;
const PREREQUISITE_CHUNK = 100;
const MOVE_CHUNK = 500;

export interface BatchContext {
  projects: readonly Project[];
  settings: AppSettings | null | undefined;
  taskMasterEnabled: boolean;
  /** Whether there is a host to choose between. */
  multiHost: boolean;
}

const workerAgentOf = (task: Task, ctx: BatchContext) =>
  resolveTaskAgents(
    task,
    ctx.projects.find((p) => p.id === task.projectId),
    ctx.settings,
  ).workerAgent;

/**
 * The one worker agent every task with a model choice would run with, or null
 * when they differ (or none has one): a model belongs to one agent.
 */
export function sharedModelAgent(tasks: readonly Task[], ctx: BatchContext): string | null {
  const agents = new Set(tasks.filter(isAgentConfigEditable).map((t) => workerAgentOf(t, ctx)));
  const [agent] = agents;
  return agents.size === 1 && commandModelCli(agent) !== null ? agent : null;
}

/** The selected tasks an action applies to. */
export function actionTargets(
  kind: BatchActionKind,
  selected: readonly Task[],
  ctx: BatchContext,
): Task[] {
  switch (kind) {
    case "claim":
      return selected.filter((t) => canClaim(t, ctx.taskMasterEnabled));
    case "unclaim":
      return selected.filter(canUnclaim);
    case "backlog":
      return selected.filter(canMoveToBacklog);
    case "ready":
      return selected.filter(canMoveToReady);
    case "doNext":
      return selected.filter(canDoNext);
    case "undoNext":
      return selected.filter((t) => t.doNextAt !== null);
    case "bottom":
      return selected.filter(canReorderQueue);
    case "worker":
      return selected.filter(isAgentConfigEditable);
    case "reviewer":
      return selected.filter(isReviewerEditable);
    case "model":
      return sharedModelAgent(selected, ctx) === null ? [] : selected.filter(isAgentConfigEditable);
    case "host":
      return ctx.multiHost ? selected.filter(canChooseHost) : [];
    case "retry":
      return selected.filter((t) => canRetry(t, ctx.taskMasterEnabled));
    case "archive":
      return selected.filter(canArchive);
  }
}

export const taskLabel = (t: Task) =>
  t.issueNumber !== null ? `#${t.issueNumber} ${t.title}` : t.title;

export interface BatchIssue {
  taskId: number;
  label: string;
  message: string;
}

export interface BatchResult {
  done: number;
  skipped: BatchIssue[];
  failed: BatchIssue[];
  /** Left for later (a stop): they stay selected, with the failed ones. */
  notAttempted: number[];
}

export interface BatchStep {
  taskId: number;
  label: string;
  /** A reason to leave this one alone, asked just before its turn. */
  skip?: () => string | null;
  run: () => Promise<unknown>;
  onFailure?: () => void;
}

export interface BatchControls {
  stopped: () => boolean;
  /** Why a task may no longer be touched (a filter hid it), else null. */
  hidden: (taskId: number) => string | null;
  onProgress: (finished: number, total: number) => void;
}

const RATE_LIMIT_RETRIES = 5;

/** Waits out a rate limit, in slices so Stop still works. */
async function pause(ms: number, stopped: () => boolean): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until && !stopped()) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, until - Date.now())));
  }
}

/**
 * A long batch can meet the server's rate limit, after which the client refuses
 * every request for a while: wait, then send this one again.
 */
async function sendWaiting<T>(send: () => Promise<T>, stopped: () => boolean): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (err) {
      if (!(err instanceof RateLimitedError) || attempt >= RATE_LIMIT_RETRIES) throw err;
      await pause(err.retryAfterMs, stopped);
      if (stopped()) throw err;
    }
  }
}

export const emptyResult = (): BatchResult => ({
  done: 0,
  skipped: [],
  failed: [],
  notAttempted: [],
});

/** Runs the steps in order, `concurrency` at once; one failure stops nothing. */
export async function runSteps(
  steps: readonly BatchStep[],
  concurrency: number,
  controls: Pick<BatchControls, "stopped" | "onProgress">,
): Promise<BatchResult> {
  const result = emptyResult();
  let next = 0;
  let finished = 0;
  controls.onProgress(0, steps.length);
  const work = async () => {
    while (next < steps.length && !controls.stopped()) {
      const step = steps[next++];
      const { taskId, label } = step;
      const reason = step.skip?.() ?? null;
      if (reason !== null) {
        result.skipped.push({ taskId, label, message: reason });
      } else {
        try {
          await sendWaiting(step.run, controls.stopped);
          result.done++;
        } catch (err) {
          result.failed.push({ taskId, label, message: describeError(err) });
          step.onFailure?.();
        }
      }
      controls.onProgress(++finished, steps.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, steps.length) }, work));
  for (const step of steps.slice(next)) {
    result.notAttempted.push(step.taskId);
    result.skipped.push({ taskId: step.taskId, label: step.label, message: "Stopped before it" });
  }
  return result;
}

const issueKey = (owner: string, repo: string, number: number) =>
  `${owner}/${repo}#${number}`.toLowerCase();

function taskKey(task: Task): string {
  const match = /\/([^/]+)\/([^/]+)\/issues\/\d+$/.exec(task.htmlUrl ?? "");
  return match && task.issueNumber !== null
    ? issueKey(match[1], match[2], task.issueNumber)
    : `task:${task.id}`;
}

export interface ClaimNode {
  taskId: number;
  key: string;
  /** Everything it waits for, directly or through others. */
  waitsFor: Set<string>;
  /** Set for a ticked prerequisite, unset for a selected task. */
  prerequisite?: TaskPrerequisite;
}

/**
 * The order to claim in: prerequisites before the tasks that need them, and
 * otherwise as given (ticked prerequisites in run order, then board order).
 */
export function claimSequence(
  selected: readonly Task[],
  ticked: readonly TaskPrerequisite[],
  entries: readonly TaskPrerequisite[],
): ClaimNode[] {
  const edges = new Map<string, string[]>();
  for (const e of entries)
    edges.set(
      e.key,
      e.waitsFor.map((w) => w.key),
    );
  for (const t of selected) {
    edges.set(
      taskKey(t),
      t.blockers.map((b) => issueKey(b.owner, b.repo, b.number)),
    );
  }
  const closure = (key: string) => {
    const found = new Set(edges.get(key));
    for (const k of found) for (const other of edges.get(k) ?? []) found.add(other);
    found.delete(key);
    return found;
  };
  const node = (taskId: number, key: string, prerequisite?: TaskPrerequisite): ClaimNode => ({
    taskId,
    key,
    waitsFor: closure(key),
    prerequisite,
  });
  const chosen = new Set(selected.map((t) => t.id));
  const waiting = [
    ...ticked.flatMap((p) =>
      p.taskId === null || chosen.has(p.taskId) ? [] : [node(p.taskId, p.key, p)],
    ),
    ...orderTasksForColumn([...selected], "ready").map((t) => node(t.id, taskKey(t))),
  ];
  const sequence: ClaimNode[] = [];
  while (waiting.length > 0) {
    const queued = new Set(waiting.map((n) => n.key));
    // In a dependency cycle nothing is free: take the first.
    const free = waiting.findIndex((n) => ![...n.waitsFor].some((k) => queued.has(k)));
    sequence.push(...waiting.splice(Math.max(free, 0), 1));
  }
  return sequence;
}

/** The merged prerequisites of `taskIds`, read 100 at a time. */
export async function loadPrerequisites(
  taskIds: number[],
): Promise<{ entries: TaskPrerequisite[]; truncated: boolean; blockersUnknown: boolean }> {
  const requested = new Set(taskIds);
  const entries = new Map<string, TaskPrerequisite>();
  let truncated = false;
  let blockersUnknown = false;
  for (let i = 0; i < taskIds.length; i += PREREQUISITE_CHUNK) {
    const list = await api.getTasksPrerequisites(taskIds.slice(i, i + PREREQUISITE_CHUNK));
    truncated ||= list.truncated;
    blockersUnknown ||= list.blockersUnknown;
    for (const p of list.prerequisites) {
      if (p.taskId !== null && requested.has(p.taskId)) continue;
      if (!entries.has(p.key)) entries.set(p.key, p);
    }
  }
  return { entries: [...entries.values()], truncated, blockersUnknown };
}

/** Where a task moved to another column lands: the end, as the single control. */
function appender(allTasks: readonly Task[], status: "backlog" | "ready") {
  let next = allTasks
    .filter((t) => t.status === status)
    .reduce((max, t) => Math.max(max, t.boardOrder + 1), 0);
  return () => next++;
}

async function isUnderWay(taskId: number): Promise<boolean> {
  await useDashboardStore.getState().refreshTasks();
  const status = useDashboardStore.getState().tasks.find((t) => t.id === taskId)?.status;
  return status === "claimed" || status === "in_progress" || status === "reviewing";
}

export function claimSteps(
  sequence: readonly ClaimNode[],
  allTasks: readonly Task[],
  controls: Pick<BatchControls, "hidden">,
): BatchStep[] {
  const readyEnd = appender(allTasks, "ready");
  const notQueued = new Set<string>();
  return sequence.map(({ taskId, key, waitsFor, prerequisite }) => {
    const task = allTasks.find((t) => t.id === taskId);
    return {
      taskId,
      label: task ? taskLabel(task) : (prerequisite?.title ?? `task ${taskId}`),
      skip: () => {
        if ([...waitsFor].some((k) => notQueued.has(k))) {
          notQueued.add(key);
          return "Not claimed: a prerequisite could not be queued";
        }
        // A ticked prerequisite may be out of view; the user chose it.
        return prerequisite ? null : controls.hidden(taskId);
      },
      run: async () => {
        try {
          if (prerequisite?.state === "backlog") {
            await api.updateTask(taskId, { status: "ready", boardOrder: readyEnd() });
          }
          await api.claimTask(taskId);
        } catch (err) {
          // A prerequisite someone else queued since the question was asked is
          // no failure, as for a single claim.
          if (!prerequisite || !(await isUnderWay(taskId))) throw err;
        }
      },
      onFailure: prerequisite ? () => notQueued.add(key) : undefined,
    };
  });
}

export type BatchRequest =
  | { kind: "unclaim" | "backlog" | "ready" | "retry" | "archive" | "doNext" | "undoNext" }
  | { kind: "worker"; agent: string | null }
  | { kind: "reviewer"; reviewAgent: string | null }
  | { kind: "model"; patch: { model?: string | null; smallModel?: string | null } }
  | { kind: "host"; hostOverride: string | null };

/** Every action but Claim and Bottom of queue: one request per task. */
export function runPerTask(
  request: BatchRequest,
  targets: readonly Task[],
  allTasks: readonly Task[],
  controls: BatchControls,
  undo?: string,
): Promise<BatchResult> {
  const column = request.kind === "backlog" ? "backlog" : "ready";
  const end = appender(allTasks, column);
  // Marks are ranked by when they were made: in shown order, one at a time.
  const marking = request.kind === "doNext";
  const rank = (t: Task) => t.queue?.rank ?? Number.MAX_SAFE_INTEGER;
  const ordered = [...targets].sort(
    (a, b) => (marking ? rank(a) - rank(b) : 0) || a.boardOrder - b.boardOrder || a.id - b.id,
  );
  const steps = ordered.map((task): BatchStep => {
    const { id } = task;
    // Fixed up front: requests in flight together must not race for a place.
    const boardOrder = request.kind === "backlog" || request.kind === "ready" ? end() : 0;
    const send = () => {
      switch (request.kind) {
        case "doNext":
          return undo ? api.markDoNext(id, undo) : api.markDoNext(id);
        case "undoNext":
          return api.removeDoNext(id);
        case "unclaim":
          return api.unclaimTask(id);
        case "backlog":
        case "ready":
          return undo
            ? api.updateTask(id, { status: column, boardOrder }, undo)
            : api.updateTask(id, { status: column, boardOrder });
        case "retry":
          return api.retryTask(id);
        case "archive":
          return api.archiveTask(id);
        case "worker":
          return api.updateTask(id, { agent: request.agent });
        case "reviewer":
          return api.updateTask(id, { reviewAgent: request.reviewAgent });
        case "model":
          return api.updateTask(id, request.patch);
        case "host":
          return api.updateTask(id, { hostOverride: request.hostOverride });
      }
    };
    return { taskId: id, label: taskLabel(task), skip: () => controls.hidden(id), run: send };
  });
  return runSteps(steps, marking ? 1 : CONCURRENCY, controls);
}

/**
 * Bottom of the queue, in one request per 500 tasks. Every selected task
 * is sent, so the server says which have no queue place.
 */
export async function runMove(
  selected: readonly Task[],
  controls: BatchControls,
  undo?: string,
): Promise<BatchResult> {
  const byId = new Map(selected.map((t) => [t.id, t]));
  const ordered = [...selected].sort((a, b) => a.boardOrder - b.boardOrder || a.id - b.id);
  const chunks: Task[][] = [];
  for (let i = 0; i < ordered.length; i += MOVE_CHUNK) {
    chunks.push(ordered.slice(i, i + MOVE_CHUNK));
  }
  const result = emptyResult();
  const issue = (t: Task, message: string) => ({ taskId: t.id, label: taskLabel(t), message });
  let finished = 0;
  controls.onProgress(0, ordered.length);
  for (const chunk of chunks) {
    if (controls.stopped()) {
      result.notAttempted.push(...chunk.map((t) => t.id));
      result.skipped.push(...chunk.map((t) => issue(t, "Stopped before it")));
      continue;
    }
    const sent = chunk.filter((t) => controls.hidden(t.id) === null);
    for (const t of chunk) {
      const reason = controls.hidden(t.id);
      if (reason !== null) result.skipped.push(issue(t, reason));
    }
    try {
      if (sent.length > 0) {
        const answer = await sendWaiting(() => {
          const ids = sent.map((t) => t.id);
          return undo ? api.moveTasks(ids, undo) : api.moveTasks(ids);
        }, controls.stopped);
        result.done += answer.moved.length;
        for (const s of answer.skipped) {
          const task = byId.get(s.taskId);
          if (task) result.skipped.push(issue(task, s.reason));
        }
      }
    } catch (err) {
      result.failed.push(...sent.map((t) => issue(t, describeError(err))));
    }
    finished += chunk.length;
    controls.onProgress(finished, ordered.length);
  }
  return result;
}

/** The single unclaim's notice, said once for a batch. */
export function noteRequeueRisk(unclaimed: readonly Task[]): void {
  const { taskMasterEnabled, settings, projects, pushToast } = useDashboardStore.getState();
  if (!taskMasterEnabled || settings.taskMaster?.autoClaimPaused === true) return;
  if (unclaimed.every((t) => projects.find((p) => p.id === t.projectId)?.autoClaim === false))
    return;
  pushToast({
    kind: "info",
    message: "Auto-claim can queue these again. Move them to Backlog to keep them out.",
  });
}

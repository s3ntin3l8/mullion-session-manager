// The MCP tasks extension (`io.modelcontextprotocol/tasks`, 2026-07-28) for
// the long waits: `wait_for_session` and `wait_for_review` (issue #3641; the
// decision and the wire shapes are in docs/mcp-protocol.md).
//
// A client that declares the extension on a modern request gets a task
// handle back instead of a call held open: `tools/call` answers
// `resultType: "task"`, and the client polls `tasks/get` until the task is
// `completed` (or stops it with `tasks/cancel`).
//
// What a task is here:
//
// - **Its id is self-describing.** `mt1.<base64url JSON>` carries the tool,
//   its arguments (positionally, see TASK_TOOLS), when the task was created
//   and its deadline. This process keeps no record a task needs to survive: a
//   `tasks/get` for an id it does not hold (the CLI restarted the server)
//   rebuilds the wait from the id alone. The id is not signed, and needs not
//   be: the stdio process only ever acts with its own session's token, and
//   the backend scope-checks every op it runs (session scope waits only on its
//   own children and on runs it may ask about), so a forged id buys nothing a
//   direct tool call would not. A garbled one is refused (-32602).
//   Claude Code refuses a task id over 128 characters (observed: it rejects
//   the whole handle as malformed and cancels the task). A call whose
//   arguments would not fit (a wait_for_review naming a long repository and
//   branch) gets a short `mt1h.<nonce>` id instead, which only this process
//   can answer: after a restart its poll reports the task `failed`, with
//   "call the tool again".
// - **The wait itself is held, as a cache.** The task's tool call runs ONCE,
//   in this process, with the task's whole timeout, as the blocking tool
//   would: one `sessions.wait` / `reviews.wait` connection to the backend.
//   `tasks/get` only waits a few seconds on that call's outcome. Repeating a
//   short backend wait per poll would not be equivalent for reviews:
//   `reviews.wait` resolves its target (a GitHub/Hermes read) every time it
//   starts, and a run adopted from the repository's own workflow lives only
//   while somebody waits on it.
// - **Cancelling stops the waiting, never the work.** `tasks/cancel` closes
//   the held connection. The child session and the review run go on.
//
// No I/O of its own (the tool handlers do that, through the injected client),
// so it is unit-testable with fake timers: server.mjs is exercised only as a
// subprocess, which the coverage gate cannot see.

import crypto from "node:crypto";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** How often the client is asked to poll. Claude Code clamps it to 250-30000. */
export const TASK_POLL_INTERVAL_MS = 10_000;
/** How long `tasks/get` waits on the held call before answering `working`. */
export const TASK_GET_WINDOW_MS = 5_000;
/** How long `tools/call` lets the wait run before turning it into a task, so
 * a bad argument, a refusal or an answer that is already there comes back as
 * the plain result it is. */
export const TASK_GRACE_MS = 1_500;
/** Live (unsettled) tasks one process holds; past it a call blocks as before. */
export const MAX_LIVE_TASKS = 16;
/** How long, and how many, settled outcomes and cancelled ids are kept, so a
 * repeated `tasks/get` gets the same terminal answer. */
export const SETTLED_RETENTION_MS = 60 * 60_000;
export const MAX_SETTLED_TASKS = 64;
/** The shortest wait a task's call is given, even past its deadline: a
 * rebuilt task whose time is up still reads the status once to answer. */
const MIN_WAIT_MS = 1_000;

const ID_PREFIX = "mt1.";
const HELD_PREFIX = "mt1h.";
/** The longest task id Claude Code accepts. */
export const MAX_TASK_ID_LENGTH = 128;

/** The tools a task can stand for: a one-letter code for the id, and the
 * arguments the id carries, in order (anything else a call passes is not part
 * of the wait; the timeout is the id's deadline). */
export const TASK_TOOLS = {
  wait_for_session: { code: "s", args: ["sessionId", "afterSeq", "until"] },
  wait_for_review: { code: "r", args: ["run_id", "pr_number", "repo", "branch"] },
};
const BY_CODE = new Map(Object.entries(TASK_TOOLS).map(([name, spec]) => [spec.code, name]));

/** Thrown for a task id this server did not mint (or cannot read). */
export class TaskIdError extends Error {
  constructor(message = "unknown or malformed taskId") {
    super(message);
    this.name = "TaskIdError";
  }
}

/** Whether a modern request's claim declares the tasks extension.
 * @param {{ clientCapabilities?: unknown } | undefined} claim */
export function declaresTasks(claim) {
  const caps = /** @type {{ extensions?: Record<string, unknown> } | undefined} */ (
    claim?.clientCapabilities
  );
  const ext = caps?.extensions?.[TASKS_EXTENSION];
  return ext !== null && typeof ext === "object";
}

/** The self-describing id for a task, or undefined when it would be longer
 * than a client accepts. Times are kept to the second.
 * @param {{ tool: string, args: Record<string, unknown>, createdAt: number,
 *   deadline: number, nonce: string }} task */
export function encodeTaskId({ tool, args, createdAt, deadline, nonce }) {
  const spec = TASK_TOOLS[tool];
  const values = spec.args.map((key) => (args[key] === undefined ? null : args[key]));
  while (values.length > 0 && values[values.length - 1] === null) values.pop();
  const body = [
    spec.code,
    Math.floor(createdAt / 1000).toString(36),
    Math.ceil(deadline / 1000).toString(36),
    nonce,
    ...values,
  ];
  const id = ID_PREFIX + Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
  return id.length <= MAX_TASK_ID_LENGTH ? id : undefined;
}

/** A short id for a task only this process can answer. @param {string} nonce */
export function heldTaskId(nonce) {
  return HELD_PREFIX + nonce;
}

const BASE36 = /^[0-9a-z]{1,12}$/;

/** What a task id says: `{ held: true }` for a process-held id, otherwise the
 * tool, its arguments, and its times in ms. Throws TaskIdError on anything
 * this server did not mint.
 * @param {unknown} taskId */
export function decodeTaskId(taskId) {
  if (typeof taskId !== "string" || taskId.length > MAX_TASK_ID_LENGTH) throw new TaskIdError();
  if (taskId.startsWith(HELD_PREFIX)) {
    if (!/^[A-Za-z0-9_-]{8,32}$/.test(taskId.slice(HELD_PREFIX.length))) throw new TaskIdError();
    return { held: true };
  }
  if (!taskId.startsWith(ID_PREFIX)) throw new TaskIdError();
  let body;
  try {
    body = JSON.parse(Buffer.from(taskId.slice(ID_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    throw new TaskIdError();
  }
  if (!Array.isArray(body) || body.length < 4) throw new TaskIdError();
  const [code, created, deadline, nonce, ...values] = body;
  const tool = BY_CODE.get(code);
  if (
    !tool ||
    typeof created !== "string" ||
    !BASE36.test(created) ||
    typeof deadline !== "string" ||
    !BASE36.test(deadline) ||
    typeof nonce !== "string" ||
    values.length > TASK_TOOLS[tool].args.length
  ) {
    throw new TaskIdError();
  }
  const createdAt = parseInt(created, 36) * 1000;
  const deadlineMs = parseInt(deadline, 36) * 1000;
  if (deadlineMs < createdAt) throw new TaskIdError();
  /** @type {Record<string, unknown>} */
  const args = {};
  TASK_TOOLS[tool].args.forEach((key, i) => {
    if (values[i] !== undefined && values[i] !== null) args[key] = values[i];
  });
  return { held: false, tool, args, createdAt, deadline: deadlineMs, nonce };
}

/** A tool handler's return value as a CallToolResult. The same rules
 * server.mjs applies to a blocking call.
 * @param {unknown} value @param {string} toolName */
export function callToolResult(value, toolName) {
  if (value && typeof value === "object" && Array.isArray(/** @type {any} */ (value).content)) {
    return { content: /** @type {any} */ (value).content, isError: false };
  }
  if (typeof value === "string")
    return { content: [{ type: "text", text: value }], isError: false };
  throw new Error(`tool ${toolName} returned neither a string nor { content: [...] }`);
}

/** A thrown handler error as the CallToolResult the tool would have answered. */
export function errorResult(err) {
  return {
    content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
    isError: true,
  };
}

const iso = (ms) => new Date(ms).toISOString();

/**
 * @param {{
 *   tools: Array<{ name: string, handler: Function, task?: { timeoutMs: (args: any, ctx: any) => number } }>,
 *   client: unknown,
 *   host?: string,
 *   now?: () => number,
 *   graceMs?: number,
 *   windowMs?: number,
 *   maxLive?: number,
 * }} options
 */
export function createTaskRunner({
  tools,
  client,
  host,
  now = Date.now,
  graceMs = TASK_GRACE_MS,
  windowMs = TASK_GET_WINDOW_MS,
  maxLive = MAX_LIVE_TASKS,
}) {
  const byName = new Map(tools.filter((t) => t.task && TASK_TOOLS[t.name]).map((t) => [t.name, t]));
  /** Unsettled tasks, by id. */
  const live = new Map();
  /** Settled outcomes, by id, oldest first. */
  const settled = new Map();
  /** Cancelled ids (to their cancel time), oldest first. */
  const cancelled = new Map();

  function prune() {
    const cutoff = now() - SETTLED_RETENTION_MS;
    for (const store of [settled, cancelled]) {
      for (const [id, entry] of store) {
        const at = typeof entry === "number" ? entry : entry.outcome.settledAt;
        if (store.size <= MAX_SETTLED_TASKS && at >= cutoff) break;
        store.delete(id);
      }
    }
  }

  /** Starts the held call for a task. Its promise never rejects: a handler
   * error is the task's (error) result, and an unhandled rejection here would
   * take the whole server down. A new task passes its whole timeout as
   * `{ budgetMs }`; a rebuilt one passes none and waits for what is left of
   * its deadline.
   *
   * The handler's context is deliberately reduced to `{host, signal, task}`:
   * no `input`/`request`/`confirm`, so a task cannot ask the human. That fits
   * the two waits (they read only `ctx.signal`); a task-eligible tool that
   * needs a confirmation would have to ask before it becomes a task. */
  function start(id, tool, args, createdAt, deadline, { budgetMs } = {}) {
    const controller = new AbortController();
    const remaining = budgetMs ?? Math.max(deadline - now(), MIN_WAIT_MS);
    const entry = { id, tool, args, createdAt, deadline, controller, outcome: undefined };
    entry.promise = Promise.resolve()
      .then(() =>
        // `task: true`: the handler's own normalisation keeps this timeout,
        // with no per-call cap (normalizeWaitArgs).
        tool.handler({ ...args, timeoutSeconds: remaining / 1000 }, client, {
          host,
          signal: controller.signal,
          task: true,
        }),
      )
      .then((value) => callToolResult(value, tool.name))
      .catch((err) => errorResult(err))
      .then((result) => {
        entry.outcome = { result, settledAt: now() };
        // A cancelled task's late outcome is not kept: it stays cancelled.
        if (live.get(id) === entry) {
          live.delete(id);
          settled.set(id, entry);
          prune();
        }
      });
    live.set(id, entry);
    return entry;
  }

  /** Resolves after `ms`, or when `promise` settles first; never rejects. */
  function within(promise, ms) {
    let timer;
    return Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  function view(entry, status, extra = {}) {
    return {
      taskId: entry.id,
      status,
      createdAt: iso(entry.createdAt),
      lastUpdatedAt: iso(entry.outcome?.settledAt ?? entry.createdAt),
      ttlMs: null,
      pollIntervalMs: TASK_POLL_INTERVAL_MS,
      ...extra,
    };
  }

  function completed(entry) {
    return view(entry, "completed", {
      result: { ...entry.outcome.result, resultType: "complete" },
    });
  }

  return {
    /** Whether `tool` is answered with a task for a request with `claim`. */
    accepts(tool, claim) {
      return byName.get(tool?.name) === tool && declaresTasks(claim) && live.size < maxLive;
    },

    /** Runs a task-eligible tool call: the plain CallToolResult when it
     * settles within the grace period, otherwise a CreateTaskResult. When
     * `signal` aborts during the grace period (the client cancelled the
     * `tools/call`), the wait is stopped and undefined is returned: a
     * cancelled request gets no answer. */
    async call(tool, args, { signal } = {}) {
      let timeoutMs;
      try {
        timeoutMs = tool.task.timeoutMs(args, { host });
      } catch (err) {
        return errorResult(err);
      }
      const createdAt = now();
      const nonce = crypto.randomBytes(6).toString("base64url");
      const id =
        encodeTaskId({
          tool: tool.name,
          args,
          createdAt,
          deadline: createdAt + timeoutMs,
          nonce,
        }) ?? heldTaskId(crypto.randomBytes(12).toString("base64url"));
      const entry = start(id, tool, args, createdAt, createdAt + timeoutMs, {
        budgetMs: timeoutMs,
      });
      const onAbort = () => {
        live.delete(id);
        entry.controller.abort();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      await within(entry.promise, graceMs);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        settled.delete(id);
        return undefined;
      }
      if (entry.outcome) {
        // Answered directly: there is no task to poll, so none is kept.
        settled.delete(id);
        return entry.outcome.result;
      }
      return { resultType: "task", ...view(entry, "working") };
    },

    /** `tasks/get`: waits up to the window on the held call. */
    async get(taskId) {
      const decoded = decodeTaskId(taskId);
      const id = /** @type {string} */ (taskId);
      const cancelledView = () => {
        const at = cancelled.get(id);
        if (at === undefined) return undefined;
        const createdAt = decoded.held ? at : decoded.createdAt;
        return { ...view({ id, createdAt }, "cancelled"), lastUpdatedAt: iso(at) };
      };
      const early = cancelledView();
      if (early) return early;
      let entry = settled.get(id) ?? live.get(id);
      if (!entry) {
        if (decoded.held) {
          // Only this process could answer it, and this process is a new one.
          return view({ id, createdAt: now() }, "failed", {
            error: {
              code: -32603,
              message:
                "This wait was lost when the Mullion MCP server restarted. Call the tool again.",
            },
          });
        }
        if (live.size >= maxLive) {
          return view({ id, createdAt: decoded.createdAt }, "failed", {
            error: {
              code: -32603,
              message: "Too many waits are running in this MCP server. Call the tool again later.",
            },
          });
        }
        // Not held here (the server restarted): the id says what to wait for.
        entry = start(
          id,
          byName.get(decoded.tool),
          decoded.args,
          decoded.createdAt,
          decoded.deadline,
        );
      }
      if (!entry.outcome) await within(entry.promise, windowMs);
      // Cancelled while this poll waited: the cancel is the answer, not the
      // abort error it caused.
      const late = cancelledView();
      if (late) return late;
      return entry.outcome ? completed(entry) : view(entry, "working");
    },

    /** `tasks/cancel`: stops the waiting. A settled task stays as it was. */
    cancel(taskId) {
      decodeTaskId(taskId);
      const id = /** @type {string} */ (taskId);
      if (settled.has(id)) return {};
      const entry = live.get(id);
      if (entry) {
        live.delete(id);
        entry.controller.abort();
      }
      cancelled.set(id, now());
      prune();
      return {};
    },

    /** `tasks/update`: these tasks never ask for input, so there is nothing to
     * route; the ack is all the extension asks for. */
    update(taskId) {
      decodeTaskId(taskId);
      return {};
    },

    /** Live task count (tests). */
    get liveCount() {
      return live.size;
    },
  };
}

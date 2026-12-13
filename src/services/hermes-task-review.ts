import type { FastifyInstance } from "fastify";
import {
  checkHealth,
  getRun,
  isGone,
  isTerminal,
  postRun,
  resolveHermesConfig,
  stopRun,
} from "./hermes-client.js";
import type { HermesRun, PostRunResult } from "./hermes-client.js";
import { buildRelayTargetLines } from "./hermes-target-lines.js";
import { loadReviewHistory } from "./review-history.js";
import { parseReviewFindings, type ParsedReviewFindings } from "./task-prompt.js";

/**
 * A Task Master review run on Hermes. Unlike the GitHub relay
 * (`hermes-review.ts`), the reviewer posts nothing: it replies with the
 * findings JSON, and Mullion ingests and posts it through the usual path. The
 * run is addressed by its id alone, so it can be polled or stopped after a
 * Mullion restart.
 */

export interface TaskReviewTarget {
  owner: string;
  repo: string;
  prNumber: number;
  /** The exact commit to review. */
  headSha: string;
  /** The commit the previous round reviewed up to; set on a follow-up round. */
  baseSha?: string;
}

export interface TaskReviewRound {
  taskId: number;
  /** The review round of this task. */
  round: number;
  /** How many times this round was re-armed; keeps a re-armed round's key fresh. */
  rearms: number;
  /**
   * Epoch seconds the task entered `reviewing` (`tasks.reviewingAt`). A human
   * reject and re-review at the same head keeps round, rearms and head, but
   * resets this, so Hermes' 24h idempotency replay cannot return the old run.
   * A retry within one entry keeps it, so it still replays.
   */
  enteredAt: number;
}

/**
 * The dispatch message: where to look, what to read, and the output contract.
 * `prompt` is the Task Master review prompt (`buildReviewPrompt` with
 * `output: "reply"`, `workspace: "clone"`). The Target and commit/range lines
 * are the relay's, but not its "post as your GitHub App" paragraph.
 */
export function buildTaskReviewMessage(
  target: TaskReviewTarget,
  prompt: string,
  correction?: string,
  history?: string,
): string {
  const lines = buildRelayTargetLines("pull_request", target.owner, target.repo, target.prNumber, {
    headSha: target.headSha,
    baseSha: target.baseSha,
    // Each round runs in its own session (taskReviewSessionId).
    freshSession: true,
    history,
  });
  return (
    lines +
    "\nOutput contract: reply with ONLY the findings JSON object described below. This review " +
    "is read-only: post nothing to GitHub (no review, no comment, no check run), push nothing " +
    "and change nothing. Mullion reads your reply and posts the review itself. The reply is " +
    "exactly one JSON object with no prose around it, and every double quote inside a JSON " +
    'string value must be escaped (\\") or replaced with backticks or single quotes.\n' +
    (correction ? `\n${correction}\n` : "") +
    "\n" +
    prompt
  );
}

/**
 * Distinct from `reviewIdempotencyKey`'s `hermes-review:` prefix, so it can
 * never replay a GitHub-workflow review of the same range.
 */
export function taskReviewIdempotencyKey(target: TaskReviewTarget, r: TaskReviewRound): string {
  return (
    `mullion-task-review:${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${target.prNumber}` +
    `:t${r.taskId}:r${r.round}:x${r.rearms}:e${r.enteredAt}@${target.baseSha ?? ""}..${target.headSha}`
  );
}

/**
 * Not the per-PR `hermes-review-...` session of the relay. A re-armed round gets
 * its own session: reusing the old conversation made the model re-emit the same
 * unparseable reply.
 */
export function taskReviewSessionId(
  r: Pick<TaskReviewRound, "taskId" | "round" | "rearms">,
): string {
  const base = `mullion-task-${r.taskId}-r${r.round}`;
  return r.rearms > 0 ? `${base}-x${r.rearms}` : base;
}

const NOT_JSON_REASON = "The Hermes reply was not the findings JSON";
const MAX_PARSE_MESSAGE = 200;

/** The `JSON.parse` complaint about a reply, capped, or null when it parses (or is empty). */
export function describeJsonParseError(text: string): string | null {
  const raw = text.trim();
  if (raw === "") return null;
  try {
    JSON.parse(raw);
    return null;
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ");
    return msg.slice(0, MAX_PARSE_MESSAGE);
  }
}

/** The inconclusive reason for a reply that was not the findings JSON. */
export function notFindingsJsonReason(reply: string): string {
  const msg = describeJsonParseError(reply);
  return msg ? `${NOT_JSON_REASON} (${msg})` : NOT_JSON_REASON;
}

/**
 * The correction line for the next dispatch, derived from the stored findings
 * text when its last block is a not-the-findings-JSON inconclusive; null for
 * any other ending (timeout, run gone).
 */
export function correctionFromStoredFindings(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const tail = stored.trimEnd();
  const suffix = " — treat this review as inconclusive.";
  if (!tail.endsWith(suffix)) return null;
  const lastBlock = tail.slice(0, -suffix.length).split("\n\n").pop() ?? "";
  if (!lastBlock.startsWith(NOT_JSON_REASON)) return null;
  const m = /^[^(]*\((.*)\)$/s.exec(lastBlock);
  const detail = m ? `: ${m[1].slice(0, MAX_PARSE_MESSAGE)}` : "";
  return `Correction: your previous reply was not valid JSON${detail}; escape inner double quotes.`;
}

export interface TaskReviewDispatch extends PostRunResult {
  idempotencyKey: string;
  sessionId: string;
}

/** Starts a Task Master review run. Needs a Hermes URL and key, not the relay provider. */
export async function dispatchTaskReview(
  app: FastifyInstance,
  r: TaskReviewRound & {
    target: TaskReviewTarget;
    prompt: string;
    model?: string;
    provider?: string;
    /** The task's stored findings; a trailing unparseable-reply round adds a correction line. */
    previousFindings?: string | null;
  },
): Promise<TaskReviewDispatch> {
  const config = resolveHermesConfig(app, { requireProvider: false });
  await checkHealth(config.root);
  const idempotencyKey = taskReviewIdempotencyKey(r.target, r);
  const sessionId = taskReviewSessionId(r);
  const { owner, repo, prNumber, baseSha } = r.target;
  const history = baseSha
    ? await loadReviewHistory(app, owner, repo, prNumber, idempotencyKey)
    : undefined;
  const run = await postRun(config, {
    input: buildTaskReviewMessage(
      r.target,
      r.prompt,
      correctionFromStoredFindings(r.previousFindings) ?? undefined,
      history,
    ),
    sessionId,
    idempotencyKey,
    model: r.model,
    provider: r.provider,
  });
  return { ...run, idempotencyKey, sessionId };
}

export interface TaskReviewPoll extends HermesRun {
  /** Hermes finished the run (it says nothing about whether the reply parses). */
  terminal: boolean;
  /** Hermes no longer knows the run. */
  gone: boolean;
  /** The inconclusive reason should the reply turn out not to be the findings JSON. */
  notFindingsReason: string;
}

/** Reads a Task Master review run by id; `output` is the whole reply. */
export async function pollTaskReview(app: FastifyInstance, runId: string): Promise<TaskReviewPoll> {
  const run = await getRun(resolveHermesConfig(app, { requireProvider: false }), runId);
  return {
    ...run,
    terminal: isTerminal(run.status),
    gone: isGone(run.status),
    notFindingsReason: notFindingsJsonReason(run.output ?? ""),
  };
}

function parsesAsObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** The end of the string starting at `start` (a quote), or -1 when unterminated. */
function stringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i;
  }
  return -1;
}

/** The balanced `{...}` starting at `start`, ignoring braces inside strings. */
function balancedObject(text: string, start: number): string | null {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const end = stringEnd(text, i);
      if (end < 0) return null;
      i = end;
    } else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/**
 * The findings JSON object inside a reviewer's reply, for `parseReviewFindings`
 * (which only takes the bare JSON): the raw reply, else a fenced code block,
 * else the first balanced `{...}` object that parses. Null when there is none.
 */
export function extractFindingsJson(text: string): string | null {
  const raw = text.trim();
  if (raw === "") return null;
  if (parsesAsObject(raw)) return raw;
  for (const match of raw.matchAll(/```[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi)) {
    const body = match[1].trim();
    if (parsesAsObject(body)) return body;
  }
  for (let i = raw.indexOf("{"); i >= 0; i = raw.indexOf("{", i + 1)) {
    const candidate = balancedObject(raw, i);
    if (candidate !== null && parsesAsObject(candidate)) return candidate;
  }
  return null;
}

const UNSENT_RUN_PREFIX = "unsent:";

/**
 * The stand-in run id for a round whose dispatch never got through (Hermes
 * unreachable past the give-up window). It is stored in `reviewRunId` so the
 * round can be ingested as inconclusive and re-armed once; there is no run
 * behind it, so nothing may poll or stop it.
 */
export function unsentRunId(r: Pick<TaskReviewRound, "taskId" | "round" | "rearms">): string {
  return `${UNSENT_RUN_PREFIX}${r.taskId}:r${r.round}:x${r.rearms}`;
}

export function isUnsentRunId(runId: string): boolean {
  return runId.startsWith(UNSENT_RUN_PREFIX);
}

/**
 * Stops a review run that nothing points at any more, fire-and-forget like
 * `killSession`: the caller has already cleared the task's handle, so a
 * failure here only leaves a Hermes run to finish on its own. Null and
 * synthetic ids are ignored.
 */
export function stopHermesRunQuietly(app: FastifyInstance, runId: string | null | undefined): void {
  if (typeof runId !== "string" || isUnsentRunId(runId)) return;
  void (async () => {
    try {
      await stopRun(resolveHermesConfig(app, { requireProvider: false }), runId);
    } catch (err) {
      app.log.warn({ err, runId }, "task reconcile: failed to stop the Hermes review run");
    }
  })();
}

/** How much of a failed run's unparseable reply the inconclusive note keeps. */
const FAILED_REPLY_TAIL_CHARS = 2000;

/** The inconclusive reason for a terminal run whose reply is not the findings
 * JSON: a completed run's own reason, or a failed run's `failed` line followed
 * by the tail of what it did say (never the whole reply). */
export function failedReplyReason(
  poll: Pick<TaskReviewPoll, "status" | "output" | "notFindingsReason">,
  failedLine: string,
): string {
  if (poll.status === "completed") return poll.notFindingsReason;
  const text = (poll.output ?? "").trim();
  const tail =
    text.length > FAILED_REPLY_TAIL_CHARS ? `…${text.slice(-FAILED_REPLY_TAIL_CHARS)}` : text;
  return `${failedLine}\n\nEnd of the reply:\n${tail}`;
}

/** Appended to a structured verdict's round comment when a Hermes run ended
 * before finishing (turn cap), so a reader knows the review was cut short. */
export function cutShortNote(finished: boolean, latch: { kind: string }): string {
  return !finished && latch.kind === "run"
    ? "\n\n_This review ran out of turns; only the areas it reached were reviewed._"
    : "";
}

/**
 * Reads a terminal run's reply into a structured verdict (or null) plus the
 * inconclusive reason for when there is none. A failed run (typically one that
 * hit the bot's turn cap) with a non-empty reply is parsed exactly like a
 * completed one; any other terminal status is never parsed.
 */
export function parseTerminalReply(
  poll: Pick<TaskReviewPoll, "status" | "output" | "error" | "notFindingsReason">,
  opts: { ignorePrevious: boolean },
): { parsed: ParsedReviewFindings | null; reason: string } {
  const reason = `The Hermes review ${poll.status}${poll.error ? `: ${poll.error}` : ""}`;
  if (poll.status !== "completed" && !(poll.status === "failed" && poll.output?.trim())) {
    return { parsed: null, reason };
  }
  const json = extractFindingsJson(poll.output ?? "");
  const candidate = json === null ? null : parseReviewFindings(json, opts);
  // An unstructured reply parses as a freeform changes-requested; from an
  // external reviewer that is noise, not a verdict.
  if (candidate?.structured) return { parsed: candidate, reason };
  return { parsed: null, reason: failedReplyReason(poll, reason) };
}

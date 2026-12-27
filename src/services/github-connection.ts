// The connection pool for GitHub API calls, and its self-repair (#4186). A
// pool whose connections have broken stays broken, and the callers' retries
// reuse it, so every call keeps timing out until a restart. After enough
// consecutive network failures the pool is replaced with a new one.
//
// A failure is fetch() rejecting (timeout or network error). Any HTTP
// response, 4xx and 5xx included, is a success: GitHub was reached. Retry,
// timeout and rate-limit handling stay with the callers.

import type { Dispatcher } from "undici";
import { createOutboundDispatcher } from "./outbound-http.js";

const FAILURES_BEFORE_RESET = 5;
const MIN_RESET_INTERVAL_MS = 60_000;

export interface GitHubConnectionState {
  /** Failures since the last response. */
  consecutiveFailures: number;
  /** Epoch ms of the first of those failures, or null while reachable. */
  unreachableSince: number | null;
  lastSuccessAt: number | null;
  poolResets: number;
}

export interface GitHubConnectionLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

// Its own pool, apart from the global dispatcher, so it can be replaced.
const newAgent = createOutboundDispatcher;

let agent = newAgent();
let now: () => number = Date.now;
let logger: GitHubConnectionLogger | undefined;
let consecutiveFailures = 0;
// Only the current agent's failures: a new pool gets its own five chances.
let agentFailures = 0;
let unreachableSince: number | null = null;
let lastSuccessAt: number | null = null;
let lastResetAt: number | null = null;
let poolResets = 0;
// Set by a reset, cleared by the next response, which logs the recovery.
let recoveryPending = false;

export function setGitHubConnectionLogger(log: GitHubConnectionLogger | undefined): void {
  logger = log;
}

export function getGitHubConnectionState(): GitHubConnectionState {
  return { consecutiveFailures, unreachableSince, lastSuccessAt, poolResets };
}

function recordSuccess(): void {
  const at = now();
  if (recoveryPending) {
    logger?.info(
      { unreachableMs: unreachableSince === null ? null : at - unreachableSince },
      "[github-connection] GitHub is reachable again",
    );
    recoveryPending = false;
  }
  consecutiveFailures = 0;
  agentFailures = 0;
  unreachableSince = null;
  // The once-a-minute limit only covers failures that continue.
  lastResetAt = null;
  lastSuccessAt = at;
}

function recordFailure(used: Dispatcher): void {
  // A request started on a replaced pool says nothing about the new one.
  // This also makes concurrent failures cause a single reset.
  if (used !== agent) return;
  const at = now();
  consecutiveFailures++;
  agentFailures++;
  unreachableSince ??= at;
  if (agentFailures < FAILURES_BEFORE_RESET) return;
  if (lastResetAt !== null && at - lastResetAt < MIN_RESET_INTERVAL_MS) return;

  agent = newAgent();
  agentFailures = 0;
  lastResetAt = at;
  poolResets++;
  recoveryPending = true;
  logger?.warn(
    {
      consecutiveFailures,
      msSinceLastSuccess: lastSuccessAt === null ? null : at - lastSuccessAt,
    },
    "[github-connection] Replacing the GitHub connection pool after repeated network failures",
  );
  // Not awaited: destroy() rejects whatever is still in flight on the old
  // pool, and each of those callers handles its own rejection.
  void used.destroy().catch(() => {});
}

/** fetch() on the GitHub pool, recording whether GitHub was reached. */
export async function githubFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const used = agent;
  let res: Response;
  try {
    // CodeQL's js/file-access-to-http flags the fetch below: callers put repo
    // refs from `.git/config` and other local file data into the URL and body.
    // That is the intended shape of a GitHub integration: the API base is
    // operator config set once at boot, never request-derived, and callers
    // validate and encode their repo refs where they build the URL. The alert
    // is meant to be dismissed as won't-fix in the Security tab, since
    // codeql.yml has no step that honours an inline suppression.
    res = await fetch(url, { ...init, dispatcher: used } as RequestInit);
  } catch (err) {
    recordFailure(used);
    throw err;
  }
  recordSuccess();
  return res;
}

export function resetGitHubConnectionForTests(options: { now?: () => number } = {}): void {
  void agent.destroy().catch(() => {});
  agent = newAgent();
  now = options.now ?? Date.now;
  logger = undefined;
  consecutiveFailures = 0;
  agentFailures = 0;
  unreachableSince = null;
  lastSuccessAt = null;
  lastResetAt = null;
  poolResets = 0;
  recoveryPending = false;
}

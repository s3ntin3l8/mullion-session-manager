// The GitHub request budget (#4238): what the X-RateLimit-* headers last said,
// per token identity and resource, and the reserve kept back for task work.
// Background requests (the PR poller and the display-only checks) are slowed
// down and then refused locally as a budget runs low, so that a user's requests
// and a task's own progress still have some left.
//
// The token is never stored: an entry is keyed by the identity derived from it.
// Process-local; a restart starts with no budget known, which changes nothing.
//
// Imports nothing else from the GitHub client that sends requests, so every
// sender can import it without a cycle.

import { AsyncLocalStorage } from "node:async_hooks";
import { githubBudgetIdentity } from "./github-token-identity.js";

/** Below this share of the limit, background sweeps run less often. */
const SLOW_BELOW = 0.25;
/** Below this share of the limit, background requests are refused locally. */
const REFUSE_BELOW = 0.1;
/** How much longer a background sweep's interval gets below SLOW_BELOW. */
export const BACKGROUND_SLOWDOWN = 4;

const MAX_ENTRIES = 500;

export type GitHubResource = "core" | "graphql" | (string & {});

export interface GitHubBudget {
  limit: number;
  remaining: number;
  /** Epoch ms; the entry is gone from then on. */
  resetAt: number;
}

export type GitHubReserve =
  { level: "ok" } | ({ level: "slow" | "refuse" } & GitHubBudget & { resource: GitHubResource });

export interface GitHubBudgetLogger {
  info(obj: object, msg: string): void;
}

// -------------------------------------------------------------------- priority

const priorityScope = new AsyncLocalStorage<"background" | "normal">();

/**
 * Runs `fn` with every GitHub request it causes marked as background. As with
 * runAsGitHubCaller, wrap the body of a sweep, not the call that arms its timer.
 */
export function runAtBackgroundPriority<T>(fn: () => T): T {
  return priorityScope.run("background", fn);
}

/** For work a background sweep starts that a task or a user depends on. */
export function runAtNormalPriority<T>(fn: () => T): T {
  return priorityScope.run("normal", fn);
}

export function isBackgroundGitHubRequest(): boolean {
  return priorityScope.getStore() === "background";
}

// ----------------------------------------------------------------------- store

const budgets = new Map<string, GitHubBudget & { resource: GitHubResource }>();

export function githubResourceOf(path: string): GitHubResource {
  return path.split("?")[0] === "/graphql" ? "graphql" : "core";
}

export const ANONYMOUS_CREDENTIAL = "anonymous";

/**
 * Which credential an Authorization header spends from, for the budget below and
 * the rate-limit pause (github-fetch.ts). Never contains the token.
 */
export function githubCredentialKey(authorization: string | null | undefined): string {
  if (!authorization) return ANONYMOUS_CREDENTIAL;
  const token = authorization.replace(/^\s*(bearer|token)\s+/i, "").trim();
  // An App JWT is signed anew for every call; the App it speaks for is not.
  return appIdOfJwt(token) ?? githubBudgetIdentity(token);
}

function appIdOfJwt(token: string): string | null {
  const parts = token.split(".");
  if (!token.startsWith("eyJ") || parts.length !== 3) return null;
  try {
    const { iss } = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      iss?: string | number;
    };
    return `app-jwt:${iss ?? ""}`;
  } catch {
    return "app-jwt:";
  }
}

function keyFor(authorization: string, resource: GitHubResource): string {
  return `${githubCredentialKey(authorization)} ${resource}`;
}

function headerNumber(headers: Headers | undefined, name: string): number | null {
  const value = headers?.get(name);
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Records a response's budget headers; a response without them changes nothing. */
export function noteGitHubBudget(
  authorization: string | null | undefined,
  path: string,
  headers: Headers | undefined,
): void {
  // An App JWT is signed anew for every call, so its entry would never be read.
  if (!authorization || /^\s*bearer\s+eyJ[^.]*\.[^.]+\.[^.]+$/i.test(authorization)) return;
  const limit = headerNumber(headers, "x-ratelimit-limit");
  const remaining = headerNumber(headers, "x-ratelimit-remaining");
  const reset = headerNumber(headers, "x-ratelimit-reset");
  if (limit === null || remaining === null || reset === null || limit <= 0) return;
  const resetAt = reset * 1000;
  const now = Date.now();
  if (resetAt <= now) return;
  const resource = headers?.get("x-ratelimit-resource") || githubResourceOf(path);
  const key = keyFor(authorization, resource);
  if (!budgets.has(key) && budgets.size >= MAX_ENTRIES) {
    for (const [k, entry] of budgets) if (entry.resetAt <= now) budgets.delete(k);
    if (budgets.size >= MAX_ENTRIES) budgets.delete(budgets.keys().next().value!);
  }
  budgets.set(key, { limit, remaining, resetAt, resource });
  trackHold();
}

/** How close the budget a request would spend from is to running out. */
export function githubReserve(
  authorization: string,
  resource: GitHubResource = "core",
): GitHubReserve {
  const key = keyFor(authorization, resource);
  const entry = budgets.get(key);
  if (!entry) return { level: "ok" };
  if (entry.resetAt <= Date.now()) {
    budgets.delete(key);
    return { level: "ok" };
  }
  const share = entry.remaining / entry.limit;
  if (share >= SLOW_BELOW) return { level: "ok" };
  return { level: share < REFUSE_BELOW ? "refuse" : "slow", ...entry };
}

/** The last reset among the budgets now too low for background requests. */
export function backgroundPausedUntil(): number | null {
  const now = Date.now();
  let until: number | null = null;
  for (const entry of budgets.values()) {
    if (entry.resetAt <= now || entry.remaining / entry.limit >= REFUSE_BELOW) continue;
    until = Math.max(until ?? 0, entry.resetAt);
  }
  return until;
}

// -------------------------------------------- one line when the hold is over

let logger: GitHubBudgetLogger | undefined;
let pausedUntil = 0;
let holdStartedAt: number | null = null;
let holdTimer: ReturnType<typeof setTimeout> | null = null;

export function setGitHubBudgetLogger(next: GitHubBudgetLogger | undefined): void {
  logger = next;
}

/**
 * GitHub refused a request. Only times the resume log line and gates nothing:
 * the pauses themselves are kept per credential (github-fetch.ts).
 */
export function noteGitHubPause(until: number): void {
  pausedUntil = Math.max(pausedUntil, until);
  trackHold();
}

// Follows one stretch of "paused or in reserve" from start to end. A refusal by
// GitHub has its own warning (github-request-stats.ts), so only a hold that
// begins with the reserve is announced here.
function trackHold(): void {
  const now = Date.now();
  const reserveUntil = backgroundPausedUntil();
  const until = Math.max(pausedUntil, reserveUntil ?? 0);
  if (holdTimer) clearTimeout(holdTimer);
  holdTimer = null;
  if (until > now) {
    if (holdStartedAt === null) {
      holdStartedAt = now;
      if (pausedUntil <= now) {
        logger?.info(
          { resumeAt: new Date(until).toISOString() },
          "[github] the request budget is low; background requests are paused",
        );
      }
    }
    holdTimer = setTimeout(trackHold, until - now);
    holdTimer.unref?.();
  } else if (holdStartedAt !== null) {
    logger?.info(
      { durationMs: now - holdStartedAt },
      "[github] GitHub requests are back to normal",
    );
    holdStartedAt = null;
  }
}

export function resetGitHubBudgetForTests(): void {
  budgets.clear();
  pausedUntil = 0;
  holdStartedAt = null;
  if (holdTimer) clearTimeout(holdTimer);
  holdTimer = null;
}

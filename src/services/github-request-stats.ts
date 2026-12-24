// Process-local count of the GitHub API requests this process actually sent
// (#4253), so that "what used the budget?" has an answer after a rate limit.
// Recorded at the three senders (githubApiFetch, githubRequest, the PR review
// poller's graphql), per attempt, so retries are included and requests refused
// locally are not. Not persisted: a restart starts from zero.
//
// Deliberately imports nothing else from the GitHub client, so every sender
// can import it without a cycle.

import { AsyncLocalStorage } from "node:async_hooks";

/** Who caused a request. A closed set, which keeps the number of keys bounded. */
export type GitHubCaller =
  | "pr-poller"
  | "task-reconciler"
  | "task-watcher"
  | "session-reconciler"
  | "webhook-reconciler"
  | "git-fetcher"
  | "session-token-refresher"
  | "review-marker-sweep"
  | "worktree-sweep"
  | "webhook"
  | "request"
  | "other";

export type GitHubCredential = "app" | "app-jwt" | "shared" | "none";

/** A 304 answer to a conditional request does not use the primary limit. */
export type GitHubRequestResult = "304" | "response" | "no-response";

export interface GitHubRequestCount {
  method: string;
  route: string;
  credential: GitHubCredential;
  caller: GitHubCaller;
  result: GitHubRequestResult;
  count: number;
}

export interface GitHubRequestStats {
  windowMinutes: number;
  total: number;
  byCredential: Partial<Record<GitHubCredential, { total: number; notModified: number }>>;
  /** Largest first. */
  requests: GitHubRequestCount[];
}

export interface GitHubRequestStatsLogger {
  warn(obj: object, msg: string): void;
}

const WINDOW_MINUTES = 60;
const MINUTE_MS = 60_000;
const LOG_TOP = 10;
const KNOWN_METHODS = new Set(["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"]);

// ---------------------------------------------------------------- caller scope

const callerScope = new AsyncLocalStorage<GitHubCaller>();

/**
 * Runs `fn` with `caller` as the label of every GitHub request it causes,
 * including the asynchronous work it starts. Wrap the body of a sweep, not the
 * call that arms its timer: a timer created inside a scope keeps that scope.
 */
export function runAsGitHubCaller<T>(caller: GitHubCaller, fn: () => T): T {
  return callerScope.run(caller, fn);
}

export function currentGitHubCaller(): GitHubCaller {
  return callerScope.getStore() ?? "other";
}

// ------------------------------------------------------------- route templates

// Every path this codebase requests, below /repos/:owner/:repo. A segment that
// starts with ":" matches exactly one segment; one that ends in "+" matches the
// rest of the path (file paths, branch names and tags may contain slashes). A
// path that matches nothing is counted as ":other", so no raw ID, SHA or name
// can ever become part of a key. Add a line here for a new endpoint.
const REPO_ROUTES = [
  "",
  "actions/jobs/:n/logs",
  "actions/jobs/:n/rerun",
  "actions/runs",
  "actions/runs/:n/approve",
  "actions/runs/:n/jobs",
  "actions/runs/:n/rerun-failed-jobs",
  "actions/workflows",
  "actions/workflows/:n/dispatches",
  "check-runs",
  "check-runs/:n",
  "code-scanning/alerts",
  "code-scanning/alerts/:n",
  "commits/:sha",
  "commits/:sha/check-runs",
  "compare/:range+",
  "contents",
  "contents/:path+",
  "git/ref/heads/:branch+",
  "git/refs/heads/:branch+",
  "hooks",
  "hooks/:n",
  "issues",
  "issues/:n",
  "issues/:n/assignees",
  "issues/:n/comments",
  "issues/:n/dependencies/blocked_by",
  "issues/:n/dependencies/blocking",
  "issues/:n/labels",
  "issues/:n/labels/:label+",
  "issues/:n/sub_issues",
  "pulls",
  "pulls/:n",
  "pulls/:n/commits",
  "pulls/:n/files",
  "pulls/:n/merge",
  "pulls/:n/reviews",
  "pulls/:n/update-branch",
  "releases",
  "releases/tags/:tag+",
];

const ROUTES = [
  "app",
  "app/installations",
  "app/installations/:n/access_tokens",
  "graphql",
  "user",
  ...REPO_ROUTES.map((r) => (r ? `repos/:owner/:repo/${r}` : "repos/:owner/:repo")),
].map((template) => ({ template: `/${template}`, parts: template.split("/") }));

function matches(parts: string[], segments: string[]): boolean {
  const rest = parts[parts.length - 1].endsWith("+");
  if (rest ? segments.length < parts.length : segments.length !== parts.length) return false;
  return parts.every((part, i) => part.startsWith(":") || part === segments[i]);
}

/** `/repos/o/r/pulls/7?x=1` -> `/repos/:owner/:repo/pulls/:n`. */
export function githubRouteTemplate(path: string): string {
  const segments = path.split("?")[0].split("/").filter(Boolean);
  const route = ROUTES.find((r) => matches(r.parts, segments));
  if (route) return route.template.replace(/\+$/, "");
  return segments[0] === "repos" ? "/repos/:owner/:repo/:other" : "/:other";
}

// ------------------------------------------------------------------ credential

/** Which credential an Authorization header value carries. */
export function githubCredentialKind(authorization: string | null | undefined): GitHubCredential {
  const token = authorization?.replace(/^\s*(bearer|token)\s+/i, "").trim();
  if (!token) return "none";
  // GitHub's prefix for App installation tokens.
  if (token.startsWith("ghs_")) return "app";
  // The App's own signed JWT: three dot-separated base64url parts.
  if (/^eyJ[\w-]*\.[\w-]+\.[\w-]+$/.test(token)) return "app-jwt";
  return "shared";
}

// -------------------------------------------------------------------- counting

// minute number -> key -> count. At most WINDOW_MINUTES buckets, and the keys
// come from closed sets only.
const buckets = new Map<number, Map<string, GitHubRequestCount>>();

function prune(nowMinute: number): void {
  for (const minute of buckets.keys()) {
    if (minute <= nowMinute - WINDOW_MINUTES) buckets.delete(minute);
  }
}

/** Counts one request that was sent. Never throws. */
export function recordGitHubRequest(sent: {
  method: string;
  path: string;
  authorization: string | null | undefined;
  /** The HTTP status, or undefined when no response arrived. */
  status: number | undefined;
}): void {
  try {
    const upper = sent.method.toUpperCase();
    const method = KNOWN_METHODS.has(upper) ? upper : "OTHER";
    const route = githubRouteTemplate(sent.path);
    const credential = githubCredentialKind(sent.authorization);
    const caller = currentGitHubCaller();
    const result: GitHubRequestResult =
      sent.status === undefined ? "no-response" : sent.status === 304 ? "304" : "response";

    const minute = Math.floor(Date.now() / MINUTE_MS);
    let bucket = buckets.get(minute);
    if (!bucket) {
      prune(minute);
      bucket = new Map();
      buckets.set(minute, bucket);
    }
    const key = [method, route, credential, caller, result].join(" ");
    const entry = bucket.get(key);
    if (entry) entry.count++;
    else bucket.set(key, { method, route, credential, caller, result, count: 1 });
  } catch {
    // Counting is diagnostics only: it must not make a request fail.
  }
}

export function githubRequestStats(): GitHubRequestStats {
  prune(Math.floor(Date.now() / MINUTE_MS));
  const merged = new Map<string, GitHubRequestCount>();
  for (const bucket of buckets.values()) {
    for (const [key, entry] of bucket) {
      const sum = merged.get(key);
      if (sum) sum.count += entry.count;
      else merged.set(key, { ...entry });
    }
  }
  const requests = [...merged.values()].sort((a, b) => b.count - a.count);
  const stats: GitHubRequestStats = {
    windowMinutes: WINDOW_MINUTES,
    total: 0,
    byCredential: {},
    requests,
  };
  for (const { credential, result, count } of requests) {
    stats.total += count;
    const kind = (stats.byCredential[credential] ??= { total: 0, notModified: 0 });
    kind.total += count;
    if (result === "304") kind.notModified += count;
  }
  return stats;
}

// ------------------------------------------------------------------- the log

let logger: GitHubRequestStatsLogger | undefined;
// Until when each pause has already been logged, keyed `<pause> <credential>`.
// An empty credential is a pause of every authenticated one (a secondary REST
// limit) or the review poller's own GraphQL backoff.
const loggedUntil = new Map<string, number>();

export function setGitHubRequestStatsLogger(next: GitHubRequestStatsLogger | undefined): void {
  logger = next;
}

/**
 * Call when GitHub itself refused a request because of a limit, with the time
 * the resulting pause ends. Logs what used the last hour, once per pause.
 */
export function noteGitHubRefusal(
  resumeAt: number,
  pause: "rest" | "graphql" = "rest",
  details: object = {},
  credential = "",
): void {
  try {
    const now = Date.now();
    const key = `${pause} ${credential}`;
    const logged = now < (loggedUntil.get("rest ") ?? 0) || now < (loggedUntil.get(key) ?? 0);
    loggedUntil.set(key, Math.max(loggedUntil.get(key) ?? 0, resumeAt));
    if (logged) return;
    const { total, byCredential, requests } = githubRequestStats();
    logger?.warn(
      {
        ...details,
        resumeAt: new Date(resumeAt).toISOString(),
        total,
        byCredential,
        top: requests.slice(0, LOG_TOP),
      },
      "[github] GitHub refused a request because of a limit; the largest request sources of the last 60 minutes",
    );
  } catch {
    // Same rule as recordGitHubRequest.
  }
}

export function resetGitHubRequestStatsForTests(): void {
  buckets.clear();
  loggedUntil.clear();
}

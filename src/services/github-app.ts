import crypto from "node:crypto";
import { validateGitHubRepoRef } from "./github.js";
import { classifyRateLimit, githubApiFetch, GitHubRateLimitError } from "./github-fetch.js";
import { runAtNormalPriority } from "./github-budget.js";
import {
  registerGitHubBudgetIdentity,
  registerGitHubTokenIdentity,
} from "./github-token-identity.js";

// #489 — GitHub App installation tokens, configured independently of the
// shared PAT/OAuth token in github-integration.ts. This is a deliberate,
// narrowly-scoped reversal of a prior decision (docs/roadmap.md's issue #60
// "GitHub App investigation," resolved by #384 in favor of PAT-registered
// webhooks + adaptive polling). Two permission flavors are minted per repo:
// "write" for Task Master's own write paths (task-github-sync.ts,
// task-promote.ts, git-push.ts) plus its issue ingest reads, and "read" for
// the base GitHub integration's own reads (repo-status widget, PR/CI
// poller). Both fall back to the shared PAT/OAuth token when the App isn't
// configured, isn't installed on a given owner, or a mint fails. Webhook
// registration is the one exception that stays on the PAT/OAuth token
// unconditionally — a GitHub App doesn't create per-repo hooks, it receives
// events by installation, so there's no App-token equivalent to fall back
// *to*.
//
// A GitHub App installation token scopes to a *repository* + a permission
// set, never to an individual issue/task — "per-task" in practice means
// minted fresh per task, limited to that task's repo and the minimum
// permission set, short-lived (~1h), not a token bound to one issue number.

// GitHub rejects an app JWT with `exp` more than 10 minutes out; 9 minutes
// leaves margin for clock skew between this host and GitHub's.
const APP_JWT_TTL_SECONDS = 9 * 60;

export class GitHubAppError extends Error {
  // Hermes review, PR #512 — carries the HTTP status when the failure came
  // from a real (non-OK) GitHub response, so getInstallationToken's own
  // catch can tell an expected 4xx (permission/installation mismatch —
  // worth negative-caching) apart from a transient failure (network error,
  // timeout, 5xx — should retry naturally, not sit cached-failed for the
  // full TTL). Undefined for a failure that never got an HTTP response at
  // all (fetch itself threw, or the AbortSignal timeout fired).
  status?: number;
  // Set on a 422 mint when the installation's grants could be read: the
  // requested permissions it lacks, e.g. "statuses: read".
  missingPermissions?: string[];
  constructor(message: string, status?: number, missingPermissions?: string[]) {
    super(message);
    this.name = "GitHubAppError";
    this.status = status;
    this.missingPermissions = missingPermissions;
  }
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Signs a GitHub App JWT (RS256) per GitHub's own spec: `iat` backdated 60s
 * to tolerate clock skew, `exp` within the 10-minute ceiling, `iss` the
 * numeric App id. Uses `node:crypto` directly rather than a JWT library —
 * the claim set is fixed and tiny, not worth a dependency.
 *
 * Hermes review, PR #504: deliberately single-key only — no `kid` header
 * claim. GitHub only requires `kid` when an App has more than one *active*
 * private key at once, which happens mid-rotation under GitHub's own
 * recommended flow (add a new key, wait, then remove the old one). Mullion
 * stores exactly one key (`setGitHubApp` overwrites, it doesn't add), so
 * this is a real but narrow limitation: mint requests during that
 * multi-key window could 401 and silently fall back to the PAT. Multi-key
 * support would mean storing/selecting among several keys — larger scope
 * than a single credential slot takes on; documented here rather than
 * silently dropped.
 */
export function signAppJwt(appId: string, privateKeyPem: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({ iat: now - 60, exp: now + APP_JWT_TTL_SECONDS, iss: appId }),
  );
  const signingInput = `${header}.${payload}`;
  let signature: Buffer;
  try {
    signature = crypto.sign("RSA-SHA256", Buffer.from(signingInput), privateKeyPem);
  } catch {
    // Hermes review, PR #504: deliberately drops the underlying error's
    // own message — some Node/OpenSSL versions echo key material back in
    // a signing error string, and this error is both logged
    // (app.log.warn in resolveGitHubToken) and surfaced to callers, so
    // there's no safe place downstream to redact it. A fixed message is
    // the only sanitization that actually holds.
    throw new GitHubAppError("Failed to sign GitHub App JWT — check the configured private key");
  }
  return `${signingInput}.${base64url(signature)}`;
}

// A refusal by GitHub for a limit is the same as one refused locally during the
// pause: not a failed mint, so it is not negative-cached and no caller falls
// back to the shared token.
function throwIfRateLimited(res: Response): void {
  const rateLimit = classifyRateLimit(res);
  if (rateLimit) throw rateLimit;
}

interface InstallationSummary {
  id: number;
  login: string;
}

/**
 * Lists this App's installations, so a repo owner can be resolved to an
 * installation id. Not cached — called only on a cache miss in
 * `resolveGitHubToken`, at most once per (owner, repo) per token TTL.
 *
 * Hermes review, PR #504: capped at the first 100 installations (one
 * page, no `Link`-header pagination) — deliberately, matching
 * `github.ts`'s own "glance list, not an exhaustive report" scope for
 * the repository widget. An App installed on more than 100 accounts would
 * silently fail to resolve an owner past that page, falling back to the
 * shared PAT — acceptable for now given the intended usage (a handful of
 * repos/orgs an install actually writes to), but a real limit if this
 * ever needs to scale past it.
 */
export async function listInstallations(appJwt: string): Promise<InstallationSummary[]> {
  let res: Response;
  try {
    // Normal priority: a token a background sweep needs is not refused by the reserve.
    res = await runAtNormalPriority(() =>
      githubApiFetch("/app/installations?per_page=100", {
        headers: { Authorization: `Bearer ${appJwt}` },
      }),
    );
  } catch (err) {
    // Refused locally during the pause: not a failed mint (#4238).
    if (err instanceof GitHubRateLimitError) throw err;
    // Hermes review, PR #504 (round 7): a raw network failure or the
    // AbortSignal timeout firing must surface as a `GitHubAppError` too,
    // not a bare `TypeError`/`DOMException` — `resolveGitHubToken`
    // (github-integration.ts) narrows its own catch to this error type
    // specifically so it can tell "the GitHub App path failed in an
    // expected, fall-back-to-the-PAT way" apart from an actual bug in its
    // own code, and that only works if every expected failure mode here
    // is consistently wrapped.
    throw new GitHubAppError(
      `GitHub App installations list request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) {
    throwIfRateLimited(res);
    throw new GitHubAppError(
      `GitHub App installations list failed (HTTP ${res.status})`,
      res.status,
    );
  }
  const items = (await res.json()) as Array<{ id: number; account?: { login?: string } }>;
  return items
    .filter((item) => item.account?.login)
    .map((item) => ({ id: item.id, login: item.account!.login! }));
}

export interface AuthenticatedApp {
  id: number;
  slug: string;
  name: string;
}

/**
 * #514 — `GET /app`: the authenticated App's own identity, straight from
 * GitHub. App-JWT-only auth, no installation required (unlike
 * `listInstallations`, which needs at least one), so this is the cheapest
 * possible live check that a (appId, privateKey) pair is genuinely valid
 * and that the key belongs to *this* App id specifically — not just any
 * RSA key GitHub happens to accept. Used by
 * `github-integration.ts`'s `verifyAppCredentials` at `PUT
 * /api/integrations/github/app` time, so a wrong-App key gets rejected at
 * configuration time rather than silently degrading every subsequent write
 * to the PAT fallback.
 */
export async function getAuthenticatedApp(appJwt: string): Promise<AuthenticatedApp> {
  let res: Response;
  try {
    res = await githubApiFetch("/app", {
      headers: { Authorization: `Bearer ${appJwt}` },
    });
  } catch (err) {
    // Same reason as listInstallations/mintInstallationToken above — every
    // expected failure mode from this file must arrive at
    // resolveGitHubToken (and here, verifyAppCredentials) as a
    // GitHubAppError, never a bare TypeError/DOMException.
    throw new GitHubAppError(
      `GitHub App identity request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) {
    throw new GitHubAppError(`GitHub App identity request failed (HTTP ${res.status})`, res.status);
  }
  const body = (await res.json()) as { id: number; slug?: string; name?: string };
  return { id: body.id, slug: body.slug ?? "", name: body.name ?? "" };
}

/**
 * #514 — a SHA-256 fingerprint of the key's public half, base64-encoded,
 * matching GitHub's own documented recipe for displaying a private key's
 * fingerprint on the App's settings page (`openssl rsa -in key.pem -pubout
 * -outform DER | openssl sha256 -binary | openssl base64`). Not a secret —
 * derived from the public component, and GitHub itself shows the identical
 * value — so it's safe to return from a status endpoint. Lets an operator
 * confirm a rotation actually landed (comparing this against GitHub's own
 * display) without ever seeing the private key itself.
 */
export function computeKeyFingerprint(privateKeyPem: string): string {
  try {
    const der = crypto.createPublicKey(privateKeyPem).export({ type: "spki", format: "der" });
    return crypto.createHash("sha256").update(der).digest("base64");
  } catch {
    // Same reasoning as signAppJwt's own catch above: some Node/OpenSSL
    // versions echo key material back into a malformed-key error string,
    // and both of this function's call sites either log the error
    // (getGitHubAppStatus) or could plausibly surface it to a caller
    // (the PUT route, after setGitHubApp — practically unreachable since
    // the route validates the PEM before calling either, but not provably
    // so) — so there's no safe place downstream to redact it. A fixed
    // message is the only sanitization that actually holds.
    throw new GitHubAppError(
      "Failed to compute the GitHub App key fingerprint — check the configured private key",
    );
  }
}

export interface InstallationToken {
  token: string;
  expiresAt: Date;
}

// #489 (round 2, issue #489 remaining scope) — four permission sets, not
// one widened one. Task Master's write paths need exactly WRITE_PERMISSIONS
// and nothing more; the base integration's read-only surfaces (repo-status
// widget, PR/CI poller) need Actions/PRs read access WRITE_PERMISSIONS
// doesn't grant. Minting a single token with the union of both would hand
// every Task Master *write* an `actions` scope it has no use for —
// undermining the least-privilege property #489 shipped for in the first
// place. Permission names verified against GitHub's own
// permissions-required-for-github-apps reference: GET /repos/{o}/{r} needs
// Metadata:read, the Actions run/job/log endpoints all need Actions:read
// (one permission covers all three), and list-PRs needs Pull requests:read.
export const WRITE_PERMISSIONS = {
  issues: "write",
  pull_requests: "write",
  contents: "write",
} as const;
export const READ_PERMISSIONS = {
  actions: "read",
  metadata: "read",
  pull_requests: "read",
} as const;
// The token Mullion's own `git clone`/`git fetch` sends. The transport needs
// Contents, which READ_PERMISSIONS does not grant: GitHub answers a private
// repository with "Repository not found" without it. Its own set, not one more
// key on READ_PERMISSIONS, for the reason ISSUES_READ_PERMISSIONS gives: an
// installation without the grant 422s this mint alone and the PAT covers git.
export const GIT_READ_PERMISSIONS = {
  contents: "read",
  metadata: "read",
} as const;
// #744 — a third, narrower set for the release-please "Run" trigger, which
// dispatches a workflow (`POST /actions/workflows/:id/dispatches`). That
// endpoint needs `actions: write`, which neither set above grants, and by
// the same least-privilege reasoning it must not be folded into
// WRITE_PERMISSIONS: Task Master's ordinary issue/PR/push writes have no
// business holding an Actions-write scope. Installations minted before this
// scope existed 422 on the mint (see mintInstallationToken's doc comment)
// until re-approved with the wider grant — getInstallationToken's existing
// negative-cache-then-PAT-fallback handles that the same way it already
// does for READ_PERMISSIONS.
export const DISPATCH_PERMISSIONS = {
  actions: "write",
  metadata: "read",
} as const;
// A fourth, narrow set for listing issues in the repo-status widget.
// `/issues` returns only PRs to a token without Issues access (the sidebar
// showed "Issues (0)" for every repo), but folding `issues: read` into
// READ_PERMISSIONS would 422 the whole read-token mint — and push every
// read surface to the PAT — on any installation not yet re-approved with
// Issues. A dedicated scope fails alone: resolveGitHubToken falls back to
// the PAT for just this call, and the read token keeps working.
//
// `pull_requests: read` rides along because the same `/issues` call also
// supplies the PR entries (items with `pull_request`) that feed the open-PR
// count and list: with Issues alone GitHub filters those out and the PR side
// of the sidebar would empty.
export const ISSUES_READ_PERMISSIONS = {
  issues: "read",
  pull_requests: "read",
  metadata: "read",
} as const;
// #737 — the reviewer App's permission set. Only `pull_requests: write`
// (needed to submit a review at all, including a gating `APPROVE`/
// `REQUEST_CHANGES` event) and `metadata: read` (GitHub's own minimum for
// any installation token). Deliberately excludes `issues`/`contents`: this
// identity only ever calls `createPullRequestReview` — see
// `resolveReviewerToken`, github-integration.ts — and must not be able to
// touch anything else even if that call site had a bug.
export const REVIEW_PERMISSIONS = {
  pull_requests: "write",
  metadata: "read",
} as const;

// The in-flight marker of the Hermes review protocol is a check run, and
// writing one needs `checks: write` — a scope none of the sets above grants.
// Its own narrow set: the marker is the only thing that touches checks.
//
// A GitHub App install has to be APPROVED for this permission before the
// mint succeeds; until it is, the mint fails with a 422. There is no PAT/OAuth
// fallback for this scope: GitHub only lets a GitHub App create check runs, so
// a user token 403s ("You must authenticate via a GitHub App"). The marker is
// skipped instead, and resolveChecksToken says why (#1790).
const CHECKS_PERMISSIONS = {
  checks: "write",
  metadata: "read",
} as const;

// Issue #1672 — reading the head commit's whole `statusCheckRollup`. Under
// READ_PERMISSIONS the rollup only sees check runs the token can read, which
// is Actions'; a third-party CI's check runs need `checks: read` and a
// commit status (`POST /statuses` integrations) needs `statuses: read`.
// `contents: read` is for the commit objects themselves: GraphQL does not
// return a private repository's commits (the head commit carrying the rollup,
// a review's `commit { oid }`) to a token without it (#4535).
// A superset of READ_PERMISSIONS on purpose: it replaces the read token for
// the PR queries that select the rollup, and those select pull-request data
// too. Its own set rather than three more keys on READ_PERMISSIONS, for the
// reason ISSUES_READ_PERMISSIONS gives: an installation not yet re-approved
// with the new grants 422s THIS mint alone — resolveChecksReadToken then
// hands back nothing and the caller keeps the read token (Actions-only CI,
// today's behavior) — instead of every read surface falling to the PAT.
const CHECKS_READ_PERMISSIONS = {
  ...READ_PERMISSIONS,
  checks: "read",
  statuses: "read",
  contents: "read",
} as const;

// Workflow-file pushes: WRITE_PERMISSIONS plus `workflows: write`. Never
// handed out by getInstallationToken's cache or resolveGitHubToken's PAT
// fallback — see resolveWorkflowWriteToken (github-integration.ts), which
// mints one fresh per operator-approved push so the elevated scope cannot be
// reused for anything the operator did not approve.
export const WORKFLOW_WRITE_PERMISSIONS = {
  ...WRITE_PERMISSIONS,
  workflows: "write",
} as const;

// #2246 — what a Task Master WORKER session's own git/gh holds. Issues write
// (follow-up issues) but contents/pull_requests only read: the credential
// helper hands this token to any `git` in the session, so it must not be able
// to push around the task push block (GIT_CONFIG_TASK_PUSH_BLOCK_ENV).
const SESSION_WORK_BASE_PERMISSIONS = {
  issues: "write",
  contents: "read",
  pull_requests: "read",
  metadata: "read",
} as const;
// #4970 — plus reading CI. An installation that has not granted these 422s the
// mint; getInstallationToken then mints the base set ("session-work-no-ci"), so
// the worker never falls to the user's own token over them.
export const SESSION_WORK_PERMISSIONS = {
  ...SESSION_WORK_BASE_PERMISSIONS,
  actions: "read",
  checks: "read",
  statuses: "read",
} as const;
// #2246 — a REVIEWER session's token: read-only, minted from the reviewer App
// first and the main App second (`resolveSessionReadToken`).
export const SESSION_READ_PERMISSIONS = {
  issues: "read",
  contents: "read",
  pull_requests: "read",
  metadata: "read",
} as const;

export type InstallationTokenScope =
  | "write"
  | "read"
  | "git-read"
  | "issues"
  | "dispatch"
  | "review"
  | "checks"
  | "checks-read"
  | "workflows"
  | "session-work"
  | "session-work-no-ci"
  | "session-read";

function permissionsForScope(scope: InstallationTokenScope): Record<string, string> {
  switch (scope) {
    case "write":
      return WRITE_PERMISSIONS;
    case "read":
      return READ_PERMISSIONS;
    case "git-read":
      return GIT_READ_PERMISSIONS;
    case "issues":
      return ISSUES_READ_PERMISSIONS;
    case "dispatch":
      return DISPATCH_PERMISSIONS;
    case "review":
      return REVIEW_PERMISSIONS;
    case "checks":
      return CHECKS_PERMISSIONS;
    case "checks-read":
      return CHECKS_READ_PERMISSIONS;
    case "workflows":
      return WORKFLOW_WRITE_PERMISSIONS;
    case "session-work":
      return SESSION_WORK_PERMISSIONS;
    case "session-work-no-ci":
      return SESSION_WORK_BASE_PERMISSIONS;
    case "session-read":
      return SESSION_READ_PERMISSIONS;
  }
}

const PERMISSION_RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

/**
 * The entries of `requested` that `granted` does not cover — absent, or granted
 * at a lower level (`read` < `write` < `admin`) — as `"name: level"`.
 */
export function findMissingPermissions(
  requested: Readonly<Record<string, string>>,
  granted: Readonly<Record<string, string>>,
): string[] {
  return Object.entries(requested)
    .filter(([name, level]) => (PERMISSION_RANK[granted[name]] ?? 0) < PERMISSION_RANK[level])
    .map(([name, level]) => `${name}: ${level}`);
}

// Best effort: this only improves the message of a mint that already failed, so
// every failure here is swallowed and reads as "unknown".
async function readInstallationPermissions(
  appJwt: string,
  installationId: number,
): Promise<Record<string, string> | null> {
  try {
    const res = await runAtNormalPriority(() =>
      githubApiFetch(`/app/installations/${installationId}`, {
        headers: { Authorization: `Bearer ${appJwt}` },
      }),
    );
    if (!res.ok) return null;
    const body = (await res.json()) as { permissions?: Record<string, string> };
    return body.permissions ?? null;
  } catch {
    return null;
  }
}

/**
 * Exchanges an App JWT for a short-lived installation token, narrowed to
 * exactly one repository and the minimum permission set the given `scope`
 * needs — never the installation's full repository/permission grant.
 * Takes `owner`/`repo` separately (not a pre-joined string) so
 * `validateGitHubRepoRef` can run right at the point of the outbound
 * request — `owner`/`repo` ultimately trace back to a project's
 * `.git/config` (file data), the same "file data reaching an outbound
 * request" shape `github.ts`'s own request functions guard against
 * (CodeQL's js/file-access-to-http query, dismissed as won't-fix on this
 * request specifically — see the PR history — since it's the intended,
 * expected shape of a GitHub integration).
 */
export async function mintInstallationToken(
  appJwt: string,
  installationId: number,
  owner: string,
  repo: string,
  scope: InstallationTokenScope = "write",
): Promise<InstallationToken> {
  validateGitHubRepoRef(owner, repo);
  // Hermes review, PR #504: GitHub's `repositories` field takes BARE repo
  // names ("Hello-World"), not "owner/repo" — `owner` is already fixed by
  // the installation id in the URL path. Sending "owner/repo" here matches
  // no real repository: the exchange either 422s (silent PAT fallback) or
  // mints a token scoped to nothing, cached for ~1h, 404ing every write.
  let res: Response;
  try {
    res = await runAtNormalPriority(() =>
      githubApiFetch(`/app/installations/${installationId}/access_tokens`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${appJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repositories: [repo],
          permissions: permissionsForScope(scope),
        }),
      }),
    );
  } catch (err) {
    if (err instanceof GitHubRateLimitError) throw err;
    // See the matching comment in listInstallations above — same reason.
    throw new GitHubAppError(
      `GitHub App installation token exchange request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) {
    throwIfRateLimited(res);
    // A mint may only request a SUBSET of what the installation was
    // granted at install time (#489 remaining scope) — an App configured
    // before `actions`/`metadata` permissions existed on it will 422 here
    // for scope:"read" specifically until an admin re-approves the App
    // with the wider grant. That's an expected, not-a-bug outcome
    // (getInstallationToken's caller falls back to the PAT), so this
    // stays a plain GitHubAppError rather than a distinct error class.
    // GitHub does not say which permission is missing;
    // getInstallationToken works that out from the installation's grants.
    throw new GitHubAppError(
      `GitHub App installation token exchange failed (HTTP ${res.status}) for installation ${installationId} (scope: ${scope})`,
      res.status,
    );
  }
  const body = (await res.json()) as { token: string; expires_at: string };
  return { token: body.token, expiresAt: new Date(body.expires_at) };
}

// Hermes review, PR #504 (round 7): the shared owner-matching logic behind
// both `resolveInstallationId` (below, uncached — exercised directly by
// tests) and `resolveInstallationIdCached` (production's actual call path)
// — a single implementation so the two can't drift against each other.
async function findInstallationMatch(
  appJwt: string,
  owner: string,
): Promise<{ installationId: number | null; installationsChecked: number }> {
  const installations = await listInstallations(appJwt);
  const match = installations.find((i) => i.login.toLowerCase() === owner.toLowerCase());
  return { installationId: match?.id ?? null, installationsChecked: installations.length };
}

/**
 * Resolves `owner` to an installation id by listing every installation of
 * this App and matching on the account login (case-insensitive — GitHub
 * logins are case-preserving but not case-sensitive). Returns `null` when
 * the App isn't installed on that owner's account at all — the caller's
 * job to fall back, not this function's.
 */
export async function resolveInstallationId(appJwt: string, owner: string): Promise<number | null> {
  const { installationId } = await findInstallationMatch(appJwt, owner);
  return installationId;
}

// (appId, scope, owner, repo) -> cached token, evicted 60s before actual
// expiry so a caller never hands out a token GitHub is about to reject
// mid-flight. Keyed by owner/repo rather than installationId/repo
// specifically so a cache hit skips resolveInstallationId's own fetch
// entirely — see getInstallationToken below.
//
// Hermes review, PR #504: appId is part of the key, not just owner/repo —
// swapping which App is configured (a different appId) within the old
// App's token TTL must not keep serving that stale token. Combined with
// clearInstallationTokenCacheForApp below (called from
// setGitHubApp/clearGitHubApp), so reconfiguring the App never inherits a
// leftover entry either.
//
// #489 remaining scope — `scope` ("write"/"read") is now part of the key
// too: the same (appId, owner, repo) can legitimately hold two live
// tokens at once, one per permission set, and they must not overwrite each
// other. A NEGATIVE entry (`ok: false`) is cached the same way the
// installation-id lookup below already caches "not installed" — an App
// that hasn't been re-approved with the `actions`/`metadata` permissions
// `scope: "read"` needs would otherwise re-attempt (and re-fail) that mint
// on every single call, one HTTPS round trip per read, forever.
interface CachedToken {
  ok: true;
  token: string;
  expiresAt: Date;
}
interface CachedTokenFailure {
  ok: false;
  expiresAt: number;
  // The HTTP status of the mint that failed, kept so a repeat call inside the
  // negative TTL can still tell "permission not granted" (422) from "not
  // installed" (#1790).
  status?: number;
  // See GitHubAppError.missingPermissions.
  missingPermissions?: string[];
}
const tokenCache = new Map<string, CachedToken | CachedTokenFailure>();
const CACHE_SAFETY_MARGIN_MS = 60_000;
/** The session-credential refresher renews an App token this far ahead of expiry. */
export const SESSION_TOKEN_RENEW_BEFORE_MS = 10 * 60 * 1000;
// A session-scope token is served from cache only while the refresher would not
// yet renew it; otherwise a renewal inside its window would get the same token back.
const SESSION_CACHE_SAFETY_MARGIN_MS = SESSION_TOKEN_RENEW_BEFORE_MS + CACHE_SAFETY_MARGIN_MS;
// Same TTL as the installation-id negative cache below — GitHub gives no
// cheaper signal for "did this App's granted permissions change" than
// re-attempting the mint, so this is a deliberate cap on how often a
// known-doomed scope gets retried, not a measured value.
const TOKEN_FAILURE_CACHE_TTL_MS = 60 * 60_000;

function cacheKey(
  appId: string,
  scope: InstallationTokenScope,
  owner: string,
  repo: string,
): string {
  return `${appId}:${scope}:${owner}/${repo}`;
}

// Hermes review, PR #504 (round 7): both module-level caches only ever
// replace an entry on a repeat access to that same key — an (appId, owner,
// repo)/(appId, owner) combination visited once and never revisited (e.g. a
// project renamed or removed) would otherwise sit expired-but-present for
// the life of the process. These entries are tiny and this is a
// single-install-per-process app, so unbounded growth was never a real
// resource risk, but pruning is nearly free — done opportunistically on
// every write into either cache rather than on a timer, so it costs nothing
// on an install that never triggers it.
function pruneExpiredTokens(): void {
  const now = Date.now();
  for (const [key, value] of tokenCache) {
    const expiresAtMs = value.ok ? value.expiresAt.getTime() : value.expiresAt;
    if (expiresAtMs <= now) tokenCache.delete(key);
  }
}

// (appId, owner) -> resolved installation id, INCLUDING a cached `null`
// ("this App has no installation covering this owner"). Hermes review, PR
// #504: without caching the negative result, every write to a not-covered
// owner re-runs the full `listInstallations` HTTPS round trip (up to the
// 5s timeout) before falling back to the PAT — a per-write tax on an
// expected, supported steady state (an App deliberately scoped to only
// some repos). Same TTL as an installation token's own lifetime, since
// GitHub's own token-mint response doesn't give a cheaper signal for "did
// the installation set change."
const installationIdCache = new Map<
  string,
  { installationId: number | null; installationsChecked: number; expiresAt: number }
>();
const INSTALLATION_CACHE_TTL_MS = 60 * 60_000;

function installationCacheKey(appId: string, owner: string): string {
  return `${appId}:${owner}`;
}

function pruneExpiredInstallationLookups(): void {
  const now = Date.now();
  for (const [key, value] of installationIdCache) {
    if (value.expiresAt <= now) installationIdCache.delete(key);
  }
}

interface InstallationLookup {
  installationId: number | null;
  // Hermes review, PR #504 (round 6): how many installations `listInstallations`
  // actually returned when this was resolved (from cache or fresh) — lets a
  // caller logging a `null` result distinguish "this App genuinely isn't
  // installed on this owner" from "the 100-installation page cap (see
  // `listInstallations` above) truncated the list before it got here."
  installationsChecked: number;
}

async function resolveInstallationIdCached(
  appJwt: string,
  appId: string,
  owner: string,
): Promise<InstallationLookup> {
  const key = installationCacheKey(appId, owner);
  const cached = installationIdCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      installationId: cached.installationId,
      installationsChecked: cached.installationsChecked,
    };
  }
  const { installationId, installationsChecked } = await findInstallationMatch(appJwt, owner);
  pruneExpiredInstallationLookups();
  installationIdCache.set(key, {
    installationId,
    installationsChecked,
    expiresAt: Date.now() + INSTALLATION_CACHE_TTL_MS,
  });
  return { installationId, installationsChecked };
}

export interface InstallationTokenResult {
  token: string | null;
  // Only meaningful when `token` is null — see `InstallationLookup` above.
  installationsChecked: number | null;
  // Set when `token` is null because a previous mint for this scope failed and
  // is still in the negative cache: the HTTP status that mint got.
  failureStatus?: number;
}

/**
 * Mints (or returns a cached, still-valid) installation token for
 * `owner/repo`. The only entry point `github-integration.ts`'s
 * `resolveGitHubToken` calls — everything above is plumbing this
 * orchestrates. Returns a null `token` when the App has no installation
 * covering `owner`, letting the caller fall back to the shared PAT rather
 * than failing the write outright. `scope` defaults to `"write"` — Task
 * Master's own write paths, the original #489 slice; `"read"` is for the
 * base integration's read-only surfaces (#489 remaining scope), which need
 * a different, non-overlapping permission set (see WRITE_PERMISSIONS/
 * READ_PERMISSIONS above).
 */
export async function getInstallationToken(
  appId: string,
  privateKeyPem: string,
  owner: string,
  repo: string,
  // `workflows` is excluded: this function caches, and the elevated token must
  // never be reusable — see mintWorkflowWriteToken.
  scope: Exclude<InstallationTokenScope, "workflows"> = "write",
): Promise<InstallationTokenResult> {
  // Cached by (appId, scope, owner, repo), not (installationId, repo) — on
  // a cache hit this must skip `resolveInstallationId` entirely, not just
  // the mint call, or every cache "hit" would still cost a
  // `listInstallations` fetch.
  const key = cacheKey(appId, scope, owner, repo);
  const cached = tokenCache.get(key);
  if (cached) {
    const margin = scope.startsWith("session-")
      ? SESSION_CACHE_SAFETY_MARGIN_MS
      : CACHE_SAFETY_MARGIN_MS;
    if (cached.ok && cached.expiresAt.getTime() - margin > Date.now()) {
      return { token: cached.token, installationsChecked: null };
    }
    if (!cached.ok && cached.expiresAt > Date.now()) {
      // A previously-doomed mint for this scope (e.g. the App hasn't been
      // re-approved with the `actions`/`metadata` permissions `"read"`
      // needs) — don't re-attempt it every call within the negative TTL.
      return { token: null, installationsChecked: null, failureStatus: cached.status };
    }
  }

  const appJwt = signAppJwt(appId, privateKeyPem);
  const { installationId, installationsChecked } = await resolveInstallationIdCached(
    appJwt,
    appId,
    owner,
  );
  if (installationId === null) return { token: null, installationsChecked };

  try {
    const mint = (s: InstallationTokenScope) =>
      mintInstallationToken(appJwt, installationId, owner, repo, s);
    // Cached under `scope` either way, so the next renewal asks for CI again.
    const minted = await mint(scope).catch((err: unknown) => {
      const refused = err instanceof GitHubAppError && err.status === 422;
      if (scope !== "session-work" || !refused) throw err;
      return mint("session-work-no-ci");
    });
    pruneExpiredTokens();
    tokenCache.set(key, { ok: true, token: minted.token, expiresAt: minted.expiresAt });
    registerGitHubTokenIdentity(minted.token, `app:${key}`);
    registerGitHubBudgetIdentity(minted.token, `installation:${installationId}`);
    return { token: minted.token, installationsChecked: null };
  } catch (err) {
    pruneExpiredTokens();
    // Hermes review, PR #512 — only negative-cache an EXPECTED 4xx (e.g.
    // 422: the App hasn't been re-approved with this scope's permissions
    // on this installation; 404: installation/repo mismatch). A transient
    // failure — network error, timeout, 5xx — gets no cache entry at all,
    // so the very next call retries naturally instead of silently falling
    // back to the PAT (nullifying the least-privilege point of this
    // scope) for the rest of the hour-long TTL over what may have been a
    // momentary GitHub blip.
    const status = err instanceof GitHubAppError ? err.status : undefined;
    let failure = err;
    let missingPermissions: string[] | undefined;
    if (err instanceof GitHubAppError && status === 422) {
      const granted = await readInstallationPermissions(appJwt, installationId);
      const missing = granted ? findMissingPermissions(permissionsForScope(scope), granted) : [];
      if (missing.length > 0) {
        missingPermissions = missing;
        failure = new GitHubAppError(
          `${err.message}: the installation lacks ${missing.join(", ")}`,
          status,
          missing,
        );
      }
    }
    if (status !== undefined && status >= 400 && status < 500) {
      tokenCache.set(key, {
        ok: false,
        expiresAt: Date.now() + TOKEN_FAILURE_CACHE_TTL_MS,
        status,
        missingPermissions,
      });
    }
    throw failure;
  }
}

/**
 * When the cached installation token for this key stops being valid, if it is
 * the very `token` given (a PAT fallback or a token minted since is not).
 * Lets the session-credential refresher renew an App token before it expires
 * without a second return channel on `getInstallationToken`.
 */
export function peekInstallationTokenExpiry(
  appId: string,
  scope: Exclude<InstallationTokenScope, "workflows">,
  owner: string,
  repo: string,
  token: string,
): number | undefined {
  const cached = tokenCache.get(cacheKey(appId, scope, owner, repo));
  return cached?.ok && cached.token === token ? cached.expiresAt.getTime() : undefined;
}

/**
 * The permissions the installation lacked when the mint for this key last
 * failed, while that failure is still cached; undefined when unknown.
 */
export function peekMissingInstallationPermissions(
  appId: string,
  scope: Exclude<InstallationTokenScope, "workflows">,
  owner: string,
  repo: string,
): readonly string[] | undefined {
  const cached = tokenCache.get(cacheKey(appId, scope, owner, repo));
  return cached && !cached.ok && cached.expiresAt > Date.now()
    ? cached.missingPermissions
    : undefined;
}

/**
 * Mints a fresh `workflows: write` installation token for one repository,
 * deliberately bypassing `tokenCache`: an elevated token must exist only for
 * the single operator-approved push it is minted for, never be served to a
 * later call that was not approved. A failed mint (typically a 422 because
 * the installation has not been granted Workflows: write) is returned as
 * `{ ok: false, status }` rather than thrown, so the caller can tell the
 * operator what to grant instead of falling back to another credential.
 */
export async function mintWorkflowWriteToken(
  appId: string,
  privateKeyPem: string,
  owner: string,
  repo: string,
): Promise<{ ok: true; token: string } | { ok: false; status?: number; detail: string }> {
  const appJwt = signAppJwt(appId, privateKeyPem);
  const { installationId } = await resolveInstallationIdCached(appJwt, appId, owner);
  if (installationId === null) {
    return { ok: false, detail: `the GitHub App is not installed on ${owner}` };
  }
  try {
    const minted = await mintInstallationToken(appJwt, installationId, owner, repo, "workflows");
    registerGitHubBudgetIdentity(minted.token, `installation:${installationId}`);
    return { ok: true, token: minted.token };
  } catch (err) {
    if (err instanceof GitHubAppError) {
      return { ok: false, status: err.status, detail: err.message };
    }
    throw err;
  }
}

/**
 * Evicts every cached token AND cached installation-id lookup for one App
 * id — called from `github-integration.ts`'s `setGitHubApp`/
 * `clearGitHubApp` so reconfiguring or removing the App can never keep
 * serving a token (or a stale "not installed" negative result) from a
 * previous configuration.
 */
export function clearInstallationTokenCacheForApp(appId: string): void {
  const tokenPrefix = `${appId}:`;
  for (const key of tokenCache.keys()) {
    if (key.startsWith(tokenPrefix)) tokenCache.delete(key);
  }
  const installationPrefix = `${appId}:`;
  for (const key of installationIdCache.keys()) {
    if (key.startsWith(installationPrefix)) installationIdCache.delete(key);
  }
}

/** Test-only introspection/reset. */
export function clearInstallationTokenCacheForTests(): void {
  tokenCache.clear();
  installationIdCache.clear();
}

/** Test-only introspection of the two cache sizes — asserts pruning actually shrinks them. */
export function getInstallationCacheSizesForTests(): { tokens: number; installations: number } {
  return { tokens: tokenCache.size, installations: installationIdCache.size };
}

import type { FastifyInstance, FastifyReply } from "fastify";
import {
  adoptRelayReview,
  findReviewingTaskByPr,
  getProjectById,
  getSessionById,
  listProjects,
  sessionHasActiveTask,
  type ProjectRow,
} from "../services/task-store.js";
import {
  buildTaskReviewMessage,
  correctionFromStoredFindings,
  stopHermesRunQuietly,
} from "../services/hermes-task-review.js";
import { listTaskParts } from "../services/task-parts.js";
import { buildReviewPrompt } from "../services/task-prompt.js";
import { getIngestedCurrentRunId } from "../services/task-review-handle.js";
import { ACTIVE_TASK_STATUSES } from "../services/task-state.js";
import { LOCAL_HOST_ID } from "../shared/constants.js";
import { resolveSessionHostId } from "../services/session-host.js";
import { getGitStatus } from "../services/git-status.js";
import { isWithinAnyWorktree, listWorktrees, resolveRepoRoot } from "../services/git-refs.js";
import { resolveRepoRefResult } from "../services/host-git.js";
import { getRemoteHostClient } from "../services/remote-host-client.js";
import { resolveGitHubToken, resolveMarkerTokens } from "../services/github-integration.js";
import type { MarkerUnavailableReason } from "../services/github-integration.js";
import { getStoredSettings } from "../services/settings.js";
import {
  completeReviewMarkerCheckRun,
  findPullRequestByHead,
  getCommitInfo,
  getIssueState,
  getPullRequestByNumber,
  listIssueComments,
  listPullRequestReviews,
  listReviewMarkers,
} from "../services/github-write.js";
import { GitHubApiError } from "../services/github-fetch.js";
import {
  TRIAGE_COMMENT_MARKER,
  HermesAuthError,
  HermesNotConfiguredError,
  HermesUnavailableError,
  ReviewAlreadyLandedError,
  ReviewApprovedError,
  ReviewConflictError,
  ReviewCooldownError,
  ReviewInFlightError,
  ReviewSessionRefusedError,
  ReviewRunForbiddenError,
  ReviewRunNotFoundError,
  assertReviewerConfigured,
  getHermesReviewStatus,
  getReviewRunForPr,
  getRelayStatus,
  getRunForTarget,
  markerConclusionForRunStatus,
  orphanMarkerConclusion,
  requestHermesReview,
  requestRelay,
  stopHermesReview,
} from "../services/hermes-review.js";

// An agent's `request_review` / `review_status` / `stop_review` (MCP) and
// `mullion review [status|stop]` (CLI) land here via the control socket's
// `reviews.*` ops (plugins/control-socket.ts), which pin a session-scope
// caller to its OWN session id. The repo defaults to the one the session's
// project is in. A caller working in ANOTHER repo (a session in one project
// that also edits a sibling repo) names it with `repo`; that is honoured only
// when it is a repo registered as a Mullion project on this instance
// (selectRelayRepo below), so the request body can widen the target to repos
// the operator set up, never to an arbitrary one. A session can only stop
// runs it dispatched itself. The Hermes URL/key never leave the server
// (services/hermes-integration.ts).
//
// The same relay also serves issue triage (issue #1629): `triage.request` /
// `triage_status` (MCP) and `mullion triage` (CLI) reach the routes below.
// A triage's target is an issue *number* — there is no "current issue" to
// infer, so the number always comes from the caller — and the same repo
// scoping rules apply.

interface ReviewRequestBody {
  prNumber?: number;
  repo?: string;
  branch?: string;
  /** Ask even though the review bot already approved (reviewRelay.reReviewAfterApproval). */
  force?: boolean;
}

interface TriageRequestBody {
  issueNumber: number;
  repo?: string;
}

// `owner/name`, as GitHub spells them.
const repoProperty = {
  type: "string",
  pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$",
  maxLength: 200,
} as const;
const branchProperty = { type: "string", minLength: 1, maxLength: 250 } as const;

const triageRequestSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["issueNumber"],
    properties: { issueNumber: { type: "integer", minimum: 1 }, repo: repoProperty },
  },
};

const triageStatusSchema = {
  querystring: {
    type: "object",
    additionalProperties: false,
    required: ["issueNumber"],
    properties: { issueNumber: { type: "integer", minimum: 1 }, repo: repoProperty },
  },
};

const reviewRequestSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      prNumber: { type: "integer", minimum: 1 },
      repo: repoProperty,
      branch: branchProperty,
      force: { type: "boolean" },
    },
  },
};

const reviewStatusSchema = {
  querystring: {
    type: "object",
    additionalProperties: false,
    properties: {
      prNumber: { type: "integer", minimum: 1 },
      repo: repoProperty,
      branch: branchProperty,
    },
  },
};

const reviewStopSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    required: ["runId"],
    properties: { runId: { type: "string", minLength: 1, maxLength: 200 } },
  },
};

interface ReviewTarget extends RelayRepo {
  prNumber: number;
  headSha: string;
  token: string;
  /**
   * The GitHub App token for the in-flight marker (a check run). It needs
   * `checks: write`, which the read token does not have, and GitHub only lets
   * an App create check runs — so there is no user-token fallback (#1790).
   * Null when none could be had, in which case `markerUnavailable` says why
   * and the relay keeps no marker.
   */
  markerToken?: string | null;
  markerUnavailable?: Exclude<MarkerUnavailableReason, "write-failed">;
  /**
   * The token that can READ check runs (the remembered session): the App's
   * when it has one, otherwise the user token, which reads fine.
   */
  markerReadToken?: string;
}

interface TriageTarget {
  owner: string;
  repo: string;
  issueNumber: number;
  token: string;
  /** Whether the issue is open or closed — a triage of a closed issue still
   * goes out, but the caller is told (issue #1629). */
  issueState: "open" | "closed";
}

// Maps the service's errors to HTTP. Anything unexpected is rethrown (500).
export function replyReviewError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof HermesNotConfiguredError) return reply.preconditionFailed(err.message);
  if (err instanceof ReviewCooldownError) {
    reply.header("Retry-After", String(err.retryAfterSeconds));
    return reply.conflict(err.message);
  }
  if (err instanceof ReviewConflictError) return reply.conflict(err.message);
  // The commit has already been reviewed: there is nothing new to review.
  if (err instanceof ReviewAlreadyLandedError) return reply.conflict(err.message);
  // The bot already approved: the answer is "apply its suggestions", not a
  // second round (reviewRelay.reReviewAfterApproval).
  if (err instanceof ReviewApprovedError) return reply.conflict(err.message);
  // A review of this PR is already running: the answer is the run id, not a
  // second review queued behind it.
  if (err instanceof ReviewInFlightError) {
    reply.header("Retry-After", "60");
    return reply.conflict(err.message);
  }
  if (err instanceof ReviewRunNotFoundError) return reply.notFound(err.message);
  if (err instanceof ReviewRunForbiddenError) return reply.forbidden(err.message);
  // The pull request's review session is stuck: Hermes refuses every turn
  // into it. The relay retries in a fresh session — this is the case where
  // that did not get through either.
  if (err instanceof ReviewSessionRefusedError) return reply.serviceUnavailable(err.message);
  if (err instanceof HermesAuthError) return reply.badGateway(err.message);
  if (err instanceof HermesUnavailableError) {
    if (err.retryAfterSeconds !== undefined) {
      reply.header("Retry-After", String(err.retryAfterSeconds));
    }
    return reply.serviceUnavailable(err.message);
  }
  throw err;
}

/**
 * The repo root of a session's self-reported `liveCwd` (OSC 7 on every `cd`),
 * only when that root is this project's own repository: the main checkout or
 * one of its worktrees. A `cd` into a subdirectory (`.wt/feat-x/src`) resolves
 * to its enclosing worktree. An agent also wanders into any repo it visits,
 * and resolving THAT repo's branch here would look up a PR in this project's
 * repo. Same membership rule as routes/projects.ts's resolveSessionCwdTargets.
 */
async function trustedLiveCwd(projectCwd: string, liveCwd: string): Promise<string | null> {
  const root = await resolveRepoRoot(liveCwd);
  if (!root) return null;
  const worktrees = await listWorktrees(projectCwd);
  if (!worktrees) return null;
  return isWithinAnyWorktree(
    root,
    worktrees.map((w) => w.path),
  )
    ? root
    : null;
}

/**
 * The branch a session is working on, resolved on the host that owns it
 * (issue #1628).
 *
 * A local session's branch comes from `git status` in the directory the agent
 * is actually in (the PTY's live cwd, which a `cd` into a worktree moves and
 * which `make wt` leaves invisible to the branch hooks), then from the live
 * branch a hook reported, then from `git status` in the launch cwd. A
 * remote-hosted session has **no local PTY** —
 * the PTY lives on the agent host — so its branch is resolved through
 * `RemoteHostClient.git.status`, the same call the project list makes
 * for a remote **session**'s cwd (routes/projects.ts).
 *
 * `git.status`, not `git.branch`: the latter is a bare
 * `<cwd>/.git/HEAD` read that deliberately does not follow a worktree's
 * `.git` *file* redirect (a session's cwd is often a worktree), and it
 * reports a detached HEAD as a short SHA rather than the `"(detached)"`
 * sentinel the caller checks for. `git status` — which is what
 * `git.status` runs on the agent — follows worktree redirects and
 * normalizes a detached HEAD the same way the local path does, so the two
 * hosts behave the same.
 *
 * "Owns it" means the SESSION's host (`sessions.hostId`, else the project's),
 * and the directory is the session's own cwd or else the project's checkout ON
 * THAT host (`projectCwdOnHost`) — not the project's host and path: a session placed
 * on another host has no row cwd, and the project's own path does not exist
 * there. A project with no path on the session's host has no branch to find.
 *
 * A host that is unreachable degrades to "no branch" (null), which the caller
 * turns into the same 404 an undeterminable local branch produces.
 */
async function resolveSessionBranch(
  app: FastifyInstance,
  project: { id: number; cwd: string; hostId: string },
  session: { id: number; projectId: number; cwd: string | null; hostId: string | null },
): Promise<string | null> {
  const hostId = resolveSessionHostId(app, session);
  const root = projectCwdOnHost(app.db, project, hostId);
  const cwd = session.cwd ?? root;
  if (cwd === null) {
    app.log.warn(
      { hostId, projectId: project.id },
      "review-request: the project has no path on the session's host",
    );
    return null;
  }
  if (hostId !== LOCAL_HOST_ID) {
    try {
      const client = getRemoteHostClient(app, hostId);
      const result = await client.git.status(cwd, { fresh: true });
      // Not a repo (or a repo whose status could not be read) — no branch.
      if (!result.isRepo) return null;
      return result.status?.branch ?? null;
    } catch (err) {
      // getRemoteHostClient() throws SYNCHRONOUSLY for a missing host row or a
      // null baseUrl, so it needs its own catch, not just the await's. A
      // worktree cwd outside the agent's own PROJECTS_ROOTS surfaces here as
      // a 4xx HostRequestError — same "no branch" outcome.
      app.log.warn(
        { hostId, projectId: project.id, err },
        "review-request: could not resolve the session branch on its host",
      );
      return null;
    }
  }
  const live = app.pty.get(String(session.id));
  // The live cwd wins over a reported branch: a worktree the agent moved into
  // is what the PR is on, and the launch cwd is still the main checkout. A
  // status read that finds nothing falls through to the older sources.
  // forceFresh, here and below: this decides which PR gets reviewed, so a saved
  // answer for a directory the agent just switched branches in won't do.
  const trusted = live?.liveCwd && root ? await trustedLiveCwd(root, live.liveCwd) : null;
  const liveCwdBranch = trusted
    ? (await getGitStatus(trusted, { forceFresh: true }))?.branch
    : null;
  return (
    liveCwdBranch ??
    live?.liveBranch ??
    (await getGitStatus(cwd, { forceFresh: true }))?.branch ??
    null
  );
}

/**
 * Whether a branch name is really a detached HEAD.
 *
 * `git status` reports a detached checkout as its short commit SHA (7 hex
 * characters — git-status.ts's own `oid.slice(0, 7)`), not as the
 * `"(detached)"` sentinel the porcelain output starts with: git-status.ts
 * rewrites the sentinel to that short SHA before returning it. So the
 * sentinel never reaches this route, on either host, and a short SHA is the
 * signal that actually arrives.
 *
 * A branch genuinely named like a 7-character hex string is misread as
 * detached — vanishingly rare, and the 404 tells the caller to pass
 * `prNumber`, which works either way.
 */
function isDetachedBranch(branch: string): boolean {
  return /^[0-9a-f]{7}$/i.test(branch);
}

// The other projects' repo refs, for "is this repo registered". Each lookup is a
// git-config read (local) or a remote-host RPC, and the relay routes are
// rate-limited per client, not per project, so without this a request naming a
// repo costs N-1 lookups every time. A project's remote changes rarely, so a
// short TTL bounds the staleness; the key carries cwd and host so editing a
// project invalidates its entry, and only a lookup that ANSWERED is kept — an
// unreachable host must stay a 503 on the next request, not a cached miss.
const REPO_REF_TTL_MS = 60_000;
type RepoRefResult = Awaited<ReturnType<typeof resolveRepoRefResult>>;
// Keyed by the database handle, not the FastifyInstance: a route plugin runs on
// an encapsulated child instance, but `db` is the one object every instance of
// one app shares.
const repoRefMemos = new WeakMap<
  object,
  Map<number, { key: string; at: number; result: RepoRefResult }>
>();

/** Forgets the memoized repo refs (tests change what a project resolves to). */
export function resetRepoRefMemo(app: FastifyInstance): void {
  repoRefMemos.delete(app.db);
}

/** How many projects have a memoized repo ref (tests assert the memo is pruned). */
export function repoRefMemoSize(app: FastifyInstance): number {
  return repoRefMemos.get(app.db)?.size ?? 0;
}

async function resolveOtherProjectRef(
  app: FastifyInstance,
  project: ProjectRow,
): Promise<RepoRefResult> {
  let memo = repoRefMemos.get(app.db);
  if (!memo) repoRefMemos.set(app.db, (memo = new Map()));
  const key = `${project.hostId}\0${project.cwd}`;
  const now = Date.now();
  // Entries are otherwise only replaced when their own project is read again,
  // so one for a project that was deleted would sit here for the process's
  // life; the map is small (one per project), so sweeping it is cheap.
  for (const [id, entry] of memo) if (now - entry.at >= REPO_REF_TTL_MS) memo.delete(id);
  const hit = memo.get(project.id);
  if (hit && hit.key === key) return hit.result;
  const result = await resolveRepoRefResult(app, project);
  if (result.ok) memo.set(project.id, { key, at: now, result });
  else memo.delete(project.id);
  return result;
}

interface RelayRepo {
  owner: string;
  repo: string;
  projectId: number;
  /** True when the caller named a repo other than the session's project's. */
  foreign: boolean;
}

/**
 * Which repo a relay request is about. Sends the error reply itself and
 * returns null when it can't be resolved.
 *
 * Without `requested` it is the repo of the session's project, exactly as
 * before. With it, the caller says the work is in a repo other than that
 * (a session in one project that also edits a sibling repo): honoured only
 * when it is the project's own repo or another repo registered as a Mullion
 * project here — a 403 otherwise, so the body can widen the target to repos
 * the operator set up, never to an arbitrary one.
 *
 * The project's own repo is read from the project's cwd, not the session's:
 * parseGitRemote reads `<cwd>/.git/config` directly, which doesn't exist for
 * a worktree (where `.git` is a file). resolveRepoRefResult already proxies
 * to the agent for a remote-hosted project (services/host-git.ts), so the
 * ref is host-agnostic (issue #1628). It is the Result variant because the
 * collapsing one answers "no GitHub remote" for a remote host that is DOWN or
 * too old for this route, a wrong (and unlogged) cause: unreachable answers
 * 503, version skew 412.
 */
async function selectRelayRepo(
  app: FastifyInstance,
  reply: FastifyReply,
  project: ProjectRow,
  requested: string | undefined,
  logLabel: "review-request" | "triage-request",
): Promise<RelayRepo | null> {
  const repoResult = await resolveRepoRefResult(app, project);
  if (!repoResult.ok) {
    // Logged like routes/projects.ts does — an unreachable host and an agent
    // build that predates the route are two different problems, and the
    // difference must not be visible only in the answer.
    app.log.warn(
      {
        hostId: project.hostId,
        projectId: project.id,
        reason: repoResult.reason,
        detail: repoResult.reason === "unreachable" ? repoResult.detail : undefined,
      },
      `${logLabel}: could not resolve the project host's GitHub remote`,
    );
    if (repoResult.reason === "busy") {
      reply
        .status(503)
        .send({ message: "The project host is busy — try again shortly", retryable: true });
      return null;
    }
    if (repoResult.reason === "unreachable") {
      reply.serviceUnavailable(
        `${slowHostSentenceIn(repoResult.detail) ?? "The project host is unreachable"} — try again shortly`,
      );
      return null;
    }
    // "unsupported": the agent build predates the repo-ref route.
    reply.preconditionFailed("This project's host cannot resolve its GitHub remote");
    return null;
  }
  const own = repoResult.value;
  if (requested === undefined) {
    if (!own) {
      reply.preconditionFailed("This project has no GitHub remote");
      return null;
    }
    return { ...own, projectId: project.id, foreign: false };
  }

  // GitHub treats owner/name case-insensitively.
  const wanted = requested.toLowerCase();
  const matches = (ref: { owner: string; repo: string }) =>
    `${ref.owner}/${ref.repo}`.toLowerCase() === wanted;
  if (own && matches(own)) return { ...own, projectId: project.id, foreign: false };

  const others = listProjects(app).filter((p) => p.id !== project.id);
  const results = await Promise.all(others.map((p) => resolveOtherProjectRef(app, p)));
  const registered = results.findIndex(
    (result) => result.ok && result.value && matches(result.value),
  );
  const match = results[registered];
  if (!match?.ok || !match.value) {
    // A registered project whose host is DOWN might be the very repo asked
    // for, so "not registered" would be a wrong answer — and the CLI treats a
    // 403 for a repo it merely inferred as "a fork checkout" and retries
    // against the session's own project, which would review the wrong
    // repository's PR. Say so instead (a 503 is never retried that way). A
    // host that is merely too old ("unsupported") can't be told apart from
    // not registered and stays a 403.
    if (results.some((result) => !result.ok && result.reason === "busy")) {
      reply.status(503).send({
        message: `Could not check whether ${requested} is registered: a registered project's host is busy — try again shortly`,
        retryable: true,
      });
      return null;
    }
    const unreachable = results.find((result) => !result.ok && result.reason === "unreachable");
    if (unreachable && !unreachable.ok && unreachable.reason === "unreachable") {
      const slow = slowHostSentenceIn(unreachable.detail);
      reply.serviceUnavailable(
        `Could not check whether ${requested} is registered: ${slow ?? "a registered project's host is unreachable"} — try again shortly`,
      );
      return null;
    }
    reply.forbidden(
      `${requested} is not a repository registered as a Mullion project — a session can only ask about its own project's repository or another registered one`,
    );
    return null;
  }
  return { ...match.value, projectId: others[registered].id, foreign: true };
}

/**
 * Session → repo + PR (+ head SHA and a read token). Sends the error reply
 * itself and returns null when the target can't be resolved.
 */
async function resolveReviewTarget(
  app: FastifyInstance,
  reply: FastifyReply,
  sessionId: number,
  requested: { prNumber?: number; repo?: string; branch?: string },
  { taskMasterGuard = false }: { taskMasterGuard?: boolean } = {},
): Promise<ReviewTarget | null> {
  const requestedPr = requested.prNumber;
  const session = getSessionById(app, sessionId);
  if (!session) {
    reply.notFound("Session not found");
    return null;
  }
  const project = getProjectById(app, session.projectId);
  if (!project) {
    reply.notFound("Project not found");
    return null;
  }

  const target = await selectRelayRepo(app, reply, project, requested.repo, "review-request");
  if (!target) return null;
  const { owner, repo, foreign } = target;
  // A PR number in ANOTHER repo is not the task's PR, so the guard needs the
  // resolved repo; it still runs before any token or GitHub lookup, so the
  // refusal stays the answer a task session gets.
  if (taskMasterGuard && !foreign && isTaskMasterReviewRequest(app, sessionId, requestedPr)) {
    reply.conflict(TASK_MASTER_REFUSAL);
    return null;
  }
  // The session's own branch says nothing about a PR in another repo: the
  // caller has to name the PR (or the branch it is on there).
  if (foreign && requestedPr === undefined && requested.branch === undefined) {
    reply.badRequest(`${owner}/${repo} is not this session's project — pass prNumber or branch`);
    return null;
  }

  const token = await resolveGitHubToken(app, { owner, repo }, "read");
  if (!token) {
    reply.preconditionFailed("No GitHub credentials are configured");
    return null;
  }

  let prNumber = requestedPr;
  try {
    if (prNumber === undefined) {
      // A branch the caller reports (the CLI reads it from its own cwd, which
      // is where the agent actually is) beats the session's launch cwd.
      const fromCaller = requested.branch !== undefined;
      const branch = requested.branch ?? (await resolveSessionBranch(app, project, session));
      if (!branch || branch === "(detached)" || isDetachedBranch(branch)) {
        reply.notFound("Could not determine this session's branch — pass prNumber");
        return null;
      }
      const pr = await findPullRequestByHead(token, owner, repo, `${owner}:${branch}`);
      if (!pr) {
        // Say where the branch came from: a session rooted at the main checkout
        // resolves to its launch directory's branch, not the worktree an agent
        // `cd`ed into, and "branch main" alone never explains that (issue #2112).
        reply.notFound(
          fromCaller
            ? `No open PR found for branch ${branch}`
            : `No open PR found for branch ${branch} (the branch of this session's launch directory — an agent that works in another worktree should pass prNumber or branch)`,
        );
        return null;
      }
      prNumber = pr.number;
    }
    // Always read the PR itself: it confirms the number exists and carries the
    // head SHA the review's idempotency key is built from.
    const pr = await getPullRequestByNumber(token, owner, repo, prNumber);
    return {
      ...target,
      prNumber,
      headSha: pr.headSha,
      token,
      ...(await resolveMarkerTokens(app, { owner, repo }, token)),
    };
  } catch (err) {
    // Only a genuine 404 means "no such PR". An expired token, a rate
    // limit or an unreachable GitHub (statusCode 0) must not tell the
    // agent the PR doesn't exist — that sends it retrying the wrong way.
    if (!(err instanceof GitHubApiError)) throw err;
    if (err.statusCode === 404) {
      reply.notFound(
        requestedPr !== undefined
          ? `PR #${requestedPr} was not found in ${owner}/${repo}`
          : `${owner}/${repo} was not found or is not accessible`,
      );
      return null;
    }
    app.log.warn(
      { status: err.statusCode, detail: err.message },
      "review-request: GitHub lookup failed",
    );
    reply.badGateway(
      err.statusCode === 0
        ? "GitHub is unreachable — try again shortly"
        : `GitHub rejected the PR lookup (HTTP ${err.statusCode})`,
    );
    return null;
  }
}

// Cheapest gate first, so an unconfigured install isn't told about remotes or
// GitHub credentials it can't use anyway.
function gateReviewer(app: FastifyInstance, reply: FastifyReply): boolean {
  try {
    assertReviewerConfigured(app);
    return true;
  } catch (err) {
    replyReviewError(reply, err);
    return false;
  }
}

const TASK_MASTER_REFUSAL =
  "This session works an active Task Master task, and Task Master runs that task's review — do not request one";

/**
 * Whether this session belongs to an ACTIVE Task Master task whose own pull
 * request is the one being asked about. Task Master pushes the branch, opens
 * the pull request and runs the task's review, so such a session has no
 * review of its own to ask for — a Hermes round dispatched for it would be a
 * second review the board never reads.
 *
 * Scoped, because nothing clears `tasks.sessionId` when a task finishes: a
 * finished (`done`/`failed`) task no longer owns its session, and a request
 * naming a DIFFERENT pull request is not about the task's review at all. With
 * no explicit pull request the target is the session's own branch, i.e. the
 * task's.
 */
function isTaskMasterReviewRequest(
  app: FastifyInstance,
  sessionId: number,
  requestedPr: number | undefined,
): boolean {
  return sessionHasActiveTask(app, sessionId, ACTIVE_TASK_STATUSES, requestedPr);
}

/**
 * Session → repo + issue number (+ a read token), for the triage relay
 * (issue #1629). The repo is chosen exactly as the review path does
 * (selectRelayRepo): the session's project's, or another registered project's
 * when the caller names it. The issue *number* always
 * comes from the caller: there is no "current issue" to infer from a
 * session's branch.
 */
async function resolveTriageTarget(
  app: FastifyInstance,
  reply: FastifyReply,
  sessionId: number,
  issueNumber: number,
  requestedRepo: string | undefined,
): Promise<TriageTarget | null> {
  const session = getSessionById(app, sessionId);
  if (!session) {
    reply.notFound("Session not found");
    return null;
  }
  const project = getProjectById(app, session.projectId);
  if (!project) {
    reply.notFound("Project not found");
    return null;
  }

  // The same host-aware, scoped resolution the review path uses.
  const target = await selectRelayRepo(app, reply, project, requestedRepo, "triage-request");
  if (!target) return null;
  const { owner, repo } = target;

  const token = await resolveGitHubToken(app, { owner, repo }, "read");
  if (!token) {
    reply.preconditionFailed("No GitHub credentials are configured");
    return null;
  }

  // Confirm the issue exists before dispatching: a triage of a number that
  // is not an issue would send Hermes off to triage nothing. A pull request
  // shares the numbering namespace and GitHub answers `/issues/{n}` for a
  // PR too, so the `pull_request` key is what tells the two apart (the same
  // check github-issues.ts's own detail fetch makes).
  let issueState: "open" | "closed";
  try {
    const issue = await getIssueState(token, owner, repo, issueNumber);
    if (issue.isPullRequest) {
      reply.notFound(`#${issueNumber} is a pull request, not an issue`);
      return null;
    }
    issueState = issue.state;
  } catch (err) {
    if (!(err instanceof GitHubApiError)) throw err;
    if (err.statusCode === 404) {
      reply.notFound(`Issue #${issueNumber} was not found in ${owner}/${repo}`);
      return null;
    }
    app.log.warn(
      { status: err.statusCode, detail: err.message },
      "triage-request: GitHub lookup failed",
    );
    reply.badGateway(
      err.statusCode === 0
        ? "GitHub is unreachable — try again shortly"
        : `GitHub rejected the issue lookup (HTTP ${err.statusCode})`,
    );
    return null;
  }

  return { owner, repo, issueNumber, token, issueState };
}

async function findParkedRelayTask(app: FastifyInstance, target: ReviewTarget) {
  const { owner, repo, prNumber, projectId, headSha } = target;
  try {
    for (const project of listProjects(app)) {
      const task = findReviewingTaskByPr(app, project.id, prNumber);
      if (task?.needsHumanReason !== "review-inconclusive") continue;
      const staleRunId = getIngestedCurrentRunId(task);
      if (staleRunId === null) continue;
      // Another checkout can share the target repo. Resolve its remote only
      // when it has a parked candidate, since PR numbers alone repeat across repos.
      if (project.id !== projectId) {
        const result = await resolveOtherProjectRef(app, project);
        const ref = result.ok ? result.value : null;
        if (
          ref?.owner.toLowerCase() !== owner.toLowerCase() ||
          ref.repo.toLowerCase() !== repo.toLowerCase()
        ) {
          continue;
        }
      }
      const remote = { owner, repo, prNumber, headSha };
      return {
        id: task.id,
        staleRunId,
        input: buildTaskReviewMessage(
          remote,
          buildReviewPrompt({
            task,
            featureParts: task.featureMode ? listTaskParts(app.db, task.id) : undefined,
            output: "reply",
            workspace: "clone",
            remote,
          }),
          correctionFromStoredFindings(task.reviewFindings) ?? undefined,
        ),
      };
    }
  } catch (err) {
    app.log.warn({ err, owner, repo, prNumber }, "review-request: parked task lookup failed");
  }
}

export async function reviewRequestRoute(app: FastifyInstance) {
  app.post<{ Params: { id: string }; Body: ReviewRequestBody }>(
    "/api/sessions/:id/review-request",
    { schema: reviewRequestSchema, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
      if (!gateReviewer(app, reply)) return reply;
      // A refusal like the in-flight one: the answer, not an error to retry.
      // Without a named repo it runs first, before any lookup; with one,
      // resolveReviewTarget runs it once the repo is known.
      if (
        request.body.repo === undefined &&
        isTaskMasterReviewRequest(app, sessionId, request.body.prNumber)
      ) {
        return reply.conflict(TASK_MASTER_REFUSAL);
      }

      const target = await resolveReviewTarget(app, reply, sessionId, request.body, {
        taskMasterGuard: request.body.repo !== undefined,
      });
      if (!target) return reply;
      const { owner, repo, prNumber, headSha } = target;

      try {
        const { reviewerBotLogin, ledgerName, reReviewAfterApproval } = getStoredSettings(
          app.db,
        ).reviewRelay;
        const reader = reviewReader(
          target.token,
          owner,
          repo,
          prNumber,
          reviewerBotLogin,
          ledgerName === ""
            ? undefined
            : { token: target.markerReadToken ?? target.token, name: ledgerName },
          (detail) => app.log.warn({ detail, owner, repo, prNumber }, "review-base: degraded"),
        );
        // Snapshot the parked handle before dispatch: the prompt has to emit
        // findings JSON, and a concurrent re-review can replace the handle.
        const parkedTask = await findParkedRelayTask(app, target);
        const run = await requestHermesReview(app, {
          owner,
          repo,
          prNumber,
          headSha,
          resolveBase: reader.base,
          // Run by the relay after its own cheap refusals, so a request it was
          // going to refuse anyway does not pay for the reviews walk.
          beforeDispatch:
            reReviewAfterApproval === "refuse" && request.body.force !== true
              ? () => refuseAfterApproval(app, reader, reviewerBotLogin, { owner, repo, prNumber })
              : undefined,
          sameContent: reader.sameContent,
          sessionId,
          // Two tokens for the in-flight marker (#1790): any token that can
          // read check runs finds the session the previous round ran in, but
          // only a GitHub App token with `checks: write` can write this
          // round's marker.
          githubToken: target.markerReadToken,
          markerWriteToken: target.markerToken ?? undefined,
          markerUnavailable: target.markerUnavailable,
          taskReview: parkedTask,
        });
        if (parkedTask) {
          try {
            const changes = adoptRelayReview(app, parkedTask.id, parkedTask.staleRunId, {
              id: run.runId,
              headSha,
            });
            if (changes === 0 && !run.replayed) {
              app.log.info(
                { taskId: parkedTask.id, runId: run.runId },
                "review-request: parked task moved on, stopping unattached Hermes run",
              );
              stopHermesRunQuietly(app, run.runId);
            }
          } catch (err) {
            app.log.warn(
              { err, taskId: parkedTask.id, runId: run.runId },
              "review-request: failed to attach Hermes run to parked task",
            );
          }
        }
        // The PR's reviews are read once per request: the delta base and the
        // duplicate-review warning need the same list, and it is a walk of up
        // to ten pages.
        return {
          status: "dispatched",
          repo: `${owner}/${repo}`,
          prNumber,
          runId: run.runId,
          runStatus: run.status,
          replayed: run.replayed,
          // Present when the in-flight marker was not written (or was): the
          // GitHub auto-review only sees this run through it (#1790).
          ...(run.marker ? { marker: run.marker } : {}),
          // A bot review for this commit may already exist — the repository
          // reviews new PRs on its own, so this fires routinely and is NOT an
          // error (issue #1705). Warn, never refuse.
          //
          // Computed AFTER the dispatch, not before: a request the cooldown
          // refuses would otherwise pay a full `/pulls/{n}/reviews` walk (up
          // to 10 pages) for a warning it never returns. The wording makes no
          // promise about a second review — on a replay no new run is
          // dispatched, so there is no second review to promise.
          ...(await existingBotReviewWarning(target, reader)),
        };
      } catch (err) {
        return replyReviewError(reply, err);
      }
    },
  );

  // Status of the latest review run for the session's PR, plus whether the
  // review bot's verdict actually landed on GitHub — Hermes can report
  // "completed" for a run that posted nothing (e.g. it had no App credentials).
  app.get<{
    Params: { id: string };
    Querystring: { prNumber?: number; repo?: string; branch?: string };
  }>(
    "/api/sessions/:id/review-request",
    { schema: reviewStatusSchema, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
      if (!gateReviewer(app, reply)) return reply;

      const target = await resolveReviewTarget(app, reply, sessionId, request.query);
      if (!target) return reply;
      const { owner, repo, prNumber, token } = target;

      try {
        const status = await getHermesReviewStatus(app, {
          owner,
          repo,
          prNumber,
          // With the head and a token that reads check runs, a review this
          // Mullion did not dispatch (the repository's own workflow, or a run
          // index lost in a restart) is found through the head's ledger marker.
          headSha: target.headSha,
          readToken: target.markerReadToken ?? token,
        });
        const record = getReviewRunForPr(owner, repo, prNumber);
        const ledger = "ledger" in status ? status.ledger : undefined;
        // Close the in-flight marker once the run it names has finished, so a
        // later request does not mistake a finished review for a live one.
        // The shared workflow closes its own marker the same way. (Not when the
        // answer is the head's ledger marker: its run is not the record's.)
        if (!ledger && record?.markerCheckRunId && target.markerToken) {
          const conclusion = markerConclusionForRunStatus(status.status);
          if (conclusion) {
            try {
              await completeReviewMarkerCheckRun(
                target.markerToken,
                owner,
                repo,
                record.markerCheckRunId,
                conclusion,
              );
              record.markerCheckRunId = undefined;
            } catch {
              // A marker that cannot be closed is not a failed status read: the
              // ledger step treats a marker whose run is terminal as stale.
            }
          }
        }
        // An orphaned marker: the run behind the head's "Hermes review" check
        // is not one this Mullion tracks, so the sweep never closes it and the
        // check stays pending after its run is gone.
        const startedAtMs = "dispatchedAt" in status ? Date.parse(status.dispatchedAt) : NaN;
        // The marker's id is the route's business, not the caller's.
        const { ledger: _ledger, ...publicStatus } = status as typeof status & {
          ledger?: unknown;
        };
        if (ledger?.open && target.markerToken) {
          const conclusion = orphanMarkerConclusion(status.status, startedAtMs);
          if (conclusion) {
            try {
              await completeReviewMarkerCheckRun(
                target.markerToken,
                owner,
                repo,
                ledger.checkRunId,
                conclusion,
              );
            } catch (err) {
              // Not a failed status read — and a marker written by a different
              // GitHub App cannot be closed by this one.
              app.log.warn(
                { detail: (err as Error).message, owner, repo, prNumber },
                "review-status: could not close the orphaned ledger marker",
              );
            }
          }
        }
        return {
          ...publicStatus,
          github: await findLandedReview(
            app,
            token,
            target,
            // A review found through the ledger has no relay record: match its
            // landed review by when the marker's run started.
            ledger ? { dispatchedAt: startedAtMs } : record,
          ),
        };
      } catch (err) {
        return replyReviewError(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { runId: string } }>(
    "/api/sessions/:id/review-stop",
    { schema: reviewStopSchema, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
      if (!gateReviewer(app, reply)) return reply;
      try {
        return await stopHermesReview(app, request.body.runId, sessionId);
      } catch (err) {
        return replyReviewError(reply, err);
      }
    },
  );

  // Issue triage (issue #1629): the same relay, aimed at an issue instead of
  // a pull request. The run posts its findings as a comment on the issue.
  app.post<{ Params: { id: string }; Body: TriageRequestBody }>(
    "/api/sessions/:id/triage-request",
    { schema: triageRequestSchema, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
      if (!gateReviewer(app, reply)) return reply;

      // The schema requires issueNumber, so Fastify has already refused a
      // request without one.
      const issueNumber = request.body.issueNumber;
      const target = await resolveTriageTarget(
        app,
        reply,
        sessionId,
        issueNumber,
        request.body.repo,
      );
      if (!target) return reply;
      const { owner, repo } = target;

      try {
        const run = await requestRelay(app, {
          kind: "issue",
          owner,
          repo,
          number: issueNumber,
          sessionId,
        });
        return {
          status: "dispatched",
          kind: "issue",
          repo: `${owner}/${repo}`,
          issueNumber,
          runId: run.runId,
          runStatus: run.status,
          replayed: run.replayed,
          // A triage of a closed issue still goes out — the caller may want
          // exactly that — but the caller is told (issue #1629).
          ...(target.issueState === "closed" ? { warning: `Issue #${issueNumber} is closed` } : {}),
        };
      } catch (err) {
        return replyReviewError(reply, err);
      }
    },
  );

  // Status of the latest triage run for an issue, plus whether the triage
  // comment actually landed on it.
  app.get<{ Params: { id: string }; Querystring: { issueNumber: number; repo?: string } }>(
    "/api/sessions/:id/triage-request",
    { schema: triageStatusSchema, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
      if (!gateReviewer(app, reply)) return reply;

      // The schema requires issueNumber, so Fastify has already refused a
      // request without one.
      const issueNumber = request.query.issueNumber;
      const target = await resolveTriageTarget(
        app,
        reply,
        sessionId,
        issueNumber,
        request.query.repo,
      );
      if (!target) return reply;
      const { owner, repo, token } = target;

      try {
        const status = await getRelayStatus(app, {
          kind: "issue",
          owner,
          repo,
          number: issueNumber,
        });
        const record = getRunForTarget("issue", owner, repo, issueNumber);
        return {
          ...status,
          github: await findLandedComment(app, token, target, record),
        };
      } catch (err) {
        return replyReviewError(reply, err);
      }
    },
  );
}

import {
  findLandedReview,
  isReviewerLogin,
  LANDED_REVIEW_STATES,
  resolveReviewedCommit,
  reviewerStandingVerdict,
} from "../services/relay-review-state.js";
import { slowHostSentenceIn } from "../services/remote-host-errors.js";
import { projectCwdOnHost } from "../services/project-checkouts.js";
export { getRelayReviewState, pruneLandedMemo } from "../services/relay-review-state.js";
export type { RelayReviewState } from "../shared/types.js";

type LandedComment =
  | {
      checked: true;
      comment: {
        author: string;
        body: string;
        bodyTruncated: boolean;
        createdAt: string;
        htmlUrl?: string;
        /**
         * How the comment was attributed (issue #1629): "marked" when it
         * carries the triage marker Mullion's own prompt asks for,
         * "fallback" when it is the newest comment by the reviewer bot after
         * the dispatch (a custom triage prompt may not use the marker).
         */
        attribution: "marked" | "fallback";
      } | null;
      /**
       * Other bots whose comments after the dispatch were skipped because they
       * are not `reviewRelay.reviewerBotLogin` (issue #1847) — present only when
       * nothing landed, so "nothing yet" next to a visibly posted comment can
       * say whose it was (a typo'd login is otherwise a permanently empty status).
       */
      ignoredAuthors?: string[];
    }
  | { checked: false };

// Best effort: the newest comment by the reviewer's own bot account
// (`reviewRelay.reviewerBotLogin`; empty = any bot, the same rule as
// `findLandedReview`) on the issue, posted after the triage run was
// dispatched. Triage comments come from the same GitHub App as reviews, so
// another bot's comment (dependabot, claude[bot], ...) is not the relay's —
// and a marker in its text does not make it so. A GitHub failure must not hide
// the Hermes status. The issue-comment counterpart of `findLandedReview`
// (issue #1629).
async function findLandedComment(
  app: FastifyInstance,
  token: string,
  t: TriageTarget,
  record: { dispatchedAt: number } | null,
): Promise<LandedComment> {
  if (!record) return { checked: false };
  const { dispatchedAt } = record;
  const { reviewerBotLogin } = getStoredSettings(app.db).reviewRelay;
  try {
    // `since` narrows the walk to comments touched after the dispatch, so a
    // busy issue does not cost ten pages of comments on every poll.
    const comments = await listIssueComments(token, t.owner, t.repo, t.issueNumber, {
      since: new Date(dispatchedAt - 60_000).toISOString(),
    });
    const newBotComments = comments.filter(
      (c) => c.authorIsBot && c.createdAt && Date.parse(c.createdAt) >= dispatchedAt - 60_000,
    );
    const ours = newBotComments.filter((c) => isReviewerLogin(c.author, reviewerBotLogin));
    // A comment carrying the triage marker is ours; another bot's comment is
    // not. A custom triage prompt may not use the marker, so the reviewer
    // bot's newest comment is the fallback — with its author in the payload,
    // so a wrong attribution is visible rather than silent.
    const marked = ours.filter((c) => c.body.includes(TRIAGE_COMMENT_MARKER)).at(-1);
    const fallback = ours.at(-1);
    const landed = marked ?? fallback;
    const attribution = marked ? "marked" : "fallback";
    // Another bot's comment is visible on GitHub but is not the relay's: say so
    // (in the log and in the payload), or "nothing yet" next to a posted
    // comment looks like a bug.
    const ignoredAuthors = landed ? [] : [...new Set(newBotComments.map((c) => c.author))];
    if (ignoredAuthors.length > 0) {
      app.log.warn(
        { authors: ignoredAuthors, reviewerBotLogin },
        "triage-status: ignoring comment(s) by other bots (not reviewRelay.reviewerBotLogin)",
      );
    }
    return {
      checked: true,
      comment: landed
        ? {
            author: landed.author,
            attribution,
            body: landed.body,
            bodyTruncated: landed.bodyTruncated,
            createdAt: landed.createdAt as string,
            ...(landed.htmlUrl !== undefined ? { htmlUrl: landed.htmlUrl } : {}),
          }
        : null,
      ...(ignoredAuthors.length > 0 ? { ignoredAuthors } : {}),
    };
  } catch (err) {
    app.log.warn({ detail: (err as Error).message }, "triage-status: GitHub comment lookup failed");
    return { checked: false };
  }
}

/**
 * The PR's reviews, read at most once per request.
 *
 * Two things need them: the delta base (the commit the previous round
 * covered) and the duplicate-review warning. The first is only needed once a
 * dispatch is actually going to happen — reading them is a GitHub call (up to
 * ten pages), and a request the relay refuses must not pay for it — so the
 * walk is memoized and the base is resolved lazily, by the relay itself.
 *
 * Shared with the operator's "re-review" route (routes/projects.ts): without
 * a base there, that route's key was always the FIRST round's key, so a
 * second click replayed the first run instead of reviewing anything.
 */
export function reviewReader(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  /**
   * The login of the bot that posts the review (e.g. "s3ntin3l8-hermes[bot]").
   * Only its landed reviews set the delta base — see the setting's comment.
   * Empty = any bot's review counts.
   */
  reviewerBotLogin = "",
  /**
   * The ledger: the check-run name the markers carry and a token that can read
   * check runs — often the App's checks-only installation token, so it reads the
   * markers and nothing else. ABSENT means the ledger is off (an empty
   * `reviewRelay.ledgerName`, like the workflow's `hermes-review-ledger: off`):
   * the base then falls back to the reviews' own `commit_id`, which GitHub
   * re-points when the branch is rewritten and is therefore only trusted while it
   * provably predates the review.
   *
   * The name and the on/off state must match the shared workflow's
   * (`hermes-review-ledger-name` / `hermes-review-ledger`), or the two derive
   * different bases and idempotency keys.
   */
  ledger?: { token: string; name: string },
  /** Told when a read failed and the base degraded (see `resolveReviewedCommit`). */
  onError?: (detail: string) => void,
): {
  reviews: () => Promise<Awaited<ReturnType<typeof listPullRequestReviews>>>;
  base: () => Promise<string>;
  sameContent: (baseSha: string, headSha: string) => Promise<boolean>;
  committedAt: (sha: string) => Promise<string>;
} {
  let cached: Awaited<ReturnType<typeof listPullRequestReviews>> | undefined;
  const reviews = async () => {
    cached ??= await listPullRequestReviews(token, owner, repo, prNumber);
    return cached;
  };
  const infos = new Map<string, ReturnType<typeof getCommitInfo>>();
  const commitInfo = (sha: string) => {
    let info = infos.get(sha);
    if (!info) {
      // The MAIN token, not the ledger one: the ledger token is the App's
      // checks-only installation token (`checks` + `metadata`), which cannot
      // read a private repository's commits.
      info = getCommitInfo(token, owner, repo, sha);
      infos.set(sha, info);
    }
    return info;
  };
  return {
    reviews,
    /**
     * The commit the previous review round covered — the base of this round's
     * delta (`resolveReviewedCommit`: the ledger first, the reviews'
     * `commit_id` only while it provably predates the review).
     *
     * Only the reviewer's OWN reviews count. Another bot's review
     * (claude[bot], Copilot, a Task Master reviewer) landing on the head must
     * neither make this request a no-op nor become the base of the next
     * round — that round would then skip everything the reviewer itself has
     * not looked at yet. The shared workflow applies the same rule (its
     * `mention-trigger` input plus "[bot]"), and the two must agree or their
     * idempotency keys diverge and the same range can be dispatched twice.
     *
     * A failure to read the reviews is not fatal: the round simply reviews
     * the whole diff (an empty base), which is what the first round does
     * anyway.
     */
    base: async () => {
      // The workflow only ever accepts `<mention-trigger>[bot]`, never "any bot":
      // with no login configured the relay cannot derive the same base, so it
      // reviews the whole diff (the safe direction) and says why.
      if (reviewerBotLogin === "") {
        onError?.("reviewRelay.reviewerBotLogin is empty; the delta base cannot be derived");
        return "";
      }
      try {
        return await resolveReviewedCommit({
          reviews: await reviews(),
          reviewerBotLogin,
          markers: ledger
            ? () =>
                listReviewMarkers(token, ledger.token, owner, repo, prNumber, ledger.name, onError)
            : undefined,
          committedAt: async (sha) => (await commitInfo(sha)).committedAt,
          onError,
        });
      } catch {
        return "";
      }
    },
    /**
     * Is the head's content what the reviewed commit had? Same commit, or the
     * same tree (a rewrite that changed nothing, including one that dropped the
     * reviewed commit from the PR: its marker is found through the force-push
     * history, s3ntin3l8/.github#136). An unreadable tree is not "the same". The
     * workflow skips on the same test.
     */
    sameContent: async (baseSha, headSha) => {
      if (baseSha === headSha) return true;
      try {
        const [a, b] = await Promise.all([commitInfo(baseSha), commitInfo(headSha)]);
        return a.treeSha !== "" && a.treeSha === b.treeSha;
      } catch {
        return false;
      }
    },
    committedAt: async (sha) => {
      try {
        return (await commitInfo(sha)).committedAt;
      } catch {
        return "";
      }
    },
  };
}

/**
 * A warning for a request whose commit already carries a bot review.
 *
 * Issue #1705 wrote this as "warn, never refuse" — the repository reviews
 * new PRs on its own, and a request for a commit it has already reviewed was
 * routine, so it warned and dispatched anyway. That is now the *refusal*
 * above (a commit the REVIEWER has already reviewed has nothing new to
 * review), and this warning is the rarer case it left: a review by some
 * OTHER bot landed on this commit while a newer review of the reviewer's own
 * covers an older one, so the head is not what the last round looked at.
 *
 * It warns and dispatches anyway: refusing would break the legitimate "ask
 * for a second opinion" case, and the warning is enough for the caller to
 * see it.
 *
 * A GitHub failure degrades to "no warning" — it must never block or fail the
 * dispatch it is attached to.
 */
/**
 * Throws ReviewApprovedError when the review bot's standing verdict on the PR
 * is APPROVED. The reviews list is the one `reader` caches, so the base and
 * the duplicate-review warning that follow do not fetch it again.
 *
 * Fails OPEN: a review lookup that errors must not stop a request that would
 * otherwise go through — the guard stops a runaway cycle, it is not a gate.
 */
async function refuseAfterApproval(
  app: FastifyInstance,
  reader: { reviews: () => Promise<Awaited<ReturnType<typeof listPullRequestReviews>>> },
  reviewerBotLogin: string,
  at: { owner: string; repo: string; prNumber: number },
): Promise<void> {
  let verdict: ReturnType<typeof reviewerStandingVerdict>;
  try {
    verdict = reviewerStandingVerdict(await reader.reviews(), reviewerBotLogin);
  } catch (err) {
    app.log.warn({ err, ...at }, "review-request: could not read reviews for the approval guard");
    return;
  }
  if (verdict?.state === "APPROVED") throw new ReviewApprovedError();
}

async function existingBotReviewWarning(
  t: Omit<ReviewTarget, "foreign">,
  reader: {
    reviews: () => Promise<Awaited<ReturnType<typeof listPullRequestReviews>>>;
    committedAt: (sha: string) => Promise<string>;
  },
): Promise<{ warning?: string }> {
  try {
    // GitHub re-points an approval's commit_id at the PR's current head when
    // the branch is rewritten (s3ntin3l8/.github#129), so "pinned to this
    // commit" only means "reviewed this commit" while the commit already
    // existed when the review was submitted.
    const headCommittedAt = Date.parse(await reader.committedAt(t.headSha));
    const existing = (await reader.reviews())
      .filter(
        (r) =>
          r.authorIsBot &&
          r.commitId === t.headSha &&
          (Number.isNaN(headCommittedAt) ||
            !r.submittedAt ||
            headCommittedAt <= Date.parse(r.submittedAt)) &&
          // A DISMISSED review was retracted — it did not land, so warning
          // about it would assert the opposite of what happened.
          LANDED_REVIEW_STATES.has(r.state),
      )
      .at(-1);
    if (!existing) return {};
    return {
      warning: `A review by ${existing.author} (${existing.state}) already landed on this commit`,
    };
  } catch {
    // The warning is best effort: a failed lookup must not fail the request.
    return {};
  }
}

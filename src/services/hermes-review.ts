import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { getHermesKey } from "./hermes-integration.js";
import {
  completeReviewMarkerCheckRun,
  createReviewMarkerCheckRun,
  listCommitCheckRuns,
} from "./github-write.js";
import {
  getConfiguredAppId,
  markerUnavailableMessage,
  recordChecksMarkerOutcome,
  resolveMarkerTokens,
} from "./github-integration.js";
import type { MarkerUnavailableReason } from "./github-integration.js";
import { getStoredSettings } from "./settings.js";
import {
  HERMES_URL_POLICY,
  HermesAuthError,
  HermesNotConfiguredError,
  HermesUnavailableError,
  ReviewConflictError,
  ReviewSessionRefusedError,
  baseUrl,
  checkHealth,
  getRun,
  hermesFetch,
  isGone,
  isTerminal,
  postRun,
  readBounded,
  resolveHermesConfig,
  stopRun,
  unavailableFromResponse,
} from "./hermes-client.js";
import type { HermesRun } from "./hermes-client.js";
import type { HermesModelProvider, ReviewMarkerResult } from "../shared/types.js";
export type { HermesModelProvider, ReviewMarkerResult } from "../shared/types.js";

// The error classes and the URL policy live in the client; re-exported so the
// relay's importers keep their import site.
export {
  HERMES_URL_POLICY,
  HermesAuthError,
  HermesNotConfiguredError,
  HermesUnavailableError,
  ReviewConflictError,
  ReviewSessionRefusedError,
};

const PROMPT_TIMEOUT_MS = 5_000;
// Hermes builds the model inventory with catalog and pricing enrichment, so it
// can be slow: give it the dispatch budget, not the health check's.
const MODEL_OPTIONS_TIMEOUT_MS = 15_000;
// The payload carries per-model pricing and capability hints for every
// provider (an aggregator lists thousands of models).
const MODEL_OPTIONS_MAX_BYTES = 8_000_000;
// More than this in one unsearchable dropdown is unusable; the Custom entry
// covers the rest. The budget is shared out between the providers, so fifteen
// of them cannot add up to thousands of options. Every provider keeps at least
// MIN_MODELS_PER_PROVIDER, so past ~24 providers that floor wins and the list
// can exceed the budget (it is a budget, not a hard total).
const MAX_MODELS_PER_PROVIDER = 300;
const MODELS_BUDGET = 600;
const MIN_MODELS_PER_PROVIDER = 25;
/**
 * The setting's value for "use the Hermes profile's own model chain". It is
 * only a UI-level name: the API server's virtual model comes from ITS launch
 * profile (`/p/review-bot/v1/models` advertises `review-bot`), so it is never
 * put on the wire — a run with no model is the gateway default.
 */
const HERMES_PROFILE_DEFAULT_MODEL = "hermes-agent";
const MAX_RUN_OUTPUT_CHARS = 4_000;
const MAX_TRACKED_RUNS = 200;
const MAX_LISTED_RUNS = 20;
const PROMPT_CACHE_TTL_MS = 10 * 60_000;
const MAX_AGENT_TURNS = 30;

export class ReviewCooldownError extends Error {
  constructor(
    readonly retryAfterSeconds: number,
    /** The commit whose review is being throttled (issue #1703). */
    readonly headSha?: string,
    /** The target's kind — a triage request is throttled separately (issue #1629). */
    readonly kind: RelayTargetKind = "pull_request",
  ) {
    super(
      headSha
        ? `A review of this commit (${headSha.slice(0, 7)}) was requested recently — wait ${retryAfterSeconds}s before requesting another, or request a review of the new head commit right away`
        : kind === "issue"
          ? `A triage of this issue was requested recently — wait ${retryAfterSeconds}s before requesting another`
          : `A review of this PR was requested recently — wait ${retryAfterSeconds}s before requesting another`,
    );
    this.name = "ReviewCooldownError";
  }
}

/**
 * The content has already been reviewed (issue #1749).
 *
 * The review's range is empty: the commit the reviewer last demonstrably
 * reviewed has the head's content (it is the head, or has its tree), so there is
 * nothing new to review. Dispatching a run for an empty range is how the same
 * diff got reviewed twice — the key would be `<head>..<head>`, a key the
 * previous round never used, so it looked like a fresh request.
 */
export class ReviewAlreadyLandedError extends Error {
  /** `reviewedSha` is the reviewed commit — the head itself, or one with its tree. */
  constructor(readonly reviewedSha: string) {
    super(
      `A review of this content already landed (at ${reviewedSha.slice(0, 7)}) — there is nothing new to review. ` +
        `Push a change to ask for another round, or dismiss that review first`,
    );
    this.name = "ReviewAlreadyLandedError";
  }
}

/**
 * The review bot already approved this pull request, so a request for another
 * round is refused (`reviewRelay.reReviewAfterApproval`).
 *
 * Small suggestions that come with an approval are targeted fixes that do not
 * change the verdict; reviewing each fix produces the next round of nits, and
 * the cycle never ends. The agent applies the suggestions and pushes. `force`
 * is for the cases that do need another look: the change grew beyond the
 * suggestions, or a human asked for it.
 */
export class ReviewApprovedError extends Error {
  constructor() {
    // No commit is named: a review's commit_id is re-pointed at the head by an
    // "Update branch" or a force-push, so it is not reliable evidence of what
    // was approved.
    super(
      `The review bot already approved this pull request. ` +
        `Apply its suggestions and push without another review round. ` +
        `Pass force only if the change grew beyond them, or a human asked for another review`,
    );
    this.name = "ReviewApprovedError";
  }
}

/** The run id is unknown to this Mullion (never dispatched here, or the server restarted). */
export class ReviewRunNotFoundError extends Error {
  constructor() {
    super("No such review run — it was not dispatched by this Mullion, or the server restarted");
    this.name = "ReviewRunNotFoundError";
  }
}

/**
 * A review of this target is already in flight (issue #1749).
 *
 * The refusal is the point: an agent that asked again because the first
 * request "took too long" used to get a SECOND review queued behind the
 * first, so the delay grew with every retry. Now the answer is the run id of
 * the review that is already working — wait for it, or stop it deliberately.
 */
export class ReviewInFlightError extends Error {
  constructor(
    readonly runId: string,
    /** The commit the running review covers, when known. */
    readonly headSha?: string,
    /** The target's kind — a triage is not a review (issue #1629). */
    readonly kind: RelayTargetKind = "pull_request",
  ) {
    super(
      kind === "issue"
        ? `A triage of this issue is already in flight (run ${runId}) — wait for it, or stop it with stop_review, instead of requesting another one`
        : `A review of this pull request is already in flight (run ${runId}) — wait for it, or stop it with stop_review, instead of requesting another one`,
    );
    this.name = "ReviewInFlightError";
  }
}

/**
 * How many times one request may start a fresh attempt for a range whose
 * previous run failed. Each attempt is a full review, so this is a
 * backstop, not a budget.
 */
const MAX_REVIEW_ATTEMPTS = 3;

/**
 * How many session ids one attempt may try.
 *
 * A session that refuses the turn is stuck (it never recovers), so the round
 * moves to a fresh one. That is a separate axis from the range's attempts:
 * a stuck session must not eat the attempts the range itself gets, or two
 * stuck sessions would leave no attempt for the dispatch.
 */
const MAX_SESSION_ATTEMPTS = 3;

/**
 * How many RETIRED session ids one attempt may skip, on top of
 * MAX_SESSION_ATTEMPTS. A retired id (Hermes' prune deleted it and fenced it
 * for good) is not a sign the next id is bad, only that the counter has to
 * move past what was pruned; with no in-flight marker to remember where the
 * pull request got to, a request would otherwise walk the same few pruned ids
 * forever and the pull request could never be reviewed again (#2668). The cap
 * keeps a Hermes that refuses everything from costing unbounded POSTs.
 */
const MAX_RETIRED_SESSION_SKIPS = 8;

/** A session tried to stop a run another session dispatched. */
export class ReviewRunForbiddenError extends Error {
  constructor() {
    super("That review run was dispatched by a different session");
    this.name = "ReviewRunForbiddenError";
  }
}

/**
 * What a relay run acts on (issue #1629). The relay started as "review this
 * PR"; an issue triage is the same shape of job — one GitHub number in one
 * repository — so it is a *kind* of target rather than a second service.
 */
export type RelayTargetKind = "pull_request" | "issue";

interface TaskReviewHandoff {
  /** The ingested run this dispatch will replace. */
  staleRunId: string;
  /** The prompt that asks for findings JSON. */
  input: string;
}

export interface RelayTarget {
  kind: RelayTargetKind;
  owner: string;
  repo: string;
  /** The PR or issue number (GitHub shares one numbering namespace). */
  number: number;
  /** The PR's head commit — a pull_request target only. */
  headSha?: string;
  taskReview?: TaskReviewHandoff;
  /**
   * Resolves the commit the previous review round covered — the base of this
   * round's delta. The workflow computes the same value (the bot's last
   * landed review's commit), so both entry points describe a review of the
   * same *range* and therefore share one idempotency key.
   *
   * A resolver, not a value, because the base is only needed once a dispatch
   * is actually going to happen: reading the PR's reviews is a GitHub call
   * (up to ten pages), and a request the relay refuses must not pay for it.
   */
  resolveBase?: () => Promise<string>;
  /**
   * A last chance for the caller to refuse the request (by throwing), run
   * AFTER the relay's own cheap refusals (a review in flight, the cooldown)
   * and BEFORE anything is read or dispatched — for a refusal that costs a
   * GitHub call to decide, which a request the relay was going to refuse
   * anyway must not pay. A throw gives the cooldown slot back.
   */
  beforeDispatch?: () => Promise<void>;
  /**
   * Does the head hold the same content as the reviewed commit (the same
   * commit, or the same tree)? A rewrite that changed nothing has nothing new to
   * review, even when it dropped the reviewed commit from the PR (its marker is found
   * through the force-push history, s3ntin3l8/.github#136); an "Update branch" merge
   * does. The workflow skips on the same test. Without it only the same commit counts.
   */
  sameContent?: (baseSha: string, headSha: string) => Promise<boolean>;
  /** Dispatching Mullion session, when the request came from an agent. */
  sessionId?: number;
  /**
   * The GitHub token used to read and write the in-flight marker (issue
   * #1751, #1757). Without it the relay cannot see the session the previous
   * round ran in. (Writing the marker needs `markerWriteToken` — a user token
   * can read check runs but GitHub refuses to create one with it, #1790.)
   */
  githubToken?: string;
  /**
   * A GitHub App token with `checks: write`, for writing the marker. Without
   * it the write is skipped and `markerUnavailable` says why.
   */
  markerWriteToken?: string;
  markerUnavailable?: Exclude<MarkerUnavailableReason, "write-failed">;
}

/**
 * The Hermes session a pull request's review rounds run in — one per PR, so
 * the rounds keep their history (the reviewer remembers what it said last
 * round) while different PRs stay independent and can be reviewed in
 * parallel.
 *
 * The id becomes a file name on Hermes' side, so the owner and repo are
 * folded to `[A-Za-z0-9_-]`: a "/" or a ".." in it would be rejected as an
 * unsafe session id. The shared workflow computes the same value for the
 * same PR, so a review requested through Mullion and one requested with an
 * `@s3ntin3l8-hermes Review` comment land in the SAME session.
 */
export function reviewSessionId(owner: string, repo: string, number: number): string {
  // Lower-cased: GitHub's owner and repository names are case-insensitive, so
  // a differently-cased remote would otherwise get a second session (and a
  // second key) for one pull request.
  const slug = (value: string): string => value.toLowerCase().replace(/[^A-Za-z0-9_-]/g, "-");
  return `hermes-review-${slug(owner)}-${slug(repo)}-${number}`;
}

/**
 * The idempotency key a review range is dispatched under. It names the
 * RANGE (base..head), not the request, so a second request for a range that
 * is already being reviewed replays the existing run instead of queueing a
 * second review of the same diff.
 *
 * Hermes fingerprints the request body against the key: the same key with a
 * different body is a 409 conflict (not a replay) — which is still the right
 * outcome, because a run for that range exists either way. The workflow
 * builds the same key for the same range, so the two entry points cannot
 * dispatch the same range twice.
 */
export function reviewIdempotencyKey(
  owner: string,
  repo: string,
  number: number,
  baseSha: string | undefined,
  headSha: string,
): string {
  // Lower-cased, like the session id: one pull request must have one key
  // however its remote is spelled.
  return `hermes-review:${owner.toLowerCase()}/${repo.toLowerCase()}#${number}@${baseSha ?? ""}..${headSha}`;
}

// Deliberately generic: nothing here names a particular host's scripts or
// profile layout, so it works for any Hermes review-bot setup. What matters
// is WHO posts the review — a GitHub App bot identity that can give an
// official verdict — so that is stated as a requirement.
/**
 * The Target line and, for a pull request with a head commit, the exact
 * commit to review and — on a follow-up round — the range since the previous
 * one. Shared by the relay's message and the Task Master reviewer's.
 */
export function buildRelayTargetLines(
  kind: RelayTargetKind,
  owner: string,
  repo: string,
  number: number,
  range: {
    /** The head commit to review. */
    headSha?: string;
    /** The commit the previous round reviewed up to; set on a follow-up round. */
    baseSha?: string;
    /** This dispatch moved to a new session, so earlier rounds are not in its history. */
    freshSession?: boolean;
  } = {},
): string {
  const target = kind === "issue" ? `issue #${number}` : `pr #${number}`;
  // Same wording as the shared workflow's build_msg(), so both entry points
  // instruct the reviewer identically. An issue triage has no commit or range.
  let commit = "";
  const { headSha, baseSha, freshSession } = range;
  if (kind !== "issue" && headSha) {
    commit =
      `Review the pull request at commit ${headSha} — that exact commit. If the PR head has moved ` +
      "since this request, say so in the review instead of reviewing a newer head.\n";
    if (baseSha) {
      const history = freshSession
        ? "This is a NEW session: earlier rounds are NOT in your history. Read the pull request's " +
          "existing reviews and comments (gh) for what was found before. Do not re-review them, but " +
          "DO flag anything in the new range that interacts with those findings, and state whether " +
          "they are addressed."
        : "Earlier rounds are in the history of this session: do not re-review them, but DO flag " +
          "anything in the new range that interacts with what was found before, and state whether " +
          "the previous round findings are addressed.";
      commit +=
        `This is a FOLLOW-UP round. The previous round reviewed up to ${baseSha}. Review ONLY what ` +
        `the PR itself changed since then: the range ${baseSha}..${headSha}, EXCLUDING the commits ` +
        'already on the base branch (an "Update branch" merge brings those into the range; they ' +
        `are not part of this PR). The review procedure gives the exact git command. ${history} ` +
        `If ${baseSha} is not an ancestor of ${headSha} (the PR was rebased), review the whole PR instead.\n`;
    }
  }
  return `Target: ${target} in repo ${owner}/${repo}\n${commit}`;
}

/**
 * The dispatch message for a relay run (issue #1629). The target line names
 * the kind, so a triage run is never mistaken for a review of a pull request
 * that happens to share the number.
 */
export function buildRelayMessage(
  kind: RelayTargetKind,
  owner: string,
  repo: string,
  number: number,
  prompt: string,
  range: {
    /** The head commit to review. */
    headSha?: string;
    /** The commit the previous round reviewed up to; set on a follow-up round. */
    baseSha?: string;
    /** This dispatch moved to a new session, so earlier rounds are not in its history. */
    freshSession?: boolean;
  } = {},
): string {
  // A triage posts a comment, not a review — telling it to "post the review"
  // would ask for a verdict it has none to give.
  const post = kind === "issue" ? "comment" : "review";
  const header =
    buildRelayTargetLines(kind, owner, repo, number, range) +
    `Post the ${post} as your GitHub App bot identity (an installation token from your profile's ` +
    "App credentials) — never with a personal user token. If you have no App credentials, do not " +
    "post; reply with the reason instead. Do NOT ask the human for secrets.\n" +
    `\nHonor a maximum of ${MAX_AGENT_TURNS} agent turns.\n\n`;
  return header + prompt;
}

// Used when no prompt repo is configured. Same verdict rules as the shared
// hermes-review-prompt.md.
export const BUILTIN_REVIEW_PROMPT = `Review the pull request named above using your github-code-review skill.

Procedure:
1. Read the PR's title, description, head SHA and base branch (gh pr view).
2. Clone the repository, fetch the base and head, and read each changed file in full context plus its diff.
3. Review for correctness, security, code quality, tests and docs.

Constraints:
- Read-only: never git push, commit, modify files, merge or close the PR.
- Submitting a formal review with event APPROVE or REQUEST_CHANGES is expected.
- Post exactly one review (inline comments plus a summary); no duplicate top-level comment.
- Pin the review to the head SHA you reviewed (commit_id).
- Review body shape: "## Review", then "**Verdict:** ...", then the sections "### Critical", "### Warnings", "### Suggestions", "### Looks Good" (omit empty ones).
- Reply with a single line: "<N> issues, verdict=<...>".
- Cite only real file:line locations you can see in the diff. Never invent APIs or paths.

Verdict:
- APPROVE: clean, or only non-blocking nits.
- REQUEST_CHANGES: any critical or warning issue that must be fixed before merge.
- COMMENT: only for draft or already merged/closed PRs.
`;

/**
 * Used when no triage prompt repo is configured (issue #1629). The triage
 * run posts a comment on the issue — the same "post as the App bot" rule as
 * a review, but there is no verdict to submit: a triage is advice.
 *
 * Self-contained on purpose: it names no skill, because there is no
 * issue-triage skill to name (the review-bot profile has none, and a prompt
 * that opens by hunting a skill that does not exist sends every install
 * down a dead end). The procedure below is the whole instruction.
 */
/**
 * The heading the built-in triage prompt asks the bot to start its comment
 * with. It is what tells *our* comment apart from another bot's
 * (dependabot, a stale-bot) in the window after the dispatch — the triage
 * path has no commit to pin the comment to, the way the review path pins a
 * review to its head commit.
 *
 * Stated here, next to the prompt that asks for it: the route matches on
 * this constant, so the two cannot drift apart.
 */
export const TRIAGE_COMMENT_MARKER = "## Triage";

export const BUILTIN_TRIAGE_PROMPT = `Triage the issue named above.

Procedure:
1. Read the issue's title, description, labels and any linked PRs (gh issue view).
2. Look at the repository to judge what the issue is really about — the files it names, the code around them.
3. Decide what the reporter most likely needs: a fix, a decision, a reproduction, or more information.

Constraints:
- Read-only: never git push, commit, modify files, close the issue, or label it.
- Post exactly one comment on the issue — the triage itself, not a reply to another comment.
- Comment body shape: "${TRIAGE_COMMENT_MARKER}", then "**Summary:** ...", then "### Findings", "### Suggested next step" and "### Questions for the reporter" (omit empty ones).
- Be concrete: name the real files and functions involved, and say what you could not verify.
- If the issue is unclear or wrong, say so plainly instead of guessing.
- Reply with a single line: "<N> findings, action=<...>".
`;

// In-memory only: a server restart clears it, which is acceptable — the
// cooldown exists to stop an agent looping on re-reviews, not to be a durable
// rate limit.
const lastRequested = new Map<string, number>();

// The cooldown's key space is every commit ever reviewed (issue #1703), so a
// long-lived process would grow this map without bound. Entries older than
// the cooldown window can no longer throttle anything, so they are swept —
// but only once the map is big enough for the sweep to be worth its O(n) pass,
// and at most once per window so a busy process does not pay the pass on
// every request.
const MAX_COOLDOWN_ENTRIES = 1_000;
let lastCooldownSweep = 0;

function sweepCooldown(now: number, windowMs: number): void {
  if (lastRequested.size <= MAX_COOLDOWN_ENTRIES) return;
  if (now - lastCooldownSweep < windowMs) return;
  lastCooldownSweep = now;
  for (const [key, at] of lastRequested) {
    if (now - at >= windowMs) lastRequested.delete(key);
  }
}

/** Test hook — how many cooldown entries are currently held. */
export function cooldownEntryCount(): number {
  return lastRequested.size;
}

export interface ReviewRunRecord {
  runId: string;
  /** What the run acts on (issue #1629). */
  kind: RelayTargetKind;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  /** Dispatching Mullion session, when the request came from an agent. */
  sessionId?: number;
  dispatchedAt: number;
  /**
   * The in-flight marker's check-run id, when the relay wrote one.
   *
   * The marker is closed when the run reaches a terminal status, so the next
   * request does not mistake a finished review for a live one. The shared
   * workflow closes its own marker the same way.
   */
  markerCheckRunId?: number;
  /** Whether the marker was written, and if not, why (#1790). */
  marker?: ReviewMarkerResult;
  /** The Hermes session the round runs in — the marker remembers it. */
  hermesSessionId?: string;
  /**
   * The run's Hermes status as the marker sweep last read it, and when
   * (epoch ms). A `reviews.wait` reads these instead of asking Hermes itself,
   * so a wait costs no Hermes call per tick however many clients wait.
   */
  lastRunStatus?: string;
  lastRunStatusAt?: number;
  /**
   * The run was not dispatched here: the repository's own workflow started it
   * (or the index lost it in a restart), and a `reviews.wait` adopted it from
   * the head's ledger marker so it can be waited on from the run index and the
   * poller's cache like a relay run. The request guard, the status route and
   * the Settings list keep treating it as the workflow's run (the marker path).
   */
  adopted?: true;
}

// Run index, also in-memory: Hermes keeps run status for 24h (durable, keyed by
// the Idempotency-Key), so a restart only loses this convenience lookup.
// Insertion-ordered, so the oldest entries are evicted first.
const runsById = new Map<string, ReviewRunRecord>();
const latestRunByPr = new Map<string, string>();
// Runs a `reviews.wait` is waiting on, with how many waiters each has: the
// marker sweep reads their status even when they carry no marker, once per
// run per pass however many clients wait on it.
const waitedRuns = new Map<string, number>();
// What an adopted run displaced as its PR's latest run, restored when it goes.
const displacedBy = new Map<string, string>();

function prKey(owner: string, repo: string, prNumber: number): string {
  return `${owner}/${repo}#${prNumber}`.toLowerCase();
}

/**
 * The run index's key (issue #1629): the kind is part of it, so a triage of
 * issue #5 never displaces the review of PR #5 — they share a numbering
 * namespace on GitHub but are different jobs.
 */
function targetKey(kind: RelayTargetKind, owner: string, repo: string, number: number): string {
  return `${kind}:${prKey(owner, repo, number)}`;
}

/**
 * The cooldown's key (issue #1703): the thing being throttled is a *commit*,
 * not a PR. The idempotency key the run is dispatched under is already
 * SHA-scoped (`mullion-review:owner/repo#pr@headSha:bucket`), so keying the
 * cooldown by the PR alone made the two disagree — a re-review of a NEW head
 * commit was refused for up to `cooldownMinutes`, even though it is a
 * different review of a different commit. Keying both by the commit keeps
 * "the same commit is throttled" and "a new commit is reviewed right away"
 * in sync. An issue has no commit, so its key is the target's own.
 */
function cooldownKeyFor(target: RelayTarget): string {
  const base = targetKey(target.kind, target.owner, target.repo, target.number);
  if (target.kind === "issue") return base;
  // A pull request's key MUST include its commit: an empty sha would make
  // every commit of the PR collapse into one key, silently restoring the
  // PR-wide cooldown this change removes. Fail loudly instead.
  if (!target.headSha) {
    throw new HermesNotConfiguredError("A review target needs its head commit");
  }
  return `${base}@${target.headSha.toLowerCase()}`;
}

function trackRun(incoming: ReviewRunRecord): void {
  // Hermes returns the same run id when it replays an identical request, so
  // the id can already be tracked: keep its original owner (or a second
  // session's replay would take over, and could stop, the first one's run) and
  // its original dispatch time (or the landed-review check would ignore a
  // review that posted before the replay).
  const existing = runsById.get(incoming.runId);
  // An adopted run (a wait borrowed the workflow's run) that a request now
  // replays becomes the requester's own run: only the ownership switches. It
  // keeps its dispatch time (the landed check must still see a review that
  // posted before the replay) and its last read status, and is no longer
  // adopted, so nothing is restored in its place when a wait ends.
  if (existing?.adopted) displacedBy.delete(existing.runId);
  const record: ReviewRunRecord = existing
    ? {
        ...incoming,
        sessionId: existing.adopted ? incoming.sessionId : existing.sessionId,
        dispatchedAt: existing.dispatchedAt,
        marker: incoming.marker ?? existing.marker,
        ...(existing.lastRunStatus !== undefined
          ? { lastRunStatus: existing.lastRunStatus, lastRunStatusAt: existing.lastRunStatusAt }
          : {}),
      }
    : incoming;
  runsById.delete(record.runId);
  runsById.set(record.runId, record);
  latestRunByPr.set(
    targetKey(record.kind, record.owner, record.repo, record.prNumber),
    record.runId,
  );
  while (runsById.size > MAX_TRACKED_RUNS) {
    // The oldest run nobody waits on: a run a `reviews.wait` holds stays, so a
    // wait never reads its own run as evicted (not_found). Waits are capped
    // per connection, so the index can only overshoot by what is waited on.
    let oldest: string | undefined;
    for (const id of runsById.keys()) {
      if (!waitedRuns.has(id)) {
        oldest = id;
        break;
      }
    }
    if (oldest === undefined) break;
    const gone = runsById.get(oldest);
    runsById.delete(oldest);
    if (gone) {
      const k = targetKey(gone.kind, gone.owner, gone.repo, gone.prNumber);
      if (latestRunByPr.get(k) === oldest) latestRunByPr.delete(k);
    }
  }
}
const MAX_PROMPT_BYTES = 200_000;
const PROMPT_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

// promptRepo/promptPath are interpolated into a raw.githubusercontent.com URL,
// so keep them to plain owner/repo and path-segment characters: no `..`,
// query, fragment or scheme tricks that could steer the fetch elsewhere.
export function isValidPromptLocation(promptRepo: string, promptPath: string): boolean {
  const repoParts = promptRepo.split("/");
  if (repoParts.length !== 2 || !repoParts.every((p) => PROMPT_SEGMENT_RE.test(p) && p !== "..")) {
    return false;
  }
  return promptPath.split("/").every((seg) => PROMPT_SEGMENT_RE.test(seg) && seg !== "..");
}

const promptCache = new Map<string, { text: string; fetchedAt: number }>();

/** Test hook — clears the cooldown, prompt and run-index caches. */
export function resetHermesReviewState(): void {
  lastRequested.clear();
  lastCooldownSweep = 0;
  promptCache.clear();
  runsById.clear();
  latestRunByPr.clear();
  waitedRuns.clear();
  displacedBy.clear();
}

async function loadReviewPrompt(promptRepo: string, promptPath: string): Promise<string> {
  const key = `${promptRepo}:${promptPath}`;
  const cached = promptCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < PROMPT_CACHE_TTL_MS) return cached.text;
  // Unauthenticated on purpose: the prompt repo is public and the GitHub
  // workflow checks it out without a token. A GitHub App installation token
  // would 404 here whenever the App isn't installed on that repo.
  const url = `https://raw.githubusercontent.com/${promptRepo}/HEAD/${promptPath}`;
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS), redirect: "error" });
  } catch (err) {
    throw new HermesUnavailableError(
      "Could not fetch the review prompt",
      `${url}: ${(err as Error).message}`,
    );
  }
  if (!res.ok) {
    throw new HermesUnavailableError(`Could not fetch the review prompt (HTTP ${res.status})`, url);
  }
  const text = await readBounded(res, MAX_PROMPT_BYTES);
  if (text === null) throw new HermesUnavailableError("The review prompt is too large", url);
  promptCache.set(key, { text, fetchedAt: Date.now() });
  return text;
}

/** Settings → Integrations "Test connection": health check only, no key needed. */
export async function testHermesConnection(app: FastifyInstance): Promise<void> {
  const { apiUrl } = getStoredSettings(app.db).reviewRelay;
  if (!apiUrl) throw new HermesNotConfiguredError("Set the Hermes API URL first");
  await checkHealth(baseUrl(apiUrl), true);
}

/**
 * Settings → Integrations model picker: the provider/model inventory the
 * Hermes dashboard and TUI use (`GET /api/model/options`, same bearer key as
 * the run API; `/v1/models` only lists the virtual alias). Only providers
 * Hermes can actually route to are kept.
 */
export async function listHermesModelOptions(app: FastifyInstance): Promise<HermesModelProvider[]> {
  const { apiUrl } = getStoredSettings(app.db).reviewRelay;
  if (!apiUrl) throw new HermesNotConfiguredError("Set the Hermes API URL first");
  const key = getHermesKey(app);
  if (!key) throw new HermesNotConfiguredError("Set the Hermes API key first");
  // No `refresh`: it busts Hermes' provider catalog cache and probes every
  // custom endpoint.
  const res = await hermesFetch(baseUrl(apiUrl), key, "/api/model/options?include_unconfigured=0", {
    method: "GET",
    timeoutMs: MODEL_OPTIONS_TIMEOUT_MS,
  });
  if (!res.ok) throw await unavailableFromResponse(res, "model options unavailable");
  const text = await readBounded(res, MODEL_OPTIONS_MAX_BYTES).catch(() => null);
  let body: unknown;
  try {
    body = text === null ? null : JSON.parse(text);
  } catch {
    body = null;
  }
  const rows = (body as { providers?: unknown } | null)?.providers;
  if (!Array.isArray(rows)) {
    throw new HermesUnavailableError(
      "Hermes returned no model options",
      `unexpected /api/model/options body: ${String(text).slice(0, 200)}`,
    );
  }
  const usable: HermesModelProvider[] = [];
  for (const row of rows as Array<Record<string, unknown>>) {
    const slug = typeof row.slug === "string" ? row.slug : "";
    if (!slug || row.authenticated === false || !Array.isArray(row.models)) continue;
    const models = [
      ...new Set(row.models.filter((m): m is string => typeof m === "string" && m !== "")),
    ];
    if (models.length === 0) continue;
    usable.push({
      provider: slug,
      name: typeof row.name === "string" && row.name ? row.name : slug,
      models,
    });
  }
  if (usable.length === 0) return [];
  const perProvider = Math.min(
    MAX_MODELS_PER_PROVIDER,
    Math.max(MIN_MODELS_PER_PROVIDER, Math.floor(MODELS_BUDGET / usable.length)),
  );
  return usable.map((p) => ({ ...p, models: p.models.slice(0, perProvider) }));
}

export interface HermesReviewRequest {
  owner: string;
  repo: string;
  prNumber: number;
  /** PR head commit; part of the Idempotency-Key, so a push is always a fresh review. */
  headSha: string;
  taskReview?: TaskReviewHandoff;
  /**
   * Resolves the commit the previous review round covered — the base of this
   * round's delta, and part of the Idempotency-Key. The shared workflow
   * computes the same value, so both entry points describe the same review
   * RANGE and cannot dispatch it twice.
   */
  resolveBase?: () => Promise<string>;
  /** See `RelayTarget.beforeDispatch`. */
  beforeDispatch?: () => Promise<void>;
  /** See `RelayTarget.sameContent`. */
  sameContent?: (baseSha: string, headSha: string) => Promise<boolean>;
  /** Dispatching Mullion session, so only it can stop the run. */
  sessionId?: number;
  /**
   * The GitHub token used to read and write the in-flight marker (issues
   * #1751, #1757). Without it the relay cannot see the session the previous
   * round ran in. Writing the marker needs `markerWriteToken` (#1790).
   */
  githubToken?: string;
  /** A GitHub App token with `checks: write`; see `RelayTarget`. */
  markerWriteToken?: string;
  markerUnavailable?: Exclude<MarkerUnavailableReason, "write-failed">;
}

/**
 * Cheap configuration gate (settings + key lookups only): the route calls it
 * before any GitHub work so an unconfigured install reports "No reviewer is
 * configured" rather than an unrelated remote/credentials error. Returns the
 * key for the dispatch.
 */
export function assertReviewerConfigured(app: FastifyInstance): string {
  return resolveHermesConfig(app).key;
}

/**
 * Asks hermes-01 to review a PR. Resolves once Hermes admits the run (202 + run
 * id); the agent then runs asynchronously. It posts the review itself unless
 * Task Master owns the retry and reads its findings. Poll for completion with
 * `getHermesReviewStatus`.
 */
export async function requestHermesReview(
  app: FastifyInstance,
  {
    owner,
    repo,
    prNumber,
    headSha,
    taskReview,
    resolveBase,
    beforeDispatch,
    sameContent,
    sessionId,
    githubToken,
    markerWriteToken,
    markerUnavailable,
  }: HermesReviewRequest,
): Promise<RelayResult> {
  return requestRelay(app, {
    kind: "pull_request",
    owner,
    repo,
    number: prNumber,
    headSha,
    taskReview,
    resolveBase,
    beforeDispatch,
    sameContent,
    sessionId,
    githubToken,
    markerWriteToken,
    markerUnavailable,
  });
}

/**
 * The live run for a target, when one is still working.
 *
 * The run index is in-memory (a server restart loses it), so this is a
 * best-effort answer: an unknown run is not a live one, and a status that
 * cannot be read is not proof of a live run either — refusing on an
 * unreadable answer would drop the review entirely.
 */
async function findLiveRun(
  app: FastifyInstance,
  target: RelayTarget,
  root: string,
  key: string,
): Promise<{ runId: string; headSha?: string } | null> {
  const record = getRunForTarget(target.kind, target.owner, target.repo, target.number);
  // An adopted run is the workflow's: the marker path below judges it, with its
  // stuck window, exactly as before it was adopted.
  if (record && !record.adopted) {
    try {
      const status = await fetchRun(root, key, record);
      // An unreadable status is not proof of a live run (it is also not proof of
      // a finished one): treat it as not live, so a request is never dropped.
      if (status.status && !isTerminal(status.status) && !isGone(status.status)) return record;
    } catch {
      // Not live — fall through to the head's marker.
    }
  }
  // The run index is keyed by PR, not by head: a finished run on an older head
  // must not hide a review the repository's own workflow started on this one.
  return findLiveMarkerRun(app, target, root, key);
}

/**
 * The live run behind the head's open ledger marker, for a review this Mullion
 * did not dispatch (the repository's own workflow started it, or the run index
 * was lost in a restart). Without this the in-flight refusal is blind to it and
 * a request queues a second review behind the first.
 *
 * Same rule as above, inverted on purpose: a marker that cannot be read, a run
 * Hermes no longer knows and a finished run are all "not live", so a request is
 * never dropped on an unreadable answer.
 */
async function findLiveMarkerRun(
  app: FastifyInstance,
  target: RelayTarget,
  root: string,
  key: string,
): Promise<{ runId: string; headSha?: string } | null> {
  if (target.kind !== "pull_request" || !target.headSha || !target.githubToken) return null;
  const marker = await findHeadMarkerRun(app, {
    owner: target.owner,
    repo: target.repo,
    headSha: target.headSha,
    readToken: target.githubToken,
  });
  if (!marker?.open) return null;
  // A review takes 10-30 minutes. One still "working" past the stuck window is
  // wedged (status reports it as overdue), and this Mullion cannot stop a run it
  // did not dispatch — refusing on it would block the head until Hermes drops the
  // run, so it no longer counts as in flight.
  // A marker with no start time (GitHub leaves it empty for a queued check run)
  // cannot be aged, and blocking on it would be indefinite: treat it as wedged.
  const startedAtMs = Date.parse(marker.startedAt);
  if (Number.isNaN(startedAtMs) || Date.now() - startedAtMs > REVIEW_STUCK_AFTER_MS) return null;
  try {
    const { status } = await getRun({ root, key }, marker.runId);
    if (!status || isTerminal(status) || isGone(status)) return null;
    return { runId: marker.runId, headSha: target.headSha };
  } catch {
    return null;
  }
}

/** What a dispatched relay run returns. */
export interface RelayResult {
  runId: string;
  status: string;
  replayed: boolean;
  marker?: ReviewMarkerResult;
}

/**
 * Dispatches a relay run for any target kind (issue #1629). A pull request
 * review and an issue triage are the same job with a different target and a
 * different prompt, so they share one dispatch path, one cooldown, one run
 * index and one status surface.
 */
export async function requestRelay(
  app: FastifyInstance,
  target: RelayTarget,
): Promise<RelayResult> {
  const { owner, repo, number } = target;
  const settings = getStoredSettings(app.db).reviewRelay;
  const { apiUrl, model, cooldownMinutes, ledgerName } = settings;
  // The alias means "whatever the profile is configured with", so neither it
  // nor a provider goes on the wire (see HERMES_PROFILE_DEFAULT_MODEL); a
  // provider only ever qualifies a real model.
  const override = model !== HERMES_PROFILE_DEFAULT_MODEL && model !== "";
  const wireModel = override ? model : "";
  const provider = override ? settings.modelProvider : "";
  const key = assertReviewerConfigured(app);
  const promptRepo = target.taskReview
    ? ""
    : target.kind === "issue"
      ? settings.triagePromptRepo
      : settings.promptRepo;
  const promptPath = target.kind === "issue" ? settings.triagePromptPath : settings.promptPath;
  if (promptRepo && !isValidPromptLocation(promptRepo, promptPath)) {
    throw new HermesNotConfiguredError(
      "The prompt repository/path in Settings is invalid — use owner/repo and a plain relative path",
    );
  }
  const root = baseUrl(apiUrl);

  // One review in flight per pull request (issue #1749). A second request for
  // a PR that is already being reviewed used to dispatch a SECOND review,
  // which queued behind the first: the delay grew with every retry, and each
  // queued round inherited the previous rounds' transcript. The refusal names
  // the run that is already working, so the caller can wait for it (or stop
  // it deliberately) instead of adding to the queue.
  const live = await findLiveRun(app, target, root, key);
  if (live) {
    throw new ReviewInFlightError(live.runId, live.headSha, target.kind);
  }

  const cooldownKey = cooldownKeyFor(target);
  sweepCooldown(Date.now(), cooldownMinutes * 60_000);
  const last = lastRequested.get(cooldownKey);
  if (last !== undefined) {
    const remainingMs = cooldownMinutes * 60_000 - (Date.now() - last);
    if (remainingMs > 0) {
      throw new ReviewCooldownError(
        Math.ceil(remainingMs / 1000),
        target.kind === "pull_request" ? target.headSha : undefined,
        target.kind,
      );
    }
  }
  // Reserve the slot BEFORE the awaits below: the check above and a later
  // set would otherwise let two concurrent requests for one commit both pass
  // and double-dispatch. A failed dispatch gives the slot back.
  lastRequested.set(cooldownKey, Date.now());
  try {
    // The key names the RANGE for a pull request, so a second request for a
    // range that is already being reviewed replays the run that is already
    // there instead of queueing a second review of the same diff. The shared
    // workflow builds the same key for the same range, so a review requested
    // through Mullion and one requested with an `@s3ntin3l8-hermes Review`
    // comment are the same request as far as Hermes' replay window is
    // concerned.
    //
    // An issue triage has no commit to pin, so it keeps a per-window key: a
    // triage of the same issue is a fresh job each time, not a replay of the
    // last one.
    const bucket =
      cooldownMinutes > 0 ? Math.floor(Date.now() / (cooldownMinutes * 60_000)) : randomUUID();
    await target.beforeDispatch?.();
    const baseSha = target.resolveBase ? await target.resolveBase() : undefined;
    // An empty range means the reviewed commit holds the head's content (it IS
    // the head, or has its tree — a rewrite that changed nothing; the reviewed
    // commit may have been dropped from the PR by it, its marker is still found
    // through the force-push history, s3ntin3l8/.github#136):
    // there is nothing new to review, and a run for it would be a
    // second review of the same diff. The reviewed commit comes from the
    // ledger, not from a review's commit_id, which GitHub re-points at the
    // head when the branch is rewritten (s3ntin3l8/.github#129).
    if (
      target.kind === "pull_request" &&
      baseSha &&
      (baseSha === target.headSha ||
        (target.sameContent && (await target.sameContent(baseSha, target.headSha ?? ""))))
    ) {
      throw new ReviewAlreadyLandedError(baseSha);
    }
    const rangeKey =
      target.kind === "issue"
        ? `mullion-triage:${owner}/${repo}#${number}:${bucket}`
        : reviewIdempotencyKey(owner, repo, number, baseSha, target.headSha ?? "");
    // The attempt chain (issue #1750): Hermes replays the run a key names, so
    // a range whose run FAILED would be stuck — the retry would replay the
    // failed run instead of starting a new attempt, and "ask again" would do
    // nothing. A retry therefore goes under a deeper key, derived from the
    // run that failed: the key is a function of what failed, not of the
    // clock, so a repeat of the retry computes the same key and replays it
    // rather than dispatching a second attempt.
    // A task handoff has its own reply contract. Key it to the parked run so
    // another inconclusive verdict can get a fresh retry at the same head.
    const taskSuffix = target.taskReview
      ? `-task-${createHash("sha256").update(target.taskReview.staleRunId).digest("hex").slice(0, 16)}`
      : "";
    let idempotencyKey = rangeKey + taskSuffix;
    // One Hermes session per pull request, so the review rounds of a PR
    // continue the same conversation (the reviewer remembers the earlier
    // rounds) while different PRs stay independent.
    const baseSessionId =
      target.kind === "pull_request"
        ? reviewSessionId(owner, repo, number) + taskSuffix
        : undefined;
    let sessionId = baseSessionId;
    // The attempt that owns the current session id: 1 is the pull request's
    // own session, 2 and 3 are the retries that follow a stuck one.
    let sessionAttempt = 1;
    // Set once a session refused this request: the retry runs in a session
    // with none of the earlier rounds in its history. A session remembered
    // from an earlier round's marker is not fresh — it holds that history.
    let freshSession = false;
    // The previous round may have had to move to a fresh session (its own was
    // stuck, and a stuck session never recovers). The in-flight marker it
    // wrote records the session it used, so the next round continues in it
    // instead of starting from the stuck base id and paying a refused POST
    // every round. The shared workflow reads the same marker (issue #1757).
    if (
      target.kind === "pull_request" &&
      baseSha &&
      baseSessionId &&
      target.githubToken &&
      ledgerName !== ""
    ) {
      const remembered = await readRememberedSession(
        target.githubToken,
        owner,
        repo,
        baseSha,
        baseSessionId,
        ledgerName,
      );
      if (remembered) {
        sessionId = remembered.id;
        sessionAttempt = remembered.attempt;
      }
    }
    let run: { runId: string; status: string; replayed: boolean } | undefined;
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < MAX_REVIEW_ATTEMPTS; attempt++) {
      let dispatched: { runId: string; status: string; replayed: boolean } | undefined;
      // The session has its own budget: a session that refuses the turn
      // (it is stuck) is not a failed attempt at this range, so it must not
      // eat the range's attempts — otherwise two stuck sessions would leave
      // no attempt for the dispatch itself.
      let stuckRefusals = 0;
      let retiredSkips = 0;
      for (;;) {
        try {
          dispatched = await dispatchReview(root, key, {
            idempotencyKey,
            model: wireModel,
            provider,
            kind: target.kind,
            owner,
            repo,
            number,
            promptRepo,
            promptPath,
            sessionId,
            headSha: target.headSha,
            baseSha,
            freshSession,
            taskReviewInput: target.taskReview?.input,
          });
        } catch (err) {
          if (!(err instanceof ReviewSessionRefusedError) || !sessionId) throw err;
          // The session refused the turn: it is stuck, and it will refuse every
          // later round of this pull request too. Start over in a fresh session.
          // The body carries the session id, so the idempotency key moves with
          // it — a key that stayed would conflict with the body it holds.
          sessionAttempt += 1;
          freshSession = true;
          sessionId = `${baseSessionId}-${sessionAttempt}`;
          idempotencyKey = `${idempotencyKey}#session-${sessionAttempt}`;
          lastError = err;
          // A stuck session spends the session budget; a retired id has its
          // own, larger one, so a pruned id never leaves a stuck one short.
          if (err.reason === "retired") retiredSkips += 1;
          else stuckRefusals += 1;
          if (stuckRefusals >= MAX_SESSION_ATTEMPTS || retiredSkips >= MAX_RETIRED_SESSION_SKIPS) {
            break;
          }
          continue;
        }
        break;
      }
      if (!dispatched) {
        // Every session id for this range was refused. The range itself was
        // never tried — report the session refusal, not a failed range.
        throw new HermesUnavailableError(
          // Pruned ids never come back, so this is not worth retrying later:
          // say so instead of reading like a transient refusal.
          retiredSkips >= MAX_RETIRED_SESSION_SKIPS
            ? "The review could not be started — Hermes deleted (pruned) every session id tried for this pull request, and a deleted id can never be used again. Retrying will not help until Hermes keeps review sessions longer"
            : "The review could not be started — Hermes refused every session for this pull request",
          `gave up after ${stuckRefusals} stuck and ${retiredSkips} retired sessions${lastError ? `: ${lastError.message}` : ""}`,
        );
      }
      if (!dispatched.replayed) {
        run = dispatched;
        break;
      }
      // A replay: this range already has a run. Is it still working?
      //
      // The rule is INVERTED on purpose, like findLiveRun's: a status this
      // code has never heard of must not read as "finished" — that would
      // dispatch a second review of a pull request that is still being
      // reviewed. Only a status that is known to be OVER is treated as over.
      if (!isTerminal(dispatched.status)) {
        throw new ReviewInFlightError(dispatched.runId, target.headSha, target.kind);
      }
      // The run is over — it failed, or it completed. A completed run is NOT
      // evidence that a review landed: Hermes reports "completed" for a run
      // that posted nothing (no App credentials, for instance). The range is
      // still un-reviewed when it is not empty (the empty-range check above
      // refuses that case), so start a fresh attempt under a deeper key.
      idempotencyKey = `${idempotencyKey}#${dispatched.runId}`;
    }
    if (!run) {
      throw new HermesUnavailableError(
        "The review could not be started — every attempt for this range failed",
        `gave up after ${MAX_REVIEW_ATTEMPTS} attempts${lastError ? `: ${lastError.message}` : ""}`,
      );
    }
    // The in-flight marker: a check run on the reviewed head whose external_id
    // is the Hermes run id and whose summary records the session the round
    // runs in. The shared workflow reads and writes the same marker, so a
    // request through either entry point sees the other's in-flight review
    // (issue #1751) and continues in its session (issue #1757).
    let markerCheckRunId: number | undefined;
    let marker: ReviewMarkerResult | undefined;
    // An empty ledger name means the ledger is off (`reviewRelay.ledgerName`), like the
    // workflow's `hermes-review-ledger: off`: no marker is written, so both entry points
    // derive the base the same way (from the review's commit_id).
    if (
      target.kind === "pull_request" &&
      target.headSha &&
      sessionId &&
      !run.replayed &&
      ledgerName !== ""
    ) {
      if (!target.markerWriteToken) {
        // No App token with `checks: write` (#1790): GitHub refuses a check
        // run from a user token, so the write is skipped — and the caller is
        // told why instead of finding out from the GHA auto-review failing.
        // A caller that supplies neither a token nor a reason still gets one:
        // having no App token to write with is, in effect, no App.
        const reason =
          target.markerUnavailable ?? (target.githubToken ? "app-not-configured" : null);
        if (reason) {
          marker = { written: false, reason, message: markerUnavailableMessage(reason, owner) };
        }
      } else {
        try {
          markerCheckRunId = await createReviewMarkerCheckRun(
            target.markerWriteToken,
            owner,
            repo,
            {
              name: ledgerName,
              headSha: target.headSha,
              externalId: run.runId,
              sessionId,
              detailsUrl: `https://github.com/${owner}/${repo}/pull/${number}`,
            },
          );
          marker = { written: true, checkRunId: markerCheckRunId };
          recordChecksMarkerOutcome(getConfiguredAppId(app), { owner, repo }, "ok");
        } catch (err) {
          // A marker that cannot be written is not a failed review: the run is
          // already on its way, and the next request simply cannot see it.
          app.log.warn(
            { err, owner, repo, prNumber: number },
            "could not write the in-flight marker for the review run",
          );
          const detail =
            err instanceof Error && "statusCode" in err
              ? `HTTP ${String(err.statusCode)}`
              : undefined;
          // Settings shows the last marker outcome: a refused write (the App
          // minted a token but GitHub still said no) must not read as "ok".
          recordChecksMarkerOutcome(getConfiguredAppId(app), { owner, repo }, "write-failed");
          marker = {
            written: false,
            reason: "write-failed",
            message: markerUnavailableMessage("write-failed", owner, detail),
          };
        }
      }
    }
    trackRun({
      ...run,
      kind: target.kind,
      owner,
      repo,
      prNumber: number,
      headSha: target.headSha ?? "",
      sessionId: target.sessionId,
      dispatchedAt: Date.now(),
      markerCheckRunId,
      marker,
      hermesSessionId: sessionId,
    });
    return {
      runId: run.runId,
      status: run.status,
      replayed: run.replayed,
      ...(marker ? { marker } : {}),
    };
  } catch (err) {
    if (last === undefined) lastRequested.delete(cooldownKey);
    else lastRequested.set(cooldownKey, last);
    if (err instanceof HermesUnavailableError && err.detail) {
      app.log.warn({ detail: err.detail }, "Hermes review relay failed");
    }
    throw err;
  }
}

/**
 * The session the previous round ran in, read off the in-flight marker it
 * wrote (issue #1757).
 *
 * A round whose own session was stuck moves to a fresh one
 * (`<base id>-<n>`) and records it on the marker. The next round continues
 * in that session instead of starting from the stuck base id — which would be
 * refused at the door, every round, forever.
 *
 * Only an id of the exact shape this code generates is honoured (the base id,
 * or the base id with a numeric suffix): a malformed id, or one belonging to
 * another pull request, is ignored rather than used.
 */
async function readRememberedSession(
  token: string,
  owner: string,
  repo: string,
  baseSha: string,
  baseSessionId: string,
  markerName: string,
): Promise<{ id: string; attempt: number } | null> {
  try {
    const runs = await listCommitCheckRuns(token, owner, repo, baseSha);
    // The NEWEST marker on that commit: the list comes back newest first (by
    // id), and the newest one is the round that actually ran — an older
    // marker names the session that was stuck, which is exactly the id the
    // next round must not go back to.
    const marker = runs.find((r) => r.name === markerName);
    const match = /^session: (\S+)$/.exec((marker?.summary ?? "").trim());
    if (!match) return null;
    const id = match[1];
    const escaped = baseSessionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const shape = new RegExp(`^${escaped}(-[0-9]+)?$`).exec(id);
    if (!shape) return null;
    return { id, attempt: shape[1] ? Number(shape[1].slice(1)) : 1 };
  } catch {
    // The marker is an optimisation, not a requirement: a request that cannot
    // read it simply starts from the base id (and moves to a fresh one if
    // that session refuses the turn).
    return null;
  }
}

async function dispatchReview(
  root: string,
  key: string,
  r: {
    idempotencyKey: string;
    model: string;
    /** Provider slug qualifying `model`; empty = send the bare model. */
    provider: string;
    kind: RelayTargetKind;
    owner: string;
    repo: string;
    number: number;
    promptRepo: string;
    promptPath: string;
    /** The Hermes session to run in — one per pull request. */
    sessionId?: string;
    headSha?: string;
    baseSha?: string;
    /** This request already moved to a new session after a refusal. */
    freshSession?: boolean;
    taskReviewInput?: string;
  },
): Promise<{ runId: string; status: string; replayed: boolean }> {
  const input = r.taskReviewInput
    ? `Honor a maximum of ${MAX_AGENT_TURNS} agent turns.\n\n${r.taskReviewInput}`
    : buildRelayMessage(
        r.kind,
        r.owner,
        r.repo,
        r.number,
        r.promptRepo
          ? await loadReviewPrompt(r.promptRepo, r.promptPath)
          : r.kind === "issue"
            ? BUILTIN_TRIAGE_PROMPT
            : BUILTIN_REVIEW_PROMPT,
        { headSha: r.headSha, baseSha: r.baseSha, freshSession: r.freshSession },
      );
  await checkHealth(root);

  return postRun(
    { root, key },
    {
      idempotencyKey: r.idempotencyKey,
      model: r.model,
      provider: r.provider,
      input,
      sessionId: r.sessionId,
    },
  );
}

export interface ReviewRunStatus {
  provider: "hermes";
  runId: string;
  /** What the run acts on (issue #1629). */
  kind: RelayTargetKind;
  /** Hermes' own status, or "not_found" when no run is known / it has expired. */
  status: string;
  output?: string;
  error?: string;
  shuttingDown: boolean;
  repo: string;
  /**
   * The PR or issue number the run acts on. `prNumber` below is the same
   * number under its review-era name — kept for the review path's existing
   * consumers, but "prNumber" for an issue reads wrong (issue #1629).
   */
  number: number;
  prNumber: number;
  headSha: string;
  dispatchedAt: string;
  /** Whether the in-flight marker was written, and why not (#1790). */
  marker?: ReviewMarkerResult;
  /**
   * "ledger" when this Mullion did not dispatch the run and the answer comes
   * from the head's ledger marker instead (the repository's own workflow
   * started the review, or the run index was lost in a restart).
   */
  source?: "ledger";
  /**
   * The review looks stuck: tell the human, do not @mention the review bot (that
   * queues another run behind this one). `status` stays Hermes' own.
   */
  stuck?: true;
  stuckReason?: ReviewStuckReason;
  /** The marker behind a `source: "ledger"` answer — the route closes an orphan. */
  ledger?: { checkRunId: number; open: boolean };
}

/**
 * How long a review may run before it counts as stuck. A review takes 10-30
 * minutes; this leaves headroom over that, and below `MARKER_MAX_AGE_MS`, where
 * the sweep gives up on the run's marker.
 */
export const REVIEW_STUCK_AFTER_MS = 60 * 60 * 1000;

/**
 * Why a review is stuck:
 *  - `dead_run`: the marker is open but Hermes says the run failed, was
 *    cancelled or interrupted (a gateway crash) — nothing is working on it;
 *  - `lost_run`: the marker is open, past the window, and Hermes no longer
 *    knows the run;
 *  - `overdue`: the run is still queued or running, but past the window.
 */
export type ReviewStuckReason = "dead_run" | "lost_run" | "overdue";

/**
 * The stuck verdict for a run's Hermes status. `open` is whether its ledger
 * marker is still open: a finished or lost run behind a CLOSED marker is settled,
 * not stuck. A completed run is never stuck either — whether it posted is the
 * `github` half of the status.
 */
export function reviewStuckReason(input: {
  status: string;
  open: boolean;
  startedAtMs: number;
  now?: number;
}): ReviewStuckReason | null {
  // A run with no start time cannot be aged; the in-flight refusal treats it as
  // wedged (`findLiveMarkerRun`), so the verdict does too — one rule for both.
  const aged =
    Number.isNaN(input.startedAtMs) ||
    (input.now ?? Date.now()) - input.startedAtMs > REVIEW_STUCK_AFTER_MS;
  if (isGone(input.status)) return input.open && aged ? "lost_run" : null;
  if (isTerminal(input.status)) {
    return input.open && input.status !== "completed" ? "dead_run" : null;
  }
  return aged ? "overdue" : null;
}

/** The newest ledger marker on a head: the review check run the PR shows. */
export interface HeadMarkerRun {
  checkRunId: number;
  /** The Hermes run id — the marker's `external_id`. */
  runId: string;
  /** Still `queued`/`in_progress`: nobody has closed it. */
  open: boolean;
  startedAt: string;
}

/**
 * The ledger marker on a PR's head, for a review this Mullion has no record of.
 *
 * The marker is the "Hermes review" check run on the head; its `external_id` is
 * the Hermes run id, and the repository's own workflow writes it the same way
 * the relay does. So the run behind a pending check can be asked about directly.
 *
 * Null when the ledger is off (`reviewRelay.ledgerName` empty), there is no
 * marker, the newest one carries no run id (not one of ours), or the read fails:
 * a caller treats all of those as "nothing known", never as an error.
 */
export async function findHeadMarkerRun(
  app: FastifyInstance,
  t: { owner: string; repo: string; headSha: string; readToken: string },
): Promise<HeadMarkerRun | null> {
  const { ledgerName } = getStoredSettings(app.db).reviewRelay;
  if (ledgerName === "") return null;
  try {
    // Newest first, whatever order the endpoint answers in.
    const marker = (await listCommitCheckRuns(t.readToken, t.owner, t.repo, t.headSha)).find(
      (r) => r.name === ledgerName,
    );
    if (!marker || marker.externalId === "") return null;
    return {
      checkRunId: marker.id,
      runId: marker.externalId,
      open: marker.status !== "completed",
      startedAt: marker.startedAt,
    };
  } catch (err) {
    app.log.warn(
      { detail: (err as Error).message, owner: t.owner, repo: t.repo },
      "review-status: could not read the head's ledger marker",
    );
    return null;
  }
}

function toStatus(record: ReviewRunRecord, run: HermesRun): ReviewRunStatus {
  // The relay's status API stays capped; the client returns the whole text.
  const text = (v: string | undefined): string | undefined => v?.slice(0, MAX_RUN_OUTPUT_CHARS);
  return {
    provider: "hermes",
    runId: record.runId,
    kind: record.kind,
    status: run.status,
    output: text(run.output),
    error: text(run.error),
    shuttingDown: run.shuttingDown,
    repo: `${record.owner}/${record.repo}`,
    number: record.prNumber,
    prNumber: record.prNumber,
    headSha: record.headSha,
    dispatchedAt: new Date(record.dispatchedAt).toISOString(),
    ...(record.marker ? { marker: record.marker } : {}),
  };
}

async function fetchRun(
  root: string,
  key: string,
  record: ReviewRunRecord,
): Promise<ReviewRunStatus> {
  const run = await getRun({ root, key }, record.runId);
  // Every read leaves its answer on the record, so a `reviews.wait` sees the
  // newest status without asking Hermes itself.
  record.lastRunStatus = run.status;
  record.lastRunStatusAt = Date.now();
  return toStatus(record, run);
}

/**
 * Latest run this Mullion dispatched for a target, or null (restart, or never
 * requested). The kind is part of the key (issue #1629), so a triage run
 * never answers for a PR of the same number.
 */
export function getRunForTarget(
  kind: RelayTargetKind,
  owner: string,
  repo: string,
  number: number,
): ReviewRunRecord | null {
  const id = latestRunByPr.get(targetKey(kind, owner, repo, number));
  return (id && runsById.get(id)) || null;
}

/** Latest run this Mullion dispatched for a PR, or null (restart, or never requested). */
export function getReviewRunForPr(
  owner: string,
  repo: string,
  prNumber: number,
): ReviewRunRecord | null {
  return getRunForTarget("pull_request", owner, repo, prNumber);
}

/** The run this Mullion dispatched under `runId`, or null (never, evicted, or a restart). */
export function getReviewRunById(runId: string): ReviewRunRecord | null {
  return runsById.get(runId) ?? null;
}

/**
 * Adopts a run found through the head's ledger marker into the run index, so a
 * `reviews.wait` can wait on it with no GitHub or Hermes call per tick: the
 * marker sweep then reads its status while someone waits, and the PR poller
 * annotates its landed review. A run the index already knows is left alone.
 */
export function adoptLedgerRun(run: {
  runId: string;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  dispatchedAt: number;
}): ReviewRunRecord {
  const known = runsById.get(run.runId);
  if (known) return known;
  const displaced = latestRunByPr.get(targetKey("pull_request", run.owner, run.repo, run.prNumber));
  trackRun({ ...run, kind: "pull_request", adopted: true });
  const record = runsById.get(run.runId)!;
  if (displaced) displacedBy.set(run.runId, displaced);
  return record;
}

/**
 * Drops an adopted run nobody waits on any more, so it lives only as long as a
 * wait needs it: afterwards the PR is described as before (the poller
 * rehydrates the workflow's review from its marker), and a later workflow
 * round is not read as this run's. A run a request has since replayed is the
 * requester's and stays.
 */
export function dropAdoptedRunIfUnwaited(runId: string): void {
  const record = runsById.get(runId);
  if (!record?.adopted || waitedRuns.has(runId)) return;
  runsById.delete(runId);
  const key = targetKey(record.kind, record.owner, record.repo, record.prNumber);
  if (latestRunByPr.get(key) === runId) {
    const previous = displacedBy.get(runId);
    if (previous && runsById.has(previous)) latestRunByPr.set(key, previous);
    else latestRunByPr.delete(key);
  }
  displacedBy.delete(runId);
}

/**
 * Registers a waiter on `runId`, so the marker sweep keeps the run's
 * `lastRunStatus` fresh while someone waits on it. Returns the release; a
 * run with several waiters stays registered until the last one releases.
 */
export function registerReviewWaiter(runId: string): () => void {
  waitedRuns.set(runId, (waitedRuns.get(runId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (waitedRuns.get(runId) ?? 1) - 1;
    if (left > 0) waitedRuns.set(runId, left);
    else {
      waitedRuns.delete(runId);
      dropAdoptedRunIfUnwaited(runId);
    }
  };
}

/** How many waiters `runId` has (tests). */
export function reviewWaiterCount(runId: string): number {
  return waitedRuns.get(runId) ?? 0;
}

/**
 * Status of the latest review run for a PR; `status: "not_found"` when none is
 * known. With the head and a token that can read check runs, a review this
 * Mullion did not dispatch is found through the head's ledger marker.
 */
export async function getHermesReviewStatus(
  app: FastifyInstance,
  {
    owner,
    repo,
    prNumber,
    headSha,
    readToken,
  }: { owner: string; repo: string; prNumber: number; headSha?: string; readToken?: string },
): Promise<
  ReviewRunStatus | { provider: "hermes"; status: "not_found"; repo: string; prNumber: number }
> {
  return getRelayStatus(app, {
    kind: "pull_request",
    owner,
    repo,
    number: prNumber,
    headSha,
    readToken,
  });
}

/**
 * Status of the latest relay run for a target; `status: "not_found"` when
 * none is known (issue #1629 — the same surface serves a review and a
 * triage).
 *
 * A pull request with no run in this Mullion's index (a restart, or the
 * repository's own workflow started the review) is looked up through the head's
 * ledger marker when the caller passes `headSha` and a `readToken`: the marker's
 * `external_id` is the Hermes run id, so the run can be asked about directly.
 * Only when there is no marker either is the answer `not_found`.
 */
export async function getRelayStatus(
  app: FastifyInstance,
  target: {
    kind: RelayTargetKind;
    owner: string;
    repo: string;
    number: number;
    headSha?: string;
    readToken?: string;
  },
): Promise<
  | ReviewRunStatus
  | {
      provider: "hermes";
      status: "not_found";
      repo: string;
      number: number;
      prNumber: number;
      kind: RelayTargetKind;
    }
> {
  const key = assertReviewerConfigured(app);
  const root = baseUrl(getStoredSettings(app.db).reviewRelay.apiUrl);
  const record = getRunForTarget(target.kind, target.owner, target.repo, target.number);
  // A relay run for an older head does not describe this one: when the PR has
  // moved on, the head's own marker is the better answer (and the relay's run
  // is still the fallback).
  // An adopted run is answered through its marker, as it was before a wait
  // adopted it (the route closes an orphaned marker on that path).
  if (
    !record ||
    record.adopted ||
    (target.headSha !== undefined && record.headSha !== target.headSha)
  ) {
    const marker =
      target.kind === "pull_request" && target.headSha && target.readToken
        ? await findHeadMarkerRun(app, {
            owner: target.owner,
            repo: target.repo,
            headSha: target.headSha,
            readToken: target.readToken,
          })
        : null;
    if (marker && target.headSha) {
      const startedAtMs = Date.parse(marker.startedAt);
      const run = await getRun({ root, key }, marker.runId);
      const status = toStatus(
        {
          runId: marker.runId,
          kind: target.kind,
          owner: target.owner,
          repo: target.repo,
          prNumber: target.number,
          headSha: target.headSha,
          // A marker GitHub gave no start time for reads as "now" rather than
          // as an invalid date, which would throw on the way out.
          dispatchedAt: Number.isNaN(startedAtMs) ? Date.now() : startedAtMs,
        },
        run,
      );
      const stuckReason = reviewStuckReason({
        status: run.status,
        open: marker.open,
        startedAtMs,
      });
      return {
        ...status,
        source: "ledger",
        ledger: { checkRunId: marker.checkRunId, open: marker.open },
        ...(stuckReason ? { stuck: true as const, stuckReason } : {}),
      };
    }
    // Nothing tracked here and no marker on the head. Hermes still holds a run
    // under the idempotency key but offers no lookup by key, so say so plainly.
    if (!record) {
      return {
        provider: "hermes",
        status: "not_found",
        repo: `${target.owner}/${target.repo}`,
        number: target.number,
        prNumber: target.number,
        kind: target.kind,
      };
    }
  }
  const status = await fetchRun(root, key, record);
  // Only "overdue" applies to a run the relay tracks: its own marker closer
  // settles a finished one, and a failed status already says what happened.
  const stuckReason = reviewStuckReason({
    status: status.status,
    open: false,
    startedAtMs: record.dispatchedAt,
  });
  return stuckReason ? { ...status, stuck: true, stuckReason } : status;
}

/**
 * The conclusion to close an ORPHANED ledger marker with — one whose run this
 * Mullion does not track, so the sweep never sees it. The finished-run mapping
 * is the sweep's; a run Hermes has lost closes `neutral` once it is past
 * `MARKER_MAX_AGE_MS`, the same limit the sweep applies, so a pending check
 * does not outlive a run nobody can finish. Null while the run may still work.
 */
export function orphanMarkerConclusion(
  status: string,
  startedAtMs: number,
  now: number = Date.now(),
): "success" | "failure" | "neutral" | null {
  const finished = markerConclusionForRunStatus(status);
  if (finished) return finished;
  return isGone(status) && now - startedAtMs > MARKER_MAX_AGE_MS ? "neutral" : null;
}

/**
 * The conclusion the in-flight marker closes with for a run's status, or null
 * while the run is still going. One mapping for both closers — the status
 * route's lazy close and the sweep below — so they cannot disagree.
 */
export function markerConclusionForRunStatus(status: string): "success" | "failure" | null {
  if (status === "completed") return "success";
  if (status === "failed" || status === "cancelled" || status === "interrupted") return "failure";
  return null;
}

/**
 * How long a marker may stay open before the sweep gives up on its run. A
 * review takes 10-30 minutes; a run Hermes has lost (its status window is 24h)
 * would otherwise pin a pending check on the pull request forever.
 */
export const MARKER_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/**
 * Closes the in-flight marker of every tracked run that has finished, so a
 * pending "Hermes review" check does not outlive its review.
 *
 * The status route only closes the marker of the LATEST run for a pull
 * request, and only when someone asks — so a review nobody polls (its verdict
 * is already on the PR), or one on a head that has since moved, kept its
 * marker open. A marker that outlives its run also stops the shared
 * workflow's ledger pairing the round, so the next review loses its delta
 * base.
 *
 * A run still going is left alone; one older than MARKER_MAX_AGE_MS closes
 * `neutral`. A failure on one marker (Hermes down, a token that cannot be
 * minted, a refused PATCH) is retried by the next pass, never thrown. Returns
 * how many markers were closed.
 */
export async function sweepOpenReviewMarkers(
  app: FastifyInstance,
  now: number = Date.now(),
): Promise<number> {
  // A run with an open marker is read to close it; a run someone waits on
  // (`reviews.wait`) is read so the wait sees its status without a Hermes
  // call of its own.
  const open = [...runsById.values()].filter(
    (r) => r.markerCheckRunId !== undefined || waitedRuns.has(r.runId),
  );
  if (open.length === 0) return 0;
  let key: string;
  let root: string;
  try {
    key = assertReviewerConfigured(app);
    root = baseUrl(getStoredSettings(app.db).reviewRelay.apiUrl);
  } catch {
    // Hermes is not configured (or its URL is unusable): there is no run to
    // read. The status route reports the misconfiguration; a sweep that threw
    // it every minute would only add noise.
    return 0;
  }
  // One token mint per repository per pass, not one per marker.
  const tokens = new Map<string, string | null>();
  let closed = 0;
  for (const record of open) {
    const checkRunId = record.markerCheckRunId;
    const waited = waitedRuns.has(record.runId);
    try {
      // The token first: a repository that cannot mint one cannot close
      // anything, so it must not cost a Hermes read per marker per pass —
      // unless someone waits on the run, which needs its status regardless.
      let token: string | null = null;
      if (checkRunId !== undefined) {
        const repoKey = `${record.owner}/${record.repo}`.toLowerCase();
        if (!tokens.has(repoKey)) {
          const { markerToken } = await resolveMarkerTokens(app, {
            owner: record.owner,
            repo: record.repo,
          });
          tokens.set(repoKey, markerToken);
        }
        token = tokens.get(repoKey) ?? null;
      }
      // A terminal status is final: a waited run whose marker is closed (or
      // never written) has nothing left to read.
      if (!token && (!waited || isTerminal(record.lastRunStatus ?? ""))) continue;
      const expired = now - record.dispatchedAt > MARKER_MAX_AGE_MS;
      let conclusion: "success" | "failure" | "neutral" | null = null;
      try {
        conclusion = markerConclusionForRunStatus((await fetchRun(root, key, record)).status);
      } catch (err) {
        // An unreadable status (Hermes down, a revoked key) must not pin the
        // marker past its age limit: that is the outage the limit is for.
        if (!expired || !token) throw err;
        app.log.warn(
          { err, runId: record.runId, owner: record.owner, repo: record.repo },
          "closing the in-flight marker neutral — the run status is unreadable",
        );
      }
      if (!token || checkRunId === undefined) continue;
      conclusion ??= expired ? "neutral" : null;
      if (!conclusion) continue;
      await completeReviewMarkerCheckRun(token, record.owner, record.repo, checkRunId, conclusion);
      record.markerCheckRunId = undefined;
      closed += 1;
    } catch (err) {
      app.log.warn(
        { err, runId: record.runId, owner: record.owner, repo: record.repo },
        record.markerCheckRunId !== undefined
          ? "could not close the in-flight marker — retrying on the next pass"
          : "could not read a waited review run's status — retrying on the next pass",
      );
    }
  }
  return closed;
}

/** Recent runs with their live Hermes status — the Settings "Recent reviews" list. */
export async function listHermesReviews(app: FastifyInstance): Promise<ReviewRunStatus[]> {
  const key = assertReviewerConfigured(app);
  const root = baseUrl(getStoredSettings(app.db).reviewRelay.apiUrl);
  const recent = [...runsById.values()]
    .filter((r) => !r.adopted)
    .reverse()
    .slice(0, MAX_LISTED_RUNS);
  return Promise.all(
    recent.map((record) =>
      fetchRun(root, key, record).catch((): ReviewRunStatus => ({
        ...toStatus(record, { status: "unknown", shuttingDown: false }),
      })),
    ),
  );
}

/**
 * Stops a running review. `callerSessionId` is set for agent callers, who may
 * only stop runs their own session dispatched; the operator UI passes none.
 */
export async function stopHermesReview(
  app: FastifyInstance,
  runId: string,
  callerSessionId?: number,
): Promise<{ runId: string; status: string }> {
  const key = assertReviewerConfigured(app);
  const root = baseUrl(getStoredSettings(app.db).reviewRelay.apiUrl);
  const record = runsById.get(runId);
  if (!record) throw new ReviewRunNotFoundError();
  if (callerSessionId !== undefined && record.sessionId !== callerSessionId) {
    throw new ReviewRunForbiddenError();
  }
  const stopped = await stopRun({ root, key }, runId);
  if (!stopped.found) throw new ReviewRunNotFoundError();
  return { runId, status: stopped.status };
}

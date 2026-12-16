import type { MarkerUnavailableReason } from "./github-integration.js";
import type { RelayTargetKind } from "./hermes-target-lines.js";
import {
  HermesNotConfiguredError,
  HermesUnavailableError,
  getRun,
  isGone,
  isTerminal,
  readBounded,
} from "./hermes-client.js";
import type { HermesRun } from "./hermes-client.js";
import type { ReviewMarkerResult } from "../shared/types.js";

/**
 * The review relay's in-memory run index, cooldown and prompt cache (issue
 * #3891). Dispatch reads and writes this state; this module does not import
 * the dispatch path or the parent.
 */

const PROMPT_TIMEOUT_MS = 5_000;

const MAX_RUN_OUTPUT_CHARS = 4_000;
const MAX_TRACKED_RUNS = 200;

const PROMPT_CACHE_TTL_MS = 10 * 60_000;

/**
 * What a relay run acts on (issue #1629). The relay started as "review this
 * PR"; an issue triage is the same shape of job — one GitHub number in one
 * repository — so it is a *kind* of target rather than a second service.
 */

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

// In-memory only: a server restart clears it, which is acceptable — the
// cooldown exists to stop an agent looping on re-reviews, not to be a durable
// rate limit.
export const lastRequested = new Map<string, number>();

// The cooldown's key space is every commit ever reviewed (issue #1703), so a
// long-lived process would grow this map without bound. Entries older than
// the cooldown window can no longer throttle anything, so they are swept —
// but only once the map is big enough for the sweep to be worth its O(n) pass,
// and at most once per window so a busy process does not pay the pass on
// every request.
const MAX_COOLDOWN_ENTRIES = 1_000;
let lastCooldownSweep = 0;

export function sweepCooldown(now: number, windowMs: number): void {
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

// Run index, also in-memory: Hermes keeps run status for 24h (durable, keyed by
// the Idempotency-Key), so a restart only loses this convenience lookup.
// Insertion-ordered, so the oldest entries are evicted first.
export const runsById = new Map<string, ReviewRunRecord>();
const latestRunByPr = new Map<string, string>();
// Runs a `reviews.wait` is waiting on, with how many waiters each has: the
// marker sweep reads their status even when they carry no marker, once per
// run per pass however many clients wait on it.
export const waitedRuns = new Map<string, number>();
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
export function cooldownKeyFor(target: RelayTarget): string {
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

export function trackRun(incoming: ReviewRunRecord): void {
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

export async function loadReviewPrompt(promptRepo: string, promptPath: string): Promise<string> {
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

export function toStatus(record: ReviewRunRecord, run: HermesRun): ReviewRunStatus {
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

export async function fetchRun(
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

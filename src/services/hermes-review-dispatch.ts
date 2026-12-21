import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  completeReviewMarkerCheckRun,
  createReviewMarkerCheckRun,
  listCommitCheckRuns,
} from "./github-write.js";
import {
  getConfiguredAppId,
  markerUnavailableMessage,
  recordChecksMarkerOutcome,
} from "./github-integration.js";
import { getStoredSettings } from "./settings.js";
import { loadReviewHistory } from "./review-history.js";
import { buildRelayTargetLines, type RelayTargetKind } from "./hermes-target-lines.js";
import {
  HermesNotConfiguredError,
  HermesUnavailableError,
  ReviewSessionRefusedError,
  baseUrl,
  checkHealth,
  getRun,
  isGone,
  isFailedWithoutReview,
  isTerminal,
  postRun,
  resolveHermesConfig,
} from "./hermes-client.js";
import {
  ReviewAlreadyLandedError,
  ReviewCooldownError,
  ReviewInFlightError,
} from "./hermes-review-errors.js";
import {
  REVIEW_STUCK_AFTER_MS,
  cooldownKeyFor,
  fetchRun,
  getRunForTarget,
  isValidPromptLocation,
  lastRequested,
  loadReviewPrompt,
  sweepCooldown,
  trackRun,
} from "./hermes-review-state.js";
import type { RelayTarget } from "./hermes-review-state.js";
import type { ReviewMarkerResult } from "../shared/types.js";

/**
 * Starting a relay run (issue #3891): the prompt, the request path and the
 * head-marker lookup it shares with status. Imports the error classes and the
 * run index, never the parent.
 */

/**
 * The setting's value for "use the Hermes profile's own model chain". It is
 * only a UI-level name: the API server's virtual model comes from ITS launch
 * profile (`/p/review-bot/v1/models` advertises `review-bot`), so it is never
 * put on the wire — a run with no model is the gateway default.
 */
const HERMES_PROFILE_DEFAULT_MODEL = "hermes-agent";

const MAX_AGENT_TURNS = 30;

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
    history?: string;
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

/**
 * The run for this very head that ended without a review: `failed`,
 * `cancelled` or `interrupted`. Such a run blocks nothing — it posted no
 * review, so a new request for the head is legitimate (a provider outage is the
 * usual cause) and must not be throttled by the cooldown the failed run
 * started, nor collide with the body Hermes holds under its key.
 *
 * Two sources, like `findLiveRun`/`findLiveMarkerRun`: the run this Mullion
 * tracks, then the run behind the head's newest ledger marker (a run the
 * repository's workflow dispatched, an adopted run, or a record lost in a
 * restart), whose status is read from Hermes. `staleCheckRunId` is the failed
 * run's still-open marker, closed once the new run has its own.
 *
 * Runs after `findLiveRun`, which has just refreshed the record's status. A
 * `completed` run is returned with `failed: false`: it may have landed a review
 * (the landed check, the empty range, decides that), so the cooldown still
 * applies, but its run id still keys the retry — Hermes holds the base key for
 * that run's body and would answer a different body with a conflict.
 */
async function failedRunForHead(
  app: FastifyInstance,
  target: RelayTarget,
  root: string,
  key: string,
): Promise<{ runId: string; failed: boolean; staleCheckRunId?: number } | null> {
  if (target.kind !== "pull_request" || !target.headSha) return null;
  const record = getRunForTarget(target.kind, target.owner, target.repo, target.number);
  if (
    record &&
    !record.adopted &&
    record.headSha.toLowerCase() === target.headSha.toLowerCase() &&
    isTerminal(record.lastRunStatus ?? "")
  ) {
    const failed = isFailedWithoutReview(record.lastRunStatus);
    return {
      runId: record.runId,
      failed,
      staleCheckRunId: failed ? record.markerCheckRunId : undefined,
    };
  }
  if (!target.githubToken) return null;
  const marker = await findHeadMarkerRun(app, {
    owner: target.owner,
    repo: target.repo,
    headSha: target.headSha,
    readToken: target.githubToken,
  });
  if (!marker) return null;
  try {
    const { status } = await getRun({ root, key }, marker.runId);
    if (!isTerminal(status)) return null;
    const failed = isFailedWithoutReview(status);
    return {
      runId: marker.runId,
      failed,
      staleCheckRunId: failed && marker.open ? marker.checkRunId : undefined,
    };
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
  const failed = await failedRunForHead(app, target, root, key);
  const retryAfterRunId = failed?.runId;
  const last = lastRequested.get(cooldownKey);
  // A failed run is not a review: the cooldown it started does not apply.
  if (last !== undefined && !failed?.failed) {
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
    // The head's last run failed: go straight to the key under it. The base key
    // holds the failed run's body, and a request whose body differs (another
    // model or session) would be refused as a conflict instead of retried.
    if (retryAfterRunId) idempotencyKey = `${idempotencyKey}#${retryAfterRunId}`;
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
            history:
              freshSession && baseSha && !target.taskReview && target.kind === "pull_request"
                ? await loadReviewHistory(app, owner, repo, number, idempotencyKey)
                : undefined,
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
    // The failed run's marker would stay pending until the sweep closes it:
    // close it now that the new run has its own.
    if (failed?.staleCheckRunId !== undefined && target.markerWriteToken && !run.replayed) {
      try {
        await completeReviewMarkerCheckRun(
          target.markerWriteToken,
          owner,
          repo,
          failed.staleCheckRunId,
          "failure",
        );
      } catch (err) {
        app.log.warn({ err, owner, repo }, "could not close the failed run's marker");
      }
    }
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
    history?: string;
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
        {
          headSha: r.headSha,
          baseSha: r.baseSha,
          freshSession: r.freshSession,
          history: r.history,
        },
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

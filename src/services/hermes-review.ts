import type { FastifyInstance } from "fastify";
import { getHermesKey } from "./hermes-integration.js";
import { completeReviewMarkerCheckRun } from "./github-write.js";
import { resolveMarkerTokens } from "./github-integration.js";
import { getStoredSettings } from "./settings.js";
import type { RelayTargetKind } from "./hermes-target-lines.js";
import { buildRelayTargetLines } from "./hermes-target-lines.js";
import {
  HermesNotConfiguredError,
  HermesUnavailableError,
  baseUrl,
  checkHealth,
  getRun,
  hermesFetch,
  isGone,
  isTerminal,
  readBounded,
  stopRun,
  unavailableFromResponse,
} from "./hermes-client.js";
import type { HermesModelProvider } from "../shared/types.js";
import { ReviewRunForbiddenError, ReviewRunNotFoundError } from "./hermes-review-errors.js";
import {
  fetchRun,
  getRunForTarget,
  reviewStuckReason,
  runsById,
  toStatus,
  waitedRuns,
} from "./hermes-review-state.js";
import type { HermesReviewRequest, ReviewRunStatus } from "./hermes-review-state.js";
import {
  assertReviewerConfigured,
  findHeadMarkerRun,
  requestRelay,
} from "./hermes-review-dispatch.js";
import type { RelayResult } from "./hermes-review-dispatch.js";

/**
 * The Hermes review relay. Error classes, the in-memory run index and the
 * dispatch path live in the hermes-review-* siblings; every name this module
 * exports stays importable from here.
 */

export type { HermesModelProvider, ReviewMarkerResult } from "../shared/types.js";
export { buildRelayTargetLines };
export type { RelayTargetKind };

// The error classes and the URL policy live in the client; re-exported so the
// relay's importers keep their import site.
export {
  HERMES_URL_POLICY,
  HermesAuthError,
  HermesNotConfiguredError,
  HermesUnavailableError,
  ReviewConflictError,
  ReviewSessionRefusedError,
} from "./hermes-client.js";

export {
  ReviewAlreadyLandedError,
  ReviewApprovedError,
  ReviewCooldownError,
  ReviewInFlightError,
} from "./hermes-review-errors.js";
export { ReviewRunForbiddenError, ReviewRunNotFoundError };

export type { RelayTarget, ReviewRunRecord, ReviewStuckReason } from "./hermes-review-state.js";
export type { HermesReviewRequest, ReviewRunStatus };
export {
  REVIEW_STUCK_AFTER_MS,
  adoptLedgerRun,
  cooldownEntryCount,
  dropAdoptedRunIfUnwaited,
  getReviewRunById,
  getReviewRunForPr,
  isValidPromptLocation,
  registerReviewWaiter,
  resetHermesReviewState,
  reviewWaiterCount,
} from "./hermes-review-state.js";
export { getRunForTarget, reviewStuckReason };

export type { HeadMarkerRun } from "./hermes-review-dispatch.js";
export type { RelayResult };
export {
  BUILTIN_REVIEW_PROMPT,
  BUILTIN_TRIAGE_PROMPT,
  TRIAGE_COMMENT_MARKER,
  buildRelayMessage,
  reviewIdempotencyKey,
  reviewSessionId,
} from "./hermes-review-dispatch.js";
export { assertReviewerConfigured, findHeadMarkerRun, requestRelay };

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

const MAX_LISTED_RUNS = 20;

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

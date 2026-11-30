/**
 * `reviews.wait` — a server-side wait until a requested review lands on its
 * pull request (the `wait_for_review` MCP tool, `mullion review wait`).
 *
 * Deliberately a raw OpSpec rather than routeOp(), like `sessions.wait`: a
 * long-lived, cancellable handler can't be expressed as a Route to forward.
 * So it does its own pin work FIRST: `resolveTargetSessionId` (a session-scoped
 * connection may only name itself; full scope must name a session), and then
 * the run it waits on must be one that session may ask about — a run the
 * session dispatched, or one on a pull request `reviews.status` would resolve
 * for it (the same route is injected once to decide, so the two cannot
 * disagree). Anything else is refused before the wait starts.
 *
 * Resolving costs the status route's GitHub/Hermes reads ONCE, at the start.
 * Every tick after that is in-memory (services/review-wait.ts). The wait runs
 * on the primary, where the relay's run index lives; a remote session reaches
 * it through the generic control relay, as it does `reviews.status`.
 */
import type { FastifyInstance } from "fastify";
import {
  sessionRowIsActive,
  resolveTargetSessionId,
} from "../services/control-session-authority.js";
import { getPRsStatus } from "../services/github.js";
import { resolveGitHubToken } from "../services/github-integration.js";
import {
  getReviewRunById,
  getReviewRunForPr,
  markerConclusionForRunStatus,
  registerReviewWaiter,
} from "../services/hermes-review.js";
import { getRelayReviewState } from "../services/relay-review-state.js";
import { parseWaitTimeout } from "../services/session-wait.js";
import {
  landedSignalFromCache,
  waitForReview,
  type ReviewWaitTarget,
} from "../services/review-wait.js";
import {
  CONTROL_SOCKET_VIA_HEADER,
  CONTROL_SOCKET_VIA_TOKEN,
} from "../services/internal-request.js";
import {
  MAX_REVIEW_WAITS_PER_CONNECTION,
  bad,
  buildAuthHeaders,
  injectAndShape,
  type OpContext,
  type OpSpec,
  type ReplyPayload,
} from "./control-socket-core.js";
import { enc, relayQuery, relayTargetFields } from "./control-socket-support.js";

const ok = (result: unknown): ReplyPayload => ({ ok: true, status: 200, result });

/** What `reviews.status` answers for `sessionId` and the given target fields. */
function readStatus(
  app: FastifyInstance,
  sessionId: string,
  fields: Record<string, unknown>,
): Promise<ReplyPayload> {
  return injectAndShape(app, {
    method: "GET",
    url: `/api/sessions/${enc(sessionId)}/review-request${relayQuery(fields)}`,
    headers: {
      ...buildAuthHeaders(app),
      [CONTROL_SOCKET_VIA_HEADER]: CONTROL_SOCKET_VIA_TOKEN,
    },
  });
}

type StatusReply = {
  runId?: string;
  status?: string;
  repo?: string;
  prNumber?: number;
  source?: string;
  github?: {
    checked?: boolean;
    review?: {
      author?: string;
      state?: string;
      body?: string;
      bodyTruncated?: boolean;
      htmlUrl?: string;
    } | null;
  };
};

function splitRepo(full: string | undefined): { owner: string; repo: string } | null {
  const [owner, repo, extra] = (full ?? "").split("/");
  return owner && repo && extra === undefined ? { owner, repo } : null;
}

/**
 * Decides what the wait is about, or the reply that ends it before it starts
 * (an error, or an answer that needs no waiting).
 */
async function resolveWaitTarget(
  { app, conn, body }: OpContext,
  sessionId: string,
): Promise<{ target: ReviewWaitTarget } | { reply: ReplyPayload }> {
  const runId = body?.runId;
  if (runId !== undefined) {
    if (typeof runId !== "string" || runId.length === 0) {
      return { reply: bad(400, "'runId' must be a non-empty string") };
    }
    const record = getReviewRunById(runId);
    // Unknown here (a restart, or never this Mullion's run) says nothing about
    // anyone else's run, so it is not a refusal.
    if (!record || record.kind !== "pull_request") {
      return { reply: ok({ state: "not_found", runId }) };
    }
    const own = record.sessionId !== undefined && String(record.sessionId) === sessionId;
    if (!own && conn.scope === "session") {
      // Not this session's run: allowed only for a pull request reviews.status
      // resolves for this session (its project's repository, or another
      // registered one).
      const check = await readStatus(app, sessionId, {
        prNumber: record.prNumber,
        repo: `${record.owner}/${record.repo}`,
      });
      if (!check.ok) {
        return {
          reply:
            check.status === 403 || check.status === 404
              ? bad(403, "this review run is not one this session may wait on")
              : check,
        };
      }
    }
    return {
      target: { runId, owner: record.owner, repo: record.repo, prNumber: record.prNumber },
    };
  }

  const read = await readStatus(app, sessionId, relayTargetFields(body));
  if (!read.ok) return { reply: read };
  const status = (read.result ?? {}) as StatusReply;
  if (status.source === "ledger") {
    // The repository's own workflow (or a run index lost to a restart) started
    // this review: the relay does not track it, so there is nothing to wait on
    // here. Its current state is the answer.
    return {
      reply: ok({
        state: "untracked",
        ...(status.runId !== undefined ? { runId: status.runId } : {}),
        ...(status.status !== undefined ? { runStatus: status.status } : {}),
        ...(status.github ? { github: status.github } : {}),
      }),
    };
  }
  const ref = splitRepo(status.repo);
  if (!status.runId || !ref || typeof status.prNumber !== "number") {
    return { reply: ok({ state: "not_found" }) };
  }
  // Already settled when the wait starts: no need to wait at all.
  const review = status.github?.checked ? status.github.review : null;
  if (review) {
    return {
      reply: ok({
        state: "landed",
        runId: status.runId,
        ...(review.state !== undefined ? { verdict: review.state } : {}),
        ...(review.author !== undefined ? { author: review.author } : {}),
        ...(review.htmlUrl !== undefined ? { htmlUrl: review.htmlUrl } : {}),
        ...(review.body !== undefined ? { body: review.body } : {}),
        ...(review.bodyTruncated ? { bodyTruncated: true } : {}),
        ...(status.status !== undefined ? { runStatus: status.status } : {}),
      }),
    };
  }
  if (status.status !== undefined && markerConclusionForRunStatus(status.status) === "failure") {
    return { reply: ok({ state: "failed", runId: status.runId, runStatus: status.status }) };
  }
  return {
    target: { runId: status.runId, owner: ref.owner, repo: ref.repo, prNumber: status.prNumber },
  };
}

export const reviewWaitOps: Record<string, OpSpec> = {
  // Body: `runId?` (a run from request_review), else `prNumber?` / `repo?` /
  // `branch?` resolved like reviews.status; `timeoutMs` (default 10 min,
  // clamped to 1 h); `sessionId` at full scope. Reply `result.state`: landed,
  // superseded, not_found, failed, untracked, or pending with timedOut.
  "reviews.wait": {
    scopes: ["full", "session"],
    handler: async (ctx) => {
      const { app, conn, body, reply } = ctx;
      const pin = resolveTargetSessionId(conn, body);
      if (!pin.ok) {
        reply(pin.reply);
        return;
      }
      const authorized = () => conn.scope !== "session" || sessionRowIsActive(app, pin.id);
      if (!authorized()) {
        reply(bad(403, "this session is no longer active"));
        return;
      }
      const timeout = parseWaitTimeout(body?.timeoutMs);
      if (!timeout.ok) {
        reply(bad(400, timeout.error));
        return;
      }
      if ((conn.activeReviewWaits ?? 0) >= MAX_REVIEW_WAITS_PER_CONNECTION) {
        reply(bad(429, "too many pending review waits on this connection"));
        return;
      }
      // The slot and the close listener are taken BEFORE the first await: ops
      // on one connection are dispatched without waiting for each other, so a
      // check-then-await-then-increment would let a burst past the cap, and a
      // close during the status read would never reach a listener added after.
      const controller = new AbortController();
      const offClose = conn.onClose(() => controller.abort());
      conn.activeReviewWaits = (conn.activeReviewWaits ?? 0) + 1;
      try {
        const resolved = await resolveWaitTarget(ctx, pin.id);
        // The peer hung up while the target was resolved: nobody to wait for.
        if (controller.signal.aborted) return;
        if ("reply" in resolved) {
          reply(resolved.reply);
          return;
        }
        const { target } = resolved;
        const result = await waitForReview(
          target,
          { timeoutMs: timeout.timeoutMs },
          {
            readRun: getReviewRunById,
            latestRunId: (t) => getReviewRunForPr(t.owner, t.repo, t.prNumber)?.runId ?? null,
            readLanded: (t) =>
              landedSignalFromCache(getPRsStatus(t.owner, t.repo), t.prNumber, t.runId),
            fetchLanded: async (t) =>
              getRelayReviewState(app, {
                owner: t.owner,
                repo: t.repo,
                prNumber: t.prNumber,
                token: await resolveGitHubToken(app, { owner: t.owner, repo: t.repo }, "read"),
              }),
            register: registerReviewWaiter,
            authorized,
            signal: controller.signal,
          },
        );
        // The peer hung up mid-wait: there is nobody to reply to.
        if ("aborted" in result) return;
        reply(ok(result));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reply(
          message === "not authorized"
            ? bad(403, "this session is no longer active")
            : bad(500, message),
        );
      } finally {
        conn.activeReviewWaits = (conn.activeReviewWaits ?? 1) - 1;
        offClose();
      }
    },
  },
};

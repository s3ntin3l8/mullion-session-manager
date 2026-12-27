import {
  WORKTREE_CREATE_WORST_CASE_MS,
  WORKTREE_GIT_TIMEOUT_MS,
  WORKTREE_RESUME_WORST_CASE_MS,
} from "./git-worktree-timeouts.js";
import { renderScrollback } from "./scrollback-render.js";
import type { TranscriptQuery, TranscriptResult } from "./session-transcript.js";
import type { SessionGithubAuth } from "./session-github-token.js";
import { DEFAULT_GENERATION_TIMEOUT_MS, type GenerationTurnResult } from "./scaffold-turn.js";
import type { SessionInfo } from "./pty-manager.js";
import type { UsageResult, UsageState } from "./session-usage.js";
import type { PromptInput } from "./session-prompt.js";
import type { PromoteDecision } from "../shared/promote-decision.js";
import type { WorktreeResult } from "./git-worktree.js";
import { DEFAULT_SETUP_TIMEOUT_MS, type SetupRunResult } from "./setup-recipe-shared.js";
import { HostUnreachableError } from "./remote-host-errors.js";
import { AGENT_QUICK_WRITE_TIMEOUT_MS } from "./remote-host-budgets.js";
import {
  PROCESS_TABLE_TIMEOUT_MS,
  TASKKILL_TIMEOUT_MS,
  TERMINATE_SPAWN_WAIT_MS,
} from "./terminate-budget.js";
import type {
  RemoteWaitOutputResult,
  SpawnResult,
  SpawnSessionOptions,
  ReattachSessionOptions,
} from "./remote-host-client-types.js";

// RemoteHostClient sessions facet (issue #3289 / #3623; convention in
// remote-host-devices.ts): a session's lifecycle on its agent (spawn, live
// status, liveness, terminate), the calls into its live PTY (prompt, output
// wait, scrollback, transcript, uploads, gates), and the Task Master calls
// that run on the agent's own filesystem (task worktrees, task files,
// generation turns, setup recipes).

// PtyManager.terminate waits for a spawn in flight, then the scope backend stops
// the scope: on Windows (the slowest) a process-table read, then taskkill.
const TERMINATE_REQUEST_TIMEOUT_MS =
  TERMINATE_SPAWN_WAIT_MS + PROCESS_TABLE_TIMEOUT_MS + TASKKILL_TIMEOUT_MS + 15_000;

// #3557 — the spawn call's own budget. The agent answers once the launch has
// run (or failed: a missing cwd, dtach absent), and that launch is bounded by
// the agent's own 30 s supervisor timeout (pty-manager.ts's
// BOOTSTRAP_MASTER_TIMEOUT_MS) plus its socket probe. The 5 s default would
// turn a slow but successful launch on a loaded Mac into an unknown outcome.
const SPAWN_REQUEST_TIMEOUT_MS = 45_000;

// Bulk live-status responses are reused for this long — see the plan's
// "list performance" note: multiple browser tabs/poll cycles hitting
// GET /api/sessions within the same short window shouldn't each cost this
// host its own HTTP round trip.
const LIVE_STATUS_CACHE_TTL_MS = 1_500;

// Issue #2255 — GET /api/sessions awaits every host's bulk live status, and a
// host that does not answer cost it the full request timeout on EVERY poll
// (and the pane of a just-created session waited behind two of those). Once a
// host has failed to answer, its next reads fail immediately with the same
// error and one background probe per cooldown checks whether it is back, with
// the normal request timeout (nothing waits on the probe, so a shorter budget
// would only turn a slow-but-alive host into a permanently "down" one): the
// list never waits on a dead host again, at the price of showing a recovered
// host as unreachable for at most one more cooldown.
const LIVE_STATUS_DOWN_COOLDOWN_MS = 10_000;

// Same reasoning as the previews facet's PREVIEW_REQUEST_TIMEOUT_MS (see
// remote-host-previews.ts), for the same reason:
// a file upload (issue #68) can be up to MAX_UPLOAD_BYTES (25 MiB,
// session-upload.ts) — a real, non-error transfer time over a WAN/VPN link
// to a remote agent that the client's 5 s default is nowhere near generous
// enough for. 25 MiB needs ~3.5 Mbit/s to finish inside this window.
const UPLOAD_REQUEST_TIMEOUT_MS = 60_000;

/** The agent's worst case for a resume plus headroom, so this proxy never
 * preempts a resume the agent is still running (#484, #4329). */
const GIT_WORKTREE_RESUME_REQUEST_TIMEOUT_MS = WORKTREE_RESUME_WORST_CASE_MS + 30_000;
/** A bounded batch may resolve hundreds of paths on a slow agent filesystem. */
const WORKTREE_PATH_COMPARE_TIMEOUT_MS = 30_000;

// Issue #1951 — `sessions.prompt` against a child on this host. The agent
// types the body, waits the adapter's submit delay (~150 ms), re-checks, then
// presses Enter, all under a per-session lock — so a queued prompt can wait
// behind another one. Its OWN constant: a timeout AFTER the body was typed
// leaves text sitting in the child's input box while the primary reports the
// host as unreachable, and the call is not idempotent (a retry would type it
// twice). Generous so that only a genuinely wedged agent trips it.
const SESSION_PROMPT_REQUEST_TIMEOUT_MS = 30_000;
// Issue #1951 — slack added to a remote output wait's own timeout so the
// request outlives the agent's wait by the network round trip, never the
// other way round.
const WAIT_OUTPUT_REQUEST_SLACK_MS = 10_000;

// Issue #1101 — deliberately its OWN constant, NOT a reuse of
// GIT_PUSH_REQUEST_TIMEOUT_MS (remote-host-client-core.ts) or any other
// neighbor: every other timeout constant of the client tops out at that one's
// 140s (one `git push`), nowhere near enough for a real, non-interactive
// agent CLI turn. scaffold-generate.ts's own DEFAULT_GENERATION_TIMEOUT_MS
// is 5 minutes (300_000ms) — the agent-side execFile budget for the turn
// itself — and /internal/run-generation-turn's own handler ALSO runs a
// worktree create (`git worktree add`) and a worktree remove + branch
// delete (`git worktree remove` + `git worktree prune` + a branch delete)
// around that turn — additional, real, non-error time before and after the
// 5-minute turn itself.
//
// Derived from DEFAULT_GENERATION_TIMEOUT_MS (not a bare literal) so a
// future change to that constant can't silently shrink the margin below —
// a mullion-reviewer pass on PR #1134 found the original literal 420_000
// would have kept this margin fixed even if the turn budget it's meant to
// cover changed. Sized as the turn budget + the worktree lifecycle (the create's
// worst case and most of a slow teardown) + 60s network/HTTP round-trip margin,
// the same "agent-side budget plus headroom" reasoning as GIT_PUSH_REQUEST_TIMEOUT_MS's own comment.
const GENERATION_TURN_WORKTREE_LIFECYCLE_MARGIN_MS =
  WORKTREE_CREATE_WORST_CASE_MS + 3 * WORKTREE_GIT_TIMEOUT_MS;
const GENERATION_TURN_NETWORK_MARGIN_MS = 60_000;
// Issue #2245 — the setup-recipe request outlives the run it carries by a
// network margin, the same "agent-side budget plus headroom" shape.
const SETUP_REQUEST_MARGIN_MS = 60_000;
const GENERATION_TURN_REQUEST_TIMEOUT_MS =
  DEFAULT_GENERATION_TIMEOUT_MS +
  GENERATION_TURN_WORKTREE_LIFECYCLE_MARGIN_MS +
  GENERATION_TURN_NETWORK_MARGIN_MS;

/** The run of private-mode set/reset sequences (`ESC[?<n>[;<n>…]h|l`) that
 * Session.getScrollback() prepends to the ring. */
// eslint-disable-next-line no-control-regex -- the escape byte is the point
const LEADING_PRIVATE_MODES = /^(?:\x1b\[\?\d+(?:;\d+)*[hl])+/;

/** The client's `request`, bound. An omitted timeout means the client default. */
export type SessionsRequest = <T>(
  path: string,
  init?: RequestInit,
  timeoutMs?: number,
) => Promise<T>;

export interface SessionsClientDeps {
  request: SessionsRequest;
}

export function createSessionsClient({ request }: SessionsClientDeps) {
  // The bulk live-status cache (one per client, i.e. per host).
  let liveStatusCache: {
    key: string;
    ts: number;
    result: Record<string, SessionInfo | null>;
  } | null = null;
  // Concurrent misses on the same key (e.g. two browser tabs' list
  // requests landing in the same tick, before either has populated
  // liveStatusCache) share one HTTP call instead of each firing their own.
  const liveStatusInFlight = new Map<string, Promise<Record<string, SessionInfo | null>>>();
  // Set while the host is not answering live-status calls (#2255).
  let liveStatusDown: {
    error: HostUnreachableError;
    checkedAt: number;
    probing: boolean;
  } | null = null;

  function fetchLiveStatus(
    ids: string[],
    idleThresholdMs: number,
    sessionProjectIds: Record<string, number> | undefined,
    key: string,
  ): Promise<Record<string, SessionInfo | null>> {
    const promise = request<Record<string, SessionInfo | null>>("/internal/sessions/live", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids, idleThresholdMs, sessionProjectIds }),
    })
      .then((result) => {
        liveStatusCache = { key, ts: Date.now(), result };
        liveStatusDown = null;
        return result;
      })
      .catch((err: unknown) => {
        // Only "did not answer" counts as down; a host that answered with an
        // error (HostRequestError) is up and keeps being asked.
        liveStatusDown =
          err instanceof HostUnreachableError
            ? { error: err, checkedAt: Date.now(), probing: false }
            : null;
        throw err;
      })
      .finally(() => {
        liveStatusInFlight.delete(key);
      });
    liveStatusInFlight.set(key, promise);
    return promise;
  }

  /** GET one of the agent's `{ content }` task-file routes (a 404 from an old peer throws). */
  async function readTaskFile(route: string): Promise<string | null> {
    return (await request<{ content: string | null }>(route)).content;
  }

  return {
    /** Runs one non-interactive generation-agent CLI turn end-to-end
     * (scratch-worktree create -> sandboxed spawn -> teardown) on this
     * agent's own filesystem (#1101) — mirrors
     * /internal/run-generation-turn's `{cwd, slug, baseRef, agentCommand,
     * prompt, timeoutMs}` -> `GenerationTurnResult` shape. Unlike this file's
     * other RPCs, an agent-side APPLICATION-level failure (an unsupported
     * agent CLI, the scratch worktree failing to create, the spawn itself
     * failing) is never reported via HTTP status — the whole response is
     * always 200 with a discriminated `outcome` field instead (see
     * GenerationTurnResult's own doc comment, scaffold-generate.ts, for why:
     * `viaRemote`'s HostRequestError mapping only distinguishes a 404 from
     * "everything else", which would collapse those three distinguishable
     * error classes into one indistinguishable bucket if they were carried
     * as HTTP status here instead). `GENERATION_TURN_REQUEST_TIMEOUT_MS` (see
     * that constant's own comment) is this call's own, independently-sized
     * network timeout — always well above whatever `timeoutMs` this call
     * forwards in the body, which only bounds the AGENT's own execFile. */
    runGenerationTurn(
      cwd: string,
      slug: string,
      baseRef: string,
      agentCommand: string,
      prompt: string,
      timeoutMs: number,
    ): Promise<GenerationTurnResult> {
      return request(
        "/internal/run-generation-turn",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cwd, slug, baseRef, agentCommand, prompt, timeoutMs }),
        },
        GENERATION_TURN_REQUEST_TIMEOUT_MS,
      );
    },

    /** Runs a project's setup recipe on this agent (#2245) — mirrors
     * /internal/run-setup's `{cwd, recipe, logKey}` -> `SetupRunResult`.
     * Like run-generation-turn, an application-level failure is a 200 `outcome`,
     * not an HTTP status. The request timeout is the run's budget plus a margin. */
    runSetup(cwd: string, recipe: string, logKey: string): Promise<SetupRunResult> {
      return request(
        "/internal/run-setup",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cwd, recipe, logKey }),
        },
        DEFAULT_SETUP_TIMEOUT_MS + SETUP_REQUEST_MARGIN_MS,
      );
    },

    /** The tail of a setup log on this agent (#2245). */
    setupLog(logKey: string): Promise<{ content: string; truncated: boolean }> {
      return request(`/internal/setup-log?logKey=${encodeURIComponent(logKey)}`);
    },

    /** Lists this agent's own on-disk task-worktree directories (#484) — for
     * the primary's orphan sweep (task-worktree-sweep.ts). Mirrors
     * /internal/git-worktree/task-dirs's `{ dirs }` shape; a pure filesystem
     * read, so the default timeout is fine. */
    async taskWorktreeDirs(cwd: string): Promise<string[]> {
      const result = await request<{ dirs: string[] }>(
        `/internal/git-worktree/task-dirs?cwd=${encodeURIComponent(cwd)}`,
      );
      return result.dirs;
    },

    /** Checks out an existing `mullion/task-<id>-<slug>` branch into a fresh
     * worktree on this agent's own filesystem (#484) — for Retry (#483) on a
     * remote-hosted task. Mirrors /internal/git-worktree/resume's
     * `WorktreeResult | null` shape; `null` (not thrown) means the resume
     * failed for a git-level reason, same "not applicable, not unreachable"
     * posture as the client's git.createWorktree.
     *
     * Issue #3194 — `opts.fromOrigin` asks the agent to fetch the branch from
     * `origin` when it does not have it locally: a retry re-placed onto this
     * host resumes the branch FROM origin there. */
    resumeTaskWorktree(
      cwd: string,
      branchName: string,
      opts?: { fromOrigin?: boolean; unsigned?: boolean },
    ): Promise<WorktreeResult | null> {
      return request(
        "/internal/git-worktree/resume",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            cwd,
            branchName,
            fromOrigin: opts?.fromOrigin === true,
            unsigned: opts?.unsigned,
          }),
        },
        GIT_WORKTREE_RESUME_REQUEST_TIMEOUT_MS,
      );
    },

    /** #2246 — re-send a session's GitHub token before it expires. The route
     * 404s for a session the host no longer tracks, which is reported like any
     * other failed request. */
    async sendGithubAuth(sessionId: string, auth: SessionGithubAuth): Promise<void> {
      await request(
        `/internal/sessions/${encodeURIComponent(sessionId)}/github-auth`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(auth),
        },
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
    },

    async spawn(opts: SpawnSessionOptions): Promise<SpawnResult> {
      return request(
        "/internal/sessions",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(opts),
        },
        SPAWN_REQUEST_TIMEOUT_MS,
      );
    },

    /**
     * #3175 — attach to a session whose dtach master survived an agent
     * restart, never launching a program: an agent that finds no master
     * answers 409 (HostRequestError), one that cannot tell answers 5xx.
     */
    async reattach({ githubAuthMode, ...opts }: ReattachSessionOptions): Promise<void> {
      await request(
        "/internal/sessions",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          // #4628 — as a spawn-body `githubAuth` with no token, which agents
          // already accept: a later respawn there stays on the task chain.
          body: JSON.stringify({
            ...opts,
            ...(githubAuthMode ? { githubAuth: { mode: githubAuthMode } } : {}),
            reattachOnly: true,
          }),
        },
        SPAWN_REQUEST_TIMEOUT_MS,
      );
    },

    /**
     * `opts.fresh` (issue #1962) skips both the 1.5 s result cache and the
     * in-flight sharing, so the answer cannot predate this call. A wait that
     * follows a prompt needs that: a cached read from just before the prompt
     * can still say the PREVIOUS turn `finished`, and would satisfy the wait
     * before the prompted turn ran. A fresh read leaves the cache alone: it is
     * keyed to one id, and writing it would evict the multi-id entry the
     * dashboard's list poll shares every few seconds.
     */
    async liveStatus(
      ids: string[],
      idleThresholdMs: number,
      sessionProjectIds?: Record<string, number>,
      opts: { fresh?: boolean } = {},
    ): Promise<Record<string, SessionInfo | null>> {
      if (ids.length === 0) return Object.create(null);
      const key =
        [...ids].sort().join(",") +
        `|${idleThresholdMs}|${JSON.stringify(sessionProjectIds || {})}`;
      if (opts.fresh === true) {
        const result = await request<Record<string, SessionInfo | null>>(
          "/internal/sessions/live",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ids, idleThresholdMs, sessionProjectIds }),
          },
        );
        // The host just answered: it is not down, whatever the last probe said.
        liveStatusDown = null;
        return result;
      }
      if (
        liveStatusCache &&
        liveStatusCache.key === key &&
        Date.now() - liveStatusCache.ts < LIVE_STATUS_CACHE_TTL_MS
      ) {
        return liveStatusCache.result;
      }
      const down = liveStatusDown;
      if (down) {
        if (!down.probing && Date.now() - down.checkedAt >= LIVE_STATUS_DOWN_COOLDOWN_MS) {
          down.probing = true;
          fetchLiveStatus(ids, idleThresholdMs, sessionProjectIds, key).then(
            () => {},
            () => {},
          );
        }
        throw down.error;
      }
      const inFlight = liveStatusInFlight.get(key);
      if (inFlight) return inFlight;
      return fetchLiveStatus(ids, idleThresholdMs, sessionProjectIds, key);
    },

    compareWorktreePaths(
      target: string,
      candidates: { id: string; cwd: string | null }[],
    ): Promise<unknown> {
      return request(
        "/internal/worktrees/compare-paths",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ target, candidates }),
        },
        WORKTREE_PATH_COMPARE_TIMEOUT_MS,
      );
    },

    liveness(ids: string[]): Promise<Record<string, boolean>> {
      if (ids.length === 0) return Promise.resolve(Object.create(null));
      return request("/internal/sessions/liveness", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids }),
      });
    },

    /** Untyped on purpose: RemoteBackend.restoreInfo validates the answer. */
    restoreInfo(ids: string[]): Promise<unknown> {
      return request("/internal/sessions/restore-info", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids }),
      });
    },

    async terminate(id: string): Promise<void> {
      await request(
        `/internal/sessions/${encodeURIComponent(id)}/terminate`,
        { method: "POST" },
        TERMINATE_REQUEST_TIMEOUT_MS,
      );
    },

    /**
     * Delivers a review-gate decision (issue #178) to whichever host actually
     * holds the pending hook connection — the agent's own
     * /internal/sessions/:id/review-gate, mirroring
     * /internal/sessions/:id/terminate's shape but with a real JSON response
     * body (`{ok}`) rather than a bare 204, since the caller needs to know
     * whether a gate was actually pending to resolve.
     */
    async reviewGate(
      id: string,
      gateId: string | undefined,
      decision: "approved" | "denied",
      reason?: string,
    ): Promise<boolean> {
      const result = await request<{ ok: boolean }>(
        `/internal/sessions/${encodeURIComponent(id)}/review-gate`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision, reason, gateId }),
        },
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
      return result.ok;
    },

    /**
     * Clears non-blocking attention (issue #1472) on whichever agent actually
     * tracks this session's live PtyManager state — the agent's own
     * /internal/sessions/:id/attention/ack, mirroring reviewGate's
     * shape exactly (same `{ok}` body, same POST-with-no-meaningful-body
     * request). A 404 here (an OLDER agent that predates this route
     * entirely) surfaces as an ordinary HostRequestError from request()
     * below, same as any other 4xx — session-backend.ts's RemoteBackend lets
     * it propagate unchanged, and routes/sessions.ts's ack route maps any
     * thrown error (this version-skew 404 included) to a 502, the same
     * posture the review-gate route already uses for a transport/host
     * failure.
     */
    async acknowledgeAttention(id: string): Promise<boolean> {
      const result = await request<{ ok: boolean }>(
        `/internal/sessions/${encodeURIComponent(id)}/attention/ack`,
        { method: "POST" },
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
      return result.ok;
    },

    /**
     * Issue #1951 — types a prompt into session `id`'s agent on this host
     * (`sessions.prompt` for a remote child). The agent answers a refusal
     * (blocked, not running, no framing for that agent, backpressure) as HTTP
     * 422 carrying `{status, error}` — a 4xx, because `request()` discards the
     * body of a 5xx — and a 404 means an agent build predating the route.
     */
    prompt(id: string, body: PromptInput): Promise<{ outputOffset: number; afterSeq?: number }> {
      return request(
        `/internal/sessions/${encodeURIComponent(id)}/prompt`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        SESSION_PROMPT_REQUEST_TIMEOUT_MS,
      );
    },

    /**
     * `sessions.interrupt` for a child on this host: cancels its current turn.
     * A refusal is HTTP 422 carrying `{status, error}`, like `prompt`; a 404
     * means an agent build predating the route.
     */
    interrupt(id: string): Promise<{ interrupted: true }> {
      return request(
        `/internal/sessions/${encodeURIComponent(id)}/interrupt`,
        { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
        SESSION_PROMPT_REQUEST_TIMEOUT_MS,
      );
    },

    /**
     * Issue #1951 — one bounded output wait on session `id` on this host
     * (`sessions.wait_for_output` for a remote child). `body.timeoutMs` is the
     * wait's own length (the agent caps it); the request is given that plus
     * slack. The result mirrors services/output-wait.ts's, plus the PTY's
     * `outputOffset` so the caller can resume where this one stopped, or
     * `{ notRunning: true }` when the agent has no live PTY for the id.
     */
    waitOutput(
      id: string,
      body: {
        match: string;
        regex: boolean;
        timeoutMs: number;
        afterOffset?: number;
        afterSeq?: number;
      },
    ): Promise<RemoteWaitOutputResult> {
      return request(
        `/internal/sessions/${encodeURIComponent(id)}/wait-output`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        body.timeoutMs + WAIT_OUTPUT_REQUEST_SLACK_MS,
      );
    },

    /**
     * Uploads a pasted/attached image (issue #68) to this agent's own
     * `/internal/uploads`, which writes it under the given session cwd — on
     * *this* host's filesystem, not the primary's, since that's where the
     * CLI reading it back by path actually runs. Reuses request()'s ordinary
     * JSON-response handling; only the request body here is raw bytes rather
     * than JSON, which request()'s header/body passthrough already supports
     * unchanged.
     */
    uploadImage(cwd: string, buffer: Buffer, mime: string): Promise<{ path: string }> {
      const query = new URLSearchParams({ cwd, mime });
      return request(
        `/internal/uploads?${query.toString()}`,
        {
          method: "POST",
          headers: { "content-type": mime },
          body: buffer,
        },
        UPLOAD_REQUEST_TIMEOUT_MS,
      );
    },

    /**
     * Generic-file counterpart to uploadImage: same `/internal/uploads`
     * endpoint (so the unsigned-body path exemption applies unchanged), with
     * `application/octet-stream` and the original file name as a `name` query
     * param; the agent sanitizes it before touching disk.
     */
    uploadFile(cwd: string, buffer: Buffer, name: string): Promise<{ path: string }> {
      const query = new URLSearchParams({ cwd, name });
      return request(
        `/internal/uploads?${query.toString()}`,
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: buffer,
        },
        UPLOAD_REQUEST_TIMEOUT_MS,
      );
    },

    /** Fetches the scrollback replay buffer (Phase 4, #187) from whichever
     * agent actually runs this session's PTY, base64-decoded back into a
     * Buffer here so callers (session-backend.ts's RemoteBackend) never see
     * the wire encoding. Mirrors git.status/git.branch's plain-GET
     * shape — no request body, cwd-free (the agent resolves scrollback by
     * session id alone via its own app.pty). */
    async scrollback(id: string): Promise<Buffer> {
      const result = await request<{ b64: string }>(
        `/internal/sessions/${encodeURIComponent(id)}/scrollback`,
      );
      return Buffer.from(result.b64, "base64");
    },

    /** One page of the session's conversation (issue #2268), read ON the agent,
     * where the transcript file lives. The agent answers a `TranscriptResult`
     * as JSON with a 200 either way, so a refusal needs no error mapping here. */
    async transcript(id: string, query: TranscriptQuery): Promise<TranscriptResult> {
      // The agent refuses `tail` together with `afterSeq`.
      const from: Record<string, string> = query.tail
        ? { tail: "1" }
        : { afterSeq: String(query.afterSeq) };
      const params = new URLSearchParams({
        ...from,
        limit: String(query.limit),
        tools: query.fullTools ? "1" : "0",
      });
      if (query.tail && query.beforeSeq !== undefined) {
        params.set("beforeSeq", String(query.beforeSeq));
      }
      return request<TranscriptResult>(
        `/internal/sessions/${encodeURIComponent(id)}/transcript?${params.toString()}`,
      );
    },

    /** Token usage (issue #4176), summed ON the agent from `state` onwards. */
    async usage(id: string, state: UsageState | null): Promise<UsageResult> {
      return request<UsageResult>(`/internal/sessions/${encodeURIComponent(id)}/usage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state }),
      });
    },

    /** One page of a subagent's transcript (issue #3996), read ON the agent. */
    async subagentTranscript(
      id: string,
      agentId: string,
      query: TranscriptQuery,
    ): Promise<TranscriptResult> {
      const params = new URLSearchParams({
        afterSeq: String(query.afterSeq),
        limit: String(query.limit),
        tools: query.fullTools ? "1" : "0",
      });
      return request<TranscriptResult>(
        `/internal/sessions/${encodeURIComponent(id)}/subagents/${encodeURIComponent(agentId)}/transcript?${params.toString()}`,
      );
    },

    /** The session's scrollback rendered as plain text (issue #2112) — rendered
     * ON the agent, where the PTY's real size is known, so only text crosses. */
    async renderedScrollback(id: string): Promise<string> {
      const result = await request<{ text?: string; b64?: string }>(
        `/internal/sessions/${encodeURIComponent(id)}/scrollback?mode=rendered`,
      );
      if (typeof result.text === "string") return result.text;
      // An agent build that predates this mode ignores `?mode=` and answers the raw
      // `{b64}`; an empty string there would read as "no output". Render the bytes
      // here instead, so a mixed-version fleet stays readable.
      //
      // That `b64` is `getScrollback()`: the terminal-mode preamble (alt-screen
      // enter/exit, mouse and bracketed-paste modes) followed by the ring. A leading
      // `ESC[?1049h` would put the whole replay into the alternate buffer, which has
      // no scrollback, so the leading run of private-mode sequences is dropped — the
      // ring's own escapes switch screens where they happened. The match is greedy,
      // so a private-mode run that begins the ring itself and abuts the preamble
      // (e.g. `ESC[?25l` then the TUI's own `ESC[?1049h`) goes too: the content then
      // lands in the normal buffer, which has scrollback, and only the
      // `--- alternate screen ---` marker is lost — benign.
      //
      // The size is a fixed 120x40: an older agent cannot tell us the real one, so a
      // session that ran at another width is re-wrapped. Accepted for a skew path.
      if (typeof result.b64 === "string" && result.b64.length > 0) {
        const bytes = Buffer.from(result.b64, "base64").toString("latin1");
        const ring = bytes.replace(LEADING_PRIVATE_MODES, "");
        return renderScrollback(Buffer.from(ring, "latin1"), { cols: 120, rows: 40 });
      }
      return "";
    },

    /** Stashes a seed prompt (issue #271) on this agent's own PtyManager, for
     * a NEW session's SessionStart hook to pick up once it fires. */
    async stashSeed(id: string, seed: string): Promise<void> {
      await request(
        `/internal/sessions/${encodeURIComponent(id)}/stash-seed`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ seed }),
        },
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
    },

    /** Delivers a promote decision (issue #271) to whichever host actually
     * holds the pending promote_request connection — mirrors
     * reviewGate's shape exactly. */
    async pendingPromote(id: string, decision: PromoteDecision): Promise<boolean> {
      const result = await request<{ ok: boolean }>(
        `/internal/sessions/${encodeURIComponent(id)}/promote`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(decision),
        },
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
      return result.ok;
    },

    /**
     * Reads a task's round-suffixed review-findings file (#760) off this
     * agent's own filesystem — mirrors /internal/task-review-findings's
     * `{ content: string | null }` shape exactly. `content: null` is a real
     * 200 response meaning "genuinely absent/empty", not a connectivity or
     * scope failure — those still surface as thrown HostUnreachableError/
     * HostRequestError from `request()` below, unchanged. A 404
     * specifically (an old peer build with no such route — version skew)
     * throws HostRequestError like any other 4xx (see that class's own doc
     * comment) rather than being swallowed here into a `null`, which is
     * exactly what would misread "the route doesn't exist" as "the file
     * doesn't exist" — session-backend.ts's RemoteBackend passes this
     * straight through so its own caller (task-reconciler.ts) sees the
     * distinction too.
     */
    async readTaskReviewFindings(taskId: number, round: number): Promise<string | null> {
      const result = await request<{ content: string | null }>(
        `/internal/task-review-findings?taskId=${taskId}&round=${round}`,
      );
      return result.content;
    },

    /**
     * Deletes a task's round-suffixed review-findings file (#760) off this
     * agent's own filesystem, once its content has been durably ingested.
     * Mirrors readTaskReviewFindings's own route.
     */
    async deleteTaskReviewFindings(taskId: number, round: number): Promise<void> {
      await request(
        `/internal/task-review-findings?taskId=${taskId}&round=${round}`,
        {
          method: "DELETE",
        },
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
    },

    /**
     * #778 — reads a task's Conventional Commits title file off this agent's
     * own filesystem, mirrors readTaskReviewFindings's own shape and
     * version-skew posture exactly (a 404 — the route doesn't exist on an old
     * peer build — throws HostRequestError, never collapses into `null`).
     */
    async readTaskCommitTitle(taskId: number): Promise<string | null> {
      return readTaskFile(`/internal/task-commit-title?taskId=${taskId}`);
    },

    /**
     * Reads a suggestions-round worker's re-review request file off this
     * agent's own filesystem (`taskRereviewRequestPath`). Same shape and
     * version-skew posture as `readTaskCommitTitle`: a 404 from a peer
     * build without the route throws HostRequestError, never collapses into
     * `null`.
     */
    async readTaskRereviewRequest(taskId: number, key: number): Promise<string | null> {
      return readTaskFile(`/internal/task-rereview-request?taskId=${taskId}&key=${key}`);
    },

    /**
     * Reads a worker's "this red CI check cannot be fixed from this PR" file off
     * this agent's own filesystem (`taskCiUnfixablePath`). Same shape and
     * version-skew posture as `readTaskRereviewRequest`: a 404 from a peer
     * build without the route throws HostRequestError, never collapses into `null`.
     * `headSha` is a validated full lowercase hex SHA (`assertFullSha`), so it needs
     * no encoding.
     */
    async readTaskCiUnfixable(taskId: number, headSha: string): Promise<string | null> {
      return readTaskFile(`/internal/task-ci-unfixable?taskId=${taskId}&headSha=${headSha}`);
    },
  };
}

export type SessionsClient = ReturnType<typeof createSessionsClient>;

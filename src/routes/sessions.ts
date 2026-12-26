import { paletteSchema } from "./terminal-palette.js";
import { cancelPrWatch } from "../services/pr-watch-notifier.js";
import type { TerminalPalette } from "../services/terminal-query-reply.js";
import path from "node:path";
import {
  DEFAULT_LIMIT as DEFAULT_TRANSCRIPT_LIMIT,
  MAX_LIMIT as MAX_TRANSCRIPT_LIMIT,
} from "../services/session-transcript.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
// Issue #1255 — only used for the rename route's `instanceof
// BetterSqlite3.SqliteError` check below; see session-lifecycle.ts's
// createSessionRecord for the empirical confirmation of this detection.
import BetterSqlite3 from "better-sqlite3";
import {
  getProjectRow,
  getSessionModels,
  getSessionRow,
  listSessionRows,
  renameSessionRow,
  setSessionWatchPr,
  setProjectDevServerUrlIfUnset,
} from "../services/session-store.js";
import { ensurePreviewSyncTick, stopPreviewSyncTick } from "../services/git-worktree.js";
import { getStoredSettings } from "../services/settings.js";
import { resolveBackend, unknownOutcomeMessage } from "../services/session-backend.js";
import { HostRequestError } from "../services/remote-host-client.js";
import {
  isHostBusyError,
  slowHostDetail,
  slowHostSentenceIn,
  unknownOutcomeText,
} from "../services/remote-host-errors.js";
import { getHostRow, LOCAL_HOST_ID } from "../services/host-registry.js";
import { claimHostStep, hostUpdatingReason, withHostSteps } from "../services/host-holds.js";
import { removeCheckoutForced } from "../services/checkout-removal.js";
import { parseHostCwds, projectCwdOnHost } from "../services/placement.js";
import type { SessionInfo } from "../services/pty-manager.js";
import { isValidDevServerUrl } from "./projects-dev-status.js";
import { addressForAgent, previewForAddress } from "../services/browser-handoff.js";
import { checkDockPortConflict } from "../services/dock-port-check.js";
import { getOrCreateProjectPreview } from "../services/preview-registry.js";
import {
  MAX_UPLOAD_BYTES,
  extensionForMime,
  matchesMagicBytes,
} from "../services/session-upload.js";
import {
  closeSessionBrowserBindings,
  listSessionBrowserBindings,
} from "../services/session-browsers.js";
import { readSessionSetupLog } from "../services/setup-recipe.js";
import {
  createSessionRecord,
  killSession,
  resolveWorktreeCwd,
  MAX_SESSION_ENV_ENTRIES,
  MAX_SESSION_ENV_VALUE_LENGTH,
  type CreateSessionBody,
} from "../services/session-lifecycle.js";
import { commandSupportsSeed, resolveSeedDelivered } from "../services/task-agent-resolve.js";
import {
  explicitModelError,
  resolveCliModel,
  resolveClaudeSmallModel,
  resolveOpenCodeModel,
  resolveOpenCodeSmallModel,
} from "../services/task-model-resolve.js";
import {
  adapterHasResumeSessionArgs,
  commandIsOpencode,
  commandModelCli,
  commandModelShortFlag,
} from "../services/hook-adapters/index.js";
import { extractModelFlag } from "../services/hook-adapters/shared.js";
import { isControlSocketRequest } from "../services/internal-request.js";
import { transferOpencodeSession } from "../services/opencode-session-transfer.js";
import {
  withLiveInfo,
  resolveSessionHostId,
  resolveSessionHostIds,
  withLiveStatus,
} from "../services/session-live-info.js";
import { sessionCwdOnHost } from "../services/session-host.js";
import { noteHostReachable, warnHostThrottled } from "../services/host-warn-throttle.js";
import { worktreeIncludeAllowed } from "../services/worktree-include-policy.js";
import { decideSessionGithubRole } from "../services/session-github-role.js";
import { readRateLimitResetAt } from "../services/rate-limit-reset.js";

// Throttled per (host, message) — see services/host-warn-throttle.ts.
const LIVE_STATUS_BUSY_MESSAGE = "host busy, reporting default live status for its sessions";
const LIVE_STATUS_UNREACHABLE_MESSAGE =
  "host unreachable, reporting default live status for its sessions";
const LIVE_STATUS_REFUSED_MESSAGE =
  "host answered the live-status request with an error, reporting default live status for its sessions";

interface RenameSessionBody {
  name?: string;
  /** #3982 — watch this session's pull request (see services/pr-watch-notifier.ts). */
  watchPr?: boolean;
}

interface ReviewGateBody {
  decision: "approved" | "denied";
  reason?: string;
  /** Issue: correlate concurrent permission gates — which gate to resolve;
   * omitted resolves the oldest still-pending one (see reviewGateSchema's
   * own comment). */
  gateId?: string;
}

const worktreeIntentSchema = {
  type: "object",
  required: [],
  additionalProperties: false,
  properties: {
    baseRef: { type: "string", minLength: 1 },
    branchName: { type: "string" },
    branch: { type: "string", minLength: 1 },
  },
  // Require exactly one of baseRef (new-branch worktree) or branch
  // (existing-branch checkout). An empty `worktree: {}` is now rejected
  // at the schema level rather than silently skipping creation.
  oneOf: [{ required: ["baseRef"] }, { required: ["branch"] }],
} as const;

// Field-for-field mirror of services/session-lifecycle.ts's `CreateSessionBody`
// TS interface — see that interface's own doc comment for why the two live
// in different files and why nothing but code review keeps them in sync.
/** Node's `process.platform` values — what a host can report as its platform. */
const NODE_PLATFORMS = [
  "aix",
  "android",
  "darwin",
  "freebsd",
  "haiku",
  "linux",
  "openbsd",
  "sunos",
  "win32",
  "cygwin",
  "netbsd",
] as const;

const createSessionSchema = {
  body: {
    type: "object",
    required: ["projectId", "command"],
    additionalProperties: false,
    properties: {
      projectId: { type: "integer" },
      command: { type: "string", minLength: 1 },
      name: { type: "string", minLength: 1 },
      nameLocked: { type: "boolean" },
      cwd: { type: "string", minLength: 1 },
      kind: { type: "string", enum: ["terminal", "dock"] },
      // #2494 — which dock control a `kind: "dock"` session runs.
      dockControlId: { type: "string", minLength: 1, maxLength: 128 },
      worktree: worktreeIntentSchema,
      worktreeRefresh: { type: "boolean" },
      // Issue #1951 — run on a chosen host (an id) or platform; refused with
      // a 409 when no eligible host matches. See CreateSessionBody.
      targetHostId: { type: "string", minLength: 1, maxLength: 128 },
      // An enum, not a free string: a typo ("macos") would otherwise surface
      // as a 409 "no eligible host matches", which reads as a fleet problem
      // instead of the bad request it is. 409 stays for a KNOWN platform no
      // eligible host has. These are Node's own `process.platform` values.
      targetPlatform: { type: "string", enum: [...NODE_PLATFORMS] },
      // Issue #2237 — "auto" applies the Auto placement policy to this launch
      // only; the project's stored mode is untouched. Exclusive with the
      // targets above.
      placement: { type: "string", enum: ["auto"] },
      // Issue #1951 — a server-chosen fresh worktree on the placement host.
      isolate: { type: "boolean" },
      skipPermissions: { type: "boolean" },
      parentSessionId: { type: "integer" },
      // Issue #1624 — where the frontend should open this session's panel
      // relative to its parent (spawn_child's `open`). Advisory only.
      open: { type: "string", enum: ["right", "below"] },
      env: {
        type: "object",
        maxProperties: MAX_SESSION_ENV_ENTRIES,
        additionalProperties: { type: "string", maxLength: MAX_SESSION_ENV_VALUE_LENGTH },
      },
      // Issue #1423 — the handler validates the value's shape against the
      // resolved command (CLI_MODEL_RE for claude-code/codex/agy,
      // provider/model for opencode); this maxLength is just a coarse
      // upper bound, matching CLI_MODEL_RE's own 128-char cap.
      model: { type: "string", maxLength: 128 },
      smallModel: { type: "string", maxLength: 128 },
      // Issue: spawn_child_session had no prompt-delivery channel at all,
      // unlike the promote route's own `seedPrompt` (that route's separate
      // schema, not this one). Same public name and same "route handler
      // decides real-turn vs. context-only via commandSupportsSeed"
      // translation as promote's handler below — see this route's own
      // handler for why the raw value is never passed straight through to
      // createSessionRecord's `initialPrompt`/`seedPrompt` params (those are
      // a different, ALREADY-DECIDED pair of fields, not part of
      // CreateSessionBody, despite the name collision with this one).
      //
      // Hermes review, PR #1333 — deliberately no `maxLength`, unlike
      // `env`'s per-value cap above: this carries the same "arbitrary
      // issue/task text with no sane upper bound" content as the internal
      // Task Master spawn route's own `initialPrompt`/`seedPrompt`
      // (routes/internal-schemas.ts's spawnSessionSchema, see its own
      // comment), which set that precedent for exactly this reason. Fastify's
      // default 1 MB request body limit already bounds a genuinely
      // pathological payload.
      seedPrompt: { type: "string" },
      // #2528 — the creating dashboard's resolved terminal palette; answers
      // this session's startup color query instead of the process-wide cache.
      palette: paletteSchema,
    },
  },
};

// Phase 5 (Track B, issue #196 5.6) — see DELETE /api/sessions/:id's own
// comment for why this is a querystring, not a body.
const deleteSessionSchema = {
  querystring: {
    type: "object",
    additionalProperties: false,
    properties: {
      cascade: { type: "string", enum: ["detach", "kill"] },
    },
  },
};

const renameSessionSchema = {
  body: {
    type: "object",
    minProperties: 1,
    additionalProperties: false,
    properties: {
      name: { type: "string", minLength: 1 },
      watchPr: { type: "boolean" },
    },
  },
};

// Issue #178 — the minimal review gate's one write endpoint: delivers a
// human's Approve/Deny decision (NotificationBell.tsx) to whichever open
// hook connection is currently blocked waiting for one.
const reviewGateSchema = {
  body: {
    type: "object",
    required: ["decision"],
    additionalProperties: false,
    properties: {
      decision: { type: "string", enum: ["approved", "denied"] },
      reason: { type: "string" },
      // Issue: correlate concurrent permission gates — optional, not
      // required: a session can now have more than one gate waiting at
      // once (NotificationBell.tsx's GateActions passes its own gate's
      // id), but omitting it stays a valid request that resolves the
      // OLDEST still-pending gate — the same behavior the pre-correlation,
      // one-gate-per-session contract always had.
      gateId: { type: "string" },
    },
  },
};

// Issue #404 — accept/dismiss a plain session's detected dev-server offer.
// `port` is required and validated against the session's own live
// pendingDevServerPort (never trusted as-is) — see PtyManager.
// acceptDevServerPort/dismissDevServerPort's doc comments.
interface DevServerActionBody {
  port: string;
}

const devServerActionSchema = {
  body: {
    type: "object",
    required: ["port"],
    additionalProperties: false,
    properties: {
      // Mirrors dev-server-detect.ts's DEV_SERVER_BANNER_LINE capture group
      // (1-5 digits) — parseDevServerPort never returns anything else, so a
      // value outside this shape could never actually be
      // session.pendingDevServerPort and would just 409 either way; this
      // just rejects it before that round trip.
      port: { type: "string", pattern: "^\\d{1,5}$" },
    },
  },
};

interface PromoteSessionBody {
  baseRef: string;
  branchName?: string;
  seedPrompt?: string;
  palette?: TerminalPalette;
}

interface DeclinePromoteBody {
  reason?: string;
}

// Issue #271 — option 2's "promote an existing session" action: creates a
// worktree, moves work into a NEW session there (seeded with `seedPrompt`
// if given), and kills the source session. Used both by a human's kebab-menu
// action (no pending agent request) and to resolve an agent-triggered
// `promote_request` (see hooks.ts's pendingPromotes) — the route can't tell
// which case it is until it checks app.pty for a pending request on this id.
const promoteSessionSchema = {
  body: {
    type: "object",
    required: ["baseRef"],
    additionalProperties: false,
    properties: {
      baseRef: { type: "string", minLength: 1 },
      branchName: { type: "string" },
      seedPrompt: { type: "string" },
      palette: paletteSchema,
    },
  },
};

const declinePromoteSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      reason: { type: "string" },
    },
  },
};

// Issue #1637: a drop is capped at 20 files, so this allows ~6 full drops a
// minute (~3 if every file is a mislabelled image, which retries as generic
// and costs two requests). With no keyGenerator and trustProxy off this keys
// on the raw TCP peer, so behind a reverse proxy every user shares the one
// bucket (the same documented trade-off as LOGIN_RATE_LIMIT in routes/auth.ts, documented in security.ts) —
// concurrent large drops can 429 each other. Must differ from RATE_LIMIT_MAX
// (checked at boot, issue #1006).
const UPLOAD_RATE_LIMIT = { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } };

export async function sessionsRoute(app: FastifyInstance) {
  // Start the preview worktree sync tick on first route registration
  ensurePreviewSyncTick();
  app.addHook("onClose", (_app, done) => {
    stopPreviewSyncTick();
    done();
  });

  app.get<{
    Querystring: {
      projectId?: number;
      kind?: "terminal" | "dock";
      status?: "active" | "killed" | "exited";
      parentSessionId?: number;
    };
  }>(
    "/api/sessions",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            projectId: { type: "integer" },
            kind: { type: "string", enum: ["terminal", "dock"] },
            status: { type: "string", enum: ["active", "killed", "exited"] },
            parentSessionId: { type: "integer" },
          },
        },
      },
    },
    async (request) => {
      const { kind, status, parentSessionId } = request.query;
      // Perf audit finding A6 — prod's own /api/sessions payload was 293
      // rows, 284 of them `killed` tombstones the frontend already filters
      // back out client-side (Sidebar.tsx). Nothing ever purges killed
      // rows, so an unfiltered list grows without bound; this lets a caller
      // (store.ts's poll loop) ask for only the rows it actually renders.

      const rows = listSessionRows(app.db, {
        projectId: request.query.projectId,
        kind,
        status,
        // The parent→child listing (control socket's sessions.children).
        parentSessionId,
      });
      // Settings -> Notifications & status' "Idle threshold" (default 30s) —
      // read once per request, not per row.
      const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
      if (rows.length === 0) return [];

      // Batch by host so a remote agent gets exactly one sessions.liveStatus
      // call for this whole list, not one HTTP round trip per session (see
      // remote-host-client.ts's short-TTL cache for the same concern when
      // several requests like this land close together). Only the projects
      // these rows actually reference, not a full table scan.
      //
      // Issue #1722 / roadmap 8.8 — the host is the SESSION's own, not its
      // project's: a placement policy may put some of a project's sessions
      // on one machine and some on another, so the map is sessionId→hostId
      // (resolveSessionHostIds, one batched query) rather than
      // projectId→hostId. A session with no host of its own inherits its
      // project's — the same fallback, in the same query.
      const sessionHostIds = resolveSessionHostIds(
        app,
        rows.map((row) => row.id),
      );
      const idsByHost = new Map<string, string[]>();
      for (const row of rows) {
        const hostId = sessionHostIds.get(row.id) ?? LOCAL_HOST_ID;
        const ids = idsByHost.get(hostId) ?? [];
        ids.push(String(row.id));
        idsByHost.set(hostId, ids);
      }

      const liveByHost = new Map<string, Record<string, SessionInfo | null>>();
      // Issue #1727 — the hosts that did NOT answer. A session on one of
      // these is reported as SUSPENDED (the host is unreachable — it may
      // still be running) rather than as the idle no-signal fallback, which
      // would be indistinguishable from a session that is genuinely idle and
      // alive. Per HOST, not per session: one unreachable machine must not
      // mark another machine's sessions suspended.
      // Issue #2010 — a host that ANSWERED with an error (rate limit, stale
      // token) is in the map too, with the HTTP status it refused with, so
      // the detail does not call a host that is up "unreachable".
      const failedHosts = new Map<string, { refusedStatus?: number; busy?: boolean }>();
      await Promise.all(
        [...idsByHost.entries()].map(async ([hostId, ids]) => {
          try {
            liveByHost.set(
              hostId,
              await resolveBackend(app, hostId).liveStatus(ids, idleThresholdMs),
            );
            noteHostReachable(
              app.log,
              hostId,
              LIVE_STATUS_BUSY_MESSAGE,
              LIVE_STATUS_UNREACHABLE_MESSAGE,
              LIVE_STATUS_REFUSED_MESSAGE,
            );
          } catch (err) {
            const isBusy = isHostBusyError(err);
            const refusedStatus = err instanceof HostRequestError ? err.statusCode : undefined;
            warnHostThrottled(
              app.log,
              hostId,
              { err },
              isBusy
                ? LIVE_STATUS_BUSY_MESSAGE
                : refusedStatus === undefined
                  ? LIVE_STATUS_UNREACHABLE_MESSAGE
                  : LIVE_STATUS_REFUSED_MESSAGE,
            );
            failedHosts.set(hostId, { refusedStatus, busy: isBusy });
            liveByHost.set(hostId, Object.create(null));
          }
        }),
      );

      return rows.map((row) => {
        const hostId = sessionHostIds.get(row.id) ?? LOCAL_HOST_ID;
        const info = liveByHost.get(hostId)?.[String(row.id)];
        const failed = failedHosts.get(hostId);
        const view = withLiveInfo(app, row, info, hostId, {
          hostReachable: !failedHosts.has(hostId),
          hostRefusedStatus: failed?.refusedStatus,
          hostBusy: failed?.busy === true,
        });
        // #4198 — a parent's listing also says when a rate-limited child's quota returns.
        if (parentSessionId === undefined || view.sessionStatus !== "rate_limited") return view;
        return { ...view, rateLimitResetAt: readRateLimitResetAt(app, row.id) };
      });
    },
  );

  // Phase 4 (#187) — single-session inspect, the REST endpoint
  // control-socket.ts's `sessions.get` op re-enters via app.inject(). Didn't
  // exist before this: every other reader (GET /api/sessions, PATCH,
  // promote) either lists or already has the row in hand from its own
  // mutation. Reuses withLiveStatus, the exact same row+live-status merge
  // POST/PATCH already return, rather than a bespoke shape.
  app.get<{ Params: { id: string } }>("/api/sessions/:id", async (request, reply) => {
    const sessionId = Number(request.params.id);
    if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

    const row = getSessionRow(app.db, sessionId);
    if (!row) return reply.notFound();

    const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
    // Issue #1722 / roadmap 8.8 — the SESSION's host, not its
    // project's: a session may live on a host of its own (placement),
    // and this operation is about the session.
    const hostId = resolveSessionHostId(app, row);
    return withLiveStatus(app, row, idleThresholdMs, hostId);
  });

  // Issue #2245 — the tail of the setup-recipe log for this session, read on the
  // session's own host. 404 when no recipe ran (or the log is gone).
  app.get<{ Params: { id: string } }>("/api/sessions/:id/setup-log", async (request, reply) => {
    const sessionId = Number(request.params.id);
    if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
    const row = getSessionRow(app.db, sessionId);
    if (!row) return reply.notFound();
    const log = await readSessionSetupLog(app, resolveSessionHostId(app, row), sessionId);
    if (!log) return reply.notFound("No setup log for this session");
    return log;
  });

  // Phase 4 (#187) — scrollback replay over REST, the counterpart to
  // /ws/terminal's own first-frame replay (Session.getScrollback(),
  // pty-manager.ts) for a caller that isn't opening a WebSocket at all (the
  // control socket's `sessions.scrollback` op, and the `mullion logs`/`ps`
  // CLI it backs). Deliberately non-spawning, unlike /ws/terminal's
  // getOrCreate: this session's dtach master may not be tracked by this
  // process's in-memory PtyManager yet (e.g. right after a restart, before
  // anything has re-attached) — a bare inspect must not have the side
  // effect of spawning/reattaching a program the caller only wanted to read
  // history from. Returns an empty `b64` in that case rather than 404,
  // matching GET /api/sessions' own "unreachable/untracked host reports
  // safe defaults, never errors" posture for a row that's otherwise
  // perfectly valid.
  //
  // Known, accepted tradeoff (code review, PR #398): this means the caller
  // can't tell "genuinely no scrollback yet" apart from "untracked" or
  // "host unreachable" — all three come back as the same empty `b64`. That
  // ambiguity mirrors GET /api/sessions' own per-row live-status defaults
  // (also indistinguishable from "really idle") rather than introducing a
  // new, scrollback-specific error signal; an operator who needs to tell
  // them apart has `app.log.warn` below and, separately, `alive`/
  // `sessionStatus` from GET /api/sessions/:id.
  //
  // `?mode=rendered` (issue #2112) answers `{ text }` — the terminal screen and
  // scrolled-off lines as plain text, resolved through a headless emulator on the
  // host that owns the session — instead of `{ b64 }`, the raw repaint stream a
  // full-screen TUI makes unreadable. The same empty-on-failure posture applies.
  app.get<{ Params: { id: string }; Querystring: { mode?: string } }>(
    "/api/sessions/:id/scrollback",
    {
      schema: {
        querystring: {
          type: "object",
          properties: { mode: { type: "string", enum: ["raw", "rendered"] } },
        },
      },
    },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();

      // Issue #1722 / roadmap 8.8 — the SESSION's host, not its
      // project's: a session may live on a host of its own (placement),
      // and this operation is about the session.
      const hostId = resolveSessionHostId(app, row);
      const rendered = request.query.mode === "rendered";
      try {
        if (rendered) {
          return {
            text: await resolveBackend(app, hostId).getRenderedScrollback(String(sessionId)),
          };
        }
        const buffer = await resolveBackend(app, hostId).getScrollback(String(sessionId));
        return { b64: buffer.toString("base64") };
      } catch (err) {
        app.log.warn({ err, sessionId, hostId }, "host unreachable, reporting empty scrollback");
        return rendered ? { text: "" } : { b64: "" };
      }
    },
  );

  // Issue #2268 — one page of the session's conversation as plain text, from the
  // agent CLI's own transcript on the host that runs it (`?afterSeq=` is an opaque
  // cursor: pass the last `seq`, or the response's `nextSeq`). Unlike the
  // scrollback route this reports why it has nothing (not running, not supported,
  // not reported yet) rather than an empty body: a reader that gets "" cannot tell
  // an idle agent from a CLI that has no transcript.
  app.get<{
    Params: { id: string };
    Querystring: {
      afterSeq?: number;
      limit?: number;
      tools?: string;
      tail?: string;
      beforeSeq?: number;
    };
  }>(
    "/api/sessions/:id/transcript",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            afterSeq: { type: "integer", minimum: 0 },
            limit: { type: "integer", minimum: 1, maximum: MAX_TRANSCRIPT_LIMIT },
            tools: { type: "string", enum: ["0", "1"] },
            tail: { type: "string", enum: ["0", "1"] },
            beforeSeq: { type: "integer", minimum: 0 },
          },
        },
      },
    },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();
      const tail = request.query.tail === "1";
      if (tail && request.query.afterSeq !== undefined) {
        return reply.badRequest("tail cannot be combined with afterSeq");
      }
      const hostId = resolveSessionHostId(app, row);
      let result;
      try {
        result = await resolveBackend(app, hostId).getTranscript(String(sessionId), {
          afterSeq: request.query.afterSeq ?? 0,
          limit: request.query.limit ?? DEFAULT_TRANSCRIPT_LIMIT,
          fullTools: request.query.tools === "1",
          ...(tail ? { tail, beforeSeq: request.query.beforeSeq } : {}),
        });
      } catch (err) {
        app.log.warn({ err, sessionId, hostId }, "host unreachable, cannot read the transcript");
        return reply
          .code(503)
          .send({ error: slowHostDetail(err) ?? "the session's host is unreachable" });
      }
      if (!result.ok) return reply.code(result.status).send({ error: result.error });
      // An agent host from before `tail` ignores it and answers from the start.
      if (tail && result.older === undefined) {
        return reply.code(501).send({
          error: "the session's host runs a Mullion too old to read the newest messages",
        });
      }
      return result;
    },
  );

  // Issue #3996 — one page of a subagent's conversation, same paging, entry shape and
  // root confinement as the session's. 404 for an unknown subagent or one with no
  // transcript. The subagent is looked up in THIS session's own registry only.
  app.get<{
    Params: { id: string; agentId: string };
    Querystring: { afterSeq?: number; limit?: number; tools?: string };
  }>(
    "/api/sessions/:id/subagents/:agentId/transcript",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            afterSeq: { type: "integer", minimum: 0 },
            limit: { type: "integer", minimum: 1, maximum: MAX_TRANSCRIPT_LIMIT },
            tools: { type: "string", enum: ["0", "1"] },
          },
        },
      },
    },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();
      const hostId = resolveSessionHostId(app, row);
      let result;
      try {
        result = await resolveBackend(app, hostId).getSubagentTranscript(
          String(sessionId),
          request.params.agentId,
          {
            afterSeq: request.query.afterSeq ?? 0,
            limit: request.query.limit ?? DEFAULT_TRANSCRIPT_LIMIT,
            fullTools: request.query.tools === "1",
          },
        );
      } catch (err) {
        app.log.warn({ err, sessionId, hostId }, "host unreachable, cannot read the transcript");
        return reply
          .code(503)
          .send({ error: slowHostDetail(err) ?? "the session's host is unreachable" });
      }
      if (!result.ok) return reply.code(result.status).send({ error: result.error });
      return result;
    },
  );

  // Icebox item filed during Phase 5 (#230) planning — the genuine OS
  // subprocesses running inside this session's systemd scope/cgroup (MCP
  // servers, `Bash run_in_background` jobs, nested CLIs, dev servers not
  // otherwise detected). NOT subagent detection: Claude Code subagents run
  // in-process with no PID of their own (see agent-detect.ts). Same
  // "unreachable/untracked reports an empty result, never an error" posture
  // as the scrollback route above — a session that isn't currently running
  // just has zero processes, not an error.
  app.get<{ Params: { id: string } }>("/api/sessions/:id/processes", async (request, reply) => {
    const sessionId = Number(request.params.id);
    if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

    const row = getSessionRow(app.db, sessionId);
    if (!row) return reply.notFound();

    // Issue #1722 / roadmap 8.8 — the SESSION's host, not its
    // project's: a session may live on a host of its own (placement),
    // and this operation is about the session.
    const hostId = resolveSessionHostId(app, row);
    try {
      return {
        processes: await resolveBackend(app, hostId).listSessionProcesses(String(sessionId)),
      };
    } catch (err) {
      app.log.warn({ err, sessionId, hostId }, "host unreachable, reporting empty process list");
      return { processes: [] };
    }
  });

  // Creates the DB row and spawns the session immediately (not lazily on
  // first WS attach) — "New Session" should mean "running now," matching
  // what a user watching a project's session list would expect to see.
  app.post<{ Body: CreateSessionBody }>(
    "/api/sessions",
    { schema: createSessionSchema },
    async (request, reply) => {
      // Issue #1951 — the one targeting check that only exists on the wire:
      // `targetHostId` + `targetPlatform` collapse into a single `target`
      // below, so the service never sees the pair. The other contradictory
      // options (hostId+target, isolate+worktree, isolate+cwd) are enforced
      // in createSessionRecord and surface here as `invalid-options` (400).
      if (
        request.body.placement !== undefined &&
        (request.body.targetHostId !== undefined || request.body.targetPlatform !== undefined)
      ) {
        return reply.badRequest(
          "placement is mutually exclusive with targetHostId and targetPlatform",
        );
      }
      if (request.body.targetHostId !== undefined && request.body.targetPlatform !== undefined) {
        return reply.badRequest("targetHostId and targetPlatform are mutually exclusive");
      }
      // Issue #957 — when the caller doesn't supply a model, resolve the
      // install-wide default so manual opencode spawns also pick it up (same
      // as Task Master spawns do via task-claim/task-reconciler). Gated to
      // opencode commands only — opencode-specific config (model/small_model)
      // is meaningless for a non-opencode command, and an unguarded stamp
      // renders a misleading model badge on a row whose agent will never
      // read it (Hermes review warning, PR #961 round 2).
      const isOpencode = commandIsOpencode(request.body.command);
      // Claude Code / Codex / agy: same default resolution (no parent
      // inheritance — see the issue's out-of-scope note), landing as
      // `--model` via the adapter's commandTransform.
      const modelCli = commandModelCli(request.body.command);

      // Issue #1423 — validate any explicit model/smallModel before it's
      // stored or used to build argv; an invalid value would otherwise
      // reach `buildModelFlag` protected only by shell-quoting, which stops
      // shell injection but not a value like `--dangerously-skip-permissions`
      // from being read as another flag by the CLI's own argument parser.
      // A field that doesn't apply to this command (smallModel for a
      // claude-code/codex/agy command, or either field for a bash/npm/other
      // command) is silently dropped below rather than rejected here — it's
      // inert on that command, not malicious, and rejecting it outright
      // risks breaking an existing caller (e.g. spawn_child_session, which
      // can send both fields on every call) that has been sending it
      // harmlessly until now.
      if (request.body.model !== undefined) {
        const err = explicitModelError(request.body.command, "model", request.body.model);
        if (err) return reply.badRequest(err);
      }
      if (request.body.smallModel !== undefined) {
        const err = explicitModelError(request.body.command, "smallModel", request.body.smallModel);
        if (err) return reply.badRequest(err);
      }
      const explicitModel = modelCli !== null || isOpencode ? request.body.model : undefined;
      const explicitSmallModel =
        isOpencode || modelCli === "claude-code" ? request.body.smallModel : undefined;

      // Issue #1337 — when parentSessionId is set and model/smallModel are
      // still unresolved after explicit caller-supplied values, inherit from
      // the parent session's stored model/smallModel before falling through
      // to the install-wide defaults. This lets a spawn_child_session MCP
      // call propagate the parent's model choice to its children without
      // the agent needing to pass them explicitly.
      let parentModel: string | undefined;
      let parentSmallModel: string | undefined;
      if (
        isOpencode &&
        request.body.parentSessionId !== undefined &&
        (explicitModel === undefined || explicitSmallModel === undefined)
      ) {
        const parentRow = getSessionModels(app.db, request.body.parentSessionId);
        if (parentRow) {
          // Issue #1423 — the parent's stored model predates this
          // validation, or could have been written by an older backend
          // build, so re-validate defensively rather than trusting it. This
          // isn't the current caller's fault, so an invalid value is
          // logged and dropped (falls through to the settings default)
          // rather than rejecting the child's creation outright.
          const rawParentModel = parentRow.model ?? undefined;
          if (
            rawParentModel !== undefined &&
            explicitModelError(request.body.command, "model", rawParentModel) === null
          ) {
            parentModel = rawParentModel;
          } else if (rawParentModel !== undefined) {
            app.log.warn(
              { model: rawParentModel },
              "[sessions] parent session's model failed validation, falling through to the settings default",
            );
          }
          const rawParentSmallModel = parentRow.smallModel ?? undefined;
          if (
            rawParentSmallModel !== undefined &&
            explicitModelError(request.body.command, "smallModel", rawParentSmallModel) === null
          ) {
            parentSmallModel = rawParentSmallModel;
          } else if (rawParentSmallModel !== undefined) {
            app.log.warn(
              { smallModel: rawParentSmallModel },
              "[sessions] parent session's smallModel failed validation, falling through to the settings default",
            );
          }
        }
      }

      let resolvedModel: string | undefined;
      let resolvedSmallModel: string | undefined;
      if (modelCli !== null) {
        // A model flag already on the command wins at launch (buildModelFlag
        // skips it), so it is the model that runs: record it, not the default
        // (the quota badge and model display read sessions.model).
        resolvedModel =
          extractModelFlag(request.body.command, commandModelShortFlag(request.body.command)) ??
          explicitModel ??
          resolveCliModel(app, modelCli, { issueBody: null }) ??
          undefined;
        // smallModel only means something to Claude Code (its
        // ANTHROPIC_DEFAULT_HAIKU_MODEL); for codex/agy it stays undefined
        // so it's dropped.
        if (modelCli === "claude-code") {
          resolvedSmallModel =
            explicitSmallModel ?? resolveClaudeSmallModel(app, { issueBody: null }) ?? undefined;
        }
      } else if (isOpencode) {
        resolvedModel =
          explicitModel ??
          parentModel ??
          resolveOpenCodeModel(app, { issueBody: null, role: "implementer" }) ??
          undefined;
        resolvedSmallModel =
          explicitSmallModel ??
          parentSmallModel ??
          resolveOpenCodeSmallModel(app, { issueBody: null }) ??
          undefined;
      }
      // Else: no model concept for this command (bash, npm scripts, an
      // unmatched custom launcher) — both stay undefined.
      const body = { ...request.body, model: resolvedModel, smallModel: resolvedSmallModel };

      // Issue: spawn_child_session (the one session-scoped spawn path an
      // agent can reach) had no way to submit a first turn to its child at
      // all — an opencode-hosted parent worked around it by baking prompt
      // text straight into `command`, which opencode's CLI misreads as a
      // `[project]` start-directory positional and fails to launch on
      // (opencode.ts's own comment documents this exact trap). `seedPrompt`
      // is the fix: same public field name and the same
      // commandSupportsSeed-gated "deliver as a real argv turn when the
      // command's hook adapter supports it, else fall back to a
      // context-only stash" translation the promote route already performs
      // just below in this file — see that handler's own comment for the
      // full reasoning (never send both `initialPrompt` and `seedPrompt` to
      // createSessionRecord; a resumed/transferred session isn't a concept
      // here, unlike promote, so there's no third branch to consider).
      if (body.dockControlId !== undefined && body.kind !== "dock") {
        return reply.badRequest("dockControlId requires kind: 'dock'");
      }
      // Issue #2069 — refuse a dock session whose control's port is already
      // taken, rather than spawning one that dies on EADDRINUSE inside its PTY.
      if (
        body.kind === "dock" &&
        body.targetPlatform === undefined &&
        // Auto may move the session off this (busy) local host, so the
        // loopback port probe would refuse a launch that never lands here.
        // Trade-off: an Auto launch that does land locally skips the probe too.
        // An explicit remote target is probed on that host (issue #3426).
        body.placement === undefined
      ) {
        const conflict = await checkDockPortConflict(
          app,
          body.projectId,
          body.command,
          body.targetHostId,
        );
        if (conflict) {
          return reply.code(409).send({
            statusCode: 409,
            error: "Conflict",
            code: "port_in_use",
            message: conflict.message,
            port: conflict.port,
            ...(conflict.holderSessionId !== undefined
              ? { holderSessionId: conflict.holderSessionId }
              : {}),
          });
        }
      }
      const { seedPrompt: rawSeedPrompt, targetHostId, targetPlatform, ...restBody } = body;
      // Hermes review, PR #1333 — trim before the emptiness check: an
      // untrimmed `"   "` has length > 0, so without this a whitespace-only
      // prompt would count as "wants a seed" and land as a literal
      // `--prompt '   '` in the child's argv instead of cleanly falling
      // through to no delivery at all.
      const callerSeedPrompt = rawSeedPrompt?.trim();
      const wantsSeed = callerSeedPrompt !== undefined && callerSeedPrompt.length > 0;
      const deliverAsInitialPrompt = wantsSeed && commandSupportsSeed(restBody.command);
      const result = await createSessionRecord(app, {
        ...restBody,
        // A child runs at background priority. Set after the spread, so a
        // client's own `background` is never honoured.
        background: restBody.parentSessionId !== undefined ? true : undefined,
        target:
          targetHostId !== undefined
            ? { hostId: targetHostId }
            : targetPlatform !== undefined
              ? { platform: targetPlatform }
              : undefined,
        initialPrompt: deliverAsInitialPrompt ? callerSeedPrompt : undefined,
        seedPrompt: wantsSeed && !deliverAsInitialPrompt ? callerSeedPrompt : undefined,
      });
      if (!result.ok) {
        if (result.reason === "unknown-project") return reply.badRequest("Unknown projectId");
        if (result.reason === "worktree-failed") {
          // Issue #677 — surface the actual reason (e.g. "branch already
          // exists") when the backend supplied one, instead of always
          // showing the same generic message regardless of cause.
          return reply.badGateway(result.detail ?? "Failed to create worktree for this session");
        }
        if (result.reason === "unknown-parent") return reply.badRequest("Unknown parentSessionId");
        if (result.reason === "parent-wrong-project") {
          return reply.badRequest(
            "parentSessionId must belong to the same project, unless its project is a coordinator that may reach this project and this project accepts children from it",
          );
        }
        if (result.reason === "parent-is-child") {
          return reply.badRequest(
            "parentSessionId is itself a child session — only one level of nesting is allowed",
          );
        }
        if (result.reason === "host-unknown-project") {
          // Issue #1724 — the session was pinned to a host the project is
          // not on, and there is no directory for it there.
          return reply.badRequest(
            result.detail ?? "The host this session was pinned to has no path for this project",
          );
        }
        if (result.reason === "invalid-options") return reply.badRequest(result.detail);
        if (result.reason === "preparing-checkout") {
          // Lazy checkout materialization: no session row exists yet. The
          // launcher shows "Preparing checkout on <host>…", waits for the job
          // (GET /api/projects/:id/host-checkouts/:hostId/materialize) and
          // re-submits this same create, which then finds the path.
          reply.code(202);
          return {
            preparingCheckout: { projectId: result.projectId, hostId: result.hostId },
          };
        }
        if (result.reason === "no-target-host") {
          // Issue #1951 — the caller named a host/platform nothing eligible
          // matches. A conflict with the fleet's current state, not a
          // malformed request: the same body succeeds once such a host is
          // online and mapped for the project.
          return reply.conflict(result.detail);
        }
        if (
          result.reason === "host-unsupported" ||
          result.reason === "host-awaiting-approval" ||
          result.reason === "host-updating"
        ) {
          // Issue #2569 — the host's agent would drop a field this launch
          // asked for; the detail names it and points at the host's Update.
          // Issue #3441 — an unapproved host refuses direct spawns with 409.
          return reply.conflict(result.detail);
        }
        if (result.reason === "setup-failed") {
          // Issue #3588 — a dock session's setup recipe failed or timed out,
          // so its command never ran. The detail carries the log's tail.
          return reply.code(424).send({
            statusCode: 424,
            error: "Failed Dependency",
            code: "setup_failed",
            message: result.detail,
          });
        }
        if (result.reason === "cwd-outside-project") {
          return reply.badRequest(
            "cwd must resolve inside the project directory or be a registered git worktree of its repo",
          );
        }
        if (result.reason === "child-cap-exceeded") {
          return reply.tooManyRequests("this session has reached its live child-session cap");
        }
        if (result.reason === "reserved-env-key") {
          return reply.badRequest(`env key "${result.detail}" is reserved and cannot be set`);
        }
        if (result.reason === "outcome-unknown") {
          // #2621 — name the kept session so the caller re-checks it rather
          // than blindly retrying into a second one.
          return reply.code(503).send({
            statusCode: 503,
            error: "Service Unavailable",
            message: unknownOutcomeText("the spawn", result.detail),
            sessionId: result.sessionId,
          });
        }
        // #3557 — the reason (a remote host's own refusal, a missing cwd),
        // so the Dock and launcher can say why rather than "try again".
        return reply.badGateway(
          (result.reason === "spawn-failed" ? result.detail : undefined) ??
            "Failed to spawn session on host",
        );
      }

      reply.code(201);
      const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
      // Issue #1951 — the row's own host, not the project's: a placed or
      // targeted session can be on a different machine than its project, and
      // the live status / seed echo have to be read from where it runs.
      const sessionHostId = result.row.hostId ?? result.project.hostId;
      const liveStatus = await withLiveStatus(app, result.row, idleThresholdMs, sessionHostId);
      if (!wantsSeed) return liveStatus;

      // Same `initialPromptApplied`/version-skew reasoning as the promote
      // route's own `seedDelivered` below — `resolveSeedDelivered` treats a
      // remote host's silently-missing `initialPromptApplied` (an old
      // build's route handler that doesn't know the field exists yet) as
      // undelivered, not as success. `deliverAsInitialPrompt: false` (the
      // command has no matching hook adapter at all) short-circuits to
      // `false` too — the caller gets an honest signal either way, without
      // needing to guess from the command string itself whether one of the
      // four known agent CLIs was actually spawned.
      const seedDelivered = resolveSeedDelivered(
        deliverAsInitialPrompt,
        sessionHostId,
        result.initialPromptApplied,
      );
      if (deliverAsInitialPrompt && !seedDelivered) {
        return {
          ...liveStatus,
          initialPromptApplied: false,
          warnings: [
            "The session is running, but its seed prompt could not be submitted as a first turn — it may be sitting idle until you send it a message.",
          ],
        };
      }
      return { ...liveStatus, initialPromptApplied: seedDelivered };
    },
  );

  // Issue #271, option 2 — "promote an existing session": creates a
  // worktree, moves work into a NEW session there (same command as the
  // source, seeded with `seedPrompt` if given), and kills the source
  // session. Also resolves a pending agent-triggered `promote_request`
  // (app.pty.resolvePendingPromote) if one exists for this session — see
  // hooks.ts's pendingPromotes. Works identically for a human-initiated
  // promote (the SessionRow kebab menu), which never has one pending.
  //
  // Follow-up to #678 — `seedPrompt` alone only ever injected CONTEXT (a
  // hook-based agent's SessionStart `additionalContext`, or opencode's
  // static `instructions` file), never actually submitted a turn: the
  // replacement session landed idle with the summary loaded but invisible
  // until a human noticed and typed something. Mirrors the fix already
  // applied to Task Master's own worker/review-agent spawns
  // (task-agent-resolve.ts's commandSupportsSeed) — when the source
  // session's own command has a matched adapter with argv-based
  // `initialPromptArgs` (every registered adapter today: Claude Code,
  // Codex, agy, opencode), the seed is sent as `initialPrompt` instead, so
  // the replacement starts working immediately. For anything with no
  // adapter at all (`gemini`, `pi`, or a plain shell), this
  // preserves the previous behavior unchanged — those commands have no hook
  // round trip and no argv channel either, so the `seedPrompt` fallback
  // below reaches nobody; it's a status-quo no-op, not an actual delivery
  // channel. Never both; see the `createSessionRecord` call below.
  // Two concurrent promotes of one session would both pass the
  // `status === "active"` check below, then create two worktrees and two
  // replacement sessions. In-memory is enough: the guard only has to cover
  // this process's own overlapping requests.
  const promoting = new Set<number>();
  const promoteHandler = async (
    request: FastifyRequest<{ Params: { id: string }; Body: PromoteSessionBody }>,
    reply: FastifyReply,
  ) => {
    const sessionId = Number(request.params.id);
    if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
    if (promoting.has(sessionId)) return reply.conflict("Session is already being promoted");
    promoting.add(sessionId);
    try {
      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();
      if (row.status !== "active") return reply.conflict("Session is not active");
      if (row.kind === "dock") {
        return reply.conflict("Cannot promote a dock-managed session");
      }

      const project = getProjectRow(app.db, row.projectId);
      if (!project) return reply.notFound();

      // Anchor at the project root INSTEAD OF the source session's own cwd,
      // but only when that cwd is actually inside the project (Issue:
      // "promote from opencode" 502 — `git -C <dead worktree> worktree add`
      // can't chdir once the source cwd's directory is gone, and that raw
      // git fatal was surfacing verbatim via #677's `detail` passthrough
      // below). `row.cwd` can be a PREVIOUS promote's worktree (opencode's
      // own worktree feature and a repeated promote both put a session
      // there) — using it as `createWorktree`'s cwd both (a) breaks the
      // moment that worktree directory is gone, out-of-band removal or not,
      // since nothing ever revalidates `sessions.cwd`, and (b) when it
      // still exists, nests the new worktree inside the old one, because
      // `deriveWorktreePath` resolves `baseDir` under whatever cwd it's
      // given rather than the repo's main tree.
      //
      // Hermes review, this PR: `createSessionRecord`'s `cwd-outside-project`
      // guard (session-lifecycle.ts) only fires for a CHILD spawn
      // (`resolvedParentId !== null`) — a plain top-level session (this
      // route's usual source) can carry an arbitrary `cwd`, including one
      // in a completely different repo. Unconditionally substituting
      // `project.cwd` would silently promote such a session into the
      // WRONG repository instead of failing loudly. Only substitute when
      // `row.cwd` genuinely resolves inside `project.cwd` — the only case
      // this bug is actually about — and keep the untouched (if already
      // odd) cross-repo behavior otherwise.
      //
      // Issue #1958 — everything below runs on the SOURCE session's host, not
      // the project's: the worktree is cut there, the replacement is pinned
      // there (an `auto` project would otherwise be free to place it on a
      // host where the worktree's `cwd` does not exist), and `row.cwd` is
      // a path on that host. For a session on the project's own host this is
      // the project's host, as before.
      const srcHostId = resolveSessionHostId(app, row);
      // Issue #4351 — the worktree and the spawn are one step on that host.
      if (!claimHostStep(srcHostId, `promoting session ${sessionId}`)) {
        const name = getHostRow(app, srcHostId)?.name || srcHostId;
        return reply.conflict(hostUpdatingReason(name));
      }
      const rootOnSrcHost = projectCwdOnHost(project, srcHostId, parseHostCwds(project.hostCwds));
      // The project's path on that host is only needed to anchor a session that
      // sits inside the project. A session whose own cwd is another repo keeps
      // the cross-repo behaviour above (it is cut from its own cwd), whether or
      // not the project has a path on that host; refusing is only right when
      // there is no cwd to cut from either.
      if (rootOnSrcHost === null && !row.cwd) {
        return reply.conflict(`The project has no path on host ${srcHostId}`);
      }
      const projectRoot = rootOnSrcHost === null ? null : path.resolve(rootOnSrcHost);
      const sourceCwd = row.cwd ? path.resolve(row.cwd) : (projectRoot as string);
      const sourceWithinProject =
        projectRoot !== null &&
        (sourceCwd === projectRoot || sourceCwd.startsWith(projectRoot + path.sep));
      const repoCwd = sourceWithinProject ? projectRoot : sourceCwd;
      const { baseRef, branchName, seedPrompt, palette } = request.body;
      const resolvedWorktree = await resolveWorktreeCwd(
        app,
        srcHostId,
        repoCwd,
        { baseRef, branchName },
        `promote-${sessionId}-${Date.now()}`,
        // A human's promote gets the `.worktreeinclude` copy; a Task Master
        // session's (or a child of one) does not.
        { copyWorktreeInclude: worktreeIncludeAllowed(app, row) },
      );
      if (!resolvedWorktree.created || !resolvedWorktree.path || !resolvedWorktree.branch) {
        if (resolvedWorktree.reason === "host-busy") {
          return reply.status(503).send({
            message: resolvedWorktree.detail ?? `Host ${srcHostId} is busy`,
            retryable: true,
          });
        }
        // Issue #677 — surface the actual reason (e.g. "branch already
        // exists") when the backend supplied one, instead of always
        // showing the same generic "check that the base ref exists"
        // regardless of cause.
        // A slow host's detail is the bare sentence: say the create may have run.
        const slow = slowHostSentenceIn(resolvedWorktree.detail);
        return reply.badGateway(
          (slow && unknownOutcomeText("the worktree create", slow)) ??
            resolvedWorktree.detail ??
            "Failed to create worktree for this session",
        );
      }
      const worktreePath = resolvedWorktree.path;

      // Issue #271 follow-up — attempt full-context transfer BEFORE deciding
      // the seed delivery channel below, since a successful transfer changes
      // what that channel should even send. Local-only (SessionBackend.spawn
      // never forwards resumeAgentSessionId to a remote host — see its own
      // doc comment), and only for a session whose adapter can resume by id
      // (currently opencode) AND whose live agentSessionId is actually
      // known (populated by the "agent_session" hook — absent before the
      // session's first turn, or for any non-opencode agent). Never blocks
      // or fails the promote: opencode-session-transfer.ts is explicitly a
      // capability probe, not a guarantee — any failure just logs and falls
      // through to the ordinary seed-only path below, same as if this whole
      // block didn't exist.
      let resumeAgentSessionId: string | undefined;
      let transferFailureWarning: string | null = null;
      let transferSuccessNote: string | null = null;
      // Issue #1722 / roadmap 8.8 — the SESSION's host: this reads the
      // session's own live pty out of THIS process's PtyManager, so only a
      // session that lives here has one.
      if (srcHostId === LOCAL_HOST_ID && adapterHasResumeSessionArgs(row.command)) {
        const liveAgentSessionId = app.pty.get(String(sessionId))?.agentSessionId ?? null;
        if (liveAgentSessionId) {
          // `repoCwd`, not `sourceCwd` — #693's own fix exists because
          // `row.cwd` (sourceCwd) can be a PRIOR promote's worktree that no
          // longer exists on disk (a session promoted twice). `session export`
          // only needs a valid cwd to launch opencode from; the session id
          // it operates on is globally unique in the shared DB, so the
          // directory doesn't need to be the session's own. `repoCwd` is
          // the same guaranteed-to-exist root `resolveWorktreeCwd` above
          // already used to cut the new worktree.
          const transferResult = await transferOpencodeSession({
            sourceCwd: repoCwd,
            agentSessionId: liveAgentSessionId,
            targetCwd: worktreePath,
          });
          if (transferResult.transferred && transferResult.newSessionId) {
            resumeAgentSessionId = transferResult.newSessionId;
            transferSuccessNote =
              "Full conversation history was carried over — the new session is picking up right where you left off and is waiting for your next message.";
          } else {
            app.log.warn(
              { sessionId, reason: transferResult.reason },
              "opencode full-context transfer failed, promoting with the ordinary seed instead",
            );
            // Hermes review, PR #696 — "started with a summary instead" is
            // wrong when the caller supplied no seedPrompt at all (a plain
            // promote with no explicit seed): there's no summary in that
            // case, just a cold start. Word it to cover both.
            transferFailureWarning =
              seedPrompt !== undefined && seedPrompt.length > 0
                ? "Couldn't carry over the full conversation history — the new session started with your seed prompt instead."
                : "Couldn't carry over the full conversation history — the new session started fresh, with no prior context.";
          }
        }
      }

      // Never pass both `initialPrompt` and `seedPrompt`: for an adapter
      // with argv support, `initialPrompt` alone starts a real turn — also
      // setting `seedPrompt` would double-deliver the same text (e.g.
      // opencode would get it once via `--prompt` AND once via its
      // per-session instruction file; Claude Code once as the submitted turn
      // AND once as SessionStart `additionalContext`).
      //
      // Once history has been transferred, deliberately never deliver the
      // caller's seed (or a synthesized "continue where you left off" nudge)
      // as an `initialPrompt` argv turn. On opencode 1.18 that was a hard
      // limitation (`--prompt` paired with `--session`/`--continue` was
      // silently never submitted); opencode v2 now does submit it, but this
      // still isn't wanted: the resumed session's imported transcript is
      // already on screen and `transferSuccessNote` below tells the user it is
      // waiting for their next message — auto-submitting an extra turn on
      // every resumed promote would change that behaviour, not fix anything.
      //
      // A caller-supplied seedPrompt must NOT be silently discarded outright
      // though (Hermes review, PR #696) — it still has a live, resume-safe
      // channel: the context-only `seedPrompt` field below isn't the CLI
      // `--prompt` mechanism at all (for opencode it's a per-session
      // instruction file appended to the system prompt, per
      // hook-adapters/opencode.ts). Route the caller's seed through that
      // channel whenever an initial-prompt turn isn't being sent — which
      // includes the resumed-transfer case, not just adapters/commands with
      // no argv seed support at all. The resumed session's imported transcript
      // plus this extra context, together with `transferSuccessNote` in
      // `warnings` above, is the full acknowledgment; no separate synthesized
      // nudge is needed.
      const callerSeedPrompt =
        seedPrompt !== undefined && seedPrompt.length > 0 ? seedPrompt : undefined;
      const deliverAsInitialPrompt =
        !resumeAgentSessionId && callerSeedPrompt !== undefined && commandSupportsSeed(row.command);
      const effectiveSeedPrompt = deliverAsInitialPrompt ? callerSeedPrompt : undefined;
      const contextOnlySeedPrompt = !deliverAsInitialPrompt ? callerSeedPrompt : undefined;

      // Deliberately no `parentSessionId` — promote is a REPLACEMENT (this
      // creates the new session then kills `row` below), not a child. See
      // this file's own test asserting the promoted row's parentSessionId
      // stays null.
      const created = await createSessionRecord(app, {
        projectId: row.projectId,
        command: row.command,
        name: row.name ?? undefined,
        nameLocked: row.nameLocked,
        cwd: worktreePath,
        // Issue #1964 — the replacement owns the worktree this handler just
        // cut for it, so it is reclaimed when the session ends.
        ownedWorktree: { branch: resolvedWorktree.branch, repoCwd },
        // A promoted child relaunches with the constraints it had.
        background: row.parentSessionId !== null ? true : undefined,
        // #4628 — and with the GitHub access it had.
        githubRole: decideSessionGithubRole(app, row),
        // Issue #1958 — where the worktree was cut, so placement cannot move
        // the replacement away from its own `cwd`.
        hostId: srcHostId,
        placementReason: `promoted on ${srcHostId}, where its worktree was cut`,
        kind: row.kind,
        skipPermissions: row.skipPermissions ?? undefined,
        initialPrompt: effectiveSeedPrompt,
        // Issue #678 — passed straight through rather than stashed here
        // AFTER createSessionRecord returns (the previous call site, and
        // the actual race this issue is about): createSessionRecord now
        // stashes it BEFORE spawning the new session, so it's guaranteed
        // present by the time a hook-based agent's SessionStart fires, and
        // also reaches opencode's own spawn-time delivery channel. Used as
        // the context-only fallback whenever `initialPrompt` isn't being
        // sent — see this handler's own comment above for both when that's
        // "adapter/command has no argv seed support" and, since PR #696,
        // "a transfer succeeded, so --prompt would be silently dropped".
        seedPrompt: contextOnlySeedPrompt,
        resumeAgentSessionId,
        palette,
      });
      if (!created.ok) {
        // createSessionRecord's own spawn-failure rollback only fires for a
        // worktree IT created (its `worktree` intent param, unused here —
        // this route pre-resolves worktreePath itself, above, so cwd !==
        // params.cwd but `worktree` is undefined, and that guard never
        // fires). Without this, a failed spawn left the worktree AND its
        // branch on disk; a retry with the same (or default,
        // `mullion/session-<id>`) branch name then failed inside
        // `git worktree add -b` with "branch already exists" — surfacing as
        // the same generic "check that the base ref exists" the dialog
        // shows for a genuinely bad ref, with no way to tell the two apart.
        // Real try/catch (not `.catch(() => {})`, same footgun as
        // session-lifecycle.ts's own createSessionRecord catch block) —
        // RemoteBackend.removeWorktree/deleteBranch can throw synchronously.
        //
        // Hermes review, PR #680: removeWorktree alone only clears the
        // worktree DIRECTORY, never the branch (git-worktree.ts's own doc
        // comment — a worktree's branch is deliberately preserved for the
        // normal "→ done"/"→ failed" cleanup paths, which need it to
        // survive). Left un-deleted, a retry with the same explicit
        // branchName (or the default `mullion/session-<id>`) still failed
        // "branch already exists" even after this cleanup. Safe to force-
        // delete here specifically: `git worktree add -b` creates the
        // worktree and the branch atomically, and this only runs when the
        // very next step (spawn) failed — no agent, no commit, ever
        // touched it.
        // #2621 — the spawn may have landed, so "no agent, no commit ever
        // touched it" below does not hold: the promoted session can be live in
        // this worktree. Leave the worktree and branch for the caller to
        // re-check instead of deleting them.
        if (created.reason === "outcome-unknown") {
          // #2621 — name the kept session so the caller re-checks it rather
          // than blindly retrying into a second one.
          return reply.code(503).send({
            statusCode: 503,
            error: "Service Unavailable",
            message: unknownOutcomeText("the spawn", created.detail),
            sessionId: created.sessionId,
          });
        }
        const backend = resolveBackend(app, srcHostId);
        try {
          await removeCheckoutForced(app, {
            projectId: row.projectId,
            hostId: srcHostId,
            worktreePath,
            parentCwd: repoCwd,
          });
        } catch {
          // Best-effort: a leaked worktree directory is the cheaper failure.
        }
        try {
          await backend.deleteBranch(repoCwd, resolvedWorktree.branch, {
            force: true,
          });
        } catch {
          // Best-effort, same posture as removeWorktree above.
        }
        return reply.badGateway("Failed to spawn the promoted session");
      }

      // Collected as a non-fatal `warnings` entry on the 201 response (same
      // posture as the resolvePendingPromote block below, and Task Master's
      // own `initialPromptApplied` handling in task-claim.ts): a working
      // replacement session either way, just with a note that one
      // side-effect didn't land.
      const warnings: string[] = [];
      if (transferFailureWarning) warnings.push(transferFailureWarning);
      if (transferSuccessNote) warnings.push(transferSuccessNote);
      // Hermes review — a naive `created.initialPromptApplied === false`
      // check misses the WORST version-skew case: an old remote agent build
      // doesn't know the `initialPrompt` field exists at all, so Fastify's
      // default `removeAdditional` silently strips it from the spawn body
      // before the route handler ever runs — the response never includes
      // `initialPromptApplied` at all (`undefined`, not `false`), and the
      // promoted session lands idle with no warning, the exact symptom this
      // whole change fixes. `resolveSeedDelivered` (task-agent-resolve.ts,
      // the same helper task-claim.ts's claim/retry/review spawns already
      // use for this) treats both `undefined` and `false` as undelivered
      // for a remote host, while returning `true` unconditionally for a
      // local host (same build as this route, so no version-skew risk to
      // begin with) regardless of what `initialPromptApplied` says.
      const seedDelivered = resolveSeedDelivered(
        deliverAsInitialPrompt,
        srcHostId,
        created.initialPromptApplied,
      );
      if (deliverAsInitialPrompt && !seedDelivered) {
        warnings.push(
          "The promoted session is running, but its seed prompt could not be submitted as a first turn — it may be sitting idle until you send it a message.",
        );
      }

      // Issue #679 — the new session already exists and is running by this
      // point; a failure here (a remote host that's unreachable or rejects
      // the request) must not turn a genuinely successful promote into a
      // bare 500, and must not skip killing the source session below either
      // — resolvePendingPromote only clears the agent's own blocked
      // `promote_request` MCP tool call, an entirely separate concern from
      // whether the promote itself succeeded. Same HostRequestError-vs-
      // everything-else log split as session-lifecycle.ts's own
      // logPreviewWorktreeHostError — a rejection means the agent is up and
      // said no (persistent), unlike an unreachable host (possibly
      // transient).
      try {
        await resolveBackend(app, srcHostId).resolvePendingPromote(String(sessionId), {
          decision: "accepted",
          worktreePath,
          newSessionId: created.row.id,
        });
      } catch (err) {
        if (err instanceof HostRequestError) {
          app.log.warn(
            { hostId: srcHostId, sessionId, err },
            "resolvePendingPromote: host rejected the request",
          );
        } else {
          app.log.warn(
            { hostId: srcHostId, sessionId, err },
            "resolvePendingPromote: host unreachable",
          );
        }
        warnings.push(
          unknownOutcomeMessage(err)
            ? `The promoted session is running, but ${unknownOutcomeText("resolving the source session's pending promote request", slowHostDetail(err))}`
            : "The promoted session is running, but the source session's pending promote request could not be resolved on its host.",
        );
      }

      // Explicit "detach" (the default): this is the replacement's own
      // source session, which never has parentSessionId set (a promoted
      // row keeps no lineage of its own), so cascade has nothing to act on
      // here regardless — spelled out for clarity, not because it changes
      // behavior. Always runs, even when resolvePendingPromote above failed
      // — see this block's own comment for why the two are independent.
      await killSession(app, sessionId, "detach");

      reply.code(201);
      const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
      // Issue #1722 / roadmap 8.8 — the SESSION's host: the row exists, so
      // its live status has to come from the host it runs on (the same
      // rule task-claim.ts's post-spawn read follows).
      const liveStatus = await withLiveStatus(
        app,
        created.row,
        idleThresholdMs,
        resolveSessionHostId(app, created.row),
      );
      return warnings.length > 0 ? { ...liveStatus, warnings } : liveStatus;
    } finally {
      promoting.delete(sessionId);
    }
  };
  app.post<{ Params: { id: string }; Body: PromoteSessionBody }>(
    "/api/sessions/:id/promote",
    { schema: promoteSessionSchema },
    (request, reply) => withHostSteps(() => promoteHandler(request, reply)),
  );

  // Declines a pending agent-triggered promote request without creating
  // anything — the model's `promote_to_worktree` MCP tool call unblocks with
  // a "declined" result and the agent continues on the main checkout.
  app.post<{ Params: { id: string }; Body: DeclinePromoteBody }>(
    "/api/sessions/:id/promote/decline",
    { schema: declinePromoteSchema },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();

      // Issue #1722 / roadmap 8.8 — the SESSION's host, not its
      // project's: a session may live on a host of its own (placement),
      // and this operation is about the session.
      const hostId = resolveSessionHostId(app, row);
      let ok: boolean;
      try {
        ok = await resolveBackend(app, hostId).resolvePendingPromote(String(sessionId), {
          decision: "declined",
          reason: request.body.reason,
        });
      } catch (err) {
        app.log.error({ err, sessionId, hostId }, "promote decline failed to reach host");
        return reply.badGateway(unknownOutcomeMessage(err) ?? "Failed to deliver decision to host");
      }
      if (!ok) return reply.conflict("No promote request is currently pending for this session");
      reply.code(204);
    },
  );

  app.patch<{ Params: { id: string }; Body: RenameSessionBody }>(
    "/api/sessions/:id",
    { schema: renameSessionSchema },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

      const { name, watchPr } = request.body;
      let updated: ReturnType<typeof renameSessionRow>;
      let watchResult = "ok" as ReturnType<typeof setSessionWatchPr>;
      try {
        // One transaction: a rename that 409s must not leave the watch flag changed.
        app.db.transaction((tx) => {
          // #3982 — a Task Master session's own loop handles its PR.
          if (watchPr !== undefined) watchResult = setSessionWatchPr(tx, sessionId, watchPr);
          if (watchResult !== "ok") return;
          // renameSessionRow pins the title against live OSC title updates
          // (issue #69) — only an explicit rename through this route does; a
          // launch-time name pattern (CommandPalette) never does.
          updated =
            name === undefined
              ? getSessionRow(tx, sessionId)
              : renameSessionRow(tx, sessionId, name);
        });
      } catch (err) {
        // Issue #1255 — this route wasn't in scope for #1223's DB-level
        // guard (sessions_stack_identity_unique, schema.ts), so a rename
        // that lands an active `kind: "dock"` session on an already-active
        // `docker-stack:<x>` name hit this raw UNIQUE violation uncaught,
        // surfacing as a generic 500 instead of a clean 409. Matches
        // createSessionRecord's own detection (session-lifecycle.ts) — that
        // index is the ONLY unique constraint on `sessions`, so any other
        // SqliteError is unrelated and must keep propagating unchanged.
        if (err instanceof BetterSqlite3.SqliteError && err.code === "SQLITE_CONSTRAINT_UNIQUE") {
          return reply.conflict("Another active session already uses that name for this project");
        }
        throw err;
      }
      if (watchResult === "missing") return reply.notFound();
      if (watchResult === "task") {
        return reply.conflict("A Task Master session cannot watch its pull request");
      }
      if (watchPr === false) cancelPrWatch(app, sessionId);
      if (!updated) return reply.notFound();
      const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
      // Issue #1722 / roadmap 8.8 — the SESSION's host, not its project's
      // (see the comment on the sibling route).
      const hostId = resolveSessionHostId(app, updated);
      return withLiveStatus(app, updated, idleThresholdMs, hostId);
    },
  );

  // Issue #178 — delivers a human decision to a pending review gate, routed
  // (via resolveBackend, same as terminate/uploadImage) to whichever host
  // actually holds the open hook connection. 409, not 404/500, when nothing
  // is pending: the session and its host are both perfectly valid, there's
  // just no gate left to answer (already resolved, timed out, or the
  // connection died — see hooks.ts's resolvePendingGate).
  app.post<{ Params: { id: string }; Body: ReviewGateBody }>(
    "/api/sessions/:id/review-gate",
    { schema: reviewGateSchema },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();

      // Issue #1722 / roadmap 8.8 — the SESSION's host, not its
      // project's: a session may live on a host of its own (placement),
      // and this operation is about the session.
      const hostId = resolveSessionHostId(app, row);
      const { decision, reason, gateId } = request.body;
      let ok: boolean;
      try {
        ok = await resolveBackend(app, hostId).resolveReviewGate(
          String(sessionId),
          gateId,
          decision,
          reason,
        );
      } catch (err) {
        app.log.error({ err, sessionId, hostId }, "review-gate decision failed to reach host");
        const unknown = unknownOutcomeMessage(err);
        return reply.badGateway(unknown ?? "Failed to deliver decision to host");
      }
      if (!ok) return reply.conflict("No review is currently pending for this session");
      reply.code(204);
    },
  );

  // Issue #404 — accepts a plain session's detected dev-server offer: wires
  // the ALREADY-RUNNING server into the project's preview rather than
  // spawning a second copy of it (see the design note in the linked issue —
  // a `kind: "dock"` session running the same dock-control command would
  // collide on the port). Local-only by construction: detection
  // (PtyManager.sweepDevServerDetection) only ever runs for sessions this
  // process's own app.pty tracks, i.e. a local-hosted project's session —
  // app.pty.get() below simply won't find anything for a remote one.
  app.post<{ Params: { id: string }; Body: DevServerActionBody }>(
    "/api/sessions/:id/dev-server/accept",
    { schema: devServerActionSchema },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();

      const { port } = request.body;
      // Validated BEFORE acceptDevServerPort mutates any state: the schema's
      // `^\d{1,5}$` pattern lets "0" and "99999" through (parseDevServerPort
      // itself can capture "0" from a malformed banner), both of which fail
      // isValidDevServerUrl's 1-65535 range check — catching that here,
      // ahead of the session-state mutation and event emission below, keeps
      // a rejected request from ALSO silently clearing the session's
      // pendingDevServerPort (which would otherwise let a corrupt/edge-case
      // port slip through with no way to retry the accept for a real one).
      if (!isValidDevServerUrl(port)) return reply.badRequest("Invalid port");

      const accepted = app.pty.acceptDevServerPort(String(sessionId), port);
      if (!accepted) {
        return reply.conflict("No pending dev-server offer for this port on this session");
      }

      // The bare port, not a full URL — the canonical minimal form
      // isValidDevServerUrl/the manual PATCH /api/projects path both accept
      // (schema.ts's devServerUrl doc comment).
      //
      // Guarded on devServerUrl still being null: eligibility for detection
      // is per-PROJECT (findEligibleDevServerSessions filters on
      // devServerUrl IS NULL), but dedup/offer state is per-SESSION — a
      // project with two plain sessions (e.g. two dev servers in a
      // monorepo) can have both independently latch a pending offer before
      // either is accepted. Without this guard, accepting the second
      // offer after the first already won would silently overwrite the
      // project's devServerUrl out from under it. Zero affected rows means
      // some other accept already set it first — a 409 lets the frontend
      // tell the user their sibling offer is now stale, rather than
      // silently swapping the port on them.
      const updated = setProjectDevServerUrlIfUnset(app.db, row.projectId, port);
      if (!updated) {
        return reply.conflict(
          "This project's devServerUrl was already set by another accepted offer",
        );
      }

      // Previews are an opt-in feature (PREVIEW_BASE_HOST unset registers no
      // /api/previews routes at all — see routes/previews.ts) — a no-op here
      // for that half, never an error, while the devServerUrl patch above
      // still lands regardless.
      const preview =
        app.config.PREVIEW_BASE_HOST.trim() === ""
          ? null
          : // Issue #2007 — the accepting session is the one serving this dev
            // server, so it is the session the preview's branch follows.
            getOrCreateProjectPreview(app, row.projectId, sessionId);
      return { devServerUrl: port, preview };
    },
  );

  app.post<{ Params: { id: string }; Body: DevServerActionBody }>(
    "/api/sessions/:id/dev-server/dismiss",
    { schema: devServerActionSchema },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();

      const { port } = request.body;
      const dismissed = app.pty.dismissDevServerPort(String(sessionId), port);
      if (!dismissed) {
        return reply.conflict("No pending dev-server offer for this port on this session");
      }
      reply.code(204);
    },
  );

  // Issue #1430 — the explicit "acknowledge" action every read call site
  // (NotificationBell's row open/Mark read/Read all/Dismiss, phone sheet
  // equivalents) fires alongside markSessionRead/markEventSeen. Issue #1472
  // — routed (via resolveBackend, same as review-gate/promote above) to
  // whichever host actually tracks this session's live PtyManager state,
  // rather than always reaching into this process's own app.pty; a
  // remote-hosted session's row still exists here (shared across hosts) and
  // passes the 404 check below, so acking it always used to silently no-op
  // as a 409 indistinguishable from "genuinely still blocked" — see
  // PtyManager.acknowledgeAttention's own doc comment. A transport/host
  // failure (including a 404 from an agent whose build predates this
  // route — version skew) maps to a 502, the same posture the review-gate
  // route above already uses.
  app.post<{ Params: { id: string } }>(
    "/api/sessions/:id/attention/ack",
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();

      // Issue #1722 / roadmap 8.8 — the SESSION's host, not its
      // project's: a session may live on a host of its own (placement),
      // and this operation is about the session.
      const hostId = resolveSessionHostId(app, row);
      let acked: boolean;
      try {
        acked = await resolveBackend(app, hostId).acknowledgeAttention(String(sessionId));
      } catch (err) {
        app.log.error({ err, sessionId, hostId }, "attention ack failed to reach host");
        const unknown = unknownOutcomeMessage(err);
        return reply.badGateway(unknown ?? "Failed to deliver acknowledgement to host");
      }
      if (!acked) {
        // Either a blocking kind is still pending on the owning host (its
        // own dedicated resolve route — review-gate/promote/permission/
        // plan/elicitation-question — is what this session actually
        // needs), or the owning host doesn't track the session at all
        // (e.g. a restart before reattach) — both collapse to the same
        // "can't ack right now" response; the caller has no way to
        // distinguish them further.
        return reply.conflict("Attention can't be acknowledged for this session right now");
      }
      reply.code(204);
    },
  );

  // Issue #68: a pasted/attached image can't travel the terminal's own byte
  // stream (no Sixel/Kitty/iTerm2 support, and the CLI in the PTY couldn't
  // read inline image bytes off stdin even if it could parse them) — this
  // takes the image over an ordinary HTTP request instead, writes it under
  // the session's own cwd (on whichever host actually runs its CLI — see
  // resolveBackend/uploadImage), and returns that path for the frontend to
  // inject into the terminal exactly like a paste. Scoped to this plugin's
  // own encapsulated context, so it never affects how any other route file
  // parses its own request bodies.
  app.addContentTypeParser(/^image\//, { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });
  // Generic-file mode (drag & drop of any file type): the body is the raw
  // file, the original name travels in the X-Upload-Filename header.
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer" },
    (_req, body, done) => {
      done(null, body);
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/sessions/:id/uploads",
    { ...UPLOAD_RATE_LIMIT, bodyLimit: MAX_UPLOAD_BYTES },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

      const row = getSessionRow(app.db, sessionId);
      if (!row) return reply.notFound();
      const project = getProjectRow(app.db, row.projectId);
      if (!project) return reply.notFound();

      // Hermes review (PR #106): a bare exact-key match against the raw
      // header would 400 a real image whose Content-Type happens to carry a
      // `; charset=...` (or other) parameter — browsers send bare blob
      // types today, but stripping params costs nothing and removes the
      // footgun.
      const rawContentType = request.headers["content-type"];
      const mime = rawContentType?.split(";")[0]?.trim();
      const isGenericFile = mime === "application/octet-stream";
      if (!mime || (!isGenericFile && !extensionForMime(mime))) {
        return reply.badRequest(`Unsupported upload type: ${rawContentType ?? "(missing)"}`);
      }
      if (!Buffer.isBuffer(request.body)) return reply.badRequest("expected a raw file body");
      let fileName = "file";
      if (isGenericFile) {
        const rawName = request.headers["x-upload-filename"];
        try {
          // A present-but-empty header decodes to "", which the agent route
          // would reject as a missing name — normalise so local and remote
          // hosts behave the same.
          if (typeof rawName === "string") fileName = decodeURIComponent(rawName) || "file";
        } catch {
          return reply.badRequest("Invalid X-Upload-Filename header");
        }
      }
      // Content check, not just Content-Type: rejects a body whose actual
      // leading bytes don't match the claimed image format — a client can't
      // smuggle arbitrary content onto disk under an image mime type.
      if (!isGenericFile && !matchesMagicBytes(request.body, mime)) {
        return reply.code(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "File content does not match the declared image type",
          code: "UPLOAD_IMAGE_MISMATCH",
        });
      }

      try {
        // Issue #1722 / roadmap 8.8 — the SESSION's host: the upload writes
        // into the SESSION's cwd, and that path is on the host the session
        // runs on.
        const hostId = resolveSessionHostId(app, row);
        const backend = resolveBackend(app, hostId);
        // The session's directory ON ITS host: a session placed on another
        // host has no row cwd, and the project's own path doesn't exist there.
        const cwd = sessionCwdOnHost(app, row, project, hostId);
        if (cwd === null) {
          return reply.conflict(`The project has no path on host ${hostId}`);
        }
        return isGenericFile
          ? await backend.uploadFile(cwd, request.body, fileName)
          : await backend.uploadImage(cwd, request.body, mime);
      } catch (err) {
        // Same posture as createSessionRecord's own spawn-rollback catch
        // (session-lifecycle.ts, reached via POST /api/sessions): an
        // unreachable host or an agent-side rejection is a gateway
        // failure, never a 500 — there's no row here to roll back.
        app.log.error(
          { err, sessionId, hostId: resolveSessionHostId(app, row) },
          "session file upload failed",
        );
        const unknownUpload = unknownOutcomeMessage(err);
        if (unknownUpload) return reply.badGateway(unknownUpload);
        // The local backend tags an unusable `.mullion-uploads` (symlink/file)
        // with statusCode 409 — surface that as the client-visible conflict.
        if ((err as { statusCode?: number }).statusCode === 409) {
          return reply.conflict((err as Error).message);
        }
        // An agent that predates generic uploads only registers an `image/*`
        // body parser, so it answers a generic upload with 415 — name that
        // instead of a bare 502. (404 is deliberately not matched: a current
        // agent can 404 for unrelated reasons.)
        if (isGenericFile && err instanceof HostRequestError && err.statusCode === 415) {
          return reply.code(502).send({
            statusCode: 502,
            error: "Bad Gateway",
            message:
              "The Mullion agent on this host is too old for non-image uploads — update it and retry",
            code: "UPLOAD_AGENT_OUTDATED",
          });
        }
        return reply.badGateway("Failed to upload file to host");
      }
    },
  );

  // Phase 3, issue #182 — returns the browser pane(s) a session is bound to
  // (recorded by routes/browser.ts's attachSocketToBrowser on each
  // /ws/browser/:sessionId connect). Empty array is the common case: most
  // sessions never open a browser pane.
  app.get<{ Params: { id: string } }>("/api/sessions/:id/browser", async (request, reply) => {
    const sessionId = Number(request.params.id);
    if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

    const row = getSessionRow(app.db, sessionId);
    if (!row) return reply.notFound();

    return listSessionBrowserBindings(app, sessionId);
  });

  // #3373 — the Browser pane's "open in the other one" button. Both are
  // read-only translations (services/browser-handoff.ts): neither binds nor
  // launches the session's browser. `slug` names one of the project's
  // previews (none: the checkout's dev server), never an iframe address, so
  // the preview proxy's token never reaches here.
  app.get<{ Params: { id: string }; Querystring: { slug?: string } }>(
    "/api/sessions/:id/browser/address-for-preview",
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
      const slug = typeof request.query.slug === "string" ? request.query.slug : undefined;
      const result = await addressForAgent(app, sessionId, slug || undefined);
      if (!result) return reply.notFound();
      return result;
    },
  );

  // A POST, though it changes nothing: the agent's page address goes in the
  // body, so it stays out of the request log (it can carry an OAuth code or a
  // session parameter).
  app.post<{ Params: { id: string }; Body: { url?: unknown } | undefined }>(
    "/api/sessions/:id/browser/preview-for-address",
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");
      const url = typeof request.body?.url === "string" ? request.body.url : "";
      if (!url) return reply.badRequest("url is required");
      const result = await previewForAddress(app, sessionId, url);
      if (!result) return reply.notFound();
      return result;
    },
  );

  // Unbinds the session's browser so the next attach or automation call
  // resolves its current host and checkout afresh — the way out of a binding
  // that reports "unavailable" (its worktree was deleted, its host went away).
  // Closes the target's browser when no other session uses it.
  app.delete<{ Params: { id: string } }>("/api/sessions/:id/browser", async (request, reply) => {
    const sessionId = Number(request.params.id);
    if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

    const row = getSessionRow(app.db, sessionId);
    if (!row) return reply.notFound();

    const had = listSessionBrowserBindings(app, sessionId).length;
    closeSessionBrowserBindings(app, sessionId);
    return { ok: true, unbound: had };
  });

  // Fully ends the session (attach-client, dtach master, and the program
  // itself — see PtyManager.terminate()) and marks the row killed rather
  // than deleting it, so it still shows in history/list. A killed session
  // can never be re-attached (terminal.ts's preValidation rejects it), so
  // leaving the master running would just orphan it forever.
  //
  // Phase 5 (Track B, issue #196 5.6) — `?cascade=detach|kill` (default
  // detach), NOT a request body: sessions.kill (control-socket.ts) proxies
  // this exact route via app.inject(), and a DELETE-with-body is awkward to
  // carry through that path — a querystring works identically from both
  // REST and the socket.
  app.delete<{ Params: { id: string }; Querystring: { cascade?: "detach" | "kill" } }>(
    "/api/sessions/:id",
    { schema: deleteSessionSchema },
    async (request, reply) => {
      const sessionId = Number(request.params.id);
      if (!Number.isInteger(sessionId)) return reply.badRequest("Invalid session id");

      const cascade = request.query.cascade ?? "detach";
      // The access log only has the URL; record who asked so a session that
      // "exited on its own" can be told apart from a UI/CLI/agent close.
      // Logged before the await so a hung or throwing kill still leaves a
      // record of the request; the outcome line below adds whether it existed.
      const caller = {
        sessionId,
        cascade,
        via: isControlSocketRequest(request.headers) ? "control-socket" : "http",
        userAgent: request.headers["user-agent"],
        referer: request.headers.referer,
      };
      request.log.info(caller, "session delete requested");
      const updated = await killSession(app, sessionId, cascade);
      request.log.info({ ...caller, found: Boolean(updated) }, "session delete finished");
      if (!updated) return reply.notFound();

      reply.code(204);
    },
  );
}

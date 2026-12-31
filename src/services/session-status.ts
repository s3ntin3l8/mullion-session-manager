// Derives ONE rich session status from the two axes PRs #300/#301's hook
// layer already track separately, plus the DB's own liveness intent:
//
//   - liveness: the DB row's own `status` column ("active"/"killed"/
//     "exited") merged with whether PtyManager's in-memory map currently
//     sees the process alive — see AGENTS.md's "non-obvious session model" note: the
//     DB row records intent (has this been explicitly killed?), live process
//     state lives only in PtyManager's map, and callers merge the two rather
//     than trusting either alone.
//   - agent activity: SessionInfo's hook-derived state (permissionState,
//     planState, gateState, promoteState, errorState, the newer compact/
//     subagent/elicitation fields, the `finished` latch, and the
//     byte-heuristic `attention` flag as the lowest-confidence fallback).
//
// Pure, no I/O — same testability posture as attention-detect.ts. Called at
// the route layer, where the two axes are already merged (see
// session-live-info.ts's withLiveInfo/buildLiveInfo), NOT inside
// PtyManager.toInfo(): the Session class has no notion of the DB's kill/exit
// intent, only of whether its own in-memory ptyProcess handle is alive right
// now — deriving the FULL status needs both.
//
// The backend derives; the frontend only presents (see
// frontend/src/sessionStatus.ts's STATUS_PRESENTATION table) — this is what
// stops the twelve-and-growing parallel status enums the pre-existing code
// already had from growing a thirteenth ad-hoc precedence chain on the
// frontend.

import type { SessionInfo } from "./pty-manager.js";
import type { ToolInFlight } from "./session-types.js";
import { collapseAndTruncate } from "./terminal-text.js";
// SessionStatus/SessionSeverity now physically live in src/shared/types.ts
// (they're hand-mirrored 1:1 on the frontend — see frontend/src/api.ts's own
// re-export). Re-exported below so every existing backend importer of this
// module keeps working unchanged. See that file for the members' own doc
// comments.
import type { SessionStatus, SessionSeverity } from "../shared/types.js";

export type { SessionStatus, SessionSeverity };

// Assigning this object literal directly to a `Record<SessionStatus, ...>`-
// typed const makes it exhaustive at the type level, same technique
// session-live-info.ts's `LiveInfoKey`/`buildLiveInfo` use: a `SessionStatus`
// added above without a matching entry here fails `make typecheck` instead
// of leaving a status with an undefined severity at runtime.
const SEVERITY_BY_STATUS: Record<SessionStatus, SessionSeverity> = {
  exited: "gone",
  // Issue #1727 — a session on a host that did not answer. "dormant", NOT
  // "gone": the work may well still be running on that machine — a sleeping
  // laptop is the normal case, and reporting it as gone would tell the user
  // their session died when it did not.
  suspended: "dormant",
  awaiting_permission: "blocked",
  awaiting_plan: "blocked",
  awaiting_review_gate: "blocked",
  awaiting_promote: "blocked",
  awaiting_question: "blocked",
  awaiting_elicitation: "blocked",
  rate_limited: "waiting",
  api_error: "failed",
  tool_failure: "failed",
  finished: "done",
  needs_input: "waiting",
  compacting: "busy",
  subagent: "busy",
  background: "busy",
  working: "busy",
  idle: "dormant",
};

/** Every SessionStatus / SessionSeverity as runtime values, for validating a
 * caller-supplied status filter (sessions.wait's `until`). Derived from the
 * exhaustive map above, so a new status is picked up automatically. */
export const SESSION_STATUSES = Object.keys(SEVERITY_BY_STATUS) as SessionStatus[];
export const SESSION_SEVERITIES = [...new Set(Object.values(SEVERITY_BY_STATUS))];

// Severities that mean "put this in front of the user" — drives the tab-
// title/favicon badge count and the notification-surface's default gate
// (see the plan doc's §1/§3.2). Deliberately does NOT include "busy": a
// session that's merely working, compacting, or running a subagent isn't
// waiting on anyone.
export const ATTENTION_SEVERITIES = new Set<SessionSeverity>([
  "failed",
  "blocked",
  "done",
  "waiting",
]);

export interface DerivedSessionStatus {
  status: SessionStatus;
  severity: SessionSeverity;
  /** A short, human-facing detail string (error category, exit reason,
   * subagent count, the byte-signal kind that triggered `needs_input`, ...),
   * or null when the status needs none. */
  detail: string | null;
  attentionRequired: boolean;
}

// A tab badge / sidebar row is a glanceable label, not a log line — most
// `detail` sources (an error category, an exit reason, a subagent count)
// are already short, so 48 chars is plenty and keeps every surface that
// doesn't opt into LONG_DETAIL_STATUSES below safely glanceable.
const STATUS_DETAIL_MAX_CHARS = 48;

// Issue #1227 — `awaiting_review_gate`'s `gatePrompt` and
// `awaiting_promote`'s `promoteSummary` are the two detail sources actually
// meant to be read in full by a surface with room for it (Sidebar.tsx's
// status label, TaskDetail.tsx's attention banner — see frontend/src/
// sessionStatus.ts's compact/verbose `formatStatusLabel` split), so they get
// a longer cap instead of the default 48. 200 mirrors forwarder-core.mjs's
// own `GATE_PROMPT_MAX_CHARS` — the cap already applied to `gatePrompt`
// upstream, before it ever reaches here — so this is a ceiling that matches
// the longest value either field can actually carry, not an arbitrary
// second number to keep in sync.
const LONG_DETAIL_MAX_CHARS = 200;
const LONG_DETAIL_STATUSES = new Set<SessionStatus>(["awaiting_review_gate", "awaiting_promote"]);

function truncateDetail(status: SessionStatus, detail: string | null): string | null {
  if (detail === null) return null;
  // The actual normalize/truncate work (whitespace-collapse before
  // truncating, then a code-point- not UTF-16-code-unit-safe cut — see
  // Hermes review, PR #1285, for why both of those matter for a free-form
  // gatePrompt/promoteSummary) now lives in terminal-text.ts's
  // collapseAndTruncate, issue #1228's near-identical text helper. This is
  // just the SessionStatus-keyed `max` lookup on top of it (issue #1294).
  const max = LONG_DETAIL_STATUSES.has(status) ? LONG_DETAIL_MAX_CHARS : STATUS_DETAIL_MAX_CHARS;
  return collapseAndTruncate(detail, max);
}

function make(status: SessionStatus, detail: string | null = null): DerivedSessionStatus {
  const severity = SEVERITY_BY_STATUS[status];
  return {
    status,
    severity,
    detail: truncateDetail(status, detail),
    attentionRequired: ATTENTION_SEVERITIES.has(severity),
  };
}

// Combines both when present rather than picking one — a session that
// crashed with a reason AND an exit code should show both, not silently
// drop the exit code just because a reason string also happened to be
// available (Hermes review, PR #316).
function formatExitedDetail(endedReason: string | null, exitCode: number | null): string | null {
  if (endedReason && exitCode !== null) return `${endedReason} (exit code ${exitCode})`;
  if (endedReason) return endedReason;
  if (exitCode !== null) return `exit code ${exitCode}`;
  return null;
}

// "running Bash, 8m". The name is cut first so a long MCP tool name can't
// push the elapsed time past the detail cap.
function formatToolInFlight(running: ToolInFlight, now: number): string {
  const seconds = Math.max(0, Math.round((now - running.startedAt) / 1000));
  const elapsed = seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
  return `running ${collapseAndTruncate(running.tool, 30)}, ${elapsed}`;
}

export interface DeriveSessionStatusInput {
  /** The DB row's own `status` column — records intent, not live process
   * state. See this module's header comment and CLAUDE.md. */
  dbStatus: "active" | "killed" | "exited";
  /**
   * Whether the host this session lives on ANSWERED — issue #1727.
   *
   * `false` means the host was unreachable, so nothing about the session
   * itself could be established. It is OPTIONAL and defaults to "reachable",
   * so the call sites that never talk to a remote host (the reconciler, the
   * attention tracker) keep today's behaviour without knowing this field
   * exists.
   */
  hostReachable?: boolean;
  /**
   * Issue #2010 — set (to the HTTP status) when the host ANSWERED with an
   * error rather than not answering: its rate limit (429), a stale or
   * revoked agent token (401/403). Only read when `hostReachable === false`;
   * the session is still `suspended` (nothing about it could be observed),
   * but the detail must not say the host is unreachable when it is up.
   */
  hostRefusedStatus?: number;
  /**
   * Set when the read failed because the host was saturated (outbound channel
   * concurrency cap reached). Only read when `hostReachable === false`; the
   * session is still `suspended` (nothing about it could be observed), but
   * the detail says the host was busy rather than unreachable or refusing.
   */
  hostBusy?: boolean;
  /** The clock a running tool's elapsed time is measured against. */
  now?: number;
  info: Pick<
    SessionInfo,
    | "activity"
    | "attention"
    | "attentionKind"
    | "permissionState"
    | "planState"
    | "gateState"
    | "gatePrompt"
    | "promoteState"
    | "promoteSummary"
    | "elicitationState"
    | "elicitationServer"
    | "questionState"
    | "questionHeader"
    | "errorState"
    | "errorDetail"
    | "endedReason"
    | "exitCode"
    | "toolInFlight"
    | "compactState"
    | "subagentCount"
    | "lastTurnEndedAt"
    | "outstandingBackgroundTasks"
  >;
}

// Idle/no-signal defaults for `DeriveSessionStatusInput["info"]` — a
// narrower sibling of session-live-info.ts's own `buildLiveInfo`, which
// defaults the FULL `SessionInfo` (browserUrl, gatePrompt, previewBranch,
// ...) for the REST session-row response; this one only needs to satisfy
// the specific fields `deriveSessionStatus` reads. Lives here rather than
// being duplicated at each call site for the same reason `buildLiveInfo`
// assigns its object literal directly to a `Pick<...>`-typed const: a field
// added to `DeriveSessionStatusInput["info"]` without a matching default
// here is a `make typecheck` failure, not a silently-undefined field for a
// caller (like task-reconciler.ts's background poller) that never went
// through session-live-info.ts's own merge path.
export function defaultDeriveStatusInfo(
  info: SessionInfo | null | undefined,
): DeriveSessionStatusInput["info"] {
  return {
    activity: info?.activity ?? "idle",
    attention: info?.attention ?? false,
    attentionKind: info?.attentionKind ?? null,
    permissionState: info?.permissionState ?? "idle",
    planState: info?.planState ?? "idle",
    gateState: info?.gateState ?? "idle",
    gatePrompt: info?.gatePrompt ?? null,
    promoteState: info?.promoteState ?? "idle",
    promoteSummary: info?.promoteSummary ?? null,
    elicitationState: info?.elicitationState ?? "idle",
    elicitationServer: info?.elicitationServer ?? null,
    questionState: info?.questionState ?? "idle",
    questionHeader: info?.questionHeader ?? null,
    errorState: info?.errorState ?? "idle",
    errorDetail: info?.errorDetail ?? null,
    endedReason: info?.endedReason ?? null,
    exitCode: info?.exitCode ?? null,
    toolInFlight: info?.toolInFlight ?? null,
    compactState: info?.compactState ?? "idle",
    subagentCount: info?.subagentCount ?? 0,
    lastTurnEndedAt: info?.lastTurnEndedAt ?? null,
    outstandingBackgroundTasks: info?.outstandingBackgroundTasks ?? [],
  };
}

/** Whether the session's turn ended on an API error, a usage limit included. */
export function turnEndedOnApiError(status: SessionStatus): boolean {
  return status === "api_error" || status === "rate_limited";
}

/**
 * The single derivation point for a session's rich status. Precedence is the
 * `SessionStatus` union's own declaration order above (top-first) — every
 * "the agent is blocked pending a human decision" state outranks the
 * softer, guessed `needs_input`, which itself outranks the busy/idle
 * fallbacks. See the plan doc's "Precedence, release paths, staleness" table
 * for the release rule that clears each of these on the caller side
 * (pty-manager.ts's emitHookEvent/write()).
 */
export function deriveSessionStatus({
  dbStatus,
  hostReachable,
  hostRefusedStatus,
  hostBusy,
  info,
  now = Date.now(),
}: DeriveSessionStatusInput): DerivedSessionStatus {
  // --- Liveness axis wins outright: dbStatus is the DB row's own recorded
  // INTENT (has this been explicitly killed, or did the reconciler catch it
  // exiting on its own?), and a gone process outranks every agent-activity
  // signal, hook-derived or not — a stale "awaiting_permission" from a
  // session that has since crashed or been killed shouldn't outrank
  // "exited". Unifies Sidebar.tsx's and kanban.ts's previously-inconsistent
  // handling of "killed" (kanban.ts's columnForSession treated it as
  // exited; Sidebar.tsx's own status-dot precedence checked only
  // `status === "exited"` and fell through to activity-based rendering for
  // "killed" — one of the "twelve enums disagreeing" gaps this module
  // exists to close).
  //
  // Deliberately does NOT also fall back to `!info.alive` here, even though
  // `info.alive` is the live PtyManager map's own signal of whether this
  // process is currently tracking the session: `dbStatus: "active"` +
  // `alive: false` is the ordinary, ambiguous "not (re)attached in THIS
  // process yet" case — e.g. every single session immediately after a
  // backend restart/redeploy, before the terminal WS reattaches or the 30s
  // reconciler sweep runs (see AGENTS.md's "non-obvious session model" note
  // on routes merging the two rather than trusting the DB column alone).
  // Treating that as "exited" would flash every session on the board as
  // gone on every restart — a real regression, not a fix. Sessions in that
  // ambiguous state instead fall through to the agent-activity checks
  // below with their idle/no-signal defaults, same behavior as before this
  // module existed.
  if (dbStatus === "killed" || dbStatus === "exited") {
    return make("exited", formatExitedDetail(info.endedReason, info.exitCode));
  }

  // --- The host did not answer (issue #1727) ---
  //
  // AFTER the liveness axis above, on purpose: a session that was killed or
  // exited BEFORE its host went away is still exited — the host being
  // unreachable says nothing about a session that is already over.
  //
  // Before every agent-activity check below, on purpose too: with an
  // unreachable host there IS no agent activity to report (nothing was
  // observed), so the idle/no-signal defaults would render a sleeping
  // laptop's session as "Idle" — indistinguishable from a session that is
  // genuinely idle and alive. That is the lie this status exists to stop.
  //
  // It is deliberately NOT "exited": the work may still be running on that
  // machine. The backend cannot tell a sleeping host from an unreachable
  // one, so the detail says what is actually knowable.
  if (hostReachable === false) {
    return make(
      "suspended",
      hostBusy
        ? "host busy — may still be running"
        : hostRefusedStatus === undefined
          ? "host unreachable — may still be running"
          : `host rejected the request (HTTP ${hostRefusedStatus})`,
    );
  }

  // --- Agent-activity axis, in precedence order. ---
  //
  // The five `awaiting_*` checks run BEFORE the error checks below: all five
  // are live, unambiguous "a human needs to make a decision right now"
  // states, and none of them get an automatic release path the way
  // `tool_failure` does (see that check's own comment) — outranking a
  // possibly-stale error is the only way a real pending prompt doesn't get
  // hidden behind it.
  // `awaiting_permission`/`awaiting_plan` have no per-instance detail source
  // on SessionInfo (a permission/plan request carries no short summary
  // field the way a gate prompt or promote summary does) — these two stay
  // `detail: null`, same as before this issue.
  if (info.permissionState === "pending") return make("awaiting_permission");
  if (info.planState === "pending") return make("awaiting_plan");
  if (info.gateState === "waiting") return make("awaiting_review_gate", info.gatePrompt);
  if (info.promoteState === "pending") return make("awaiting_promote", info.promoteSummary);
  if (info.questionState === "pending") return make("awaiting_question", info.questionHeader);
  if (info.elicitationState === "pending") {
    return make("awaiting_elicitation", info.elicitationServer);
  }
  // #4198 — a usage limit is not a failure: the session is alive and resumes after
  // the reset. The latch itself stays `api_error` + `rate_limit` (the task-* services
  // match it); only the derived status differs.
  if (info.errorState === "api_error") {
    return make(info.errorDetail === "rate_limit" ? "rate_limited" : "api_error", info.errorDetail);
  }
  // `tool_failure` only becomes the session's status once the agent has
  // stalled (`activity !== "working"`) — a failed tool call the agent is
  // still actively recovering from (retrying, trying another approach,
  // wrapping up the turn) isn't a session-level state, it's a transient blip
  // that already reached the timeline/bell via the `tool_failure` event
  // pty-manager.ts's emitHookEvent emits alongside setting this field. Only
  // when nothing has advanced since (activity has decayed to idle) does a
  // tool failure actually mean something is stuck. `api_error` above gets no
  // such gate: `stop_failure` means the turn already ended ON that error, so
  // there's no "still working" case to distinguish it from.
  if (info.errorState === "tool_failure" && info.activity !== "working") {
    return make("tool_failure", info.errorDetail);
  }
  // Issue #428 — `backgroundTasks` reported by the Stop/SubagentStop hook,
  // filtered to non-terminal entries (background-tasks.ts's own predicate,
  // already applied by pty-manager.ts's toInfo()). Read once here: gates
  // `finished` below AND, if still outstanding once every axis above it has
  // been checked, becomes the `background` status itself.
  const outstandingBackgroundTasks = info.outstandingBackgroundTasks.length;
  // `finished` — the latched "turn complete, process alive" state (see
  // pty-manager.ts's `lastTurnEndedAt` doc comment for why this must be a
  // latch rather than a read off the attention machine's output-clearable
  // `attentionKind === "agentIdle"`). Deliberately outranks `needs_input`:
  // it's hook-confirmed, the byte heuristic below is a guess. Gated on
  // `outstandingBackgroundTasks === 0`: the Stop hook fired (lastTurnEndedAt
  // is an honest signal of that — see pty-manager.ts's emitHookEvent, which
  // latches it unconditionally), but a background `Agent`/`Task` call from
  // this same turn that hasn't returned yet means the turn isn't really
  // "your move" — see `background` below, which is where this falls through
  // to instead.
  if (info.lastTurnEndedAt !== null && outstandingBackgroundTasks === 0) {
    return make("finished");
  }
  // Issue #4197 — a `silence` confirmed while a tool call or a background task
  // is running is not the agent waiting on anyone. Every other byte signal still is.
  const busy = info.toolInFlight !== null || outstandingBackgroundTasks > 0;
  if (info.attention && !(busy && info.attentionKind === "silence")) {
    // Byte-heuristic attention (bell/notification/titleIdle/altScreenExit/
    // silence) reaching here means none of the hook-confirmed states above
    // applied — either a genuinely hookless session, or (rarely) a stale
    // immune `attentionKind` that outlived its own dedicated state field
    // (see attention-detect.ts's OUTPUT_IMMUNE_KINDS) — "needs_input" is a
    // reasonable label either way. `detail` carries the raw signal kind for
    // callers that want a more specific label (see eventDescriptions.ts's
    // existing per-kind strings).
    return make("needs_input", info.attentionKind);
  }
  // Issue #1226 — `compacting`/`working`/`idle` below stay `detail: null`
  // by design, not by gap: a real per-instance signal for `working` DOES
  // exist (the `todo` hook event — forwarder-core.mjs's own comment calls
  // the todo list "the best signal available for what a session is
  // actually doing"), but it's fire-and-forget today (hook-handlers.ts
  // only emits it, nothing latches "the current in-progress todo" as a
  // Session field the way subagentCount/outstandingBackgroundTasks do
  // above). Wiring it would be a real four-touchpoint feature (a new
  // Session field, threading it through toInfo()/SessionInfo and this
  // file's DeriveSessionStatusInput, then flipping `working`'s
  // showDetail in frontend/src/sessionStatus.ts) for a detail that would
  // churn on nearly every keystroke/output burst — `working` is by far
  // the highest-frequency status flip in this function, unlike the
  // stable subagent/background counts below. Left undone until something
  // actually needs it. `compacting`/`idle` have no comparable signal at
  // all.
  if (info.toolInFlight) {
    return make("working", formatToolInFlight(info.toolInFlight, now));
  }
  if (info.compactState === "compacting") return make("compacting");
  if (info.subagentCount > 0) return make("subagent", `${info.subagentCount} running`);
  // Issue #428 — outranked by `subagent`: a Task-tool subagent already has
  // its own more specific status; this is for everything else
  // `backgroundTasks` can report (a background Bash job, an MCP-backed
  // task, or a background subagent claude-code-mcp/OpenCode style hasn't
  // separately reported via the "subagent" hook).
  if (outstandingBackgroundTasks > 0) {
    return make(
      "background",
      `${outstandingBackgroundTasks} task${outstandingBackgroundTasks === 1 ? "" : "s"}`,
    );
  }
  if (info.activity === "working") return make("working");
  return make("idle");
}

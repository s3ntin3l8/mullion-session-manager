// Session lifecycle + persisted event history. Split out of the former flat
// frontend/src/api.ts (PR 22 of the refactoring roadmap).
import { getReportedPalette } from "../lib/reportedPalette.js";
import { UPLOAD_IMAGE_EXTENSIONS } from "../../../src/shared/constants.js";
import { request } from "./client.js";
import type {
  Session,
  EventHistoryPage,
  MaterializeStatus,
  Preview,
  PreparingCheckoutResponse,
  PromoteSessionResponse,
  RestoreSessionResponse,
} from "./types.js";

// The image types the backend magic-byte-verifies (shared, so the two sides
// can't drift). Any other file goes up as a generic upload.
const UPLOAD_IMAGE_MIMES = new Set<string>(Object.keys(UPLOAD_IMAGE_EXTENSIONS));

// Issue #3997 — one page of a subagent's conversation, as the server pages it
// (`GET /api/sessions/:id/subagents/:agentId/transcript`, #3996).
export interface SubagentTranscriptEntry {
  seq: number;
  role: "user" | "assistant" | "tool";
  text: string;
  ts: string | null;
  /** Set when `text` was cut by the server. */
  truncated?: true;
}

export interface SubagentTranscriptPage {
  entries: SubagentTranscriptEntry[];
  nextSeq: number;
  more: boolean;
  /** Identity of the file read; a change means the cursor no longer applies. */
  file: string;
}

// Issue #4383 — a `tail` page of the session's own conversation.
export interface SessionTranscriptTail extends SubagentTranscriptPage {
  /** Whether entries before these exist. */
  older: boolean;
}

// Issue #3979 — rows from GET/POST/PATCH/DELETE /api/sessions/:id/queued-prompts (#3978).
export type QueuedPromptStatus =
  "queued" | "delivering" | "delivered" | "expired" | "refused" | "cancelled";

export type QueuedPromptSource = "agent" | "human" | "system";

export interface QueuedPrompt {
  id: string;
  source: QueuedPromptSource;
  text: string;
  status: QueuedPromptStatus;
  reason?: string;
  createdAt: number;
  expiresAt: number;
  notBefore?: number;
  finishedAt?: number;
}

export interface HandoffSessionOptions {
  command: string;
  mode: "side" | "continue";
  note?: string;
  // `continue` only: move the work into a new worktree on this host. Omitted
  // for the session's own host, which shares its directory instead.
  targetHostId?: string;
}

export const sessionsApi = {
  handoffSession: (id: number, options: HandoffSessionOptions) =>
    request<Session>(`/api/sessions/${id}/handoff`, {
      method: "POST",
      body: JSON.stringify(options),
    }),

  // `status` (perf audit finding A6) lets a caller ask for only e.g. "active"
  // sessions instead of always getting the full list — prod's own
  // /api/sessions was 293 rows, 284 of them `killed` tombstones nothing ever
  // purges. Optional and unused by the default poll today (store.ts's
  // refreshSessions still wants the full list, e.g. for task/history views
  // that reference a killed session), but callers that only need live
  // sessions can now avoid paying for the rest.
  listSessions: (opts?: {
    projectId?: number;
    kind?: "terminal" | "dock";
    status?: Session["status"];
  }) => {
    const params = new URLSearchParams();
    if (opts?.projectId !== undefined) params.set("projectId", String(opts.projectId));
    if (opts?.kind !== undefined) params.set("kind", opts.kind);
    if (opts?.status !== undefined) params.set("status", opts.status);
    const qs = params.toString();
    return request<Session[]>(`/api/sessions${qs ? `?${qs}` : ""}`);
  },

  // Issue #2245 — the tail of the session's setup-recipe log (404 when none).
  getSessionSetupLog: (id: number) =>
    request<{ content: string; truncated: boolean }>(`/api/sessions/${id}/setup-log`),

  // Issue #213 (roadmap 4.7) — queries persisted session-event history (GET
  // /api/events). Deliberately no `kind` param: the server only supports
  // filtering to exactly one kind, while SessionTimeline.tsx's UI is 16
  // opt-out chips over already-loaded rows — kind filtering stays
  // client-side (see that component's own comment). `since`/`until` are
  // inclusive epoch-ms bounds; `cursor` is the previous page's own
  // `nextCursor` (an opaque row id, not a timestamp — see
  // src/services/event-history.ts's querySessionEvents for why).
  listEventHistory: (opts?: {
    sessionId?: number;
    since?: number;
    until?: number;
    limit?: number;
    cursor?: number;
  }) => {
    const params = new URLSearchParams();
    if (opts?.sessionId !== undefined) params.set("sessionId", String(opts.sessionId));
    if (opts?.since !== undefined) params.set("since", String(opts.since));
    if (opts?.until !== undefined) params.set("until", String(opts.until));
    if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts?.cursor !== undefined) params.set("cursor", String(opts.cursor));
    const qs = params.toString();
    return request<EventHistoryPage>(`/api/events${qs ? `?${qs}` : ""}`);
  },

  createSession: (
    projectId: number,
    command: string,
    opts?: {
      name?: string;
      // Issue #73 PR3 — pins `name` against live OSC title updates, same as
      // an explicit rename (see Session.nameLocked's own doc comment). Used
      // when `name` carries a docker-log-stream session's stable matching
      // identity (dockHelpers.ts's dockerSessionIdentity) rather than a
      // human-facing label, so it must not drift.
      nameLocked?: boolean;
      cwd?: string;
      kind?: "terminal" | "dock";
      // #2494 — which dock control a `kind: "dock"` session runs.
      dockControlId?: string;
      // Issue #271, option 1 — the launcher's opt-in "isolate this session"
      // toggle: create the session inside a fresh worktree instead of `cwd`.
      worktree?: { baseRef: string; branchName?: string } | { branch: string };
      // When true, a preview worktree created for this session is
      // periodically synced to the branch's latest commit.
      worktreeRefresh?: boolean;
      skipPermissions?: boolean;
      // Issue #822 — a dock control's own env, forwarded verbatim.
      env?: Record<string, string>;
      // Issue #1424 — the command palette's per-session model override.
      // Omitted (not sent) when the picker is left on its default option, so
      // the backend resolves the install-wide settings default the same way
      // it would for any other caller that leaves this unset (POST
      // /api/sessions's own resolveCliModel/resolveOpenCodeModel chain,
      // issue #1408). Validated server-side (issue #1423) — an invalid
      // hand-typed value surfaces through the existing launchError path.
      model?: string;
      // Delivered as the new session's first-turn prompt (when the agent
      // supports it) — e.g. a GitHub issue to start work on.
      seedPrompt?: string;
      // Issue #2237 — the launcher's host target: run on this host (it must
      // have a path for the project), or `placement: "auto"` to apply the
      // Auto policy to this launch only. Mutually exclusive; `isolate` is a
      // server-chosen worktree on the placed host (excludes worktree/cwd).
      targetHostId?: string;
      placement?: "auto";
      isolate?: boolean;
    },
  ) =>
    request<Session | PreparingCheckoutResponse>("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ projectId, command, palette: getReportedPalette(), ...opts }),
    }),

  // Lazy checkout materialization — the clone job for a project on a host.
  materializeStatus: (projectId: number, hostId: string) =>
    request<MaterializeStatus>(
      `/api/projects/${projectId}/host-checkouts/${encodeURIComponent(hostId)}/materialize`,
    ),

  // #3557 — the session's screen and scrolled-off lines as plain text, read on
  // the host that runs it. "" when that host no longer holds its output.
  getRenderedScrollback: (id: number) =>
    request<{ text: string }>(`/api/sessions/${id}/scrollback?mode=rendered`),

  // The newest `limit` entries of the session's conversation, or the newest before
  // `beforeSeq`, in file order.
  getSessionTranscript: (id: number, limit = 50, beforeSeq?: number) =>
    request<SessionTranscriptTail>(
      `/api/sessions/${id}/transcript?tail=1&limit=${limit}${beforeSeq === undefined ? "" : `&beforeSeq=${beforeSeq}`}`,
    ),

  getSubagentTranscript: (id: number, agentId: string, afterSeq = 0, limit = 50) =>
    request<SubagentTranscriptPage>(
      `/api/sessions/${id}/subagents/${encodeURIComponent(agentId)}/transcript?afterSeq=${afterSeq}&limit=${limit}`,
    ),

  // Issue #3979 — queued follow-up prompts (#3978).
  listQueuedPrompts: (id: number) =>
    request<{ messages: QueuedPrompt[] }>(`/api/sessions/${id}/queued-prompts`),

  queuePrompt: (id: number, text: string) =>
    request<QueuedPrompt>(`/api/sessions/${id}/queued-prompts`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),

  updateQueuedPrompt: (id: number, messageId: string, text: string) =>
    request<QueuedPrompt>(`/api/sessions/${id}/queued-prompts/${encodeURIComponent(messageId)}`, {
      method: "PATCH",
      body: JSON.stringify({ text }),
    }),

  deleteQueuedPrompt: (id: number, messageId: string) =>
    request<void>(`/api/sessions/${id}/queued-prompts/${encodeURIComponent(messageId)}`, {
      method: "DELETE",
    }),

  renameSession: (id: number, name: string) =>
    request<Session>(`/api/sessions/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    }),

  setSessionWatchPr: (id: number, watchPr: boolean) =>
    request<Session>(`/api/sessions/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ watchPr }),
    }),

  // `cascade` is the server's `?cascade=` choice for a session with live
  // children: "kill" ends them with it, "detach" (the server's default, and
  // what an omitted argument sends) leaves them running.
  deleteSession: (id: number, cascade?: "kill" | "detach") =>
    request<void>(`/api/sessions/${id}${cascade ? `?cascade=${cascade}` : ""}`, {
      method: "DELETE",
    }),

  // Issue #271, option 2 — "promote an existing session": creates a
  // worktree, moves work into a new session there, and kills the source.
  promoteSession: (
    id: number,
    opts: { baseRef: string; branchName?: string; seedPrompt?: string },
  ) =>
    request<PromoteSessionResponse>(`/api/sessions/${id}/promote`, {
      method: "POST",
      body: JSON.stringify({ palette: getReportedPalette(), ...opts }),
    }),

  // Relaunch a session the host's reboot killed, as a replacement that resumes
  // the agent's conversation where the CLI can.
  restoreSession: (id: number) =>
    request<RestoreSessionResponse>(`/api/sessions/${id}/restore`, { method: "POST" }),

  declinePromote: (id: number, reason?: string) =>
    request<void>(`/api/sessions/${id}/promote/decline`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),

  // Minimal review gate (issue #178) — delivers a human's Approve/Deny
  // decision (NotificationBell.tsx) for a session's pending `review_gate`.
  // `gateId` (issue: correlate concurrent permission gates) resolves that
  // SPECIFIC gate; omitted (undefined), the backend resolves the oldest
  // still-pending one — the pre-correlation, one-gate-per-session contract.
  resolveReviewGate: (
    id: number,
    gateId: string | undefined,
    decision: "approved" | "denied",
    reason?: string,
  ) =>
    request<void>(`/api/sessions/${id}/review-gate`, {
      method: "POST",
      body: JSON.stringify({
        decision,
        ...(reason !== undefined ? { reason } : {}),
        ...(gateId !== undefined ? { gateId } : {}),
      }),
    }),

  // Issue #404 — accepts a plain session's detected dev-server offer: wires
  // the already-running server into the project's devServerUrl + preview
  // (never spawns a second session). `preview` is null when
  // PREVIEW_BASE_HOST isn't configured (previews disabled server-wide).
  acceptDevServerPort: (id: number, port: string) =>
    request<{ devServerUrl: string; preview: Preview | null }>(
      `/api/sessions/${id}/dev-server/accept`,
      { method: "POST", body: JSON.stringify({ port }) },
    ),

  // Issue #404 — dismisses a plain session's detected dev-server offer so
  // the same (session, port) doesn't re-offer.
  dismissDevServerPort: (id: number, port: string) =>
    request<void>(`/api/sessions/${id}/dev-server/dismiss`, {
      method: "POST",
      body: JSON.stringify({ port }),
    }),

  // Issue #1430 — acknowledges (clears) this session's non-blocking
  // attention, called alongside every explicit read action (row open, Mark
  // read, Read all, Dismiss — see store/slices/events.ts's ackAttention
  // action for the exact call sites). A 409 (a blocking kind is still
  // pending — its own dedicated resolve route is what's actually needed)
  // is an expected, silent outcome here, not a real failure — the caller
  // treats this as fire-and-forget either way.
  ackAttention: (id: number) =>
    request<void>(`/api/sessions/${id}/attention/ack`, { method: "POST" }),

  // Issue #68: uploads a pasted/attached/dropped file (Blob straight off the
  // clipboard, a file input, or a drop — never re-encoded) so the backend can
  // write it under this session's own cwd and hand back the path to inject
  // into the terminal. Images in a format the backend recognizes travel under
  // their own mime (and get a magic-byte check there); anything else goes as
  // application/octet-stream with the original name in X-Upload-Filename
  // (URI-encoded — header values are ASCII-only), which the backend
  // sanitizes. request()'s own header logic already sets Content-Type from
  // init.headers when present, overriding its "application/json" default.
  // `asGeneric` (issue #1637) forces the octet-stream path for a blob whose
  // image mime the backend rejected (UPLOAD_IMAGE_MISMATCH), so it still
  // lands as a plain file instead of being dropped.
  uploadSessionFile: (
    sessionId: number,
    blob: Blob,
    name?: string,
    opts?: { asGeneric?: boolean },
  ) =>
    request<{ path: string }>(`/api/sessions/${sessionId}/uploads`, {
      method: "POST",
      body: blob,
      headers:
        !opts?.asGeneric && UPLOAD_IMAGE_MIMES.has(blob.type)
          ? { "Content-Type": blob.type }
          : {
              "Content-Type": "application/octet-stream",
              "X-Upload-Filename": encodeURIComponent(name ?? "file"),
            },
    }),
};

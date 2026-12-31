// Type-only WebSocket protocol shapes shared verbatim between the backend
// and the frontend, following the same relocation pattern src/shared/types.ts
// established (see that file's own header for the full rationale). Each
// shape below used to be independently declared — or, worse, left as a bare
// untyped literal — on one or both sides of a given socket; the physical
// declaration now lives here, with every former declarer doing
// `export type { X } from "../shared/ws-protocol.js"` (or the frontend's
// equivalent relative import) so no existing import path needed to change.
//
// This file has no runtime dependency on `TaskStatus` (task-events.ts) or
// any other shared VALUE — see src/shared/constants.ts for the runtime
// (non-type-only) counterpart to this file.

// ---------------------------------------------------------------------------
// services/session-attach.ts — TerminalWSMessage (ResizeMessage | ExitedMessage)
// ---------------------------------------------------------------------------
//
// The full set of JSON control frames that cross /ws/terminal (and the
// internal /internal/ws/attach it proxies to for a remote host, and the
// per-session control-socket relay) in EITHER direction. Everything else
// that crosses this socket is raw binary (browser->PTY keystrokes,
// PTY->browser output) and is deliberately NOT part of this union — see
// services/session-attach.ts's `socket.on("message", ...)` handler, which branches
// on `isBinary` before ever attempting to JSON.parse.
//
// Verified by reading the whole handler (not just grepping for "type:")
// that these three are the only JSON frame shapes that exist on this socket:
// ResizeMessage flows browser->server only (terminal-pane/
// mountSizing.ts), ExitedMessage and GeometryMessage flow server->browser
// only (`session.onExit`'s handler and the post-clamp geometry echo in
// attachSocketToSession, respectively).

export interface ResizeMessage {
  type: "resize";
  cols: number;
  rows: number;
}

export interface ExitedMessage {
  type: "exited";
  /**
   * "incompatible": the session's process is still running but was started by
   * a release whose pty-host protocol this build cannot attach to (issue
   * #2168). Absent for an ordinary exit.
   */
  reason?: "incompatible";
}

// pty-manager.ts's Session floors cols/rows at MIN_TERMINAL_COLS/ROWS
// (currently 40x4) — a client-requested size below that (a small split, or
// dockview's own 300x300 default floating-group size) is silently clamped
// server-side, so a ResizeMessage's cols/rows can never be trusted as the
// terminal's actual applied geometry. This is the server's echo of what was
// actually applied, sent once on attach and, to every attached client, again
// after every resize() call — see attachSocketToSession's own comment for why. The frontend uses it to
// keep xterm's own grid (and its "pane too small" hint) in sync with the PTY
// it's actually attached to, rather than the size it asked for.
//
// `minCols`/`minRows` mirror pty-manager.ts's own MIN_TERMINAL_COLS/ROWS
// constants — the floor every session's geometry is clamped to, not this
// particular session's current (possibly larger) applied size. The frontend
// needs this as a *stable* narrow-pane font-fit target: targeting `cols`/
// `rows` instead (this session's current geometry, which the client's own
// resizes keep changing) closes a feedback loop where each round trip
// re-arms the fit against its own prior output and the font collapses to a
// value independent of the user's configured size (see the frontend's
// terminal-pane/mountSizing.ts). Sent on every geometry
// echo rather than a separate one-shot message so the frontend never needs
// its own fetch/negotiation just to learn a value that's already constant
// server-side.
//
// Optional, not required: `attachSocketToSession` (services/session-attach.ts)
// always sends both, but `proxyToRemoteAttach` forwards a remote host's
// frames as an opaque, unvalidated pass-through (see isGeometryMessage's own
// comment in TerminalPane.tsx) — a remote host still on a pre-this-fix wire
// format genuinely omits these. Keep this optional so that contract stays
// honest; the frontend's own `typeof geo.minCols === "number"` runtime
// guard (in mountSizing.ts), not this type, is what actually enforces it — do not "simplify"
// that guard away by making these fields required, or a version-skewed
// remote host silently reintroduces the NaN-forever bug this file's own
// history describes.
export interface GeometryMessage {
  type: "geometry";
  cols: number;
  rows: number;
  minCols?: number;
  minRows?: number;
  /** Only on attach: other clients are attached too. Absent from older agents. */
  others?: boolean;
}

// Issue #1520 — server->browser only. Sent after the server dropped PTY
// output for this connection under backpressure (socket.bufferedAmount over
// the cap) and the buffer has since drained: everything the client has drawn
// so far may be garbled (a chunk missing mid-escape-sequence). The client must
// reset its xterm; the next binary frame is a fresh full scrollback replay,
// followed by a geometry frame, exactly like the initial attach. (The remote
// proxy path asks the agent for the same replay via ResyncRequestMessage and
// forwards it; only against an older agent does it close with code 4001 so
// the client's reconnect logic re-attaches instead.)
export interface ResyncMessage {
  type: "resync";
}

// Primary -> agent only (the proxied /internal/ws/attach leg): the primary
// has no scrollback of its own for a remote-host session, so after it drops
// upstream output for a slow browser it asks the agent to replay in place.
// The agent answers exactly like the local path's drain handler — a
// ResyncMessage, fresh scrollback, a geometry frame, a redraw nudge — and
// that ResyncMessage doubles as the ack. An older agent silently ignores the
// unknown frame, never acks, and the primary falls back to the 4001 close.
export interface ResyncRequestMessage {
  type: "resync-request";
}

// Issue #1117 — the browser's microphone, for the recorder a session's CLI
// starts (services/microphone.ts). Browser->primary only, never forwarded to a
// remote host: sharing on or off, then base64 audio (16 kHz, 16 bit, mono).
export type MicrophoneBrowserMessage =
  { type: "microphone-share"; on: boolean } | { type: "microphone-audio"; b64: string };

// Primary->browser. "wanted": a CLI tried to record and nobody is sharing.
export interface MicrophoneStateMessage {
  type: "microphone";
  state: "idle" | "recording" | "wanted";
}

export type TerminalWSMessage =
  | ResizeMessage
  | ExitedMessage
  | GeometryMessage
  | ResyncMessage
  | ResyncRequestMessage
  | MicrophoneBrowserMessage
  | MicrophoneStateMessage;

// ---------------------------------------------------------------------------
// services/github-ws-broadcast.ts — GitHubWSEvent
// ---------------------------------------------------------------------------
//
// The backend's /ws/github push-event shape, a 5-arm discriminated union.
// Every arm carries `projectId: string`, which is what lets a consumer that
// only cares "did something happen for project X" (frontend/src/store.ts's
// connectGitHubWS) read `.projectId` off the union directly, without a
// `type`-narrowing switch first — TypeScript allows reading a field common
// to every arm of a union without narrowing.

export type GitHubWSEvent =
  | {
      type: "pr";
      action: "opened" | "closed" | "sync";
      projectId: string;
      pr: Record<string, unknown>;
      ci?: Record<string, unknown>[];
    }
  | {
      type: "issue";
      action: "opened" | "closed";
      projectId: string;
      counts: { open: number; closed: number };
    }
  | {
      type: "ci";
      action: "completed" | "started";
      projectId: string;
      run: Record<string, unknown>;
      jobs?: Record<string, unknown>[];
    }
  | { type: "release"; action: "published"; projectId: string; release: Record<string, unknown> }
  | { type: "push"; projectId: string; branch: string; sha: string };

// ---------------------------------------------------------------------------
// services/task-events.ts — TaskEvent
// ---------------------------------------------------------------------------
//
// The backend's /ws/tasks push-event shape. #490a — "ingested" (a
// freshly-labeled/opened issue becoming a task) is a second kind alongside
// the original "transition" — a discriminated union rather than making
// `from`/`to`
// optional on one shape, since a transition frame keeps both required. The
// frontend's own hand-written type guard (tasksClient.ts's
// `isTaskWireMessage`) used to hardcode `kind === "transition" || kind ===
// "ingested"` as a literal list with a comment warning it "must never lag
// the backend that produces the wider set" — it now derives its accepted
// kinds from this union's own `kind` member type instead, so a future
// backend addition becomes a `tsc` error in the frontend guard rather than a
// silent gap. `TaskStatus` (the `from`/`to` field type) is intentionally
// NOT re-exported from here — it's a runtime value (`TASK_STATUSES`), not a
// type-only shape, so it lives in src/shared/constants.ts instead.

import type { TaskStatus } from "./constants.js";

export type TaskEvent =
  | {
      taskId: number;
      projectId: number;
      kind: "transition";
      from: TaskStatus;
      to: TaskStatus;
      ts: number;
    }
  | { taskId: number; projectId: number; kind: "ingested"; ts: number }
  // #667 — a task's resolved dependency state changed (task-dependencies.ts's
  // refreshTaskBlockers, called from the auto-claim sweep or a webhook
  // push). Same "doorbell, not a data channel" shape as the other two kinds
  // — the frontend reacts with a debounced refetch, not payload patching.
  | { taskId: number; projectId: number; kind: "blockers"; ts: number }
  // #701 — a task's parent-issue title was just filled in by
  // task-watcher.ts's fillParentIssueTitles (a one-shot cache-fill, not a
  // recurring refresh — see that function's own doc comment). Without this,
  // a filled title is invisible to a user already looking at the board
  // until some unrelated event happens to trigger a refetch.
  | { taskId: number; projectId: number; kind: "hierarchy"; ts: number }
  // #1997/#2006 — a queued task's dispatch status changed without a state
  // transition: the reason it is not dispatching was recorded, changed, or
  // cleared (task-claim.ts's holdClaim). Same "doorbell" shape: the frontend
  // refetches, the payload carries nothing.
  | { taskId: number; projectId: number; kind: "dispatch"; ts: number }
  // #2108 — a task's push was just held for operator approval of a workflow
  // change (task-workflow-gate.ts's recordWorkflowHold): same doorbell shape,
  // so the board shows the "needs approval" chip without waiting for some
  // unrelated event to trigger a refetch.
  | { taskId: number; projectId: number; kind: "workflow-hold"; ts: number }
  // #3179 — a continuation nudge was just typed into a worker whose turn ended
  // with no commits (task-nudge.ts's nudgeInsteadOfFailing): same doorbell
  // shape, so the card's "Nudged the worker" note shows without waiting for
  // some unrelated event to trigger a refetch.
  | { taskId: number; projectId: number; kind: "nudge"; ts: number }
  // #4228 — a task was moved in the queue or its "Do next" mark changed.
  | { taskId: number; projectId: number; kind: "queue"; ts: number }
  // #2245 — a session's setup recipe started or finished (setup-recipe.ts).
  // Doorbell shape: the frontend refetches its sessions. `taskId` is 0 — the
  // frame is about a session, which may not belong to any task.
  | { taskId: number; projectId: number; kind: "setup"; ts: number }
  // #3592 — a project's settings changed outside the dashboard (an agent set
  // its setup recipe over the control socket). Doorbell shape: the frontend
  // refetches its projects, so an open Edit project dialog shows the change.
  | { taskId: number; projectId: number; kind: "project"; ts: number }
  // #4376 — the stored settings changed (settings.ts's applySettingsPatch).
  // Doorbell shape: the frontend refetches them. The frame reaches every
  // dashboard client, so it carries no values; `taskId` and `projectId` are 0.
  | { taskId: number; projectId: number; kind: "settings"; ts: number };

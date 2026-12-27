import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { ipcPath } from "./ipc-path.mjs";

// Phase 4 (#134, PR6) — the transport behind every `mullion` subcommand
// except `notify` (which speaks the hook socket directly, see core-notify.mjs)
// and
// `mcp` (which execs dist/mcp/server.mjs as a separate process). Wire
// protocol is docs/socket-api.md's: NDJSON, line 1 is the handshake
// (`{"token":...}` or `{}`), every following line is either a request
// (`{id,op,body}`) answered by exactly one `{id,ok,status,result|error}`
// reply, or — for `sessions.attach`/`events.subscribe` — a multiplexed
// stream where additional `{id,type:...}` frames arrive unsolicited on the
// same `id` until the stream ends.

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

// Issue #2271 — a Mullion restart removes the control socket for a few
// seconds. A connect that finds it missing (ENOENT) or not yet accepting
// (ECONNREFUSED) retries for this long before reporting "Is Mullion running?".
const DEFAULT_CONNECT_RETRY_MS = 30_000;
const CONNECT_RETRY_MIN_DELAY_MS = 100;
const CONNECT_RETRY_MAX_DELAY_MS = 1000;
const RETRYABLE_CONNECT_CODES = new Set(["ENOENT", "ECONNREFUSED"]);

/** `error`/`code` of the fatal frame the server writes to every open
 * connection while it shuts down. A request that fails with it never ran to
 * completion on a server that is coming back: retryable. */
export const SERVER_RESTARTING = "server-restarting";
/** `code` of the error for a connection that dropped with requests pending
 * and no explanation — the server may or may not have acted on them. */
export const CONNECTION_CLOSED = "connection-closed";

// sessions.wait: the server's own default and max (services/session-wait.ts's
// DEFAULT_WAIT_TIMEOUT_MS / MAX_WAIT_TIMEOUT_MS — test/services/session-wait.test.ts
// pins these to them) plus the slack added to the SOCKET request timeout so it
// always outlasts the server-side wait. Shared by the CLI and the MCP client.
export const CONTROL_UNAVAILABLE_MESSAGE =
  "control ops are not available from a session on this remote host: parent→child control " +
  "needs the primary's control socket, and this agent host serves no control relay to it " +
  "(#1627, #1656)";
export const WAIT_DEFAULT_TIMEOUT_MS = 600_000;
export const WAIT_MAX_TIMEOUT_MS = 3_600_000;
export const WAIT_SOCKET_SLACK_MS = 15_000;
/** #3588 — `docks.start`/`docks.switch` answer only once the dock session has
 * started, and a start in a fresh worktree or on another host first waits for
 * the project's setup recipe (src/services/dock-setup.ts): up to one recipe
 * timeout (15 min) for another run in the same directory, then up to one more
 * for its own. */
export const DOCK_START_TIMEOUT_MS = 32 * 60_000;
/** sessions.create / sessions.spawn_child wait server-side for a clone on a
 * host with no checkout (src/plugins/control-socket-checkout-wait.ts's
 * CHECKOUT_WAIT_MAX_MS, pinned equal by test/plugins/control-socket-checkout-wait.test.ts),
 * so the socket request timeout must outlast it or the caller errors out while
 * the session is still created behind its back. */
export const CHECKOUT_WAIT_MAX_MS = 10 * 60_000;
/** The server checks its deadline only before sleeping, so after the last
 * pre-deadline check it still sleeps one full poll tick (CHECKOUT_POLL_MAX_MS,
 * pinned equal by the same test), then does one more GET and the re-submitted
 * create. The slack must cover the tick plus that final round trip. */
export const CHECKOUT_POLL_MAX_MS = 15_000;
export const CHECKOUT_WAIT_SOCKET_TIMEOUT_MS =
  CHECKOUT_WAIT_MAX_MS + CHECKOUT_POLL_MAX_MS + WAIT_SOCKET_SLACK_MS;

/** Discovery order from the plan: an explicit override, then the sibling of
 * the hook socket in this process's own SESSIONS_DIR (set for every spawned
 * session), then the same XDG state-dir fallback hooks.ts/pty-manager.ts use
 * when SESSIONS_DIR is unset entirely (a bare operator shell outside any
 * session, e.g. from a systemd --user install with the default data dir). */
export function resolveSocketPath(env = process.env) {
  if (typeof env.MULLION_SOCKET_PATH === "string" && env.MULLION_SOCKET_PATH.length > 0) {
    // Mapped too: inside a session this is already the backend's own pipe
    // name (ipcPath leaves a pipe unchanged), but an operator may set the
    // same filesystem path for both the backend and their own shell.
    return ipcPath(env.MULLION_SOCKET_PATH);
  }
  // Every path goes through the same mapping the backend used to create the
  // socket (a named pipe on Windows, see ipc-path.mjs).
  if (typeof env.SESSIONS_DIR === "string" && env.SESSIONS_DIR.length > 0) {
    return ipcPath(path.join(env.SESSIONS_DIR, "mullion.sock"));
  }
  return ipcPath(path.join(os.homedir(), ".local", "state", "mullion", "sessions", "mullion.sock"));
}

/** MULLION_AUTH_TOKEN (the operator's own credential, full scope) takes
 * priority over MULLION_HOOK_TOKEN (session scope) when both happen to be
 * set — in the common case they're mutually exclusive anyway, since
 * session-env.ts strips MULLION_AUTH_TOKEN from every spawned session's env.
 * Returns `{token, source}` rather than a bare string so `mullion config`
 * can report which env var actually supplied it (or that none did). */
export function resolveToken(env = process.env) {
  if (typeof env.MULLION_AUTH_TOKEN === "string" && env.MULLION_AUTH_TOKEN.length > 0) {
    return { token: env.MULLION_AUTH_TOKEN, source: "MULLION_AUTH_TOKEN" };
  }
  if (typeof env.MULLION_HOOK_TOKEN === "string" && env.MULLION_HOOK_TOKEN.length > 0) {
    return { token: env.MULLION_HOOK_TOKEN, source: "MULLION_HOOK_TOKEN" };
  }
  return { token: null, source: null };
}

export class MullionSocketError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = "MullionSocketError";
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

/** True only for the exact "no pin to resolve this id from" 400 a given
 * op's resolve* helper (control-socket.ts's resolveTargetSessionId, or
 * sessions.spawn_child's own inline check) produces when its id is omitted
 * and the connection has no session-scoped pin (full scope — every
 * connection on an auth-disabled host, control-socket.ts's
 * resolveHandshake). Narrower than "any 400" so an unrelated failure (e.g.
 * a genuinely bad explicit id) propagates as itself instead of triggering a
 * same-shaped but unrelated retry. Shared by src/mcp/client.mjs and
 * src/cli/core-common.mjs — both retry an omitted-id request against
 * MULLION_SESSION_ID on exactly this error (issues #1291/#1457). */
export function isMissingIdError(err, message) {
  return err instanceof MullionSocketError && err.status === 400 && err.message === message;
}

/** The calling session's own id (`MULLION_SESSION_ID`, set in every spawned
 * session's env by launch-plan.ts) — a client-side RETRY fallback for
 * "target the calling session" on a connection with no pin to resolve that
 * from itself (see isMissingIdError's doc comment). Never used for an eager
 * substitution: every caller tries the direct, no-id request first, so a
 * healthy session-scoped connection never substitutes this at all. */
export function resolveOwnSessionId(env) {
  const id = env?.MULLION_SESSION_ID;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * One connection, many in-flight requests/streams multiplexed by `id` — same
 * shape the wire protocol itself uses. Every request has a safety-net
 * timeout (mirrors src/mcp/client.mjs's own posture of never hanging a CLI
 * invocation forever on a wedged connection), but unlike that class this one
 * DOES reject on failure: a CLI command needs to distinguish "op returned an
 * error" (print it, exit non-zero) from "got a result" without a bespoke
 * decision object per call site.
 */
/** The rejection for a request whose client was closed by its caller before
 * the connection was made or the request was sent. */
function closedByCallerError() {
  const err = new Error("control socket client was closed");
  err.code = CONNECTION_CLOSED;
  return err;
}

export class MullionSocketClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    const env = opts.env ?? process.env;
    // `--socket` is mapped like every other discovery candidate (a named pipe
    // on Windows, see ipc-path.mjs); ipcPath leaves a pipe name unchanged.
    this.socketPath = opts.socketPath ? ipcPath(opts.socketPath) : resolveSocketPath(env);
    const resolved = resolveToken(env);
    this.token = opts.token ?? resolved.token;
    this.tokenSource = opts.token ? "explicit" : resolved.source;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    // MULLION_CONNECT_RETRY_MS=0 restores fail-fast for scripts that probe
    // whether Mullion is up at all.
    const envRetryMs = Number(env.MULLION_CONNECT_RETRY_MS);
    this.connectRetryMs =
      opts.connectRetryMs ??
      (env.MULLION_CONNECT_RETRY_MS !== undefined && Number.isFinite(envRetryMs) && envRetryMs >= 0
        ? envRetryMs
        : DEFAULT_CONNECT_RETRY_MS);
    // An agent-role host has no control socket (#1627); say so up front.
    this.controlUnavailable = !opts.socketPath && env.MULLION_CONTROL_UNAVAILABLE === "remote-host";

    this.socket = null;
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();
    this.streams = new Map();
    this._connectPromise = null;
    this._closed = false;
    // Set by close() alone (a server-side close is _onClose's business): a
    // connection still being made when the caller closed must not open
    // afterwards and send its request — an MCP tool call cancelled before its
    // socket connected would otherwise leave a server-side wait running.
    this._closeRequested = false;

    // Without this, a caller that never attaches its own "error" listener
    // (mullion.mjs's one-shot CLI invocations; MullionClient.controlRequest,
    // src/mcp/client.mjs) crashes the whole process on the first post-connect
    // socket error — Node's EventEmitter special-cases "error" with zero
    // listeners into an uncaught throw. request()'s own promise rejection is
    // the real error-reporting path for every current caller, so this default
    // listener exists purely to prevent that crash; a caller that wants to
    // observe the raw event can still add its own "error" listener alongside
    // it (EventEmitter supports multiple).
    this.on("error", () => {});
  }

  /** Resolves once the handshake line has been written — the handshake
   * itself has no ack (docs/socket-api.md), so a bad token only surfaces
   * once the connection is closed by the server or the first request times
   * out. Safe to call more than once; subsequent calls return the same
   * in-flight/completed connection. */
  connect() {
    if (this._connectPromise) return this._connectPromise;
    if (this.controlUnavailable) {
      this._connectPromise = Promise.reject(new Error(CONTROL_UNAVAILABLE_MESSAGE));
      this._connectPromise.catch(() => {});
      return this._connectPromise;
    }
    this._connectPromise = this._connectWithRetry();
    return this._connectPromise;
  }

  /** Retries only a failure BEFORE the connection exists (nothing was sent,
   * so nothing can run twice), for up to `connectRetryMs`. */
  async _connectWithRetry() {
    const deadline = Date.now() + this.connectRetryMs;
    let delay = CONNECT_RETRY_MIN_DELAY_MS;
    for (;;) {
      if (this._closeRequested) throw closedByCallerError();
      try {
        return await this._connectOnce();
      } catch (err) {
        if (!RETRYABLE_CONNECT_CODES.has(err.code) || Date.now() + delay > deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, CONNECT_RETRY_MAX_DELAY_MS);
      }
    }
  }

  _connectOnce() {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.socketPath);
      const failBeforeConnect = (err) => {
        const failure = new Error(
          `cannot connect to control socket at ${this.socketPath}: ${err.code ?? err.message}. Is Mullion running?`,
        );
        if (err.code) failure.code = err.code;
        reject(failure);
      };
      socket.once("error", failBeforeConnect);
      socket.once("connect", () => {
        socket.removeListener("error", failBeforeConnect);
        if (this._closeRequested) {
          socket.destroy();
          reject(closedByCallerError());
          return;
        }
        socket.on("error", (err) => this._onError(err));
        socket.on("close", () => this._onClose());
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => this._onData(chunk));
        socket.write(`${JSON.stringify(this.token ? { token: this.token } : {})}\n`);
        this.socket = socket;
        resolve(socket);
      });
    });
  }

  _onData(chunk) {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf("\n");
      if (line.trim() === "") continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this._route(msg);
    }
  }

  _route(msg) {
    const id = msg.id;
    // `fatal` is the agent's control relay (#1656) refusing the whole
    // connection — no request can be answered after it, so fail them all with
    // its reason rather than let each time out. (An id-less 400 from the
    // control socket itself is one bad line; the connection stays usable.)
    if (id === null && msg.ok === false && msg.fatal === true) {
      const err = new MullionSocketError(
        msg.status,
        msg.error ?? "connection refused",
        msg.error === SERVER_RESTARTING ? SERVER_RESTARTING : undefined,
      );
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(err);
      }
      this.pending.clear();
      return;
    }
    const pending = this.pending.get(id);
    if (pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new MullionSocketError(msg.status, msg.error ?? "request failed"));
      return;
    }
    const stream = this.streams.get(id);
    if (stream) stream._handle(msg);
  }

  _onError(err) {
    this.emit("error", err);
  }

  _onClose() {
    this._closed = true;
    const err = new Error("control socket connection closed");
    err.code = CONNECTION_CLOSED;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
    for (const stream of this.streams.values()) stream._handleClose();
    this.streams.clear();
  }

  _send(message) {
    if (!this.socket || !this.socket.writable) {
      throw new Error("control socket connection is not open");
    }
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  /** One request, one reply — resolves with `result` on `ok:true`, rejects
   * with a MullionSocketError (carrying the REST-equivalent `status`) on
   * `ok:false`. Used by every non-streaming op. */
  async request(op, body, { timeoutMs } = {}) {
    await this.connect();
    if (this._closeRequested) throw closedByCallerError();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // `timeoutMs` overrides the safety-net default for ops that legitimately
      // block server-side (sessions.wait).
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out waiting for a reply to '${op}'`));
      }, timeoutMs ?? this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._send({ id, op, body });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /**
   * Opens a multiplexed stream (`sessions.attach`/`events.subscribe`).
   * Returns a `ControlStream` whose `opened` promise resolves once the
   * stream is confirmed live — which, per the wire protocol, means either an
   * explicit `{ok:true}` ack (events.subscribe) OR the arrival of the first
   * unsolicited `{type:...}` frame with no ack at all (sessions.attach) —
   * and rejects if the server replies `{ok:false}` instead. Every frame
   * (including that first one) is also emitted on `"frame"` so a caller
   * never has to special-case "was this frame the opening signal."
   */
  async openStream(op, body) {
    await this.connect();
    const id = this.nextId++;
    const stream = new ControlStream(this, id, op);
    this.streams.set(id, stream);
    // Defense in depth against a caller that never checks `stream.opened`
    // at all: an unattached rejection would otherwise crash the whole
    // process on Node's unhandled-rejection default. Attaching this
    // no-op catch marks THIS attachment as handled without consuming the
    // rejection for anyone who separately does `await stream.opened` —
    // every `.then()`/`.catch()` on a promise gets the same outcome
    // independently.
    stream.opened.catch(() => {});
    try {
      this._send({ id, op, body });
    } catch (err) {
      this.streams.delete(id);
      stream._rejectOpen(err);
    }
    return stream;
  }

  close() {
    this._closeRequested = true;
    if (this.socket) this.socket.destroy();
    this._closed = true;
  }
}

class ControlStream extends EventEmitter {
  constructor(client, id, op) {
    super();
    this.client = client;
    this.id = id;
    this.op = op;
    this.closed = false;
    this._opened = false;
    this.opened = new Promise((resolve, reject) => {
      this._resolveOpen = resolve;
      this._rejectOpen = reject;
    });
  }

  _markOpen() {
    if (this._opened) return;
    this._opened = true;
    this._resolveOpen();
  }

  _handle(msg) {
    if (typeof msg.ok === "boolean") {
      if (msg.ok) {
        this._markOpen();
        return;
      }
      this.closed = true;
      this.client.streams.delete(this.id);
      const err = new MullionSocketError(msg.status, msg.error ?? "stream failed");
      // A failure before the stream ever opened is fully reported via the
      // rejected `opened` promise alone — also emitting "error" here would
      // make every caller that just does `await stream.opened` (without
      // separately attaching a same-tick "error" listener) crash on Node's
      // "unhandled 'error' event" special case, since EventEmitter throws
      // when nothing is listening. A post-open failure has no such promise
      // for a caller to be awaiting, so "error" is the only signal then.
      if (!this._opened) this._rejectOpen(err);
      else this.emit("error", err);
      return;
    }
    this._markOpen();
    this.emit("frame", msg);
    // "exited" (the remote program ended) and "closed" (the stream itself
    // ended with no sessions.detach — e.g. a multi-host proxied attach's
    // upstream connection failing, SocketChannel.close()'s own doc comment)
    // are both terminal from this client's point of view — docs/socket-api.md's
    // events/PTY-stream sections list "closed" specifically so a caller
    // doesn't wait forever on a dead remote stream.
    if (msg.type === "exited" || msg.type === "closed") {
      this.closed = true;
      this.client.streams.delete(this.id);
      this.emit("close");
    }
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    if (!this._opened) this._rejectOpen(new Error("connection closed before stream opened"));
    this.emit("close");
  }

  /** Sends a follow-up message on this same stream id (`sessions.input`,
   * `.resize`, `.detach`, `events.seen`, `.unsubscribe`) — these are
   * fire-and-forget on success (docs/socket-api.md), so no reply is awaited
   * here; a failure still arrives through the normal `_handle`/`"error"`
   * path above since it reuses this stream's own id. */
  send(op, body) {
    this.client._send({ id: this.id, op, body });
  }

  close(op) {
    if (this.closed) return;
    if (op) this.send(op);
    this.closed = true;
    this.client.streams.delete(this.id);
  }
}

// ---------------------------------------------------------------------------
// Self-reported status (issue #1623) — for CLIs without a hook adapter. An
// agent inside a session says what it is doing by writing the SAME hook
// messages a real adapter would to the session's own hook socket
// (MULLION_HOOK_SOCKET/MULLION_HOOK_TOKEN), so every existing latch,
// persistence path, remote-host relay and `sessions.wait` rule applies
// unchanged — there is deliberately no new status state or protocol kind.
// ---------------------------------------------------------------------------

export const SELF_REPORT_STATES = ["working", "done", "needs_input"];
export const SELF_REPORT_MESSAGE_MAX = 200;

/** Suffix for the caller-facing result when `message` will be cut by
 * statusHookMessages, so a truncation is never silent. */
export function statusTruncationNote(message) {
  return typeof message === "string" && message.length > SELF_REPORT_MESSAGE_MAX
    ? ` (message truncated to ${SELF_REPORT_MESSAGE_MAX} chars)`
    : "";
}

/**
 * Maps a self-reported state onto the existing hook messages, in send order:
 *  - working     -> turn_start (clears the `finished` / awaiting_* latches;
 *                   `message` is ignored)
 *  - done        -> progress {phase:"done"} (latches `finished`)
 *  - needs_input -> turn_start, then notification. The leading turn_start
 *                   clears a latched `finished` from an earlier `done` —
 *                   deriveSessionStatus ranks `finished` above `needs_input`,
 *                   so without it a blocked child would keep reading as done.
 * Returns null for an unknown state.
 */
export function statusHookMessages(state, message) {
  const text =
    typeof message === "string" && message.length > 0
      ? message.slice(0, SELF_REPORT_MESSAGE_MAX)
      : undefined;
  switch (state) {
    case "working":
      return [{ kind: "turn_start" }];
    case "done":
      return [
        text === undefined
          ? { kind: "progress", phase: "done" }
          : { kind: "progress", phase: "done", lastAssistantMessage: text },
      ];
    case "needs_input":
      return [
        { kind: "turn_start" },
        { kind: "notification", title: "mullion", body: text ?? "needs input" },
      ];
    default:
      return null;
  }
}

const HOOK_MESSAGE_TIMEOUT_MS = 5_000;

/** Fire-and-forget write of hook message(s) (after the token handshake) to the
 * session's own hook socket — the one hook sender `notify`, `status` and the
 * MCP `report_status` tool all share. Rejects on missing env, a non-object
 * message, connect error or timeout; hooks.ts never replies, so success means
 * "flushed to the wire". */
export function sendHookMessage({ hookSocketPath, hookToken, message, what = "message" }) {
  const messages = Array.isArray(message) ? message : [message];
  return new Promise((resolve, reject) => {
    if (messages.length === 0 || messages.some((m) => m === null || typeof m !== "object")) {
      reject(new Error(`internal error: invalid ${what} hook message`));
      return;
    }
    if (!hookSocketPath || !hookToken) {
      reject(
        new Error(
          `MULLION_HOOK_SOCKET/MULLION_HOOK_TOKEN are not set — '${what}' only works from inside a Mullion session`,
        ),
      );
      return;
    }
    const socket = net.createConnection(hookSocketPath);
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(
      () => finish(new Error(`timed out sending ${what}`)),
      HOOK_MESSAGE_TIMEOUT_MS,
    );
    socket.once("error", (err) => finish(err));
    socket.once("connect", () => {
      const lines = [{ token: hookToken }, ...messages].map((m) => `${JSON.stringify(m)}\n`);
      // Fire-and-forget, same posture as forwarder.mjs's ordinary hooks —
      // hooks.ts never acks a notification/progress/turn_start line, so there
      // is nothing to wait for beyond the write being flushed. The write
      // callback resolves once the OS has taken the bytes; a socket error
      // after that point is silently lost (Hermes review, PR #402) — an
      // accepted tradeoff, not an oversight: this channel has no
      // delivery-confirmation contract to begin with.
      socket.write(lines.join(""), () => finish(null));
    });
  });
}

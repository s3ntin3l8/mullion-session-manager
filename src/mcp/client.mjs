import net from "node:net";
import { browserActionTimeoutMs } from "../cli/browser-protocol.mjs";
import {
  CHECKOUT_WAIT_SOCKET_TIMEOUT_MS,
  DOCK_START_TIMEOUT_MS,
  MullionSocketClient,
  WAIT_DEFAULT_TIMEOUT_MS,
  WAIT_SOCKET_SLACK_MS,
  isMissingIdError,
  resolveOwnSessionId,
  resolveToken,
  sendHookMessage,
  statusHookMessages,
} from "../cli/client.mjs";
import {
  REVIEW_REQUEST_TIMEOUT_MS,
  SETUP_RECIPE_RUN_REQUEST_TIMEOUT_MS,
  TASK_PUSH_REQUEST_TIMEOUT_MS,
} from "../cli/review-protocol.mjs";

// Issue #271 — the transport half of the `mullion mcp` server (issue #134's
// eventual CLI/MCP surface starts here): a thin client wrapping however a
// tool handler actually reaches Mullion. `promoteRequest`/`browserAction`
// reuse the existing hook socket (MULLION_HOOK_SOCKET/MULLION_HOOK_TOKEN —
// the same channel src/hooks/forwarder.mjs already speaks). #134 part 2's
// session/project/preview tools instead reuse the CONTROL socket via
// `MullionSocketClient` (src/cli/client.mjs) — same wire protocol, same
// resolveSocketPath/resolveToken discovery the `mullion` CLI itself uses, so
// there is exactly one implementation of that protocol in the repo. Every
// control-socket call opens a fresh connection and closes it when done
// (controlRequest below), matching this class's own existing per-call
// connect/destroy posture for the hook socket rather than holding one
// long-lived connection open for the MCP server's whole lifetime.
//
// Scope note (see docs/socket-api.md's per-scope op allowlist): most of the
// tools built on controlRequest below (list_projects, create_preview,
// delete_preview, list_previews) call full-scope-only ops.
// start_dock_session / stop_dock_session are session-reachable for the
// caller's own project, Docker log monitors included (another project's
// dock and stop by raw sessionId stay full scope). A Claude Code
// session's auto-injected MCP config (buildClaudeMcpConfig, claude-code.ts)
// only ever carries the SESSION-scoped MULLION_HOOK_TOKEN as a
// control-socket credential too (resolveToken's fallback) — deliberately:
// injecting the full-scope MULLION_AUTH_TOKEN into a per-session config
// file would let any agent read its own full-scope credential straight off
// disk. So the full-scope-only tools 403 for a normal in-session agent by
// design, WHEN authentication is enabled; they're for a client that sets
// MULLION_AUTH_TOKEN itself (e.g. `mullion mcp` run directly by an
// operator, already supported since PR6). When auth is disabled entirely,
// every handshake resolves to full scope regardless (control-socket.ts's
// resolveHandshake) — not new to these tools, the existing socket-wide
// posture. get_scrollback (self only) and list_actions (own project) are
// fully usable from inside a session. spawn_child_session (Phase 5, issue
// #193 5.3b) is too, and is the first of these that CREATES a session
// rather than just reading one — sessions.spawn_child is deliberately
// session-scope-reachable (see control-socket.ts's own comment), unlike
// sessions.create above it. Staying "fully usable" on an auth-disabled
// host specifically relies on ownSessionId's env fallback below (issue
// #1291): full scope has no connection-level pin to resolve "self" from,
// so without that fallback all three would 400 on the exact
// omit-it-to-target-yourself usage this paragraph describes.

const PROMOTE_TIMEOUT_MS = 295_000;
// A browser action's reply can take as long as the action's own server-side
// wait (a `download` up to 120s): browserActionTimeoutMs sizes the timer from
// the same clamp the server uses, so the client never gives up first.
// reviews.request does up to four sequential network calls server-side (GitHub
// PR lookup, prompt fetch, Hermes health, Hermes dispatch ~15s), which can
// crowd the 30s default and leave the agent seeing an error for a review that
// DID dispatch — and then re-requesting it. The constant lives in
// cli/review-protocol.mjs, which the CLI imports too: one source, so the two
// clients cannot drift into disagreeing about how long a review may take.

// isMissingIdError/resolveOwnSessionId used to be private to this file
// (issue #1291, Hermes review PR #1292); moved to cli/client.mjs (issue
// #1457) so the CLI-side retry in core-common.mjs can share the exact same
// implementation instead of re-deriving it.

/** The target-selecting fields of a relay request, minus the unset ones. */
function relayTarget({ prNumber, repo, branch, force }) {
  const out = {};
  if (prNumber !== undefined) out.prNumber = prNumber;
  if (repo !== undefined) out.repo = repo;
  if (branch !== undefined) out.branch = branch;
  if (force !== undefined) out.force = force;
  return out;
}

function abortError(op) {
  const err = new Error(`'${op}' was cancelled`);
  err.name = "AbortError";
  return err;
}

export class MullionClient {
  constructor(env = process.env) {
    this.hookSocketPath = env.MULLION_HOOK_SOCKET;
    this.hookToken = env.MULLION_HOOK_TOKEN;
    this._env = env;
  }

  /** Issue #1291 — the calling session's own id (`MULLION_SESSION_ID`,
   * set in every spawned session's env by launch-plan.ts), used as a
   * client-side RETRY fallback (never an eager substitution — see
   * getScrollback/listActions/spawnChildSession below, all of which try
   * the direct, no-id request first) for "target the calling session/its
   * project" when the control socket can't resolve that from the
   * connection's own pin. `resolveHandshake` (control-socket.ts) collapses
   * every connection to full scope — no pinned session at all — whenever
   * auth is disabled entirely, which silently breaks the "omit it, get
   * your own" shape of those three methods on such a host even though
   * each is reachable at session scope by design. Trying the direct path
   * first (Hermes review, PR #1292) means a healthy session-scoped
   * connection never substitutes this at all, so a hypothetical
   * MULLION_SESSION_ID/pin mismatch can't turn a working call into a 403 —
   * only the exact "no pin" failure this issue targets triggers the
   * fallback. `undefined` when this MCP server isn't running as a
   * session's own subprocess (e.g. `mullion mcp` run directly by an
   * operator). */
  get ownSessionId() {
    return resolveOwnSessionId(this._env);
  }

  /** One-shot control-socket request: fresh MullionSocketClient, one
   * request, close. Rejects with a MullionSocketError (carrying the
   * REST-equivalent `status`) on `ok:false`, or a plain Error on a
   * transport failure — both are left to propagate to the caller, which
   * for every tool in tools.mjs means server.mjs's `handleToolsCall` turns
   * it into a tool-level `isError:true` with the error's own message, the
   * same posture as this class's other methods never throwing something
   * unhelpful. */
  async controlRequest(op, body, requestTimeoutMs, { signal } = {}) {
    if (signal?.aborted) throw abortError(op);
    // A Mullion-written config with no token: the CLI was started outside a
    // session (agy's file is shared). Never go on to the default socket.
    if (this._env.MULLION_MCP_HOST && !resolveToken(this._env).token) {
      throw new Error("MULLION_HOOK_TOKEN is not set — not running inside a Mullion session");
    }
    const client = new MullionSocketClient({
      env: this._env,
      ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
    });
    const request = client.request(op, body);
    // However this call ends, the one-shot connection is closed once the
    // request settles — including after an abort, if the connection was
    // still being made when the abort came.
    request.then(
      () => client.close(),
      () => client.close(),
    );
    if (!signal) return request;
    // Aborting (the MCP client cancelled the tool call) closes the
    // connection, which the control socket treats as the caller going away:
    // a server-side wait (runWait) stops instead of running to its timeout.
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => {
        client.close();
        reject(abortError(op));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([request, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Whether the hook-socket transport is configured at all — a tool
   * handler checks this before calling promoteRequest() so it can return a
   * clear tool-level error instead of a confusing connection failure when
   * this MCP server is somehow run outside a Mullion session. */
  isConfigured() {
    return (
      typeof this.hookSocketPath === "string" &&
      this.hookSocketPath.length > 0 &&
      typeof this.hookToken === "string" &&
      this.hookToken.length > 0
    );
  }

  /**
   * Sends a blocking `promote_request` (issue #271) over the hook socket —
   * same protocol hooks.ts's "promote_request" handling expects (see that
   * file's `handleConnection`). Resolves with the human's decision once
   * POST /api/sessions/:id/promote or .../promote/decline delivers one, or
   * with a declined decision on any transport failure/timeout — this
   * method never rejects, matching src/hooks/forwarder.mjs's runGate/
   * runSessionStart posture of "every path resolves to SOME outcome."
   */
  promoteRequest(summary, suggestedBaseRef) {
    return new Promise((resolve) => {
      if (!this.isConfigured()) {
        resolve({
          decision: "declined",
          reason: "MULLION_HOOK_SOCKET is not set — not running inside a Mullion session",
        });
        return;
      }

      const socket = net.createConnection(this.hookSocketPath);
      let settled = false;
      const finish = (decision) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(decision);
      };
      const timer = setTimeout(
        () => finish({ decision: "declined", reason: "timed out waiting for a decision" }),
        PROMOTE_TIMEOUT_MS,
      );

      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffer += chunk;
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) return;
        const line = buffer.slice(0, newlineIndex);
        let reply;
        try {
          reply = JSON.parse(line);
        } catch {
          finish({ decision: "declined", reason: "malformed decision" });
          return;
        }
        if (reply?.decision === "accepted") {
          finish({
            decision: "accepted",
            worktreePath: typeof reply.worktreePath === "string" ? reply.worktreePath : null,
            newSessionId: typeof reply.newSessionId === "number" ? reply.newSessionId : null,
          });
        } else {
          finish({
            decision: "declined",
            reason: typeof reply?.reason === "string" ? reply.reason : undefined,
          });
        }
      });
      socket.on("error", () => finish({ decision: "declined", reason: "connection error" }));
      socket.on("close", () => finish({ decision: "declined", reason: "connection closed" }));
      socket.once("connect", () => {
        socket.write(`${JSON.stringify({ token: this.hookToken })}\n`);
        socket.write(`${JSON.stringify({ kind: "promote_request", summary, suggestedBaseRef })}\n`);
      });
    });
  }

  /** Issue #1623 — self-reports this session's state over the hook socket
   * (see statusHookMessages in cli/client.mjs). Rejects when not configured. */
  reportStatus(state, message) {
    return sendHookMessage({
      hookSocketPath: this.hookSocketPath,
      hookToken: this.hookToken,
      message: statusHookMessages(state, message),
      what: "report_status",
    });
  }

  browserAction(actionPayload) {
    return new Promise((resolve) => {
      if (!this.isConfigured()) {
        resolve({
          error: "MULLION_HOOK_SOCKET is not set — not running inside a Mullion session",
        });
        return;
      }

      const socket = net.createConnection(this.hookSocketPath);
      let settled = false;

      const timer = setTimeout(() => {
        finish({ error: "timed out waiting for browser action response" });
      }, browserActionTimeoutMs(actionPayload));

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(result);
      };

      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffer += chunk;
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) return;
        const line = buffer.slice(0, newlineIndex);
        try {
          const reply = JSON.parse(line);
          finish(reply);
        } catch {
          finish({ error: "malformed response from browser action" });
        }
      });
      socket.on("error", () => finish({ error: "connection error" }));
      socket.on("close", () => finish({ error: "connection closed" }));
      socket.once("connect", () => {
        socket.write(`${JSON.stringify({ token: this.hookToken })}\n`);
        socket.write(`${JSON.stringify({ kind: "browser_action", ...actionPayload })}\n`);
      });
    });
  }

  listSessions({ projectId, kind } = {}) {
    const body = {};
    if (projectId !== undefined) body.projectId = projectId;
    if (kind !== undefined) body.kind = kind;
    return this.controlRequest("sessions.list", body);
  }

  listProjects() {
    return this.controlRequest("projects.list", {});
  }

  listPreviews() {
    return this.controlRequest("previews.list", {});
  }

  // device.* ops are reachable at session scope (control-socket.ts) with no
  // "omit it, target your own" fallback the way get_scrollback/list_actions
  // have — a device has no "belongs to this session" relationship to
  // default from (see that file's own comment on device.action), so
  // `deviceId` is always required here, unlike ownSessionId's retry
  // pattern below.
  listDevices() {
    return this.controlRequest("device.list", {});
  }

  getDevice(deviceId) {
    return this.controlRequest("device.get", { deviceId });
  }

  createDevice({ avdName, projectId, name }) {
    const body = { avdName };
    if (projectId !== undefined) body.projectId = projectId;
    if (name !== undefined) body.name = name;
    return this.controlRequest("device.create", body);
  }

  // Stops the device but keeps its row (status "killed"). The op's name is
  // historical — see control-socket.ts's own device.terminate comment for
  // why it wasn't renamed when `mullion device stop` stopped being a delete.
  // This is the client method the `stop_device` MCP tool calls; `start`/
  // `delete` below are named for their op. NB the frontend's own
  // `devicesApi.deleteDevice` is the irreversible DELETE — this method is
  // NOT that, despite the shared verb, which is why that one was renamed
  // rather than this (the published wire op can't move).
  terminateDevice(deviceId) {
    return this.controlRequest("device.terminate", { deviceId });
  }

  startDevice(deviceId) {
    return this.controlRequest("device.start", { deviceId });
  }

  // Irreversible — drops the row. Full-scope only on the server side.
  deleteDevice(deviceId) {
    return this.controlRequest("device.delete", { deviceId });
  }

  deviceAction(deviceId, actionPayload) {
    return this.controlRequest("device.action", { deviceId, ...actionPayload });
  }

  // A bare positional arg here (and on stopDockSession/getScrollback/
  // deletePreview below), not an options object like listSessions/
  // createPreview — those two take more than one independent optional
  // field, everything else here takes exactly one.
  /** Issue #1291 — when `projectId` is omitted, tries the empty body first
   * (the control socket's own pin resolves it directly at real session
   * scope — resolveTargetProjectId, control-socket.ts — with no extra
   * round trip and no risk of diverging from that pin's own source of
   * truth). Only on the specific "no pin to fall back on" 400 (full scope,
   * which is what an auth-disabled host forces on every connection) does
   * this fall back to a `sessions.get` lookup of its own session
   * (`ownSessionId`) to derive a project id to retry with — no
   * `MULLION_PROJECT_ID` env var exists to shortcut this the way
   * getScrollback/spawnChildSession do for a session id, since a
   * session's project lives on its own row, not its env. (Hermes review,
   * PR #1292 — an earlier version of this fix always did the lookup,
   * which could diverge from the pin's own `app.pty.get()`-sourced
   * projectId if the REST-backed row and in-memory pty state ever
   * disagreed; trying the direct path first removes that risk entirely
   * for the already-working case.) */
  async listActions(projectId) {
    if (projectId !== undefined) {
      return this.controlRequest("projects.actions", { projectId });
    }
    return this.requestOwnProject("projects.actions", {});
  }

  /** `op` with `body` (no projectId), retried once against the calling
   * session's own project on the "no pin" 400 — see listActions above. On
   * that retry `extra(ownSessionId)` is merged into the body too. */
  async requestOwnProject(op, body, extra = () => ({})) {
    try {
      return await this.controlRequest(op, body);
    } catch (err) {
      if (!isMissingIdError(err, "'projectId' is required") || this.ownSessionId === undefined) {
        throw err;
      }
      // Hermes review, PR #1292 — the lookup itself can fail (e.g.
      // MULLION_SESSION_ID names a stale/deleted session); that failure
      // must never mask the canonical "'projectId' is required" this
      // whole branch exists to recover from, so it's swallowed in favor
      // of rethrowing `err`.
      let session;
      try {
        session = await this.controlRequest("sessions.get", { sessionId: this.ownSessionId });
      } catch {
        throw err;
      }
      const ownProjectId = (session ?? {}).projectId;
      if (ownProjectId === undefined || ownProjectId === null) throw err;
      return this.controlRequest(op, {
        ...body,
        ...extra(this.ownSessionId),
        projectId: String(ownProjectId),
      });
    }
  }

  /** Starts a dock control through `docks.start` (#2494) — the caller's own
   * project at session scope, `projectId` at full scope. A Docker log monitor
   * is a dock control like any other (#3051). */
  startDockSession(projectId, dockControlId, branch, host) {
    return this.controlRequest(
      "docks.start",
      {
        ...(projectId !== undefined ? { projectId } : {}),
        dockControlId,
        ...(branch !== undefined ? { branch } : {}),
        ...(host !== undefined ? { hostId: host } : {}),
      },
      DOCK_START_TIMEOUT_MS,
    );
  }

  /** Stop by dock control (`dockControlId`, own project at session scope) or,
   * full scope only, by raw `sessionId`. */
  stopDockSession(sessionId, { projectId, dockControlId } = {}) {
    if (dockControlId !== undefined) {
      return this.controlRequest("docks.stop", {
        ...(projectId !== undefined ? { projectId } : {}),
        dockControlId,
      });
    }
    return this.controlRequest("sessions.kill", { sessionId });
  }

  /** Terminal screen of a running dock control, as plain text (#3049). */
  dockLogs(projectId, dockControlId) {
    return this.controlRequest("docks.logs", {
      ...(projectId !== undefined ? { projectId } : {}),
      dockControlId,
    });
  }

  /** Server-side wait for a running dock control to print `match` (#3049).
   * @param {{ projectId?: string, dockControlId: string, match: string,
   *   regex?: boolean, timeoutMs?: number, afterOffset?: number,
   *   signal?: AbortSignal }} args */
  waitForDockOutput({ projectId, dockControlId, match, regex, timeoutMs, afterOffset, signal }) {
    const body = { dockControlId, match };
    if (projectId !== undefined) body.projectId = projectId;
    if (regex !== undefined) body.regex = regex;
    if (timeoutMs !== undefined) body.timeoutMs = timeoutMs;
    if (afterOffset !== undefined) body.afterOffset = afterOffset;
    return this.controlRequest(
      "docks.wait_for_output",
      body,
      (timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS) + WAIT_SOCKET_SLACK_MS,
      { signal },
    );
  }

  /** Restart a dock control on another branch or worktree (#3049). */
  switchDockControl(projectId, dockControlId, { branch, worktreePath, host } = {}) {
    return this.controlRequest(
      "docks.switch",
      {
        ...(projectId !== undefined ? { projectId } : {}),
        dockControlId,
        ...(branch !== undefined ? { branch } : {}),
        ...(worktreePath !== undefined ? { worktreePath } : {}),
        ...(host !== undefined ? { hostId: host } : {}),
      },
      DOCK_START_TIMEOUT_MS,
    );
  }

  /** A project-file op (`files.list|read|stat|search|write`, #1570); fields
   * left undefined are not sent, so a session's own project is the default.
   * With no projectId on a full-scope connection (an auth-disabled host),
   * retries against the own session's project and checkout, as listActions. */
  projectFiles(action, fields = {}) {
    const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    if (body.projectId !== undefined) return this.controlRequest(`files.${action}`, body);
    return this.requestOwnProject(`files.${action}`, body, (sessionId) =>
      body.sessionId === undefined ? { sessionId } : {},
    );
  }

  /** The project's raw `.crs/dock.json` document (#3050). */
  getDockConfig(projectId) {
    return this.controlRequest(
      "projects.get_dock_config",
      projectId !== undefined ? { projectId } : {},
    );
  }

  /** Replace (`controls`), upsert one (`upsert`) or remove one (`remove`) control (#3050). */
  setDockConfig(projectId, { controls, upsert, remove } = {}) {
    return this.controlRequest("projects.set_dock_config", {
      ...(projectId !== undefined ? { projectId } : {}),
      ...(controls !== undefined ? { controls } : {}),
      ...(upsert !== undefined ? { upsert } : {}),
      ...(remove !== undefined ? { remove } : {}),
    });
  }

  /** The project's setup recipe, `{projectId, setupRecipe}` (#3592). */
  getSetupRecipe(projectId) {
    return this.controlRequest(
      "projects.get_setup_recipe",
      projectId !== undefined ? { projectId } : {},
    );
  }

  /** Set (a string) or clear (null) the setup recipe; `run` also runs it once,
   * which can take as long as the runner's budget (#3592). */
  setSetupRecipe(projectId, { recipe, run, sessionId } = {}) {
    return this.controlRequest(
      "projects.set_setup_recipe",
      {
        ...(projectId !== undefined ? { projectId } : {}),
        ...(recipe !== undefined ? { recipe } : {}),
        ...(run !== undefined ? { run } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      },
      run === true ? SETUP_RECIPE_RUN_REQUEST_TIMEOUT_MS : undefined,
    );
  }

  /** Wait for a session's setup run to settle (#4359); `sessionId` is full
   * scope only. The socket timeout outlasts the wait. */
  waitForSetup({ sessionId, timeoutMs, signal } = {}) {
    return this.controlRequest(
      "projects.wait_setup",
      {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      (timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS) + WAIT_SOCKET_SLACK_MS,
      { signal },
    );
  }

  /** The caller's own project's dock controls and what is running (#2494). */
  listDockControls(projectId) {
    return this.controlRequest("docks.list", projectId !== undefined ? { projectId } : {});
  }

  /** Phase 5 (Track B, issue #193 5.3b) — spawns a real child session (own
   * PTY, own dtach socket) of `parentSessionId`, or of the calling session
   * itself when omitted, via the session-scoped connection's own pin.
   * Issue #1291 (Hermes review, PR #1292): only on the specific "no pin"
   * 400 (full scope, e.g. an auth-disabled host) does this retry with
   * `ownSessionId`'s env fallback — never substituted eagerly, so a
   * healthy session-scoped call never risks a hypothetical
   * MULLION_SESSION_ID/pin mismatch turning a working call into a 403 (see
   * ownSessionId's own doc comment). Unlike startDockSession/
   * stopDockSession/listSessions above, this is reachable from a Claude
   * Code session's own auto-injected MCP config: that config only ever
   * carries the session-scoped MULLION_HOOK_TOKEN, and spawn_child (unlike
   * sessions.create) accepts that scope by design. */
  async spawnChildSession({
    command,
    name,
    project,
    cwd,
    host,
    platform,
    isolate,
    part,
    kind,
    initialPrompt,
    skipPermissions,
    parentSessionId,
    model,
    smallModel,
    open,
    requestId,
  } = {}) {
    const body = { command };
    if (name !== undefined) body.name = name;
    // Issue #2110 — spawn in another project (the caller's project must be a
    // coordinator; the server enforces it). Sent as `project`, which the
    // socket op resolves — NOT `projectId`, which it deliberately ignores.
    if (project !== undefined) body.project = project;
    if (cwd !== undefined) body.cwd = cwd;
    // Issue #1951 — `host`/`platform` are the agent-facing names; the wire
    // fields (POST /api/sessions) are `targetHostId`/`targetPlatform`.
    if (host !== undefined) body.targetHostId = host;
    if (platform !== undefined) body.targetPlatform = platform;
    if (isolate !== undefined) body.isolate = isolate;
    if (part !== undefined) body.part = part;
    if (kind !== undefined) body.kind = kind;
    // Sent as `seedPrompt`, not `initialPrompt` — POST /api/sessions (what
    // this control op ultimately forwards to) only accepts the former; the
    // route handler decides whether the command's hook adapter can turn it
    // into a real first-turn `initialPrompt` or must fall back to
    // context-only delivery. See routes/sessions.ts's createSessionSchema
    // and this same translation in its promote handler. Kept as
    // `initialPrompt` at the MCP-tool/client boundary because that's the
    // clearer name for an agent choosing to spawn a child — "seed" is
    // internal terminology carried over from the promote flow (see
    // task-agent-resolve.ts's own doc comment on why "seed" stuck).
    if (initialPrompt !== undefined) body.seedPrompt = initialPrompt;
    if (skipPermissions !== undefined) body.skipPermissions = skipPermissions;
    if (parentSessionId !== undefined) body.parentSessionId = parentSessionId;
    if (model !== undefined) body.model = model;
    if (smallModel !== undefined) body.smallModel = smallModel;
    if (open !== undefined) body.open = open;
    if (requestId !== undefined) body.requestId = requestId;
    try {
      return await this.controlRequest(
        "sessions.spawn_child",
        body,
        CHECKOUT_WAIT_SOCKET_TIMEOUT_MS,
      );
    } catch (err) {
      if (
        parentSessionId !== undefined ||
        !isMissingIdError(err, "'parentSessionId' is required") ||
        this.ownSessionId === undefined
      ) {
        throw err;
      }
      return this.controlRequest(
        "sessions.spawn_child",
        { ...body, parentSessionId: this.ownSessionId },
        CHECKOUT_WAIT_SOCKET_TIMEOUT_MS,
      );
    }
  }

  /** Issue #2110 — the projects the calling session (or `sessionId`, at full
   * scope) may spawn a child in. Same own-session fallback as
   * listChildSessions below. */
  async listSpawnTargets(sessionId) {
    if (sessionId !== undefined) {
      return this.controlRequest("projects.spawn_targets", { parentSessionId: sessionId });
    }
    try {
      return await this.controlRequest("projects.spawn_targets", {});
    } catch (err) {
      if (
        !isMissingIdError(err, "'parentSessionId' is required") ||
        this.ownSessionId === undefined
      ) {
        throw err;
      }
      return this.controlRequest("projects.spawn_targets", {
        parentSessionId: this.ownSessionId,
      });
    }
  }

  /** Shows static HTML in a dashboard pane for the calling session
   * (`sessions.show_html`; always the caller's own session). */
  async showHtml(title, html) {
    try {
      return await this.controlRequest("sessions.show_html", { title, html });
    } catch (err) {
      if (!isMissingIdError(err, "'sessionId' is required") || this.ownSessionId === undefined) {
        throw err;
      }
      return this.controlRequest("sessions.show_html", {
        title,
        html,
        sessionId: this.ownSessionId,
      });
    }
  }

  /** Issue #3977 — models the primary host's CLIs can spawn a child with. */
  async listSpawnModels(agent) {
    const body = {};
    if (agent !== undefined) body.agent = agent;
    return this.controlRequest("models.list", body);
  }

  /** The calling session's children (or `sessionId`'s, at full scope). Same
   * own-session fallback as getScrollback below. */
  async listChildSessions(sessionId, options = {}) {
    // Only what was given goes on the wire; the op's own defaults apply.
    const body = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined));
    if (sessionId !== undefined) {
      return this.controlRequest("sessions.children", { ...body, sessionId });
    }
    try {
      return await this.controlRequest("sessions.children", body);
    } catch (err) {
      if (!isMissingIdError(err, "'sessionId' is required") || this.ownSessionId === undefined) {
        throw err;
      }
      return this.controlRequest("sessions.children", { ...body, sessionId: this.ownSessionId });
    }
  }

  /** Server-side wait on a child's derived status (sessions.wait). The
   * socket request timeout is stretched to outlast the wait itself. */
  async waitForSession({ sessionId, until, timeoutMs, afterSeq, signal }) {
    const body = { sessionId };
    if (until !== undefined) body.until = until;
    if (timeoutMs !== undefined) body.timeoutMs = timeoutMs;
    if (afterSeq !== undefined) body.afterSeq = afterSeq;
    return this.controlRequest(
      "sessions.wait",
      body,
      (timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS) + WAIT_SOCKET_SLACK_MS,
      { signal },
    );
  }

  /** Server-side wait for a child to print `match` (sessions.wait_for_output).
   * The socket timeout outlasts the wait, as in waitForSession. */
  async waitForOutput({ sessionId, match, regex, timeoutMs, afterOffset, afterSeq, signal }) {
    const body = { sessionId, match };
    if (regex !== undefined) body.regex = regex;
    if (timeoutMs !== undefined) body.timeoutMs = timeoutMs;
    if (afterOffset !== undefined) body.afterOffset = afterOffset;
    if (afterSeq !== undefined) body.afterSeq = afterSeq;
    return this.controlRequest(
      "sessions.wait_for_output",
      body,
      (timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS) + WAIT_SOCKET_SLACK_MS,
      { signal },
    );
  }

  /** Types a prompt into a child agent (sessions.prompt), optionally waiting
   * for its turn to end. The socket timeout outlasts the wait, as in
   * waitForSession. */
  async promptSession({ sessionId, text, submit, wait, signal }) {
    const body = { sessionId, text };
    if (submit !== undefined) body.submit = submit;
    if (wait !== undefined) body.wait = wait;
    const socketTimeoutMs =
      wait !== undefined
        ? (wait.timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS) + WAIT_SOCKET_SLACK_MS
        : undefined;
    return this.controlRequest("sessions.prompt", body, socketTimeoutMs, { signal });
  }

  /** Issue #2270 — queues a message for a running top-level session in another project
   * (sessions.message; session scope only). With `wait` it holds until the message is
   * delivered, refused or expired (up to its ttl). */
  /** @param {{ sessionId: string, text: string, ttlSeconds?: number, wait?: boolean }} args */
  async messageSession({ sessionId, text, ttlSeconds, wait }) {
    const body = { sessionId, text };
    if (ttlSeconds !== undefined) body.ttlSeconds = ttlSeconds;
    if (wait === true) body.wait = true;
    const socketTimeoutMs =
      wait === true ? (ttlSeconds ?? 600) * 1000 + WAIT_SOCKET_SLACK_MS : undefined;
    return this.controlRequest("sessions.message", body, socketTimeoutMs);
  }

  /** The delivery status of a message this session sent. */
  async messageStatus(messageId) {
    return this.controlRequest("sessions.message_status", { messageId });
  }

  /** One session's row (sessions.get). Session scope may name itself or one
   * of its own children — kill_child_session's confirm reads the child's name. */
  getSession(sessionId) {
    return this.controlRequest("sessions.get", { sessionId });
  }

  /** The scope this connection authenticates at (`{scope: "full"|"session"}`,
   * the connection.info op). */
  connectionInfo() {
    return this.controlRequest("connection.info", {});
  }

  /** Kills a child session. Session scope may only name a child of its own
   * session (control-socket.ts's resolveOwnedSessionId). */
  async killChildSession(sessionId) {
    // No `cascade`: a child never has children of its own (one level of nesting).
    return this.controlRequest("sessions.kill", { sessionId });
  }

  /** Turns the pull-request watch on or off for THIS session (sessions.watch_pr, #3982). */
  async watchPullRequest(enabled) {
    return this.controlRequest("sessions.watch_pr", { enabled });
  }

  /** Makes a child an ordinary session of its own (sessions.detach_child). */
  async detachChildSession(sessionId) {
    return this.controlRequest("sessions.detach_child", { sessionId });
  }

  /** Brings back a session the host's reboot killed (sessions.restore). */
  async restoreSession(sessionId) {
    return this.controlRequest("sessions.restore", { sessionId });
  }

  /** Cancels a child's current turn (sessions.interrupt); the session stays alive. */
  async interruptChildSession(sessionId) {
    return this.controlRequest("sessions.interrupt", { sessionId });
  }

  /** Issue #1291 (Hermes review, PR #1292) — same "try direct, retry only
   * on the specific no-pin 400" shape as listActions/spawnChildSession
   * above; see ownSessionId's own doc comment for why. */
  async getScrollback(sessionId, mode) {
    // `mode: "rendered"` (issue #2112) asks for the screen as plain text.
    const extra = mode === "rendered" ? { mode } : {};
    if (sessionId !== undefined) {
      return this.controlRequest("sessions.scrollback", { sessionId, ...extra });
    }
    try {
      return await this.controlRequest("sessions.scrollback", { ...extra });
    } catch (err) {
      if (!isMissingIdError(err, "'sessionId' is required") || this.ownSessionId === undefined) {
        throw err;
      }
      return this.controlRequest("sessions.scrollback", {
        sessionId: this.ownSessionId,
        ...extra,
      });
    }
  }

  /** Issue #2268 — one page of a session's conversation as plain text. Same
   * "try direct, retry only on the specific no-pin 400" shape as getScrollback. */
  async getSessionTranscript(sessionId, query = {}) {
    if (sessionId !== undefined) {
      return this.controlRequest("sessions.transcript", { sessionId, ...query });
    }
    try {
      return await this.controlRequest("sessions.transcript", { ...query });
    } catch (err) {
      if (!isMissingIdError(err, "'sessionId' is required") || this.ownSessionId === undefined) {
        throw err;
      }
      return this.controlRequest("sessions.transcript", {
        sessionId: this.ownSessionId,
        ...query,
      });
    }
  }

  /** Runs a session-pinned `reviews.*` op. Same "try direct, retry only on the
   * specific no-pin 400" shape as getScrollback above. */
  async reviewOp(op, body, timeoutMs = REVIEW_REQUEST_TIMEOUT_MS, { signal } = {}) {
    // Only a call that carries a signal passes one, so the other review ops
    // keep their exact controlRequest call.
    const options = signal ? [{ signal }] : [];
    try {
      return await this.controlRequest(op, body, timeoutMs, ...options);
    } catch (err) {
      if (!isMissingIdError(err, "'sessionId' is required") || this.ownSessionId === undefined) {
        throw err;
      }
      return this.controlRequest(
        op,
        { ...body, sessionId: this.ownSessionId },
        timeoutMs,
        ...options,
      );
    }
  }

  /** Pushes this session's Task Master branch through Mullion (gated, bot
   * identity) instead of with the session's own git credentials (#2102). */
  async pushTaskBranch() {
    return this.reviewOp("tasks.push", {}, TASK_PUSH_REQUEST_TIMEOUT_MS);
  }

  /** Makes this session's feature build wait for a person (#4620). */
  async stopFeatureTask(kind, note) {
    return this.reviewOp("tasks.stop", { kind, note });
  }

  /** Declares this session's feature build finished (#4620). */
  async finishFeatureTask() {
    return this.reviewOp("tasks.done", {});
  }

  /** The parts of this session's feature build (#4621), after storing `parts`. */
  async featureParts(parts) {
    return parts === undefined
      ? this.reviewOp("tasks.parts", {})
      : this.reviewOp("tasks.parts_set", { parts });
  }

  /** Pushes this child's part and opens or updates its pull request (#4621). */
  async pushTaskPart(title) {
    return this.reviewOp("tasks.part_push", { title }, TASK_PUSH_REQUEST_TIMEOUT_MS);
  }

  /** Lists Task Master tasks, optionally filtered by status or projectId (#3165). */
  listTasks({ status, projectId, archived } = {}) {
    const body = {};
    if (archived !== undefined) body.archived = archived;
    if (status !== undefined) body.status = status;
    if (projectId !== undefined) body.projectId = projectId;
    return this.controlRequest("tasks.list", body);
  }

  /** Gets a single Task Master task by id (#3165). */
  getTask(taskId) {
    return this.controlRequest("tasks.get", { taskId });
  }

  /** Retries a failed Task Master task (#3173). */
  retryTask(taskId, { agent, reviewAgent } = {}) {
    const body = { taskId };
    if (agent !== undefined) body.agent = agent;
    if (reviewAgent !== undefined) body.reviewAgent = reviewAgent;
    return this.controlRequest("tasks.retry", body);
  }

  /** Claims/starts a ready Task Master task (#3173). */
  startTask(taskId, { agent, reviewAgent } = {}) {
    const body = { taskId };
    if (agent !== undefined) body.agent = agent;
    if (reviewAgent !== undefined) body.reviewAgent = reviewAgent;
    return this.controlRequest("tasks.start", body);
  }

  /** Closes/gives up on a reviewing Task Master task (#3173). */
  closeTask(taskId, { reason } = {}) {
    const body = { taskId };
    if (reason !== undefined) body.reason = reason;
    return this.controlRequest("tasks.close", body);
  }

  /** Archives or unarchives a finished Task Master task (#3173). */
  archiveTask(taskId, { unarchive } = {}) {
    return this.controlRequest(unarchive ? "tasks.unarchive" : "tasks.archive", { taskId });
  }

  /** Asks the Mullion server to relay a Hermes review request for this
   * session's PR. `prNumber` is optional — the server resolves the PR from
   * the session's branch when omitted. */
  async requestReview(prNumber, target) {
    return this.reviewOp("reviews.request", relayTarget({ prNumber, ...target }));
  }

  /** Status of the latest review run for this session's PR (Hermes status plus
   * whether the bot's review landed on GitHub). */
  async reviewStatus(prNumber, target) {
    return this.reviewOp("reviews.status", relayTarget({ prNumber, ...target }));
  }

  /** Server-side wait until a requested review lands (or fails, or is
   * replaced). `runId` names the run; the PR fields (or, without them, the
   * session's PR, resolved like reviewStatus) find it when this Mullion did
   * not dispatch it. The socket timeout outlasts the wait. */
  async waitForReview({ runId, prNumber, repo, branch, timeoutMs, signal } = {}) {
    // The target fields ride along with a run id: they say where to find a run
    // this Mullion did not dispatch (the repository's own workflow's).
    const body = {
      ...(runId !== undefined ? { runId } : {}),
      ...relayTarget({ prNumber, repo, branch }),
    };
    if (timeoutMs !== undefined) body.timeoutMs = timeoutMs;
    return this.reviewOp(
      "reviews.wait",
      body,
      (timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS) + WAIT_SOCKET_SLACK_MS,
      { signal },
    );
  }

  /** Stops a review run this session dispatched. */
  async stopReview(runId) {
    return this.reviewOp("reviews.stop", { runId });
  }

  /** Asks the Mullion server to relay a Hermes triage of an issue in this
   * session's repo. The issue number is required — there is no "current
   * issue" to infer from the session's branch. */
  async requestTriage(issueNumber, target) {
    return this.reviewOp("triage.request", { issueNumber, ...relayTarget({ repo: target?.repo }) });
  }

  /** Status of the latest triage run for an issue in this session's repo. */
  async triageStatus(issueNumber, target) {
    return this.reviewOp("triage.status", { issueNumber, ...relayTarget({ repo: target?.repo }) });
  }

  /** `projectId`/`url` are mutually exclusive, same as `mullion preview
   * create` — self-guarding (not just validated by the caller, tools-projects.mjs)
   * so this method is safe to call directly from anywhere, not only through
   * the create_preview tool's own handler. */
  async createPreview({ projectId, url }) {
    if (projectId === undefined && url === undefined) {
      throw new Error("one of projectId or url is required");
    }
    if (projectId !== undefined && url !== undefined) {
      throw new Error("projectId and url are mutually exclusive");
    }
    const body =
      projectId !== undefined ? { kind: "project", projectId } : { kind: "external", url };
    return this.controlRequest("previews.create", body);
  }

  deletePreview(slug) {
    return this.controlRequest("previews.delete", { slug });
  }

  getProjectTooling(projectId) {
    return this.controlRequest("projects.get_tooling", { projectId });
  }

  setProjectTooling({ projectId, briefing, skill, reviewerAgent }) {
    const body = { projectId };
    if (briefing !== undefined) body.briefing = briefing;
    if (skill !== undefined) body.skill = skill;
    if (reviewerAgent !== undefined) body.reviewerAgent = reviewerAgent;
    return this.controlRequest("projects.set_tooling", body);
  }
}

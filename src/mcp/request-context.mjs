// The per-call context server.mjs hands every tool handler as its third
// argument (`handler(args, client, ctx)`), and the server->client half of the
// protocol that context needs: progress notifications, and requests this
// server sends the client (elicitation/create, later) with their responses
// routed back by id.
//
// `ctx.host` names the CLI that launched this server. Each hook adapter sets
// MULLION_MCP_HOST in the server's environment (claude-code, codex, opencode,
// agy, grok). It is how a tool adapts to what its client does with a long call:
// Claude Code moves a main-conversation MCP call that is still running after
// two minutes to a background task and tells the agent when it settles, so
// one long wait beats a 50-second poll loop there; the other CLIs block, so
// they keep the short default. An unknown host (mcode, or the server run by
// hand) gets the conservative behaviour.

/** How often a call that carries a progressToken reports that it is still
 * running, so a client that times out idle calls (Claude Code documents a
 * 30-minute idle window for stdio servers) sees activity during a long wait.
 * Harmless where a client ignores progress. */
export const PROGRESS_HEARTBEAT_MS = 30_000;

/** How long a server->client request (e.g. an elicitation the human has to
 * answer) may stay unanswered before it is given up on. */
export const OUTBOUND_REQUEST_TIMEOUT_MS = 10 * 60_000;

/** Whether the launching adapter asked for destructive tools to be confirmed
 * with the human (MULLION_MCP_CONFIRM=1, see src/mcp/confirm.mjs). */
export function resolveConfirm(env) {
  return env?.MULLION_MCP_CONFIRM === "1";
}

/** The CLI that launched this server, from MULLION_MCP_HOST; undefined when
 * unset. */
export function resolveHost(env) {
  const host = env?.MULLION_MCP_HOST;
  return typeof host === "string" && host.length > 0 ? host : undefined;
}

function abortError() {
  const err = new Error("the tool call was cancelled");
  err.name = "AbortError";
  return err;
}

/**
 * @param {{ send: (message: object) => void, env?: NodeJS.ProcessEnv,
 *   heartbeatMs?: number }} options
 */
export function createRequestContext({ send, env = {}, heartbeatMs = PROGRESS_HEARTBEAT_MS }) {
  const host = resolveHost(env);
  const confirm = resolveConfirm(env);
  const pending = new Map();
  let nextId = 1;

  /** Settles the server->client request a client response answers. A
   * response to an id this server never sent (or already gave up on) is
   * dropped. */
  function handleResponse(message) {
    const entry = pending.get(message?.id);
    if (!entry) return;
    entry.finish();
    if (message.error) {
      const err = new Error(message.error.message ?? "the client rejected the request");
      err.code = message.error.code;
      entry.reject(err);
    } else {
      entry.resolve(message.result);
    }
  }

  /** Sends the client a JSON-RPC request and resolves with its result.
   * Rejects on an error response, on `timeoutMs`, or when `signal` aborts
   * (then the client is told with notifications/cancelled). String ids keep
   * these apart from the client's own request ids in logs.
   * @param {string} method
   * @param {object} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options] */
  function request(method, params, { timeoutMs = OUTBOUND_REQUEST_TIMEOUT_MS, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const id = `mullion-${nextId++}`;
      const onAbort = () => {
        entry.finish();
        send({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id, reason: "the tool call was cancelled" },
        });
        reject(abortError());
      };
      const timer = setTimeout(() => {
        entry.finish();
        const err = new Error(`no answer to ${method} within ${Math.round(timeoutMs / 1000)}s`);
        err.code = "ETIMEDOUT";
        reject(err);
      }, timeoutMs);
      const entry = {
        resolve,
        reject,
        finish() {
          pending.delete(id);
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        },
      };
      pending.set(id, entry);
      signal?.addEventListener("abort", onAbort, { once: true });
      send({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  /** The context one tools/call handler gets. `dispose()` (server.mjs calls
   * it when the call ends) stops the heartbeat.
   * @param {{ session?: { clientInfo?: unknown, clientCapabilities?: unknown },
   *   signal?: AbortSignal, progressToken?: string | number,
   *   era?: "legacy" | "modern", input?: object }} [options]
   *   `era: "modern"` (MCP 2026-07-28, protocol.mjs) makes `request` refuse,
   *   because that era forbids a server to write a request to stdout, and
   *   hands the tool `input`, the way to ask the human through an
   *   `input_required` result instead. */
  function forCall({ session = {}, signal, progressToken, era = "legacy", input } = {}) {
    let progress = 0;
    let disposed = false;
    const reportProgress = (message) => {
      // Progress is only ever sent against a token the client supplied, and
      // never after the call has ended or been cancelled.
      if (progressToken === undefined || disposed || signal?.aborted) return;
      progress += 1;
      send({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken, progress, ...(message ? { message } : {}) },
      });
    };
    const heartbeat =
      progressToken !== undefined && heartbeatMs > 0
        ? setInterval(() => reportProgress("still waiting"), heartbeatMs)
        : undefined;
    heartbeat?.unref?.();
    const modern = era === "modern";
    return {
      host,
      era,
      confirm,
      input: modern ? input : undefined,
      clientInfo: session.clientInfo,
      clientCapabilities: session.clientCapabilities,
      signal,
      progress: reportProgress,
      /** @type {(method: string, params?: object,
       *   options?: { timeoutMs?: number, signal?: AbortSignal }) => Promise<unknown>} */
      request: modern
        ? () =>
            Promise.reject(
              new Error(
                "a server-to-client request is not allowed on MCP 2026-07-28; ask through ctx.input",
              ),
            )
        : (method, params, options = {}) =>
            request(method, params, { ...options, signal: options.signal ?? signal }),
      dispose() {
        disposed = true;
        if (heartbeat) clearInterval(heartbeat);
      },
    };
  }

  return {
    host,
    handleResponse,
    request,
    forCall,
    get pendingRequests() {
      return pending.size;
    },
  };
}

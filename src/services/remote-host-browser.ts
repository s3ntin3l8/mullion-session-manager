import type { WebSocket as NodeWebSocket } from "ws";
import type { AgentChannelStreamKind } from "../shared/agent-channel.js";
import { browserTargetQuery, type BrowserTarget } from "./browser-manager.js";
import { browserActionTimeoutMs } from "../cli/browser-protocol.mjs";

// A first action launches Chromium (Playwright's own 30 s launch limit).
const BROWSER_LAUNCH_TIMEOUT_MS = 30_000;
// close / forget / browser-target: closing a context and deleting its files.
const BROWSER_STATE_TIMEOUT_MS = 30_000;

/** The launch, then the action's own wait (30 s at least, which is also
 * Playwright's default for one step), then the reply's margin. */
const actionTimeoutMs = (body: unknown): number =>
  BROWSER_LAUNCH_TIMEOUT_MS +
  browserActionTimeoutMs(body as Parameters<typeof browserActionTimeoutMs>[0]) +
  10_000;

// RemoteHostClient browser facet (issue #3289 / #3302; convention in
// remote-host-devices.ts).

/** The client's `request`, bound. An omitted timeout means the client default. */
export type BrowserRequest = <T>(
  path: string,
  init?: RequestInit,
  timeoutMs?: number,
) => Promise<T>;

export interface BrowserClientDeps {
  request: BrowserRequest;
  openChannel: (
    kind: AgentChannelStreamKind,
    identity: string,
    query?: Record<string, string>,
  ) => NodeWebSocket;
}

function browserStreamQuery(sessionId: number, target: BrowserTarget): Record<string, string> {
  return {
    sessionId: String(sessionId),
    ...Object.fromEntries(new URLSearchParams(browserTargetQuery(target))),
  };
}

export function createBrowserClient({ request, openChannel }: BrowserClientDeps) {
  function post(
    path: string,
    target: BrowserTarget,
    body?: unknown,
    timeoutMs: number = BROWSER_STATE_TIMEOUT_MS,
  ): Promise<unknown> {
    return request(
      `${path}?${browserTargetQuery(target)}`,
      {
        method: "POST",
        // No JSON content type without a body: Fastify refuses an empty body
        // under it, which failed every close against a real agent (#2688).
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      timeoutMs,
    );
  }

  return {
    /** POST to an agent browser route, naming the target in the query. */
    post,

    action(sessionId: number, target: BrowserTarget, body: unknown): Promise<unknown> {
      return post(`/internal/sessions/${sessionId}/browser`, target, body, actionTimeoutMs(body));
    },

    find(sessionId: number, target: BrowserTarget, body: unknown): Promise<unknown> {
      const path = `/internal/sessions/${sessionId}/browser/find`;
      return post(path, target, body, actionTimeoutMs(body));
    },

    openSocket(sessionId: number, target: BrowserTarget): NodeWebSocket {
      return openChannel("browser", `browser:${sessionId}`, browserStreamQuery(sessionId, target));
    },
  };
}

export type BrowserClient = ReturnType<typeof createBrowserClient>;

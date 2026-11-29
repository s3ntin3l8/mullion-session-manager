import type { WebSocket as NodeWebSocket } from "ws";
import type { AgentChannelStreamKind } from "../shared/agent-channel.js";
import { previewHttpOverChannel } from "./remote-host-channel-transfers.js";
import type { RemoteHostTransport } from "./remote-host-transport.js";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, NONCE_HEADER } from "./request-signature.js";

// RemoteHostClient previews facet (issue #3289 / #3304; convention in
// remote-host-devices.ts).
//
// The preview forward is the client's one HTTP path that does NOT go through
// request(): the request's headers are seeded from a BROWSER (the preview
// proxy replays them), the answer must reach the caller unchanged (a dev
// server's own 404/500 is not this client's failure to report) and the body
// streams through unbuffered. It therefore issues its own fetch — but its
// bearer token, its signature headers and its SSRF pinning still come from
// the transport (remote-host-transport.ts), the one place that owns them, and
// its channel-versus-inbound choice is the transport's own, unchanged.

// A preview asset request (issue #28 phase 6) can legitimately take longer
// than the client's 5 s default — a dev server compiling a route on first
// request (Vite/webpack's on-demand compilation) is a real, non-error delay
// this proxy must not preempt.
export const PREVIEW_REQUEST_TIMEOUT_MS = 30_000;

/**
 * The request a preview forward carries: the browser's own method and
 * headers, and — for a non-GET/HEAD — its body as an unbuffered stream.
 */
export interface PreviewHttpInit {
  method: string;
  headers: Headers;
  body?: ReadableStream<Uint8Array>;
  duplex?: "half";
}

export interface PreviewsClientDeps {
  transport: RemoteHostTransport;
  /** The outbound-channel stream opener (issue #2571). */
  openChannel: (
    kind: AgentChannelStreamKind,
    identity: string,
    query?: Record<string, string>,
  ) => NodeWebSocket;
}

export function createPreviewsClient({ transport, openChannel }: PreviewsClientDeps) {
  async function forwardPreviewRequest(
    requestTarget: string,
    init: PreviewHttpInit,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.delete("authorization");
    headers.delete(SIGNATURE_HEADER);
    headers.delete(TIMESTAMP_HEADER);
    headers.delete(NONCE_HEADER);
    const t = transport.requestTransport();
    return previewHttpOverChannel(
      transport.hostId,
      t,
      requestTarget,
      init,
      headers,
      PREVIEW_REQUEST_TIMEOUT_MS,
    );
  }

  return {
    /**
     * Forwards an HTTP preview request to this agent's own
     * `/internal/preview/:port/*` (issue #28 phase 6) — the agent, not this
     * process, dials the actual dev server, always on its own loopback (see
     * internal.ts's own loopback assertion; `port` is never a caller-supplied
     * host, only a number this method interpolates into the path). Returns
     * the raw Response regardless of status (a 404/500 from the dev server is
     * not this method's failure to report — only a network-level failure to
     * reach the agent itself is, same distinction request()'s callers rely
     * on but this method can't reuse it for: unlike request(), a non-2xx
     * upstream status must pass through to the caller unchanged, not throw).
     *
     * `body`/`duplex`, when present, stream a non-GET/HEAD request body
     * through to the agent unbuffered — see http-proxy.ts's
     * buildUpstreamRequestBody. Note PREVIEW_REQUEST_TIMEOUT_MS now also
     * bounds upload time for those requests, not just the response: a large
     * POST to a remote-hosted preview can abort mid-upload once it elapses.
     */
    http(port: number, pathAndQuery: string, init: PreviewHttpInit): Promise<Response> {
      return forwardPreviewRequest(`/internal/preview/${port}${pathAndQuery}`, init);
    },

    /**
     * The same forward, but for a NAMED target (the project's own configured
     * preview URL) rather than a port on the agent's loopback.
     */
    configuredHttp(url: string, init: PreviewHttpInit): Promise<Response> {
      return forwardPreviewRequest(
        `/internal/configured-preview?${new URLSearchParams({ url })}`,
        init,
      );
    },

    /**
     * Opens (but does not wait for) a WS connection to this agent's
     * `/internal/ws/configured-preview` — the WS counterpart of
     * configuredHttp() above, and constructed the same bearer-header way as
     * `streams.attach()` (the `ws` package is required for a request header
     * the browser/global WebSocket API can't set). Callers (preview-proxy.ts)
     * own the open/error/close lifecycle and the actual frame piping.
     */
    configuredWs(url: string): NodeWebSocket {
      return openChannel("configured-preview", url, { url });
    },

    /**
     * Opens (but does not wait for) a WS connection to this agent's
     * `/internal/ws/preview` (issue #28 phase 6) — the WS analog of
     * http() above, and constructed the same bearer-header way as
     * `streams.attach()` (the `ws` package is required for a request header the
     * browser/global WebSocket API can't set). Callers (preview-proxy.ts) own
     * the open/error/close lifecycle and the actual frame piping.
     *
     * No connect timeout, deliberately matching `streams.attach()`'s own gap rather
     * than a bespoke one just for this method (Hermes review, PR #48): if the
     * agent accepts the TCP/WS handshake but its own loopback dev server
     * never answers, this connection can sit open with nothing flowing. A
     * hung *preview* pane is a lower-stakes failure mode than the equivalent
     * for a terminal attach — worth fixing for both together in a follow-up,
     * not diverging on here in isolation.
     */
    ws(port: number, pathAndQuery: string): NodeWebSocket {
      return openChannel("preview", `${port}${pathAndQuery}`, {
        port: String(port),
        path: pathAndQuery,
      });
    },
  };
}

export type PreviewsClient = ReturnType<typeof createPreviewsClient>;

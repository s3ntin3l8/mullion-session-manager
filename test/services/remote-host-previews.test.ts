import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { WebSocket as NodeWebSocket } from "ws";
import type { AgentChannelStreamKind } from "../../src/shared/agent-channel.js";
import type { HostTransport } from "../../src/services/agent-channel-tunnel.js";
import {
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  NONCE_HEADER,
} from "../../src/services/request-signature.js";
import type { RemoteHostTransport } from "../../src/services/remote-host-transport.js";

const previewHttpOverChannelMock = vi.fn();
vi.mock("../../src/services/remote-host-channel-transfers.js", () => ({
  previewHttpOverChannel: previewHttpOverChannelMock,
}));

const { createPreviewsClient, PREVIEW_REQUEST_TIMEOUT_MS } =
  await import("../../src/services/remote-host-previews.js");

const HOST_ID = "agent-1";

function fakeTransport(requestTransport?: () => HostTransport): RemoteHostTransport {
  const channel = { kind: "channel", channel: {} } as unknown as HostTransport;
  return {
    hostId: HOST_ID,
    requestTransport: requestTransport ?? (() => channel),
  } as unknown as RemoteHostTransport;
}

const unusedOpenChannel = () => ({}) as NodeWebSocket;

describe("remote-host-previews", () => {
  beforeEach(() => {
    previewHttpOverChannelMock.mockResolvedValue(new Response("channel body", { status: 200 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    previewHttpOverChannelMock.mockReset();
  });

  it("gives the preview forward a budget of its own on both HTTP targets", async () => {
    const channel = { kind: "channel", channel: {} } as unknown as HostTransport;
    const previews = createPreviewsClient({
      transport: fakeTransport(() => channel),
      openChannel: unusedOpenChannel,
    });

    await previews.http(5173, "/index.html", { method: "GET", headers: new Headers() });
    await previews.configuredHttp("http://app.local/", { method: "GET", headers: new Headers() });

    expect(PREVIEW_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(previewHttpOverChannelMock).toHaveBeenCalledTimes(2);
    expect(previewHttpOverChannelMock.mock.calls.map((c) => [c[2], c[5]])).toEqual([
      ["/internal/preview/5173/index.html", PREVIEW_REQUEST_TIMEOUT_MS],
      ["/internal/configured-preview?url=http%3A%2F%2Fapp.local%2F", PREVIEW_REQUEST_TIMEOUT_MS],
    ]);
  });

  it("strips a browser-supplied auth/signature header before forwarding over the channel", async () => {
    const previews = createPreviewsClient({
      transport: fakeTransport(),
      openChannel: unusedOpenChannel,
    });

    await previews.http(5173, "/index.html", {
      method: "GET",
      headers: new Headers({
        authorization: "Bearer attacker-controlled",
        [SIGNATURE_HEADER]: "attacker-controlled-signature",
        [TIMESTAMP_HEADER]: "attacker-controlled-timestamp",
        [NONCE_HEADER]: "attacker-controlled-nonce",
      }),
    });

    const forwardedHeaders = previewHttpOverChannelMock.mock.calls[0]![4] as Headers;
    expect(forwardedHeaders.has("authorization")).toBe(false);
    expect(forwardedHeaders.has(SIGNATURE_HEADER)).toBe(false);
    expect(forwardedHeaders.has(TIMESTAMP_HEADER)).toBe(false);
    expect(forwardedHeaders.has(NONCE_HEADER)).toBe(false);
  });

  it("opens the preview WebSockets on the outbound channel", () => {
    const viaChannel = {} as NodeWebSocket;
    const openChannel = vi.fn(
      (
        _kind: AgentChannelStreamKind,
        _identity: string,
        _query?: Record<string, string>,
      ): NodeWebSocket => viaChannel,
    );
    const previews = createPreviewsClient({
      transport: fakeTransport(),
      openChannel,
    });

    expect(previews.ws(5173, "/hmr")).toBe(viaChannel);
    expect(previews.configuredWs("http://app.local/")).toBe(viaChannel);

    expect(
      openChannel.mock.calls.map(([kind, identity, query]) => [kind, identity, query]),
    ).toEqual([
      ["preview", "5173/hmr", { port: "5173", path: "/hmr" }],
      ["configured-preview", "http://app.local/", { url: "http://app.local/" }],
    ]);
  });
});

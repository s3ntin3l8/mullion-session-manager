/**
 * Shared harness for the RemoteHostClient suites
 * (test/services/remote-host-client.test.ts and the remote-host-config /
 * remote-host-git / remote-host-sessions suites split out of it, #3705): a
 * client on a channel transport, the stubbed global `fetch` it ends up on
 * (through test/helpers/remote-host-channel-mock.ts), and a JSON response
 * builder. Each suite still declares its own `vi.mock` of the tunnel.
 */
import { vi, beforeEach, afterEach } from "vitest";
import { RemoteHostClient } from "../../src/services/remote-host-client.js";
import { requestViaChannelMock } from "./remote-host-channel-mock.js";

export function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The stubbed global `fetch`, fresh per test (a live binding). */
export let fetchMock: ReturnType<typeof vi.fn>;

/** Registers the per-test `fetch` stub on the calling describe. */
export function useRemoteHostClientFetch(): void {
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    requestViaChannelMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });
}

export function client() {
  return new RemoteHostClient({
    hostId: "h1",
    resolveTransport: () => ({
      kind: "channel",
      channel: { carriedOperations: ["channel-requests", "channel-streams"] } as never,
    }),
  });
}

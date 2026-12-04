/**
 * The `requestViaChannel` stand-in the RemoteHostClient suites install over
 * `src/services/agent-channel-tunnel.js` (test/services/remote-host-client.test.ts
 * and the facet suites split out of it, #3705): it serves the channel request
 * over the test's stubbed global `fetch`, with the tunnel's own error
 * classification.
 *
 * It is reached from each suite's hoisted `vi.mock` factory through a dynamic
 * import, so it may only import `src/` modules that do not load the tunnel:
 * the error classes come from remote-host-errors.ts (the same classes
 * remote-host-client.ts re-exports), which imports nothing of the client.
 */
import { vi } from "vitest";
import { HostRequestError, HostUnreachableError } from "../../src/services/remote-host-errors.js";

export const requestViaChannelMock = vi.fn(
  async (
    hostId: string,
    _channel: unknown,
    path: string,
    init: RequestInit | undefined,
    timeoutMs: number,
  ) => {
    const url = `http://example.invalid:1234${path}`;
    const signal = init?.signal ?? AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal });
    } catch (err) {
      throw new HostUnreachableError(hostId, err);
    }
    if (res.status >= 500) {
      throw new HostUnreachableError(hostId, new Error(`HTTP ${res.status}`));
    }
    const text = await res.text();
    if (!res.ok) {
      throw new HostRequestError(hostId, res.status, text);
    }
    if (res.status === 204 || text.length === 0) return undefined;
    return JSON.parse(text);
  },
);

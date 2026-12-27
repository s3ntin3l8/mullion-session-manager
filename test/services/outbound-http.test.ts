// The protocol fetch() negotiates (#4185). Only a real TLS handshake shows it,
// so these run against a local server that offers both h2 and http/1.1.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { installOutboundDispatcher } from "../../src/services/outbound-http.js";
import { closePinnedConnectors, getPinnedDispatcher } from "../../src/services/pinned-connect.js";
import { startH2Server, type H2Server } from "../helpers/h2-server.js";

let server: H2Server;
let url: string;

beforeAll(async () => {
  server = await startH2Server();
  url = server.url;
});

afterAll(async () => {
  await server.close();
});

describe("outbound fetch protocol", () => {
  it("uses HTTP/1.1 once the global dispatcher is installed", async () => {
    const previous = getGlobalDispatcher();
    // The host's own proxy settings must not apply here.
    vi.stubEnv("NODE_USE_ENV_PROXY", undefined);
    vi.stubEnv("NODE_OPTIONS", "");
    const agent = installOutboundDispatcher();
    try {
      const res = await fetch(url);
      expect(await res.text()).toBe("1.1");
    } finally {
      setGlobalDispatcher(previous);
      await agent.close();
      vi.unstubAllEnvs();
    }
  });

  it("uses HTTP/1.1 through a pinned dispatcher", async () => {
    const dispatcher = getPinnedDispatcher({ allowLoopback: true, allowPrivate: true });
    try {
      const res = await fetch(url, { dispatcher } as RequestInit);
      expect(await res.text()).toBe("1.1");
    } finally {
      await closePinnedConnectors();
    }
  });
});

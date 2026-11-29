import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteHostClient } from "../../src/services/remote-host-client.js";
import { probeHealth } from "../../src/services/host-health-probe.js";

describe("probeHealth", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is ok for a 2xx /health and down for anything else or a network failure", async () => {
    fetchMock.mockResolvedValueOnce(new Response("ok", { status: 200 }));
    await expect(probeHealth("http://h:1", 1000, () => undefined)).resolves.toBe("ok");
    fetchMock.mockResolvedValueOnce(new Response("no", { status: 503 }));
    await expect(probeHealth("http://h:1", 1000, () => undefined)).resolves.toBe("down");
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(probeHealth("http://h:1", 1000, () => undefined)).resolves.toBe("down");
  });

  it("reports down, without fetching, when the dispatcher cannot be built", async () => {
    // The factory throws synchronously, as pinnedDispatcher() does for a URL the
    // policy refuses: it must not escape as a rejection.
    await expect(
      probeHealth("http://h:1", 1000, () => {
        throw new Error("blocked by policy");
      }),
    ).resolves.toBe("down");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("RemoteHostClient.probe / ping", () => {
  it("reports down when no channel is connected", async () => {
    const client = new RemoteHostClient({
      hostId: "h1",
      resolveTransport: () => ({ kind: "channel-down" }),
    });
    await expect(client.probe()).resolves.toBe("down");
    await expect(client.ping()).resolves.toBe(false);
  });

  it("keeps ping and probe prototype methods, not instance fields a prototype spy would miss", () => {
    const names = Object.getOwnPropertyNames(RemoteHostClient.prototype);
    expect(names).toContain("ping");
    expect(names).toContain("probe");
    const own = Object.getOwnPropertyNames(new RemoteHostClient({ hostId: "h1" }));
    expect(own).not.toContain("ping");
    expect(own).not.toContain("probe");
  });
});

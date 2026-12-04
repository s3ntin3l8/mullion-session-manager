import { describe, it, expect } from "vitest";
import { buildApp } from "../../src/app.js";
import { bindChannelHost } from "../../src/services/agent-channel-tunnel.js";
import { seedHostResponse } from "../helpers/hosts.js";

describe("hosts route channel binding (#2622)", () => {
  it("reports a bound host as 'bound to the outbound channel, not connected' and supports unbinding", async () => {
    const app = await buildApp();
    const created = await seedHostResponse(app, { name: "bound-host", token: "t" });
    const hostId = created.json().id as string;
    const channelOf = async () =>
      (await app.inject({ method: "GET", url: "/api/hosts" }))
        .json()
        .find((h: { id: string }) => h.id === hostId).channel;

    // Initially not bound
    expect(await channelOf()).toMatchObject({
      ready: false,
      bound: false,
      status: "not connected",
    });

    // Bind the host
    bindChannelHost(app, hostId);

    expect(await channelOf()).toMatchObject({
      ready: false,
      bound: true,
      status: "bound to the outbound channel, not connected",
    });

    // A connected channel refuses the unbind
    app.agentChannels.set(hostId, { carriedOperations: [] } as never);
    const refused = await app.inject({ method: "POST", url: `/api/hosts/${hostId}/unbind` });
    expect(refused.statusCode).toBe(409);
    app.agentChannels.delete(hostId);

    // Unbind
    const unbindRes = await app.inject({ method: "POST", url: `/api/hosts/${hostId}/unbind` });
    expect(unbindRes.statusCode).toBe(200);
    expect(unbindRes.json()).toEqual({ ok: true });

    // After unbinding
    expect(await channelOf()).toMatchObject({
      ready: false,
      bound: false,
      status: "not connected",
    });

    // 404 for local and unknown hosts
    const localUnbind = await app.inject({ method: "POST", url: "/api/hosts/local/unbind" });
    expect(localUnbind.statusCode).toBe(404);
    const unknownUnbind = await app.inject({ method: "POST", url: "/api/hosts/nope/unbind" });
    expect(unknownUnbind.statusCode).toBe(404);

    await app.close();
  });
});

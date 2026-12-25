import { describe, it, expect, beforeEach, vi } from "vitest";
import os from "node:os";
import Fastify from "fastify";
import { WebSocket as NodeWebSocket } from "ws";
import { PtyManager } from "../../src/services/pty-manager.js";
import { computeBackgroundPool, getAvailableHostCores } from "../../src/services/host-resources.js";
import { createPairedHost } from "../../src/services/host-registry.js";
import {
  AGENT_CHANNEL_MAX_CHANNELS,
  serveChannelRequest,
} from "../../src/services/agent-channel-tunnel.js";
import { createMuxConnection } from "../../src/services/ssh-agent-mux.js";
import { localProtocolInfo } from "../../src/shared/agent-protocol.js";
import { connectTestChannel } from "../helpers/hosts.js";
import {
  closers,
  listedHost,
  open,
  patchHost,
  remoteHostId,
  useHostsRouteApps,
} from "../helpers/hosts-routes.js";

// Issue #4205 — the per-host background CPU and memory share.
useHostsRouteApps();

const apply = vi.spyOn(PtyManager.prototype, "applyBackgroundPool");

/** The limits this machine gets at the given percentages. */
const limits = (cpuPercent: number, memoryPercent: number) =>
  computeBackgroundPool({
    totalCores: getAvailableHostCores(),
    totalMemoryBytes: os.totalmem(),
    cpuPercent,
    memoryPercent,
  });

/** A stand-in agent that records what it is sent on /internal/background-pool. */
async function agentStub() {
  const received: unknown[] = [];
  const agent = Fastify();
  agent.put("/internal/background-pool", async (request, reply) => {
    received.push(request.body);
    return reply.code(204).send();
  });
  await agent.ready();
  closers.push(() => agent.close());
  return { agent, received };
}

describe("PATCH /api/hosts/:id background share (#4205)", () => {
  beforeEach(() => {
    apply.mockReset().mockResolvedValue(undefined);
  });

  it("saves, lists, applies to the local host and clears back to 70", async () => {
    const app = await open();
    expect(await listedHost(app, "local")).toMatchObject({
      backgroundCpuPercent: null,
      backgroundMemoryPercent: null,
    });

    const set = await patchHost(app, "local", {
      backgroundCpuPercent: 10,
      backgroundMemoryPercent: 100,
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ backgroundCpuPercent: 10, backgroundMemoryPercent: 100 });
    expect(await listedHost(app, "local")).toMatchObject({ backgroundCpuPercent: 10 });
    await vi.waitFor(() => expect(apply).toHaveBeenLastCalledWith(limits(10, 100)));

    await patchHost(app, "local", { backgroundCpuPercent: null, backgroundMemoryPercent: null });
    await vi.waitFor(() => expect(apply).toHaveBeenLastCalledWith(limits(70, 70)));
  });

  it("saves the borrowing value and refuses one below the guaranteed share", async () => {
    const app = await open();
    const set = await patchHost(app, "local", { backgroundCpuBorrowPercent: 80 });
    expect(set.json()).toMatchObject({ backgroundCpuBorrowPercent: 80 });

    for (const body of [
      { backgroundCpuBorrowPercent: 60 },
      { backgroundCpuBorrowPercent: 80, backgroundCpuPercent: 85 },
    ]) {
      const refused = await patchHost(app, "local", body);
      expect(refused.statusCode).toBe(400);
      expect(refused.json().message).toContain("backgroundCpuBorrowPercent");
      expect(refused.json().message).toContain("backgroundCpuPercent");
    }
    for (const bad of [9, 101, 50.5, "80"]) {
      const refused = await patchHost(app, "local", { backgroundCpuBorrowPercent: bad });
      expect(refused.statusCode, JSON.stringify(bad)).toBe(400);
    }

    // Raising the guaranteed value above the stored one means "no borrowing".
    const raised = await patchHost(app, "local", { backgroundCpuPercent: 85 });
    expect(raised.statusCode).toBe(200);
    await patchHost(app, "local", {
      backgroundCpuPercent: null,
      backgroundCpuBorrowPercent: null,
    });
  });

  it("refuses out-of-range, non-integer and non-number values", async () => {
    const app = await open();
    for (const key of ["backgroundCpuPercent", "backgroundMemoryPercent"]) {
      for (const bad of [0, 9, 101, -50, 50.5, "50", true, []]) {
        const res = await patchHost(app, "local", { [key]: bad });
        expect(res.statusCode, `${key}=${JSON.stringify(bad)}`).toBe(400);
      }
    }
    expect(await listedHost(app, "local")).toMatchObject({
      backgroundCpuPercent: null,
      backgroundMemoryPercent: null,
    });
  });

  it("applies the stored share again when the primary boots", async () => {
    const first = await open();
    await patchHost(first, "local", { backgroundCpuPercent: 40, backgroundMemoryPercent: 30 });
    await first.close();
    apply.mockClear();
    const second = await open();
    await second.ready();
    expect(apply).toHaveBeenCalledWith(limits(40, 30));
    await patchHost(second, "local", {
      backgroundCpuPercent: null,
      backgroundMemoryPercent: null,
    });
  });

  it("sends a remote host its two percentages, not this machine's limits", async () => {
    const { agent, received } = await agentStub();
    const app = await open();
    const id = await remoteHostId(app, "share-remote");
    closers.push(async () => disconnect());
    const disconnect = connectTestChannel(app, agent, id);

    const res = await patchHost(app, id, { backgroundCpuPercent: 25 });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(received).toEqual([{ cpuPercent: 25, memoryPercent: 70 }]));
  });

  it("sends a set borrowing value along", async () => {
    const { agent, received } = await agentStub();
    const app = await open();
    const id = await remoteHostId(app, "borrow-remote");
    closers.push(async () => disconnect());
    const disconnect = connectTestChannel(app, agent, id);

    await patchHost(app, id, { backgroundCpuBorrowPercent: 75 });
    await vi.waitFor(() =>
      expect(received).toEqual([{ cpuPercent: 70, memoryPercent: 70, borrowPercent: 75 }]),
    );
  });

  it("saves for an offline host and sends the values once its channel connects", async () => {
    const app = await open();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const paired = createPairedHost(app, { hostname: "share-offline" });

    const res = await patchHost(app, paired.hostId, {
      backgroundCpuPercent: 55,
      backgroundMemoryPercent: 45,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ backgroundCpuPercent: 55, backgroundMemoryPercent: 45 });

    app.reconfigureRemoteEventSubscriptions = vi.fn();
    app.reconfigureControlRelayFanout = vi.fn();
    app.reconfigureSshAgentFanout = vi.fn();
    const { agent, received } = await agentStub();
    const port = (app.server.address() as { port: number }).port;
    const ws = new NodeWebSocket(`ws://127.0.0.1:${port}/ws/agent-channel`);
    closers.push(async () => ws.terminate());
    ws.once("open", () =>
      ws.send(
        JSON.stringify({
          type: "auth",
          hostId: paired.hostId,
          credential: paired.machineCredential,
          protocol: localProtocolInfo(),
        }),
      ),
    );
    // The agent's half of the channel, started on the primary's "ready".
    ws.once("message", () => {
      const mux = createMuxConnection(ws, {
        channelIdParity: "odd",
        maxChannels: AGENT_CHANNEL_MAX_CHANNELS,
      });
      mux.onChannel((channel) => serveChannelRequest(agent, channel, ""));
    });
    await vi.waitFor(() => expect(received).toEqual([{ cpuPercent: 55, memoryPercent: 45 }]));
  });
});

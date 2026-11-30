import { describe, it, expect, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { WebSocketServer, WebSocket } from "ws";
import {
  createMuxConnection,
  MuxBusyError,
  MuxPeerRefusedError,
  type MuxChannel,
} from "../../src/services/ssh-agent-mux.js";
import {
  AGENT_CHANNEL_AUTH_HEADER,
  AGENT_CHANNEL_MAX_CHANNELS,
  bindChannelHost,
  channelFetch,
  ChannelBusyError,
  ChannelTransportError,
  resolveHostTransport,
  serveChannelRequest,
  unbindChannelHost,
} from "../../src/services/agent-channel-tunnel.js";
import { HostBusyError } from "../../src/services/remote-host-errors.js";
import {
  HostOutcomeUnknownError,
  HostRequestError,
  HostUnreachableError,
  RemoteHostClient,
} from "../../src/services/remote-host-client.js";
import { isOutcomeUnknown } from "../../src/services/remote-host-errors.js";
import type { ConnectedAgentChannel } from "../../src/plugins/agent-channel.js";

// Both ends of the request tunnel over a real loopback WebSocket, against a
// Fastify "agent" whose /internal/* routes sit behind the same kind of gate as
// routes/internal.ts (the channel's process-local token, no bearer).

const TOKEN = "t".repeat(64);
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  vi.restoreAllMocks();
});

interface Rig {
  entry: ConnectedAgentChannel;
  client: RemoteHostClient;
  /** "down" makes the client see a negotiated-but-disconnected channel. */
  transport: { current: "up" | "down" };
}

type Routes = (agent: FastifyInstance, drop: () => void) => void;

async function rig(routes: Routes): Promise<Rig> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  const port = (wss.address() as { port: number }).port;
  const serverSide = new Promise<WebSocket>((r) => wss.once("connection", r));
  const agentSocket = new WebSocket(`ws://127.0.0.1:${port}`);
  const primarySocket = await serverSide;
  await new Promise((r) => agentSocket.once("open", r));

  const primaryMux = createMuxConnection(primarySocket as never, {
    channelIdParity: "even",
    maxChannels: AGENT_CHANNEL_MAX_CHANNELS,
  });
  const agentMux = createMuxConnection(agentSocket as never, {
    channelIdParity: "odd",
    maxChannels: AGENT_CHANNEL_MAX_CHANNELS,
  });
  const agent = Fastify({ bodyLimit: 8 * 1024 * 1024 });
  agent.addHook("onRequest", async (request, reply) => {
    if (request.headers[AGENT_CHANNEL_AUTH_HEADER] !== TOKEN) {
      return reply.code(401).send({ message: "no channel credential" });
    }
    if (request.headers.authorization) {
      return reply.code(400).send({ message: "peer credential leaked" });
    }
  });
  agent.addContentTypeParser(
    ["application/octet-stream", "image/png", "text/plain"],
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );
  routes(agent, () => agentSocket.terminate());
  await agent.ready();
  agentMux.onChannel((channel) => serveChannelRequest(agent, channel, TOKEN));

  const entry = {
    hostId: "h1",
    socket: primarySocket,
    mux: primaryMux,
    connectedAt: Date.now(),
    protocolVersion: 1,
    negotiatedOperations: ["channel-requests"],
    carriedOperations: ["channel-requests"],
    terminal: null,
    close: () => primaryMux.close(),
  } as unknown as ConnectedAgentChannel;
  const transport = { current: "up" as "up" | "down" };
  const client = new RemoteHostClient({
    hostId: "h1",
    resolveTransport: () =>
      transport.current === "up" ? { kind: "channel", channel: entry } : { kind: "channel-down" },
  });
  closers.push(async () => {
    primaryMux.close();
    agentMux.close();
    primarySocket.terminate();
    agentSocket.terminate();
    wss.close();
    await agent.close();
  });
  return { entry, client, transport };
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

describe("request/response over the outbound channel (#2451)", () => {
  it("replays a GET into the agent's own routes and returns the JSON", async () => {
    const r = await rig((agent) => {
      agent.get("/internal/config", async () => ({ role: "agent" }));
    });
    await expect(r.client.resolveConfig()).resolves.toEqual({ role: "agent" });
  });

  it("carries a raw upload body across several mux windows", async () => {
    const r = await rig((agent) => {
      agent.post("/internal/uploads", async (request) => ({
        path: `/up/${(request.body as Buffer).length}`,
      }));
    });
    const big = Buffer.alloc(1_500_000, 7);
    await expect(r.client.sessions.uploadImage("/work", big, "image/png")).resolves.toEqual({
      path: "/up/1500000",
    });
  });

  it("never lets the peer choose the credential the replay presents", async () => {
    const r = await rig((agent) => {
      agent.get("/internal/config", async () => ({ ok: true }));
    });
    const res = await channelFetch(r.entry, {
      method: "GET",
      path: "/internal/config",
      headers: { authorization: "Bearer x", [AGENT_CHANNEL_AUTH_HEADER]: "wrong" },
      timeoutMs: 2000,
    });
    expect(res.status).toBe(200);
  });

  it("refuses paths outside /internal/, websocket routes and dot segments without replaying them", async () => {
    const r = await rig((agent) => {
      agent.get("/api/hosts", async () => ({ leaked: true }));
    });
    for (const p of [
      "/api/hosts",
      "/internal/ws/attach",
      "/internal/%77s/attach",
      "/internal/%2577s/attach",
      "/internal/%ZZ/attach",
      "/internal/../api/hosts",
      "/internal/%2e%2e/api/hosts",
    ]) {
      const res = await channelFetch(r.entry, { method: "GET", path: p, timeoutMs: 2000 });
      expect(res.status).toBe(400);
    }
  });

  it("keeps the rejection / unreachable distinction", async () => {
    const r = await rig((agent) => {
      agent.post("/internal/uploads", async (_req, reply) =>
        reply.code(422).send({ message: "no" }),
      );
      agent.get("/internal/config", async (_req, reply) => reply.code(503).send({}));
    });
    await expect(
      r.client.sessions.uploadImage("/w", Buffer.from("x"), "text/plain"),
    ).rejects.toMatchObject({
      constructor: HostRequestError,
      statusCode: 422,
    });
    const err = await r.client.resolveConfig().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostUnreachableError);
    expect(err).not.toBeInstanceOf(HostOutcomeUnknownError);
  });

  it.each([
    [
      "spawn",
      "/internal/sessions",
      (c: RemoteHostClient) =>
        c.sessions.spawn({ id: "s1", cwd: "/w", command: "claude", cols: 80, rows: 24 }),
    ],
    [
      "prompt",
      "/internal/sessions/s1/prompt",
      (c: RemoteHostClient) => c.sessions.prompt("s1", { text: "hi", submit: true }),
    ],
    [
      "git mutation",
      "/internal/git-commit-wip",
      (c: RemoteHostClient) => c.resolveCommitWipChanges("/w", "wip"),
    ],
    [
      "upload",
      "/internal/uploads",
      (c: RemoteHostClient) => c.sessions.uploadFile("/w", Buffer.from("x"), "a.txt"),
    ],
  ])(
    "does not repeat a %s whose result is unknown after a disconnect, nor fall back to inbound",
    async (_name, route, call) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const hits = { n: 0 };
      const r = await rig((agent, drop) => {
        agent.post(route, async () => {
          hits.n++;
          drop(); // the work ran; the answer is lost
          await sleep(200);
          return {};
        });
      });
      const err = await call(r.client).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HostOutcomeUnknownError);
      expect((err as HostOutcomeUnknownError).outcomeUnknown).toBe(true);
      // The channel is gone: the next call is unreachable, not a silent
      // re-send over another transport.
      r.transport.current = "down";
      await expect(call(r.client)).rejects.toBeInstanceOf(HostUnreachableError);
      await sleep(300);
      expect(hits.n).toBe(1);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("treats a dropped read as plain unreachability", async () => {
    const r = await rig((agent, drop) => {
      agent.get("/internal/config", async () => {
        drop();
        await sleep(200);
        return {};
      });
    });
    const err = await r.client.resolveConfig().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostUnreachableError);
    expect(err).not.toBeInstanceOf(HostOutcomeUnknownError);
  });

  it("treats a dropped read-only POST (/internal/read-files) as unreachable, not an unknown outcome (#2637)", async () => {
    const r = await rig((agent, drop) => {
      agent.post("/internal/read-files", async () => {
        drop();
        await sleep(200);
        return {};
      });
    });
    const err = await r.client.files.readFiles("/w", ["a.txt"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostUnreachableError);
    expect(err).not.toBeInstanceOf(HostOutcomeUnknownError);
  });

  it("raises HostOutcomeUnknownError when a non-idempotent POST is in flight when the channel is closed with expired", async () => {
    const r = await rig((agent) => {
      agent.post("/internal/uploads", async () => {
        await sleep(300);
        return { path: "/x" };
      });
    });
    const pending = r.client.sessions
      .uploadFile("/w", Buffer.from("x"), "a.txt")
      .catch((e: unknown) => e);
    await sleep(50);
    (r.entry as { terminal: string | null }).terminal = "expired";
    r.entry.close(4004, "credential expired");
    const err = await pending;
    expect(err).toBeInstanceOf(HostOutcomeUnknownError);
    expect(isOutcomeUnknown(err)).toBe(true);
  });

  it("raises HostRequestError 401 when a POST fails before send on a closed channel with expired terminal reason", async () => {
    const r = await rig((agent) => {
      agent.post("/internal/uploads", async () => ({ path: "/x" }));
    });
    (r.entry as { terminal: string | null }).terminal = "expired";
    r.entry.close(4004, "credential expired");
    const pending = r.client.sessions
      .uploadFile("/w", Buffer.from("x"), "a.txt")
      .catch((e: unknown) => e);
    const err = await pending;
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as HostRequestError).statusCode).toBe(401);
  });

  it("raises HostRequestError 401 on a revoked close of an idempotent GET in flight", async () => {
    const r = await rig((agent) => {
      agent.get("/internal/config", async () => {
        await sleep(300);
        return { role: "agent" };
      });
    });
    const pending = r.client.resolveConfig().catch((e: unknown) => e);
    await sleep(50);
    (r.entry as { terminal: string | null }).terminal = "revoked";
    r.entry.close(4002, "identity revoked");
    const err = await pending;
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as HostRequestError).statusCode).toBe(401);
    expect(isOutcomeUnknown(err)).toBe(false);
  });

  it("enforces the request timeout, reporting that the request had started", async () => {
    const r = await rig((agent) => {
      agent.post("/internal/uploads", async () => {
        await sleep(500);
        return { path: "/x" };
      });
    });
    const err = await channelFetch(r.entry, {
      method: "POST",
      path: "/internal/uploads",
      headers: { "content-type": "text/plain" },
      body: "x",
      timeoutMs: 50,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChannelTransportError);
    expect((err as ChannelTransportError).phase).toBe("after-send");
  });

  it("70 concurrent requests to one host do not fail as unreachable and never exceed 64 open channels", async () => {
    let maxConcurrent = 0;
    const r = await rig((agent) => {
      agent.get("/internal/config", async () => {
        await sleep(50);
        return { ok: true };
      });
    });
    const interval = setInterval(() => {
      const open = r.entry.mux.openChannelCount;
      if (open > maxConcurrent) maxConcurrent = open;
    }, 5);
    try {
      const results = await Promise.all(Array.from({ length: 70 }, () => r.client.resolveConfig()));
      expect(results).toHaveLength(70);
      expect(results.every((res) => (res as unknown as { ok: boolean }).ok === true)).toBe(true);
      expect(maxConcurrent).toBeLessThanOrEqual(64);
      expect(maxConcurrent).toBeGreaterThanOrEqual(40);
    } finally {
      clearInterval(interval);
    }
  });

  it("closes a channel if openChannel resolves after the request has timed out", async () => {
    let resolveOpen!: (ch: unknown) => void;
    const openPromise = new Promise<unknown>((res) => {
      resolveOpen = res;
    });
    const mockChannel = {
      close: vi.fn(),
      send: vi.fn(),
      onData: vi.fn(),
      onEof: vi.fn(),
      onClose: vi.fn(),
    };
    const mockMux = {
      openChannel: vi.fn().mockReturnValue(openPromise),
      close: vi.fn(),
    };
    const entry = {
      hostId: "h1",
      mux: mockMux as never,
    } as unknown as ConnectedAgentChannel;

    const fetchPromise = channelFetch(entry, {
      method: "GET",
      path: "/internal/config",
      timeoutMs: 50,
    });

    await expect(fetchPromise).rejects.toBeInstanceOf(ChannelTransportError);

    resolveOpen(mockChannel);
    await sleep(20);

    expect(mockChannel.close).toHaveBeenCalledTimes(1);
  });

  it("two hosts tunnelling at once do not share a rate bucket", async () => {
    const app = Fastify();
    await app.register(rateLimit, { max: 2, timeWindow: 60_000 });
    app.get("/internal/test", async () => ({ ok: true }));
    await app.ready();
    closers.push(async () => {
      await app.close();
    });

    const sendRequest = async (peerId: string) => {
      let onDataCb: ((chunk: Buffer) => void) | null = null;
      let onEofCb: (() => void) | null = null;
      const sent: Buffer[] = [];
      let resolveDone!: () => void;
      const done = new Promise<void>((res) => {
        resolveDone = res;
      });
      const channel = {
        id: 1,
        closed: false,
        sendWindow: 65536,
        close: vi.fn(() => resolveDone()),
        send: vi.fn((buf: Buffer) => {
          sent.push(buf);
          return true;
        }),
        onData: vi.fn((cb) => {
          onDataCb = cb;
        }),
        onEof: vi.fn((cb) => {
          onEofCb = cb;
        }),
        onClose: vi.fn(),
        onDrain: vi.fn(),
        eof: vi.fn(),
        acknowledgeConsumed: vi.fn(),
      } as unknown as MuxChannel;

      serveChannelRequest(app, channel, "auth-token", peerId);
      onDataCb!(Buffer.from(JSON.stringify({ method: "GET", path: "/internal/test" }) + "\n"));
      onEofCb!();
      await done;
      const headLine = sent[0]?.toString("utf8").split("\n")[0] ?? "";
      const head = JSON.parse(headLine) as { status: number };
      return head.status;
    };

    // Host A hits rate limit
    expect(await sendRequest("host-a")).toBe(200);
    expect(await sendRequest("host-a")).toBe(200);
    expect(await sendRequest("host-a")).toBe(429);

    // Host B is in its own bucket and is not blocked
    expect(await sendRequest("host-b")).toBe(200);

    // Loopback 127.0.0.1 is also separate and not blocked
    const reqLocal = await app.inject({
      method: "GET",
      url: "/internal/test",
      remoteAddress: "127.0.0.1",
    });
    expect(reqLocal.statusCode).toBe(200);
  });

  it("rejects with ChannelBusyError when the slot wait backstop fires on a mux that never settles", async () => {
    vi.useFakeTimers();
    try {
      const mockMux = {
        openChannel: vi.fn((opts?: { onWaiting?: () => void }) => {
          opts?.onWaiting?.();
          return new Promise<never>(() => {});
        }),
        close: vi.fn(),
      };
      const entry = {
        hostId: "h1",
        mux: mockMux as never,
        terminal: null,
      } as unknown as ConnectedAgentChannel;
      const pending = channelFetch(entry, {
        method: "GET",
        path: "/internal/config",
        timeoutMs: 300,
      }).catch((e: unknown) => e);
      // Past the request timeout: the wait is not charged to it ...
      await vi.advanceTimersByTimeAsync(1000);
      let settled = false;
      void pending.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);
      // ... and only the slot-wait backstop ends it, as busy.
      await vi.advanceTimersByTimeAsync(5000);
      const err = await pending;
      expect(err).toBeInstanceOf(ChannelBusyError);
      expect((err as ChannelBusyError).message).toContain("waiting for free channel slot");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a request its full timeout after a 4 s slot wait", async () => {
    vi.useFakeTimers();
    try {
      let acquire: (() => void) | undefined;
      let finish: ((ch: never) => void) | undefined;
      const mockMux = {
        openChannel: vi.fn(
          (opts?: { onWaiting?: () => void; onSlotAcquired?: () => void }) =>
            new Promise((resolve) => {
              opts?.onWaiting?.();
              acquire = () => opts?.onSlotAcquired?.();
              finish = resolve as never;
            }),
        ),
      };
      const entry = {
        hostId: "h1",
        mux: mockMux as never,
        terminal: null,
      } as unknown as ConnectedAgentChannel;
      const pending = channelFetch(entry, {
        method: "POST",
        path: "/internal/sessions",
        timeoutMs: 5000,
      }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(4000);
      acquire!();
      // The slot arrives, then the peer never answers: the request's own 5 s
      // budget applies from here, not the 1 s that was left of it.
      await vi.advanceTimersByTimeAsync(1000);
      const closeHandlers: Array<() => void> = [];
      const ch = {
        send: vi.fn(),
        eof: vi.fn(),
        close: vi.fn(() => closeHandlers.forEach((h) => h())),
        onData: vi.fn(),
        onEof: vi.fn(),
        onClose: vi.fn((h: () => void) => closeHandlers.push(h)),
        onDrain: vi.fn(),
        acknowledgeConsumed: vi.fn(),
        sendWindow: 1 << 20,
        closed: false,
      };
      finish!(ch as never);
      await vi.advanceTimersByTimeAsync(3500);
      let settled = false;
      void pending.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      const err = (await pending) as ChannelTransportError;
      expect(err).toBeInstanceOf(ChannelTransportError);
      expect(err.message).toContain("timed out after 5000 ms");
      expect(err.phase).toBe("after-send");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an open-ack timeout after the slot was granted as a timeout, not busy", async () => {
    vi.useFakeTimers();
    try {
      const mockMux = {
        openChannel: vi.fn(
          (opts?: { onWaiting?: () => void; onSlotAcquired?: () => void }) =>
            new Promise<never>(() => {
              opts?.onWaiting?.();
              opts?.onSlotAcquired?.();
            }),
        ),
      };
      const entry = {
        hostId: "h1",
        mux: mockMux as never,
        terminal: null,
      } as unknown as ConnectedAgentChannel;
      const pending = channelFetch(entry, {
        method: "GET",
        path: "/internal/config",
        timeoutMs: 300,
      }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(400);
      const err = await pending;
      expect(err).toBeInstanceOf(ChannelTransportError);
      expect((err as ChannelTransportError).phase).toBe("before-send");
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps a peer OpenFail to HostBusyError", async () => {
    const r = await rig(() => {});
    vi.spyOn(r.entry.mux, "openChannel").mockRejectedValueOnce(new MuxPeerRefusedError(7));
    await expect(r.client.resolveConfig()).rejects.toBeInstanceOf(HostBusyError);
  });

  it("enforces default request body limit on non-upload paths while permitting large uploads", async () => {
    const r = await rig((agent) => {
      agent.post("/internal/sessions", async () => ({ ok: true }));
      agent.post("/internal/uploads", async (req) => ({
        size: (req.body as Buffer).length,
      }));
    });

    // 2.5MB payload to /internal/sessions (default limit is 2MB)
    const largeBody = Buffer.alloc(2.5 * 1024 * 1024, 65);
    // The primary refuses it before opening a channel (#2674).
    const refused = await channelFetch(r.entry, {
      method: "POST",
      path: "/internal/sessions",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(largeBody.length),
      },
      body: largeBody,
      timeoutMs: 2000,
    }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ChannelTransportError);
    expect(refused).toMatchObject({ phase: "before-send", tooLarge: true });

    // 3MB payload to /internal/uploads (upload limit is 64MB)
    const uploadBody = Buffer.alloc(3 * 1024 * 1024, 66);
    const resUpload = await channelFetch(r.entry, {
      method: "POST",
      path: "/internal/uploads",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(uploadBody.length),
      },
      body: uploadBody,
      timeoutMs: 5000,
    });
    expect(resUpload.status).toBe(200);
    expect(JSON.parse(resUpload.body.toString("utf8"))).toEqual({
      size: 3 * 1024 * 1024,
    });
  });

  it("rejects with ChannelBusyError when openChannel throws MuxBusyError", async () => {
    const r = await rig(() => {});
    vi.spyOn(r.entry.mux, "openChannel").mockRejectedValueOnce(
      new MuxBusyError("local channel cap reached"),
    );
    await expect(
      channelFetch(r.entry, { method: "GET", path: "/internal/sessions", timeoutMs: 1000 }),
    ).rejects.toBeInstanceOf(ChannelBusyError);
  });

  it("maps ChannelBusyError to HostBusyError on RemoteHostClient operations", async () => {
    const r = await rig(() => {});
    vi.spyOn(r.entry.mux, "openChannel").mockRejectedValueOnce(
      new MuxBusyError("local channel cap reached"),
    );
    await expect(r.client.resolveConfig()).rejects.toBeInstanceOf(HostBusyError);
  });
});

describe("resolveHostTransport", () => {
  it("is channel-down when disconnected, channel when negotiated, and unsupported when lacking the op", () => {
    const app = { agentChannels: new Map() } as unknown as FastifyInstance;
    expect(resolveHostTransport(app, "h").kind).toBe("channel-down");
    bindChannelHost(app, "h");
    expect(resolveHostTransport(app, "h").kind).toBe("channel-down");
    const channel = {
      carriedOperations: ["channel-requests"],
    } as unknown as ConnectedAgentChannel;
    app.agentChannels.set("h", channel);
    expect(resolveHostTransport(app, "h")).toEqual({ kind: "channel", channel });
    app.agentChannels.set("h", { carriedOperations: [] } as unknown as ConnectedAgentChannel);
    expect(resolveHostTransport(app, "h")).toEqual({
      kind: "unsupported",
      hostId: "h",
      operation: "channel-requests",
    });
    unbindChannelHost(app, "h");
    expect(resolveHostTransport(app, "h").kind).toBe("unsupported");
    app.agentChannels.clear();
    expect(resolveHostTransport(app, "h").kind).toBe("channel-down");
  });
});

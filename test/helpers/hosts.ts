import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { writeTestAgentIdentity } from "./agent-identity.js";
import type { FastifyInstance } from "fastify";
import { hosts } from "../../src/db/schema.js";
import {
  AGENT_CHANNEL_MAX_CHANNELS,
  bindChannelHost,
  serveChannelRequest,
  unbindChannelHost,
} from "../../src/services/agent-channel-tunnel.js";
import {
  serveChannel,
  type AgentStreamHandlers,
} from "../../src/services/agent-channel-streams.js";
import { createMuxConnection } from "../../src/services/ssh-agent-mux.js";
import {
  AGENT_CHANNEL_REQUESTS_OPERATION,
  AGENT_CHANNEL_STREAMS_OPERATION,
  type ConnectedAgentChannel,
} from "../../src/shared/agent-channel.js";

export interface SeedHostInput {
  name: string;
  // Issue #3619 — a host row stores neither an address nor a token any more.
  // Kept as inputs only to decide whether the seeded row gets a machine
  // identity (the shape every caller relied on): `baseUrl: null` seeds an
  // identity-less row (one that needs re-pair); a URL or a token seeds a
  // paired one.
  baseUrl?: string | null;
  token?: string;
}

/**
 * Insert a remote host row directly for tests that need a pre-existing host
 * fixture after POST /api/hosts was removed (#3535). Calls `app.ready()` so
 * plugins (hostHeartbeatTracker, hostCapacityTracker, etc.) are initialized,
 * matching `await app.inject(...)`.
 */
export async function seedHost(app: FastifyInstance, input: SeedHostInput) {
  await app.ready();
  const id = crypto.randomUUID();
  const hasIdentity =
    input.baseUrl === null ? false : Boolean(input.baseUrl) || Boolean(input.token);
  const [row] = app.db
    .insert(hosts)
    .values({
      id,
      name: input.name,
      ...(hasIdentity
        ? {
            machineCredentialEnc: app.encryption.encryptString(
              crypto.randomBytes(32).toString("hex"),
            ),
          }
        : {}),
      origin: "manual",
      approvedAt: new Date(),
    })
    .returning()
    .all();
  app.reconfigureRemoteEventSubscriptions();
  app.reconfigureSshAgentFanout();
  app.reconfigureControlRelayFanout();
  return {
    id: row.id,
    name: row.name,
    origin: row.origin as "manual",
    role: row.role,
    drained: row.drained,
  };
}

/**
 * Drop-in replacement for `await app.inject({ method: "POST", url: "/api/hosts", payload })`
 * in test fixtures after POST /api/hosts was removed (#3535).
 */
export async function seedHostResponse(app: FastifyInstance, input: SeedHostInput) {
  const host = await seedHost(app, input);
  return {
    statusCode: 201,
    json: <T = typeof host>() => host as T,
    body: JSON.stringify(host),
  };
}

class InMemoryMuxSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  peer!: InMemoryMuxSocket;

  send(data: Buffer | string, _opts?: unknown, cb?: () => void): void {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    queueMicrotask(() => {
      if (this.peer.readyState === 1) {
        this.peer.emit("message", buf, true);
      }
    });
    cb?.();
  }

  close(): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.peer.readyState = 3;
    queueMicrotask(() => {
      this.emit("close", 1000, Buffer.alloc(0));
      this.peer.emit("close", 1000, Buffer.alloc(0));
    });
  }

  terminate(): void {
    this.close();
  }
}

/**
 * Connects `primary` to `agent` over an in-memory outbound channel mux so
 * `primary` reaches `agent`'s `/internal/*` routes without opening a TCP port.
 * Returns a cleanup function that tears down the channel and unbinds the host.
 */
export function connectTestChannel(
  primary: FastifyInstance,
  agent: FastifyInstance,
  hostId: string,
  opts: {
    operations?: readonly string[];
    token?: string;
    streamHandlers?: AgentStreamHandlers;
  } = {},
): () => void {
  const operations = opts.operations ?? [
    AGENT_CHANNEL_REQUESTS_OPERATION,
    AGENT_CHANNEL_STREAMS_OPERATION,
  ];
  const primaryWs = new InMemoryMuxSocket();
  const agentWs = new InMemoryMuxSocket();
  primaryWs.peer = agentWs;
  agentWs.peer = primaryWs;

  const primaryMux = createMuxConnection(primaryWs as never, {
    channelIdParity: "even",
    maxChannels: AGENT_CHANNEL_MAX_CHANNELS,
  });
  const agentMux = createMuxConnection(agentWs as never, {
    channelIdParity: "odd",
    maxChannels: AGENT_CHANNEL_MAX_CHANNELS,
  });

  const token = opts.token ?? agent.agentChannelRequestToken ?? "";
  // Issue #3618 — a test agent boots on a seeded identity; once it is wired
  // up as `hostId`, it is that host, as a paired agent's identity says.
  const sessionsDir = agent.config?.SESSIONS_DIR;
  if (sessionsDir && fs.existsSync(path.join(path.resolve(sessionsDir), "agent-identity.json"))) {
    writeTestAgentIdentity(sessionsDir, hostId);
  }
  agentMux.onChannel((ch) => {
    if (opts.streamHandlers) {
      serveChannel(agent, ch, token, opts.streamHandlers, hostId);
    } else {
      serveChannelRequest(agent, ch, token);
    }
  });

  const entry: ConnectedAgentChannel = {
    hostId,
    socket: primaryWs as never,
    connectedAt: Date.now(),
    protocolVersion: 1,
    negotiatedOperations: [...operations],
    carriedOperations: [...operations],
    mux: primaryMux,
    terminal: null,
    credential: "test-channel-credential",
    close: () => primaryWs.close(),
  };
  primary.agentChannels.set(hostId, entry);
  bindChannelHost(primary, hostId, operations);

  return () => {
    primary.agentChannels.delete(hostId);
    unbindChannelHost(primary, hostId);
    primaryWs.close();
  };
}

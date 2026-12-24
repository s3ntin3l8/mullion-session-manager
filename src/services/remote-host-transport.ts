import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import {
  channelDownError,
  requestViaChannel,
  unsupportedOperationError,
  type HostTransport,
} from "./agent-channel-tunnel.js";
import { HostAwaitingApprovalError } from "./remote-host-errors.js";

// Split out of remote-host-client.ts (issue #2714, #2404): the transport — how
// a request to one host is addressed and answered over its outbound channel.

export class RemoteHostTransport {
  readonly hostId: string;
  // Issue #2451 — how this host is reached right now (see
  // agent-channel-tunnel.ts's resolveHostTransport).
  readonly resolveTransport?: (operation?: string) => HostTransport;
  private readonly isApproved?: () => boolean;
  private readonly log?: FastifyBaseLogger;

  constructor(opts: {
    hostId: string;
    resolveTransport?: (operation?: string) => HostTransport;
    isApproved?: () => boolean;
    channelApp?: FastifyInstance;
  }) {
    this.hostId = opts.hostId;
    this.resolveTransport = opts.resolveTransport;
    this.isApproved = opts.isApproved;
    this.log = opts.channelApp?.log;
  }

  /**
   * Issue #3441 — an unapproved host receives nothing. Checked dynamically
   * against the DB row so approving the host takes effect immediately.
   */
  isHostApproved(): boolean {
    return this.isApproved ? this.isApproved() : true;
  }

  assertApproved(): void {
    if (!this.isHostApproved()) {
      throw new HostAwaitingApprovalError(this.hostId);
    }
  }

  /**
   * How this host is reached for a request/response exchange (#2451, #2620):
   * request(), the file transfers, the HTTP preview forward and the health ping
   * all ask here.
   */
  requestTransport(): HostTransport {
    return this.resolveTransport?.() ?? { kind: "channel-down" };
  }

  async request<T>(path: string, init: RequestInit | undefined, timeoutMs: number): Promise<T> {
    this.assertApproved();
    const transport = this.requestTransport();
    if (transport.kind === "channel") {
      return requestViaChannel<T>(
        this.hostId,
        transport.channel,
        path,
        init,
        timeoutMs,
        ...(this.log ? ([this.log] as const) : []),
      );
    }
    if (transport.kind === "unsupported") {
      throw unsupportedOperationError(this.hostId, transport.operation);
    }
    throw channelDownError(this.hostId);
  }
}

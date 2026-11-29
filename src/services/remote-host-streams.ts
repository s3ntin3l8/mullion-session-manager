import type { WebSocket as NodeWebSocket } from "ws";
import type { AgentChannelStreamKind } from "../shared/agent-channel.js";
import { attachStreamQuery } from "./agent-channel-streams.js";
import type { OpenAttachOptions } from "./remote-host-client-types.js";

// RemoteHostClient streams facet (issue #3289 / #3303; convention in
// remote-host-devices.ts).

export interface StreamsClientDeps {
  openChannel: (
    kind: AgentChannelStreamKind,
    identity: string,
    query?: Record<string, string>,
  ) => NodeWebSocket;
}

export function createStreamsClient({ openChannel }: StreamsClientDeps) {
  return {
    attach(opts: OpenAttachOptions): NodeWebSocket {
      return openChannel("attach", opts.id, attachStreamQuery(opts));
    },

    events(opts?: { cursors?: boolean }): NodeWebSocket {
      const cursors = opts?.cursors ? { cursors: "1" } : undefined;
      return openChannel("events", cursors ? "cursors" : "", cursors);
    },

    sshAgent(): NodeWebSocket {
      return openChannel("ssh-agent", "");
    },

    controlRelay(): NodeWebSocket {
      return openChannel("control-relay", "");
    },
  };
}

export type StreamsClient = ReturnType<typeof createStreamsClient>;

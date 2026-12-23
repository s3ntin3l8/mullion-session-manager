// The protocol policy for outbound fetch() (#4185). undici 8, which Node 26
// bundles, negotiates HTTP/2 by default, so every call to one origin shares a
// single multiplexed session and one stalled connection blocks all of them.
// HTTP/1.1 gives concurrent requests their own connections.
//
// This covers only a fetch() without its own `dispatcher:`. A caller that
// builds its own undici client must pass `allowH2: false` itself (see
// pinned-connect.ts).

import { Agent, setGlobalDispatcher } from "undici";

/**
 * Make the built-in fetch() speak HTTP/1.1. Called once by the server entry
 * point before the app is built, not by buildApp(): the OIDC integration test
 * owns the global dispatcher for its MockAgent. Returns the installed agent.
 */
export function installOutboundDispatcher(): Agent {
  const agent = new Agent({ allowH2: false });
  setGlobalDispatcher(agent);
  return agent;
}

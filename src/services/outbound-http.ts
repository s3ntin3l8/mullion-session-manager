// The protocol policy for outbound fetch() (#4185). undici 8, which Node 26
// bundles, negotiates HTTP/2 by default, so every call to one origin shares a
// single multiplexed session and one stalled connection blocks all of them.
// HTTP/1.1 gives concurrent requests their own connections.
//
// HTTP/2 also hits a Node bug (nodejs/node#67363): a stream closed with
// NO_ERROR and destroyed with its request body still queued sends no
// RST_STREAM, and nghttp2 then queues empty DATA frames inside one native call
// until memory runs out; the event loop never runs again. A fetch() aborted
// during a network stall did that here (about 40 GiB in 45 minutes). Fixed in
// Node 26.15.0 and 24.24.0, and avoided by undici 8.14.0 and newer, which
// resets an aborted stream with CANCEL. `npm run lint` fails on an undici
// dispatcher in src/ without `allowH2: false`.
//
// This covers only a fetch() without its own `dispatcher:`. A caller that
// builds its own undici client uses createOutboundDispatcher(), which also
// keeps Node's environment proxy, or, if it must connect directly, passes
// `allowH2: false` itself (see pinned-connect.ts).

import { Agent, type Dispatcher, EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

/**
 * Whether Node was started with its environment proxy, decided as Node does:
 * the command line wins over NODE_OPTIONS, which wins over NODE_USE_ENV_PROXY,
 * and the last flag wins. These are Node's own settings, needed before the app
 * config exists, so reading process.env here is intended.
 */
function envProxyEnabled(): boolean {
  const nodeOptions = (process.env.NODE_OPTIONS ?? "").replaceAll('"', "").split(/\s+/);
  let enabled = process.env.NODE_USE_ENV_PROXY === "1";
  for (const arg of [...nodeOptions, ...process.execArgv]) {
    const flag = arg.replaceAll("_", "-");
    if (flag === "--use-env-proxy") enabled = true;
    else if (flag === "--no-use-env-proxy") enabled = false;
  }
  return enabled;
}

/**
 * A new HTTP/1.1-only dispatcher, going through HTTP_PROXY / HTTPS_PROXY (minus
 * NO_PROXY) when Node's environment proxy is enabled.
 */
export function createOutboundDispatcher(): Dispatcher {
  if (!envProxyEnabled()) return new Agent({ allowH2: false });
  // `allowH2` reaches the origin, tunneled or direct, but not the connection to
  // an https proxy, where h2 would put every tunnel on one session again.
  return new EnvHttpProxyAgent({
    allowH2: false,
    proxyTls: { allowH2: false },
  } as EnvHttpProxyAgent.Options);
}

/**
 * Make the built-in fetch() speak HTTP/1.1. Called once by the server entry
 * point before the app is built, not by buildApp(): the OIDC integration test
 * owns the global dispatcher for its MockAgent. Returns the installed one.
 */
export function installOutboundDispatcher(): Dispatcher {
  const dispatcher = createOutboundDispatcher();
  setGlobalDispatcher(dispatcher);
  return dispatcher;
}

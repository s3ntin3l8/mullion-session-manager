// Very first: renames the process so `pkill -f "dist/server.js"` from another
// project cannot match (and SIGTERM) Mullion. See src/process-title.ts.
import "./process-title.js";
// First on purpose: patches child_process before any module-scope
// `promisify(execFile)` elsewhere in the graph captures the original.
import "./services/windows-hide-install.js";
import { buildApp } from "./app.js";
import { boundedClose } from "./shutdown.js";
import { listenWithAgentFallback } from "./listen.js";
import { installOutboundDispatcher } from "./services/outbound-http.js";
import { getCachedAgents } from "./services/agent-detect.js";
import {
  parseRecoverKeys,
  setUserShellEnvLogger,
  setUserShellResolveTimeoutMs,
  setUserShellRecoverKeys,
} from "./services/user-shell-env.js";

async function start() {
  // Before buildApp(), so no outbound request can precede it (both roles).
  installOutboundDispatcher();
  const app = await buildApp();

  // Close the server (and DB via the onClose hook) on termination signals.
  const close = boundedClose(app);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, async () => {
      app.log.info(`Received ${signal}, shutting down gracefully`);
      try {
        await close();
        process.exit(0);
      } catch (err) {
        app.log.error(err);
        process.exit(1);
      }
    });
  }

  setUserShellRecoverKeys(parseRecoverKeys(app.config.SESSION_ENV_RECOVER_KEYS));
  setUserShellResolveTimeoutMs(app.config.SESSION_ENV_RESOLVE_TIMEOUT_MS);
  setUserShellEnvLogger(app.log);

  try {
    const address = await listenWithAgentFallback(app);
    app.log.info(`Server listening at ${address}`);
    // Warm the launcher/agent probe cache (one batched login-shell path
    // lookup followed by version probes) before the first palette open.
    // The background refresh must never delay or fail boot.
    getCachedAgents()
      .then((agents) => app.log.debug({ agents: agents.length }, "warmed agent probe cache"))
      .catch(() => {});
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

start();

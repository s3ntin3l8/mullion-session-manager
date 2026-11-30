import fs from "node:fs";
import path from "node:path";

// Issue #3618 — an agent boots only with a stored machine identity and a
// primary URL. These helpers give a test-built agent both. No src/ imports:
// this module is loaded before a test file's hoisted vi.mock() factories run,
// and the src modules that own these names pull in node:child_process.

/** Port 1 fails fast, so the enrollment and channel retry loops reach nothing. */
export const UNREACHABLE_PRIMARY_URL = "http://127.0.0.1:1";

/** The process-local channel replay header (src/services/agent-channel-tunnel.ts). */
export const AGENT_CHANNEL_AUTH_HEADER = "x-mullion-channel-auth";

/** Writes `agent-identity.json` (src/services/agent-identity.ts) into `sessionsDir`. */
export function writeTestAgentIdentity(sessionsDir: string, hostId = "test-agent-host"): void {
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(path.resolve(sessionsDir), "agent-identity.json"),
    JSON.stringify({ hostId, machineCredential: "a1".repeat(32) }),
    // Owner-only, like the real identity file (src/services/agent-identity.ts):
    // callers pass a dir under os.tmpdir(), and CodeQL flags a world-readable
    // credential file created there (js/insecure-temporary-file).
    { mode: 0o600 },
  );
}

/** Env for an agent app built on `sessionsDir`: a seeded identity, an unreachable primary. */
export function pairedAgentEnv(sessionsDir: string): {
  SESSIONS_DIR: string;
  MULLION_PRIMARY_URL: string;
} {
  writeTestAgentIdentity(sessionsDir);
  return { SESSIONS_DIR: sessionsDir, MULLION_PRIMARY_URL: UNREACHABLE_PRIMARY_URL };
}

/** Headers that authenticate an `/internal/*` request on `app` (an agent). */
export function agentAuth(app: { agentChannelRequestToken: string }): Record<string, string> {
  return { [AGENT_CHANNEL_AUTH_HEADER]: app.agentChannelRequestToken };
}

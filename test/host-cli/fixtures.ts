import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// Issue #2194 — a throwaway install root in deploy/install.sh's layout:
// releases/<v>/package.json, current -> releases/<v>, .env, install.json.
export interface FakeHomeOptions {
  version?: string;
  env?: Record<string, string> | null;
  installJson?: Record<string, unknown> | null;
  identity?: boolean;
  agentStatus?: Record<string, unknown>;
}

export function makeHome(dirs: string[], opts: FakeHomeOptions = {}): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-host-"));
  dirs.push(home);
  const version = opts.version ?? "1.2.3";
  const release = path.join(home, "releases", version);
  fs.mkdirSync(path.join(release, "dist", "host-cli"), { recursive: true });
  fs.writeFileSync(path.join(release, "package.json"), JSON.stringify({ version }));
  fs.symlinkSync(release, path.join(home, "current"));
  const sessions = path.join(home, "data", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  if (opts.env !== null) {
    const env = { SESSIONS_DIR: sessions, ...(opts.env ?? {}) };
    fs.writeFileSync(
      path.join(home, ".env"),
      `${Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n")}\n`,
    );
  }
  if (opts.installJson) {
    fs.writeFileSync(path.join(home, "install.json"), JSON.stringify(opts.installJson));
  }
  if (opts.identity) {
    fs.writeFileSync(
      path.join(sessions, "agent-identity.json"),
      JSON.stringify({ hostId: "host-1", machineCredential: "c".repeat(64) }), // pragma: allowlist secret
    );
  }
  if (opts.agentStatus) {
    fs.writeFileSync(path.join(sessions, "agent-status.json"), JSON.stringify(opts.agentStatus));
  }
  return home;
}

export function rmAll(dirs: string[]): void {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}

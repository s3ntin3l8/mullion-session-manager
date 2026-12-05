import fs from "node:fs";
import path from "node:path";

// Issue #2194 — the agent daemon's outbound-channel state, persisted so a
// program outside the daemon (the desktop tray, through `mullion-host status`)
// can see it without a network listener or a credential. The daemon keeps the
// live state in memory (`app.agentChannelStatus`); this file is a published
// copy of it.
//
// It lives NEXT TO the machine identity (SESSIONS_DIR), because that is the
// one directory both the daemon and `mullion-host` already resolve the same
// way. It never carries the machine credential, the pairing code, or the raw
// primary URL (which may carry userinfo): only the primary's origin.

export const AGENT_STATUS_SCHEMA_VERSION = 1;
const STATUS_FILE_NAME = "agent-status.json";

export interface AgentStatusFile {
  schemaVersion: number;
  state: string;
  hostId: string | null;
  primaryOrigin: string | null;
  connectedAt: number | null;
  lastError: string | null;
  updatedAt: number;
  version: string;
  /** The primary's version, when its handshake conveyed one (older primaries omit it). */
  primaryVersion?: string;
}

export function agentStatusPath(sessionsDir: string): string {
  return path.join(path.resolve(sessionsDir), STATUS_FILE_NAME);
}

/** The origin of a primary URL, or null. Never the raw URL: that can carry userinfo. */
export function primaryOriginOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** A version string fit to persist, show and hand to a release lookup. */
export function isVersionString(value: unknown): value is string {
  return typeof value === "string" && /^[0-9A-Za-z.+-]{1,64}$/.test(value);
}

/** Null when the file is missing, unreadable or not the expected shape. */
export function readAgentStatusFile(filePath: string): AgentStatusFile | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<AgentStatusFile>;
    if (typeof parsed.state !== "string" || typeof parsed.updatedAt !== "number") return null;
    return parsed as AgentStatusFile;
  } catch {
    return null;
  }
}

/** Write via a temp file and a rename, so a reader never sees a partial file. */
export function writeFileAtomicSync(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export interface AgentStatusSnapshot {
  state: string;
  hostId: string | null;
  connectedAt: number | null;
  lastError: string | null;
  primaryVersion: string | null;
}

export interface AgentStatusPublisherOptions {
  filePath: string;
  version: string;
  primaryOrigin: string | null;
  /** Minimum spacing between two writes of the SAME state. A state change is written at once. */
  throttleMs?: number;
  now?: () => number;
  write?: (filePath: string, content: string) => void;
  onError?: (err: unknown) => void;
}

export interface AgentStatusPublisher {
  publish(snapshot: AgentStatusSnapshot): void;
  /** Write any pending snapshot now (used on shutdown) and stop the trailing timer. */
  flush(): void;
}

/**
 * Throttled, atomic publisher of the channel state: at most one write per
 * `throttleMs` while the state stays the same (a trailing write keeps the last
 * detail), and an immediate write whenever the state itself changes.
 */
export function createAgentStatusPublisher(
  opts: AgentStatusPublisherOptions,
): AgentStatusPublisher {
  const throttleMs = opts.throttleMs ?? 1000;
  const now = opts.now ?? Date.now;
  const write = opts.write ?? ((p: string, c: string) => writeFileAtomicSync(p, c));
  let lastState: string | null = null;
  let lastWriteAt = -Infinity;
  let pending: AgentStatusSnapshot | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const writeNow = (snapshot: AgentStatusSnapshot): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    pending = null;
    lastState = snapshot.state;
    lastWriteAt = now();
    const body: AgentStatusFile = {
      schemaVersion: AGENT_STATUS_SCHEMA_VERSION,
      state: snapshot.state,
      hostId: snapshot.hostId,
      primaryOrigin: opts.primaryOrigin,
      connectedAt: snapshot.connectedAt,
      lastError: snapshot.lastError,
      updatedAt: lastWriteAt,
      version: opts.version,
      ...(snapshot.primaryVersion ? { primaryVersion: snapshot.primaryVersion } : {}),
    };
    try {
      write(opts.filePath, `${JSON.stringify(body, null, 2)}\n`);
    } catch (err) {
      opts.onError?.(err);
    }
  };

  return {
    publish(snapshot) {
      const copy = { ...snapshot };
      const elapsed = now() - lastWriteAt;
      if (copy.state !== lastState || elapsed >= throttleMs) {
        writeNow(copy);
        return;
      }
      pending = copy;
      if (!timer) {
        timer = setTimeout(() => {
          timer = null;
          if (pending) writeNow(pending);
        }, throttleMs - elapsed);
        timer.unref?.();
      }
    },
    flush() {
      if (pending) writeNow(pending);
      else if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

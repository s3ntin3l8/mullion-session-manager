import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
  agentStatusPath,
  createAgentStatusPublisher,
  primaryOriginOf,
  readAgentStatusFile,
  writeFileAtomicSync,
} from "../../src/services/agent-status-file.js";

// Issue #2194 — the agent daemon's published channel state.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-status-"));
  dirs.push(d);
  return d;
}

const snap = (state: string, extra: Partial<{ lastError: string | null }> = {}) => ({
  state,
  hostId: "host-1",
  connectedAt: null,
  lastError: null,
  primaryVersion: null,
  ...extra,
});

describe("agent-status file", () => {
  it("names only the origin of a primary URL, never its userinfo or path", () => {
    const withUserinfo = "https://u:p@primary.example.com/sub?x=1"; // pragma: allowlist secret
    expect(primaryOriginOf(withUserinfo)).toBe("https://primary.example.com");
    expect(primaryOriginOf("ftp://x")).toBeNull();
    expect(primaryOriginOf("not a url")).toBeNull();
  });

  it("writes atomically and reads back; a malformed file reads as null", () => {
    const dir = tmp();
    const file = agentStatusPath(dir);
    writeFileAtomicSync(file, JSON.stringify({ state: "ready", updatedAt: 1 }));
    expect(readAgentStatusFile(file)).toMatchObject({ state: "ready" });
    expect(fs.readdirSync(dir)).toEqual(["agent-status.json"]);
    fs.writeFileSync(file, "{");
    expect(readAgentStatusFile(file)).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ state: 3 }));
    expect(readAgentStatusFile(file)).toBeNull();
  });

  it("writes every state change at once and throttles repeats of the same state", async () => {
    const writes: Array<Record<string, unknown>> = [];
    let now = 1000;
    const pub = createAgentStatusPublisher({
      filePath: "/unused",
      version: "1.2.3",
      primaryOrigin: "https://primary.example.com",
      throttleMs: 50,
      now: () => now,
      write: (_p, c) => writes.push(JSON.parse(c)),
    });
    pub.publish(snap("connecting"));
    pub.publish(snap("ready"));
    expect(writes.map((w) => w.state)).toEqual(["connecting", "ready"]);
    pub.publish(snap("ready", { lastError: "a" }));
    pub.publish(snap("ready", { lastError: "b" }));
    expect(writes).toHaveLength(2);
    now += 50;
    await new Promise((r) => setTimeout(r, 80));
    // The trailing write carries the latest detail.
    expect(writes).toHaveLength(3);
    expect(writes[2]).toMatchObject({ state: "ready", lastError: "b", version: "1.2.3" });
    expect(writes[2]).not.toHaveProperty("primaryVersion");
    pub.publish(snap("ready", { lastError: "c" }));
    pub.flush();
    expect(writes.at(-1)).toMatchObject({ lastError: "c" });
    pub.flush();
    expect(writes).toHaveLength(4);
  });

  it("reports a write failure instead of throwing", () => {
    const errors: unknown[] = [];
    const pub = createAgentStatusPublisher({
      filePath: "/unused",
      version: "1",
      primaryOrigin: null,
      write: () => {
        throw new Error("disk full");
      },
      onError: (e) => errors.push(e),
    });
    expect(() => pub.publish(snap("idle"))).not.toThrow();
    expect(errors).toHaveLength(1);
  });
});

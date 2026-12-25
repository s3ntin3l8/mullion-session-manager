import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PtyManager, Session } from "../../src/services/pty-manager.js";
import type { ScopeBackend } from "../../src/services/scope/types.js";

describe("PtyManager background sessions", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bg-"));
  const scope = {
    kind: "fake",
    start: async () => {},
    isAliveBatch: async () => ({}),
    stop: async () => {},
    listProcesses: async () => [],
    sampleCpu: async () => new Map([["1", 5]]),
  } satisfies ScopeBackend;
  const manager = () => new PtyManager({ sessionsDir: dir, scope });
  const params = { cwd: dir, command: "sh", cols: 80, rows: 24 };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("announces a background spawn and lists only live background sessions", async () => {
    vi.spyOn(Session.prototype, "spawn").mockResolvedValue();
    const pty = manager();
    const listener = vi.fn();
    const unsubscribe = pty.onBackgroundSpawn(listener);
    pty.getOrCreate({ ...params, id: "1", taskId: 7 });
    pty.getOrCreate({ ...params, id: "2" });
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    expect(pty.backgroundSessionIds()).toEqual([]);
    vi.spyOn(Session.prototype, "isAlive", "get").mockReturnValue(true);
    expect(pty.backgroundSessionIds()).toEqual(["1"]);
    await expect(pty.sampleSessionCpu(["1"])).resolves.toEqual(new Map([["1", 5]]));
    unsubscribe();
  });

  it("still knows a session is in the background after a restart", () => {
    vi.spyOn(Session.prototype, "spawn").mockResolvedValue();
    fs.writeFileSync(
      path.join(dir, "3.state.json"),
      JSON.stringify({ v: 1, launchedAtVersion: "0", state: { backgroundPool: true } }),
    );
    expect(manager().getOrCreate({ ...params, id: "3" }).inBackgroundPool).toBe(true);
  });
});

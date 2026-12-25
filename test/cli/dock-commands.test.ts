import { describe, it, expect, vi } from "vitest";
import { DOCK_START_TIMEOUT_MS } from "../../src/cli/client.mjs";
import { EventEmitter } from "node:events";
import { runCommand } from "../../src/cli/core.mjs";

// #3588 — a dock start may wait for the setup recipe: a long request timeout.
const DOCK_START_OPTS = { timeoutMs: DOCK_START_TIMEOUT_MS };

// `mullion dock …` (#2494: list/start/stop go through the narrow `docks.*`
// ops, Docker log monitors included (#3051); a raw session id keeps the legacy path).

function fakeIo() {
  return {
    stdin: new EventEmitter(),
    stdout: { write: vi.fn() },
    stderr: { write: vi.fn() },
    written: [] as Buffer[],
    getSize: () => ({ cols: 80, rows: 24 }),
    onResize: () => () => {},
    onInterrupt: () => {},
    setRawMode: vi.fn(),
    env: {},
    gitTarget: (): { repo?: string; branch?: string } => ({}),
  };
}

function fakeClient(overrides: Partial<{ request: unknown }> = {}) {
  return {
    tokenSource: "MULLION_AUTH_TOKEN",
    close: vi.fn(),
    request: vi.fn(async () => ({ ok: true })),
    openStream: vi.fn(),
    ...overrides,
  };
}

describe("mullion dock", () => {
  it("dock list with no project falls back to all dock sessions at full scope (400)", async () => {
    const client = fakeClient({
      request: vi.fn(async (op: string) => {
        if (op === "docks.list")
          throw Object.assign(new Error("projectId required"), { status: 400 });
        return [{ id: 1 }];
      }),
    });
    await runCommand(["dock", "list"], { client, io: fakeIo() });
    expect(client.request).toHaveBeenCalledWith("sessions.list", { kind: "dock" });
  });

  it("dock list requests docks.list (own project in a session, or a named one)", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["dock", "list"], { client, io });
    expect(client.request).toHaveBeenCalledWith("docks.list", {});
    await runCommand(["dock", "list", "4"], { client, io });
    expect(client.request).toHaveBeenCalledWith("docks.list", { projectId: "4" });
  });

  it("dock start asks docks.start — a lone id is the caller's own project's control", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["dock", "start", "web"], { client, io });
    expect(client.request).toHaveBeenCalledWith(
      "docks.start",
      { dockControlId: "web" },
      DOCK_START_OPTS,
    );
    await runCommand(["dock", "start", "1", "web", "--branch", "feat/x"], { client, io });
    await runCommand(["dock", "start", "web", "--branch", "feat/y"], { client, io });
    expect(client.request).toHaveBeenCalledWith(
      "docks.start",
      {
        dockControlId: "web",
        branch: "feat/y",
      },
      DOCK_START_OPTS,
    );
    expect(client.request).toHaveBeenCalledWith(
      "docks.start",
      {
        projectId: "1",
        dockControlId: "web",
        branch: "feat/x",
      },
      DOCK_START_OPTS,
    );
  });

  it("dock start runs a Docker log monitor through docks.start, with no fallback (#3051)", async () => {
    const client = fakeClient({
      request: vi.fn(async (op: string) => {
        if (op === "docks.start") throw Object.assign(new Error("not found"), { status: 404 });
        return [];
      }),
    });
    const io = fakeIo();
    // The server's 404 is the answer (a failed command), not a projects.dock lookup.
    const code = await runCommand(["dock", "start", "1", "docker:sanctuary:web"], { client, io });
    expect(code).toBe(1);
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.request).toHaveBeenCalledWith(
      "docks.start",
      { projectId: "1", dockControlId: "docker:sanctuary:web" },
      DOCK_START_OPTS,
    );
  });

  it("dock start and switch carry --host as hostId (#3425)", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["dock", "start", "web", "--host", "mac"], { client, io });
    expect(client.request).toHaveBeenCalledWith(
      "docks.start",
      {
        dockControlId: "web",
        hostId: "mac",
      },
      DOCK_START_OPTS,
    );
    await runCommand(["dock", "start", "1", "web", "--branch", "feat/x", "--host", "mac"], {
      client,
      io,
    });
    expect(client.request).toHaveBeenCalledWith(
      "docks.start",
      {
        projectId: "1",
        dockControlId: "web",
        branch: "feat/x",
        hostId: "mac",
      },
      DOCK_START_OPTS,
    );
    await runCommand(["dock", "switch", "web", "feat/z", "--host", "mac"], { client, io });
    expect(client.request).toHaveBeenCalledWith(
      "docks.switch",
      {
        dockControlId: "web",
        branch: "feat/z",
        hostId: "mac",
      },
      DOCK_START_OPTS,
    );
    await runCommand(["dock", "switch", "web", "--worktree", "../wt", "--host", "mac"], {
      client,
      io,
    });
    expect(client.request).toHaveBeenCalledWith(
      "docks.switch",
      {
        dockControlId: "web",
        worktreePath: "../wt",
        hostId: "mac",
      },
      DOCK_START_OPTS,
    );
  });

  it("dock start/switch reject a repeated or dangling --host", async () => {
    const client = fakeClient();
    const io = fakeIo();
    expect(
      await runCommand(["dock", "start", "web", "--host", "a", "--host", "b"], { client, io }),
    ).toBe(2);
    expect(await runCommand(["dock", "start", "web", "--host"], { client, io })).toBe(2);
    expect(
      await runCommand(["dock", "start", "web", "--host", "--branch", "x"], { client, io }),
    ).toBe(2);
    expect(await runCommand(["dock", "switch", "web", "b", "--host"], { client, io })).toBe(2);
    expect(
      await runCommand(["dock", "switch", "web", "1", "--host", "a", "--host", "b"], {
        client,
        io,
      }),
    ).toBe(2);
    expect(client.request).not.toHaveBeenCalled();
  });

  it("dock start --host does not fall back to the legacy create path on a 404", async () => {
    const client = fakeClient({
      request: vi.fn(async () => {
        throw Object.assign(new Error("not found"), { status: 404 });
      }),
    });
    await runCommand(["dock", "start", "1", "web", "--host", "mac"], { client, io: fakeIo() });
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.request).toHaveBeenCalledWith(
      "docks.start",
      {
        projectId: "1",
        dockControlId: "web",
        hostId: "mac",
      },
      DOCK_START_OPTS,
    );
  });

  it("dock start rejects a repeated or dangling --branch", async () => {
    const client = fakeClient();
    const io = fakeIo();
    expect(
      await runCommand(["dock", "start", "web", "--branch", "a", "--branch", "b"], { client, io }),
    ).toBe(2);
    expect(await runCommand(["dock", "start", "web", "--branch"], { client, io })).toBe(2);
    expect(client.request).not.toHaveBeenCalled();
  });

  it("dock stop <project> <control> and --control use docks.stop", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["dock", "stop", "1", "web"], { client, io });
    expect(client.request).toHaveBeenCalledWith("docks.stop", {
      projectId: "1",
      dockControlId: "web",
    });
    await runCommand(["dock", "stop", "web", "--control"], { client, io });
    expect(client.request).toHaveBeenCalledWith("docks.stop", { dockControlId: "web" });
  });

  it("dock stop kills the given session", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["dock", "stop", "5"], { client, io });
    expect(client.request).toHaveBeenCalledWith("sessions.kill", { sessionId: "5" });
  });

  it("dock logs and dock switch use docks.logs / docks.switch", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["dock", "logs", "web"], { client, io });
    expect(client.request).toHaveBeenCalledWith("docks.logs", { dockControlId: "web" });
    await runCommand(["dock", "logs", "2", "web"], { client, io });
    expect(client.request).toHaveBeenCalledWith("docks.logs", {
      projectId: "2",
      dockControlId: "web",
    });
    await runCommand(["dock", "switch", "web", "feat/x"], { client, io });
    expect(client.request).toHaveBeenCalledWith(
      "docks.switch",
      {
        dockControlId: "web",
        branch: "feat/x",
      },
      DOCK_START_OPTS,
    );
    await runCommand(["dock", "switch", "2", "web", "--worktree", "/p/wt"], { client, io });
    expect(client.request).toHaveBeenCalledWith(
      "docks.switch",
      {
        projectId: "2",
        dockControlId: "web",
        worktreePath: "/p/wt",
      },
      DOCK_START_OPTS,
    );
    expect(await runCommand(["dock", "switch", "web"], { client, io })).toBe(2);
  });

  it("dock config get/set use projects.get_dock_config / set_dock_config", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["dock", "config", "get"], { client, io });
    expect(client.request).toHaveBeenCalledWith("projects.get_dock_config", {});
    await runCommand(["dock", "config", "set", "2", "--remove", "dev"], { client, io });
    expect(client.request).toHaveBeenCalledWith("projects.set_dock_config", {
      projectId: "2",
      remove: "dev",
    });
    await runCommand(["dock", "config", "set", "--upsert", '{"id":"a","command":"a"}'], {
      client,
      io,
    });
    expect(client.request).toHaveBeenCalledWith("projects.set_dock_config", {
      upsert: { id: "a", command: "a" },
    });
    expect(await runCommand(["dock", "config", "set", "--upsert", "{nope"], { client, io })).toBe(
      2,
    );
    expect(await runCommand(["dock", "config", "set"], { client, io })).toBe(2);
    // Anything beyond one projectId and one flag is refused, never silently dropped.
    for (const bad of [
      ["config", "set", "2", "--remove", "dev", "--upsert", "{}"],
      ["config", "set", "--remove", "a", "--remove", "b"],
      ["config", "get", "2", "junk"],
      ["config", "get", "--remove", "dev"],
      ["config", "set", "--remove"],
      ["config", "set", "--remove", "--upsert", "{}"],
    ]) {
      expect(await runCommand(["dock", ...bad], { client, io })).toBe(2);
    }
  });
});

describe("mullion project setup (#3592)", () => {
  it("reads, sets, clears and dry-runs the setup recipe", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["project", "setup"], { client, io });
    expect(client.request).toHaveBeenLastCalledWith("projects.get_setup_recipe", {});
    await runCommand(["project", "setup", "3"], { client, io });
    expect(client.request).toHaveBeenLastCalledWith("projects.get_setup_recipe", {
      projectId: "3",
    });
    await runCommand(["project", "setup", "--set", "npm ci"], { client, io });
    expect(client.request).toHaveBeenLastCalledWith("projects.set_setup_recipe", {
      recipe: "npm ci",
    });
    expect((client as { requestTimeoutMs?: number }).requestTimeoutMs).toBeUndefined();
    await runCommand(["project", "setup", "3", "--clear"], { client, io });
    expect(client.request).toHaveBeenLastCalledWith("projects.set_setup_recipe", {
      projectId: "3",
      recipe: null,
    });
    await runCommand(["project", "setup", "--set", "npm ci", "--run", "--session", "8"], {
      client,
      io,
    });
    expect(client.request).toHaveBeenLastCalledWith("projects.set_setup_recipe", {
      recipe: "npm ci",
      run: true,
      sessionId: "8",
    });
    // The request waits for the run, longer than the runner's 15-minute budget.
    expect((client as { requestTimeoutMs?: number }).requestTimeoutMs).toBeGreaterThan(
      15 * 60 * 1000,
    );
  });

  it("refuses conflicting or incomplete flags", async () => {
    const client = fakeClient();
    const io = fakeIo();
    for (const bad of [
      ["--set", "a", "--clear"],
      ["--run"],
      ["--clear", "--run"],
      ["1", "2"],
      ["--set"],
      ["--bogus"],
    ]) {
      expect(await runCommand(["project", "setup", ...bad], { client, io })).toBe(2);
    }
    expect(client.request).not.toHaveBeenCalled();
  });
});

describe("mullion project setup --wait (#4359)", () => {
  it.each([
    ["ok", 0],
    ["none", 0],
    ["failed", 1],
    ["timeout", 1],
    ["running", 1],
  ])("exits for %s with %i", async (status, code) => {
    const client = fakeClient();
    client.request = vi.fn(async () => ({ status, timedOut: status === "running" }));
    expect(await runCommand(["project", "setup", "--wait"], { client, io: fakeIo() })).toBe(code);
    expect(client.request).toHaveBeenCalledWith("projects.wait_setup", {}, { timeoutMs: 615_000 });
  });

  it("passes --timeout and --session, and refuses the other flags", async () => {
    const client = fakeClient();
    client.request = vi.fn(async () => ({ status: "ok", timedOut: false }));
    const io = fakeIo();
    await runCommand(["project", "setup", "--wait", "--timeout", "5", "--session", "8"], {
      client,
      io,
    });
    expect(client.request).toHaveBeenCalledWith(
      "projects.wait_setup",
      { timeoutMs: 5000, sessionId: "8" },
      { timeoutMs: 20_000 },
    );
    for (const bad of [
      ["--wait", "3"],
      ["--wait", "--set", "npm ci"],
      ["--wait", "--clear"],
      ["--wait", "--run"],
      ["--timeout", "5"],
    ]) {
      expect(await runCommand(["project", "setup", ...bad], { client, io })).toBe(2);
    }
  });
});

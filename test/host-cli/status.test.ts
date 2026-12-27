import { describe, it, expect, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";
import {
  collectStatus,
  formatStatus,
  localBaseUrl,
  notInstalledStatus,
  primaryUpdateCheck,
  primaryUpdateFor,
  updateCachePath,
  updateStatusOf,
  type ReadyProbe,
} from "../../src/host-cli/status.js";
import { STALE_STATUS_SECONDS } from "../../src/services/update-apply.js";
import { homeFromModulePath, loadLayout, resolveSessionsDir } from "../../src/host-cli/layout.js";
import type { UpdateCheckResult, UpdateStatus } from "../../src/shared/types.js";
import { makeHome, rmAll } from "./fixtures.js";

// Issue #2194 — `mullion-host status`: not installed, installed-not-running,
// running-paired, running-unpaired, and the primary's cached update check.

const dirs: string[] = [];
afterEach(() => rmAll(dirs));

const AGENT_ENV = {
  MULLION_ROLE: "agent",
  MULLION_PRIMARY_URL: "https://u:p@primary.example.com/x", // pragma: allowlist secret
};
const up: ReadyProbe = async () => ({ status: 200, body: { sessions: { alive: 2, tracked: 3 } } });
const down: ReadyProbe = async () => null;
const noCheck = vi.fn(async (): Promise<UpdateCheckResult> => {
  throw new Error("not called");
});

function latest(version: string, current = "1.2.3"): UpdateCheckResult {
  return {
    currentVersion: current,
    latestVersion: version,
    updateAvailable: version !== current,
    releaseUrl: null,
    assetUrl: "https://github.com/a.tgz",
    checksumUrl: "https://github.com/a.sha256",
    applyAvailable: true,
    checkedAt: 0,
  };
}

describe("mullion-host status", () => {
  it("reports a missing install as data, not an error", async () => {
    const s = await collectStatus(null, { checkLatest: noCheck });
    expect(s).toMatchObject({ schemaVersion: 1, installed: false, running: false, home: null });
    expect(formatStatus(s)).toMatch(/not installed/);
  });

  it("installed but not running: a stale agent-status file is not reported as live", async () => {
    const home = makeHome(dirs, {
      env: AGENT_ENV,
      identity: true,
      agentStatus: { state: "ready", updatedAt: 5, primaryVersion: "1.3.0" },
    });
    const s = await collectStatus(home, { probe: down, checkLatest: noCheck, platform: "linux" });
    expect(s).toMatchObject({
      installed: true,
      role: "agent",
      version: "1.2.3",
      service: "mullion-agent.service",
      running: false,
      sessions: null,
      paired: true,
      channel: null,
      dashboardUrl: "https://primary.example.com",
      update: { available: true, targetVersion: "1.3.0" },
      updatePhase: "idle",
    });
  });

  it("running and paired: the channel state, sessions and no credential", async () => {
    const home = makeHome(dirs, {
      env: AGENT_ENV,
      identity: true,
      installJson: { role: "agent", service: "com.mullion.agent" },
      agentStatus: {
        state: "ready",
        primaryOrigin: "https://primary.example.com",
        connectedAt: 10,
        lastError: null,
        updatedAt: 11,
        primaryVersion: "1.2.3",
      },
    });
    const s = await collectStatus(home, { probe: up, checkLatest: noCheck });
    expect(s).toMatchObject({
      running: true,
      sessions: { alive: 2, tracked: 3 },
      paired: true,
      service: "com.mullion.agent",
      channel: { state: "ready", connectedAt: 10, updatedAt: 11 },
      update: { available: false, targetVersion: "1.2.3" },
    });
    expect(JSON.stringify(s)).not.toContain("c".repeat(64));
    expect(formatStatus(s)).toMatch(/Channel:\s+ready/);
  });

  it("running but unpaired: a malformed identity counts as not paired", async () => {
    const home = makeHome(dirs, { env: AGENT_ENV });
    fs.writeFileSync(path.join(home, "data", "sessions", "agent-identity.json"), "{}");
    const s = await collectStatus(home, {
      probe: async () => ({ status: 503, body: { status: "unavailable" } }),
      checkLatest: noCheck,
    });
    expect(s).toMatchObject({ running: true, sessions: null, paired: false, update: null });
    expect(formatStatus(s)).toMatch(/Paired:\s+no/);
  });

  it("a primary: dashboard URL, and the update check cached in a file", async () => {
    const home = makeHome(dirs, { env: { MULLION_ROLE: "primary", PORT: "4000" } });
    const check = vi.fn(async () => latest("1.4.0"));
    // Keeps the loopback server-info call away from any server really listening.
    const fetchPublicUrl = async () => null;
    const s = await collectStatus(home, {
      probe: up,
      checkLatest: check,
      platform: "darwin",
      fetchPublicUrl,
    });
    expect(s).toMatchObject({
      role: "primary",
      service: "com.mullion.primary",
      paired: false,
      dashboardUrl: "http://localhost:4000",
      update: { available: true, targetVersion: "1.4.0" },
    });
    expect(formatStatus(s)).toMatch(/1\.4\.0 available/);
    await collectStatus(home, { probe: up, checkLatest: check, fetchPublicUrl });
    expect(check).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(updateCachePath(home), "utf8")).result.latestVersion).toBe(
      "1.4.0",
    );
  });

  it("never waits on GitHub past the budget, and remembers a failure", async () => {
    const home = makeHome(dirs, { env: { MULLION_PUBLIC_URL: "https://m.example.com" } });
    const layout = loadLayout(home);
    const slow = vi.fn(() => new Promise<UpdateCheckResult>(() => {}));
    expect(await primaryUpdateCheck(layout, slow, { budgetMs: 20 })).toBeNull();
    // A timeout is remembered like a failure: the next poll does not wait again.
    expect(await primaryUpdateCheck(layout, slow, { budgetMs: 20 })).toBeNull();
    expect(slow).toHaveBeenCalledTimes(1);
    fs.rmSync(updateCachePath(home));
    const failing = vi.fn(async (): Promise<UpdateCheckResult> => {
      throw new Error("offline");
    });
    expect(await primaryUpdateCheck(layout, failing)).toBeNull();
    expect(await primaryUpdateCheck(layout, failing)).toBeNull();
    expect(failing).toHaveBeenCalledTimes(1);
    const s = await collectStatus(home, { probe: down, checkLatest: failing });
    expect(s.dashboardUrl).toBe("https://m.example.com");
  });

  it("runs the /ready probe and the GitHub check side by side, not one after the other", async () => {
    const home = makeHome(dirs, { env: { MULLION_ROLE: "primary" } });
    let probeSettled = false;
    let probeSettledWhenChecked: boolean | null = null;
    const probe: ReadyProbe = () =>
      new Promise((resolve) =>
        setTimeout(() => {
          probeSettled = true;
          resolve(null);
        }, 30),
      );
    const check = vi.fn(async () => {
      probeSettledWhenChecked = probeSettled;
      return latest("1.4.0");
    });
    await collectStatus(home, { probe, checkLatest: check });
    expect(probeSettledWhenChecked).toBe(false);
  });

  it("never offers the installed version as an update, even from a stale cache", async () => {
    // A cached answer from before the last update, kept by a recent failure.
    const home = makeHome(dirs, { version: "1.4.0", env: { MULLION_ROLE: "primary" } });
    fs.mkdirSync(path.dirname(updateCachePath(home)), { recursive: true });
    fs.writeFileSync(
      updateCachePath(home),
      JSON.stringify({ checkedAt: Date.now(), error: "offline", result: latest("1.4.0", "1.2.3") }),
    );
    const s = await collectStatus(home, { probe: down, checkLatest: noCheck });
    expect(s.update).toEqual({ available: false, targetVersion: "1.4.0" });
    expect(primaryUpdateFor(latest("1.4.0", "1.2.3"), "1.2.3").available).toBe(true);
  });

  it.each([
    ["darwin", "denied", "denied", /Full Disk Access: not granted/],
    ["darwin", "granted", "granted", /Full Disk Access: granted/],
    ["darwin", "unknown", "unknown", /Full Disk Access: unknown/],
    ["darwin", undefined, null, null],
    ["darwin", "yes", null, null],
    ["linux", "granted", null, null],
  ] as const)(
    "Full Disk Access on %s with %s from /ready",
    async (platform, reported, expected, line) => {
      const home = makeHome(dirs, { env: AGENT_ENV });
      const s = await collectStatus(home, {
        probe: async () => ({ status: 200, body: { macosFullDiskAccess: reported } }),
        checkLatest: noCheck,
        platform,
        fetchPublicUrl: async () => null,
      });
      expect(s.macosFullDiskAccess).toBe(expected);
      if (line) expect(formatStatus(s)).toMatch(line);
      else expect(formatStatus(s)).not.toContain("Full Disk Access");
    },
  );

  it.each([
    ["darwin", "armed", "armed", /Keep awake: armed/],
    ["darwin", "idle", "idle", /Keep awake: idle/],
    ["darwin", "disabled", "disabled", /Keep awake: disabled/],
    ["darwin", "unavailable", "unavailable", /Keep awake: unavailable/],
    ["darwin", undefined, null, null],
    ["darwin", "toString", null, null],
    ["linux", "armed", null, null],
  ] as const)(
    "keep-awake on %s with %s from /ready",
    async (platform, reported, expected, line) => {
      const home = makeHome(dirs, { env: AGENT_ENV });
      const s = await collectStatus(home, {
        probe: async () => ({ status: 200, body: { macosKeepAwake: reported } }),
        checkLatest: noCheck,
        platform,
        fetchPublicUrl: async () => null,
      });
      expect(s.schemaVersion).toBe(1);
      expect(s.macosKeepAwake).toBe(expected);
      if (line) expect(formatStatus(s)).toMatch(line);
      else expect(formatStatus(s)).not.toContain("Keep awake");
    },
  );

  it("has no keep-awake state for a stopped server", async () => {
    const home = makeHome(dirs, { env: AGENT_ENV });
    const s = await collectStatus(home, {
      probe: down,
      checkLatest: noCheck,
      platform: "darwin",
      fetchPublicUrl: async () => null,
    });
    expect(s.macosKeepAwake).toBeNull();
    expect(notInstalledStatus(null).macosKeepAwake).toBeNull();
  });

  describe("updateStatus (#3865)", () => {
    const writeUpdateStatus = (home: string, status: object) =>
      fs.writeFileSync(path.join(home, ".update-status.json"), JSON.stringify(status));
    const primary = { env: { MULLION_ROLE: "primary" } };
    const cached = async () => latest("1.2.3");

    it("a missing status file gives null", async () => {
      const home = makeHome(dirs, primary);
      const s = await collectStatus(home, { probe: down, checkLatest: cached });
      expect(s.updateStatus).toBeNull();
      expect(s.updatePhase).toBe("idle");
      expect(notInstalledStatus(null).updateStatus).toBeNull();
    });

    it("a fresh in-flight phase is not stale", async () => {
      const home = makeHome(dirs, primary);
      const updatedAt = Math.floor(Date.now() / 1000) - 60;
      writeUpdateStatus(home, { phase: "downloading", version: "1.3.0", updatedAt });
      const s = await collectStatus(home, { probe: down, checkLatest: cached });
      expect(s.updateStatus).toEqual({ phase: "downloading", updatedAt, stale: false });
      expect(s.updatePhase).toBe("downloading");
      expect(formatStatus(s)).toMatch(/Updating:\s+downloading\n/);
    });

    it("an in-flight phase older than STALE_STATUS_SECONDS is stale, and says so", async () => {
      const home = makeHome(dirs, primary);
      const updatedAt = Math.floor(Date.now() / 1000) - STALE_STATUS_SECONDS - 60;
      writeUpdateStatus(home, { phase: "installing", updatedAt });
      const s = await collectStatus(home, { probe: down, checkLatest: cached });
      expect(s.updateStatus).toEqual({ phase: "installing", updatedAt, stale: true });
      // Kept unchanged for older consumers.
      expect(s.updatePhase).toBe("installing");
      expect(formatStatus(s)).toMatch(
        /installing — looks interrupted.*\n\s+run `mullion-host update` to retry/,
      );
    });

    it("an in-flight phase without a timestamp is stale; a finished one never is", () => {
      expect(updateStatusOf({ phase: "restarting" })).toEqual({
        phase: "restarting",
        updatedAt: null,
        stale: true,
      });
      const corrupt = { phase: "installing", updatedAt: "abc" } as unknown as UpdateStatus;
      expect(updateStatusOf(corrupt)).toEqual({
        phase: "installing",
        updatedAt: null,
        stale: true,
      });
      expect(updateStatusOf({ phase: "done", updatedAt: 1 })).toEqual({
        phase: "done",
        updatedAt: 1,
        stale: false,
      });
    });

    it("an unparseable status file gives null", async () => {
      const home = makeHome(dirs, primary);
      fs.writeFileSync(path.join(home, ".update-status.json"), "{not json");
      const s = await collectStatus(home, { probe: down, checkLatest: cached });
      expect(s.updateStatus).toBeNull();
      expect(s.updatePhase).toBe("idle");
      writeUpdateStatus(home, {});
      expect((await collectStatus(home, { probe: down, checkLatest: cached })).updateStatus).toBe(
        null,
      );
    });
  });

  it("probes loopback for a wildcard bind", () => {
    expect(localBaseUrl({ HOST: "0.0.0.0", PORT: "3100" })).toBe("http://127.0.0.1:3100");
    expect(localBaseUrl({ HOST: "::" })).toBe("http://[::1]:3000");
    expect(localBaseUrl({})).toBe("http://127.0.0.1:3000");
  });
});

describe("install layout", () => {
  it("finds the install root from a module inside a release", () => {
    const home = makeHome(dirs);
    const real = fs.realpathSync(home);
    expect(
      homeFromModulePath(path.join(real, "releases", "1.2.3", "dist", "host-cli", "main.js")),
    ).toBe(real);
    expect(homeFromModulePath(path.join(home, "current", "dist", "host-cli", "main.js"))).toBe(
      home,
    );
    expect(homeFromModulePath("/repo/dist/host-cli/main.js")).toBeNull();
  });

  it("resolves SESSIONS_DIR the way install.sh does", () => {
    expect(resolveSessionsDir("/h", {}, false)).toBe("/h/data/sessions");
    expect(resolveSessionsDir("/h", {}, true)).toBe("/h/current/data/sessions");
    expect(resolveSessionsDir("/h", { SESSIONS_DIR: "/abs" }, true)).toBe("/abs");
    expect(resolveSessionsDir("/h", { SESSIONS_DIR: "rel" }, true)).toBe("/h/current/rel");
  });

  it("falls back to install.json's version and the role's service names", () => {
    const home = makeHome(dirs, {
      env: null,
      installJson: { role: "agent", version: "0.9.0", taskName: "Mullion-agent" },
    });
    fs.rmSync(path.join(home, "current", "package.json"));
    const layout = loadLayout(home, "win32");
    expect(layout).toMatchObject({ role: "agent", version: "0.9.0", service: "Mullion-agent" });
    expect(loadLayout(makeHome(dirs, { env: null }), "win32").service).toBe("Mullion-primary");
    // The daemon's own override wins over install.json, as in service-unit.ts.
    const renamed = makeHome(dirs, {
      env: { MULLION_SERVICE_UNIT: "my-mullion.service" },
      installJson: { service: "mullion.service" },
    });
    expect(loadLayout(renamed, "linux").service).toBe("my-mullion.service");
  });
});

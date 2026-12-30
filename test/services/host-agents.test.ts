import type * as HostCapabilities from "../../src/services/host-capabilities.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import type { DetectedAgent } from "../../src/services/agent-detect.js";
import { detectedClis } from "../helpers/detected-clis.js";

// Local detection and the remote client are stubbed (no login shell, no
// network), the way test/services/agent-detect.test.ts stubs child_process.
const getCachedAgents = vi.fn();
const getCachedCapabilities = vi.fn();
vi.mock("../../src/services/host-capabilities.js", async (importOriginal) => ({
  ...(await importOriginal<typeof HostCapabilities>()),
  warmCapabilitiesOnReady: vi.fn(),
  getCachedCapabilities: (...args: unknown[]) => getCachedCapabilities(...args),
}));
vi.mock("../../src/services/agent-detect.js", () => ({
  getCachedAgents: (...args: unknown[]) => getCachedAgents(...args),
  getAgentsReadAt: () => undefined,
}));
const client = {
  detectCapabilities: vi.fn(),
  detectSessionEnv: vi.fn(),
  detectProtocol: vi.fn(),
  config: { agents: vi.fn(), read: vi.fn(), refreshAgents: vi.fn() },
};
vi.mock("../../src/services/remote-host-client.js", async () => {
  class HostRequestError extends Error {
    constructor(
      public hostId: string,
      public statusCode: number,
    ) {
      super(`status ${statusCode}`);
    }
  }
  return { getRemoteHostClient: () => client, HostRequestError };
});

const {
  CAPABILITIES_INLINE_WAIT_MS,
  HostAgentTracker,
  summarizeHostClis,
  isOlderVersion,
  staleAgentVersions,
  hostLaunchOptions,
  gateLaunchOptions,
  gateOperation,
  hostSupports,
  PROTOCOL_READ_TIMEOUT_MS,
  PROTOCOL_READ_FAILURE_TTL_MS,
  protocolStatus,
  refreshHostProtocolSoon,
  forceReadHostClis,
  refreshLocalAgents,
  refreshRemoteHostAgents,
  requireLaunchOptions,
  requireOperation,
  unsupportedOperation,
  ensureHostProtocol,
  ensureRemoteHostProtocols,
} = await import("../../src/services/host-agents.js");
const { HostHeartbeatTracker } = await import("../../src/services/host-heartbeat.js");
const { HostRequestError } = await import("../../src/services/remote-host-client.js");
const { AGENT_OPERATIONS, LEGACY_BASELINE, PROTOCOL_VERSION } =
  await import("../../src/shared/agent-protocol.js");

function agent(
  bin: string,
  available: boolean,
  kind: "agent" | "shell" = "agent",
  version?: string,
): DetectedAgent {
  return {
    id: `${kind}:${bin}`,
    title: bin,
    command: bin,
    kind,
    available,
    path: available ? `/usr/bin/${bin}` : null,
    ...(version ? { version } : {}),
    emits: [],
  };
}

// This suite tests the unread/legacy behaviour itself (test/helpers/default-host-protocol.ts).
process.env.MULLION_TEST_REAL_PROTOCOL = "1";

function fakeApp(
  tracker: InstanceType<typeof HostAgentTracker> | undefined,
  heartbeatTracker?: InstanceType<typeof HostHeartbeatTracker>,
  hostRows?: Array<{ id: string; drained?: boolean; platform?: string }>,
) {
  return {
    hostAgentTracker: tracker,
    hostHeartbeatTracker: heartbeatTracker,
    db: {
      select: () => ({
        from: () => ({
          all: () =>
            (hostRows ?? []).map((h) => ({
              id: h.id,
              drained: h.drained ?? false,
              platform: h.platform ?? null,
            })),
        }),
      }),
    },
    config: { HOST_AGENTS_TTL_SECONDS: 600 },
    log: { debug: vi.fn(), warn: vi.fn() },
  } as unknown as FastifyInstance;
}

describe("host agent tracker (issue #2240)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    client.detectCapabilities.mockResolvedValue({ capabilities: [] });
    getCachedCapabilities.mockResolvedValue([]);
    client.detectSessionEnv.mockResolvedValue(null);
  });

  const timedOut = (bin: string, kind: "agent" | "shell" = "agent") => ({
    ...agent(bin, false, kind),
    probeError: "timeout" as const,
  });
  it.each([
    ["an unread list is unknown", null, null, null],
    [
      "only available agent CLIs count, never shells, each with its reported version",
      [
        agent("bash", true, "shell", "5.9.0"),
        agent("claude", true, "agent", "2.1.331"),
        agent("codex", false, "agent", "0.174.0"),
        agent("agy", true),
      ],
      ["claude", "agy"],
      { claude: "2.1.331" },
    ],
    [
      "a failed agent probe makes the names unknown, so a timeout never reads as not installed",
      [timedOut("claude"), agent("codex", true)],
      null,
      {},
    ],
    [
      "a failed shell probe says nothing about the agent CLIs",
      [timedOut("bash", "shell"), agent("codex", true)],
      ["codex"],
      {},
    ],
  ])("summarizeHostClis: %s", (_name, clis, agents, agentVersions) => {
    expect(summarizeHostClis(clis)).toEqual({ agents, agentVersions });
  });

  it("goes stale after the TTL, and when nothing is cached", () => {
    const tracker = new HostAgentTracker();
    expect(tracker.isStale("h", 1000)).toBe(true);
    tracker.record("h", { clis: [], capabilities: null, mullionVersion: null }, 1000);
    expect(tracker.isStale("h", 500, 1400)).toBe(false);
    expect(tracker.isStale("h", 500, 1500)).toBe(true);
    tracker.invalidateHost("h");
    expect(tracker.get("h")).toBeUndefined();
  });

  it("prunes deleted hosts but keeps the local entry", () => {
    const tracker = new HostAgentTracker();
    tracker.record("local", { clis: [], capabilities: null, mullionVersion: "1" });
    tracker.record("gone", { clis: [], capabilities: null, mullionVersion: "1" });
    tracker.pruneMissing(new Set(["kept"]));
    expect(tracker.get("gone")).toBeUndefined();
    expect(tracker.get("local")).toBeDefined();
  });

  it("compares dotted versions", () => {
    expect(isOlderVersion("0.3.9", "0.3.10")).toBe(true);
    expect(isOlderVersion("0.3.50", "0.3.50")).toBe(false);
    expect(isOlderVersion("1.0.0", "0.9.9")).toBe(false);
    expect(isOlderVersion("v0.3.1", "0.3.2")).toBe(true);
    expect(isOlderVersion("unknown", "0.3.2")).toBe(false);
  });

  it("flags only a remote CLI older than the primary's copy (issue #3812)", () => {
    const warnings = staleAgentVersions(
      { claude: "2.1.331", codex: "0.170.0", agy: "1.6.0" },
      { claude: "2.1.331", codex: "0.174.0", agy: "1.6.0" },
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      agent: "codex",
      version: "0.170.0",
      primaryVersion: "0.174.0",
    });
    expect(warnings[0].message).toMatch(/codex 0\.170\.0/);
    expect(warnings[0].message).toMatch(/0\.174\.0/);
  });

  it("treats a missing or unparseable version as unknown, never older (issue #3812)", () => {
    // The remote version map is absent, or the versions are unparseable.
    expect(staleAgentVersions(null, { codex: "0.174.0" })).toEqual([]);
    expect(staleAgentVersions({}, { codex: "0.174.0" })).toEqual([]);
    expect(staleAgentVersions({ codex: "dev build" }, { codex: "0.174.0" })).toEqual([]);
    // A version the primary has no reading for is unknown too.
    expect(staleAgentVersions({ codex: "0.170.0" }, {})).toEqual([]);
    expect(staleAgentVersions({ codex: "0.170.0" }, null)).toEqual([]);
  });

  it("keeps the remote list as sent, failed probes and shells included (issue #4882)", async () => {
    const tracker = new HostAgentTracker();
    const detected = [agent("bash", true, "shell"), agent("claude", true), timedOut("codex")];
    client.config.agents.mockResolvedValue(detected);
    client.config.read.mockResolvedValue({ version: "0.3.40" });
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(tracker.get("mac")).toMatchObject({
      clis: detected,
      capabilities: [],
      mullionVersion: "0.3.40",
    });
  });

  it("accepts an older agent's list without the optional fields", async () => {
    const tracker = new HostAgentTracker();
    const bare = { id: "agent:claude", command: "claude", kind: "agent", available: true };
    client.config.agents.mockResolvedValue([bare]);
    client.config.read.mockResolvedValue({ version: "0.2.0" });
    await refreshRemoteHostAgents(fakeApp(tracker), "old");
    expect(summarizeHostClis(tracker.get("old")?.clis)).toEqual({
      agents: ["claude"],
      agentVersions: {},
    });
  });

  it("reads the session env: 404 is unknown, another failure keeps the previous reading (#3156)", async () => {
    const env = {
      shell: "/bin/zsh",
      interactiveResolve: "fallback",
      reason: "timeout",
      path: ["/usr/bin"],
      recoveredKeys: [],
    };
    const tracker = new HostAgentTracker();
    client.config.agents.mockResolvedValue([]);
    client.config.read.mockResolvedValue({ version: "1" });
    client.detectSessionEnv.mockResolvedValue(env);
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(tracker.get("mac")?.sessionEnv).toEqual(env);

    client.detectSessionEnv.mockRejectedValue(new HostRequestError("mac", 502, ""));
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(tracker.get("mac")?.sessionEnv).toEqual(env);

    client.detectSessionEnv.mockRejectedValue(new HostRequestError("mac", 404, ""));
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(tracker.get("mac")?.sessionEnv).toBeNull();
  });

  it("records an old agent (404 on the list) as unknown, not as having none", async () => {
    const tracker = new HostAgentTracker();
    client.config.agents.mockRejectedValue(new HostRequestError("mac", 404, ""));
    client.config.read.mockResolvedValue({ version: "0.2.0" });
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(tracker.get("mac")).toMatchObject({
      clis: null,
      mullionVersion: "0.2.0",
    });
  });

  it("keeps the previous entry when the host is unreachable, and survives a version failure", async () => {
    const tracker = new HostAgentTracker();
    tracker.record("mac", {
      clis: detectedClis(["claude"]),
      capabilities: null,
      mullionVersion: "0.3.40",
    });
    client.config.agents.mockRejectedValue(new HostRequestError("mac", 502, ""));
    await expect(refreshRemoteHostAgents(fakeApp(tracker), "mac")).rejects.toThrow();
    expect(tracker.get("mac")?.clis).toEqual(detectedClis(["claude"]));

    client.config.agents.mockResolvedValue([agent("codex", true)]);
    client.config.read.mockRejectedValue(new Error("down"));
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(tracker.get("mac")).toMatchObject({
      clis: detectedClis(["codex"]),
      mullionVersion: null,
    });
  });

  it("does not stack a second refresh on a host that is still being read", async () => {
    const tracker = new HostAgentTracker();
    let release!: () => void;
    client.config.agents.mockReturnValue(
      new Promise<DetectedAgent[]>((r) => (release = () => r([]))),
    );
    client.config.read.mockResolvedValue({ version: "1" });
    const first = refreshRemoteHostAgents(fakeApp(tracker), "mac");
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(client.config.agents).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(tracker.refreshing.has("mac")).toBe(false);
  });

  it("drops a read that raced with a credential change", async () => {
    const tracker = new HostAgentTracker();
    let release!: () => void;
    client.config.agents.mockReturnValue(
      new Promise<DetectedAgent[]>((r) => (release = () => r([agent("claude", true)]))),
    );
    client.config.read.mockResolvedValue({ version: "1" });
    const pending = refreshRemoteHostAgents(fakeApp(tracker), "mac");
    tracker.invalidateHost("mac");
    release();
    await pending;
    expect(tracker.get("mac")).toBeUndefined();
  });

  it("does nothing without a tracker (an agent process)", async () => {
    await refreshRemoteHostAgents(fakeApp(undefined), "mac");
    refreshLocalAgents(fakeApp(undefined));
    expect(client.config.agents).not.toHaveBeenCalled();
    expect(getCachedAgents).not.toHaveBeenCalled();
  });

  it("fills the local host from getCachedAgents() once, then within the TTL", async () => {
    const tracker = new HostAgentTracker();
    const app = fakeApp(tracker);
    getCachedAgents.mockResolvedValue([agent("claude", true)]);
    refreshLocalAgents(app);
    await vi.waitFor(() => expect(tracker.get("local")?.clis).toEqual(detectedClis(["claude"])));
    refreshLocalAgents(app);
    expect(getCachedAgents).toHaveBeenCalledTimes(1);
  });

  it("leaves the local host unknown when detection fails", async () => {
    const tracker = new HostAgentTracker();
    getCachedAgents.mockRejectedValue(new Error("no shell"));
    refreshLocalAgents(fakeApp(tracker));
    await vi.waitFor(() => expect(getCachedAgents).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(tracker.get("local")).toBeUndefined();
  });

  it("records a remote host's capabilities beside its agents", async () => {
    const tracker = new HostAgentTracker();
    client.config.agents.mockResolvedValue([agent("claude", true)]);
    client.detectCapabilities.mockResolvedValue({ capabilities: ["xcode"] });
    client.config.read.mockResolvedValue({ version: "1" });
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(tracker.get("mac")).toMatchObject({
      clis: detectedClis(["claude"]),
      capabilities: ["xcode"],
    });
  });

  describe("a slow capabilities read (#3511)", () => {
    function deferred<T>() {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => (resolve = r));
      return { promise, resolve };
    }

    it("records the agent list without waiting, then patches capabilities in when they land", async () => {
      vi.useFakeTimers();
      try {
        const tracker = new HostAgentTracker();
        tracker.record("mac", {
          clis: [],
          capabilities: ["android-emulator"],
          mullionVersion: null,
        });
        const caps = deferred<{ capabilities: string[] }>();
        client.config.agents.mockResolvedValue([agent("claude", true)]);
        client.detectCapabilities.mockReturnValue(caps.promise);
        client.config.read.mockResolvedValue({ version: "1" });
        const run = refreshRemoteHostAgents(fakeApp(tracker), "mac");
        await vi.advanceTimersByTimeAsync(CAPABILITIES_INLINE_WAIT_MS);
        await run;
        // Recorded with the previous capabilities, not held for the probe.
        expect(tracker.get("mac")).toMatchObject({
          clis: detectedClis(["claude"]),
          capabilities: ["android-emulator"],
        });
        caps.resolve({ capabilities: ["xcode"] });
        await vi.waitFor(() =>
          expect(tracker.get("mac")).toMatchObject({
            clis: detectedClis(["claude"]),
            capabilities: ["xcode"],
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("drops a late result after the host was invalidated", async () => {
      vi.useFakeTimers();
      try {
        const tracker = new HostAgentTracker();
        const caps = deferred<{ capabilities: string[] }>();
        client.config.agents.mockResolvedValue([agent("claude", true)]);
        client.detectCapabilities.mockReturnValue(caps.promise);
        client.config.read.mockResolvedValue({ version: "1" });
        const run = refreshRemoteHostAgents(fakeApp(tracker), "mac");
        await vi.advanceTimersByTimeAsync(CAPABILITIES_INLINE_WAIT_MS);
        await run;
        expect(tracker.get("mac")).toMatchObject({ capabilities: null });
        tracker.invalidateHost("mac");
        // The new agent's own refresh records a fresh entry (the old read still
        // holds the slot, so capabilities stay unknown); only the epoch guard
        // keeps the OLD agent's late answer out of it.
        await refreshRemoteHostAgents(fakeApp(tracker), "mac");
        expect(tracker.get("mac")).toMatchObject({
          clis: detectedClis(["claude"]),
          capabilities: null,
        });
        caps.resolve({ capabilities: ["xcode"] });
        await caps.promise;
        await vi.advanceTimersByTimeAsync(0);
        expect(tracker.get("mac")).toMatchObject({
          clis: detectedClis(["claude"]),
          capabilities: null,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not start a second capabilities read while one is in flight", async () => {
      vi.useFakeTimers();
      try {
        const tracker = new HostAgentTracker();
        const caps = deferred<{ capabilities: string[] }>();
        client.config.agents.mockResolvedValue([agent("claude", true)]);
        client.detectCapabilities.mockReturnValue(caps.promise);
        client.config.read.mockResolvedValue({ version: "1" });
        const app = fakeApp(tracker);
        const first = refreshRemoteHostAgents(app, "mac");
        await vi.advanceTimersByTimeAsync(CAPABILITIES_INLINE_WAIT_MS);
        await first;
        await refreshRemoteHostAgents(app, "mac");
        expect(client.detectCapabilities).toHaveBeenCalledTimes(1);
        caps.resolve({ capabilities: ["xcode"] });
        await vi.waitFor(() =>
          expect(tracker.get("mac")).toMatchObject({ capabilities: ["xcode"] }),
        );
        // Once it landed, the next refresh reads again.
        client.detectCapabilities.mockResolvedValue({ capabilities: [] });
        await refreshRemoteHostAgents(app, "mac");
        expect(client.detectCapabilities).toHaveBeenCalledTimes(2);
        expect(tracker.get("mac")).toMatchObject({ capabilities: [] });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("records an older agent (404 on capabilities) as unknown and keeps its agents", async () => {
    const tracker = new HostAgentTracker();
    client.config.agents.mockResolvedValue([agent("claude", true)]);
    client.detectCapabilities.mockRejectedValue(new HostRequestError("mac", 404, ""));
    client.config.read.mockResolvedValue({ version: "1" });
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(tracker.get("mac")).toMatchObject({
      clis: detectedClis(["claude"]),
      capabilities: null,
    });
  });

  it("keeps the previous capabilities when a later read fails (not a 404)", async () => {
    const tracker = new HostAgentTracker();
    tracker.record("mac", { clis: [], capabilities: ["xcode"], mullionVersion: null });
    client.config.agents.mockResolvedValue([agent("claude", true)]);
    client.detectCapabilities.mockRejectedValue(new HostRequestError("mac", 502, ""));
    client.config.read.mockResolvedValue({ version: "1" });
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(tracker.get("mac")).toMatchObject({
      clis: detectedClis(["claude"]),
      capabilities: ["xcode"],
    });
  });

  it("keeps the agent list when the capabilities read fails", async () => {
    const tracker = new HostAgentTracker();
    client.config.agents.mockResolvedValue([agent("codex", true)]);
    client.detectCapabilities.mockRejectedValue(new Error("boom"));
    client.config.read.mockResolvedValue({ version: "1" });
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(tracker.get("mac")).toMatchObject({ clis: detectedClis(["codex"]), capabilities: null });
  });

  it("fills the local host's capabilities, and keeps its agents if that fails", async () => {
    const tracker = new HostAgentTracker();
    getCachedAgents.mockResolvedValue([agent("claude", true)]);
    getCachedCapabilities.mockResolvedValue(["android-emulator"]);
    refreshLocalAgents(fakeApp(tracker));
    await vi.waitFor(() =>
      expect(tracker.get("local")).toMatchObject({
        clis: detectedClis(["claude"]),
        capabilities: ["android-emulator"],
      }),
    );

    const failing = new HostAgentTracker();
    getCachedCapabilities.mockRejectedValue(new Error("probe"));
    refreshLocalAgents(fakeApp(failing));
    await vi.waitFor(() =>
      expect(failing.get("local")).toMatchObject({
        clis: detectedClis(["claude"]),
        capabilities: null,
      }),
    );
  });
});

describe("protocol negotiation (issue #2248)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    client.config.agents.mockResolvedValue([]);
    client.detectCapabilities.mockResolvedValue({ capabilities: [] });
    client.config.read.mockResolvedValue({ version: "0.3.1" });
  });

  it("negotiates independently of the release version", async () => {
    const tracker = new HostAgentTracker();
    const app = fakeApp(tracker);
    // A different release than the primary, same protocol, a subset of operations.
    client.config.read.mockResolvedValue({ version: "0.1.0" });
    client.detectProtocol.mockResolvedValue({
      protocolVersion: PROTOCOL_VERSION,
      operations: ["sessions", "git"],
      launchOptions: ["env"],
    });
    await refreshRemoteHostAgents(app, "mac");
    expect(hostSupports(app, "mac", "git")).toBe(true);
    expect(hostSupports(app, "mac", "browser")).toBe(false);
    expect(hostLaunchOptions(app, "mac")).toEqual(["env"]);
    const status = protocolStatus(tracker.get("mac")?.protocol);
    expect(status).toMatchObject({ incompatible: false, legacy: false });
    expect(status?.missingOperations).toContain("browser");
    expect(status?.missingOperations).not.toContain("git");
  });

  it("flags a protocol outside the supported range as incompatible", async () => {
    const tracker = new HostAgentTracker();
    client.detectProtocol.mockResolvedValue({
      protocolVersion: PROTOCOL_VERSION + 1,
      operations: [...AGENT_OPERATIONS],
      launchOptions: [],
    });
    await refreshRemoteHostAgents(fakeApp(tracker), "mac");
    expect(protocolStatus(tracker.get("mac")?.protocol)).toMatchObject({
      incompatible: true,
      protocolVersion: PROTOCOL_VERSION + 1,
    });
  });

  it("maps a 404 to the legacy baseline", async () => {
    const tracker = new HostAgentTracker();
    const app = fakeApp(tracker);
    client.detectProtocol.mockRejectedValue(new HostRequestError("old", 404, ""));
    await refreshRemoteHostAgents(app, "old");
    expect(tracker.get("old")?.protocol).toMatchObject({ legacy: true });
    expect(hostSupports(app, "old", "sessions")).toBe(true);
    expect(hostSupports(app, "old", "updates")).toBe(false);
    expect(hostLaunchOptions(app, "old")).toEqual(LEGACY_BASELINE.launchOptions);
    expect(protocolStatus(tracker.get("old")?.protocol)).toMatchObject({
      legacy: true,
      protocolVersion: null,
      incompatible: false,
    });
  });

  it("treats an unnegotiated host as the legacy baseline, and keeps a reading on a transient failure", async () => {
    const tracker = new HostAgentTracker();
    const app = fakeApp(tracker);
    expect(hostSupports(app, "mac", "sessions")).toBe(true);
    expect(hostSupports(app, "mac", "updates")).toBe(false);
    expect(hostLaunchOptions(app, "mac")).toEqual(LEGACY_BASELINE.launchOptions);
    expect(protocolStatus(null)).toBeNull();
    client.detectProtocol.mockResolvedValue({
      protocolVersion: 1,
      operations: ["git"],
      launchOptions: [],
    });
    await refreshRemoteHostAgents(app, "mac");
    client.detectProtocol.mockRejectedValue(new HostRequestError("mac", 502, ""));
    await refreshRemoteHostAgents(app, "mac");
    expect(hostSupports(app, "mac", "git")).toBe(true);
  });

  it("reads the local host from this build's registry", () => {
    const app = fakeApp(new HostAgentTracker());
    expect(hostSupports(app, "local", "updates")).toBe(true);
    expect(hostLaunchOptions(app, "local")).toContain("skipPermissions");
  });

  it("drops the reading on URL/credential change and re-reads after an update", async () => {
    const tracker = new HostAgentTracker();
    const app = fakeApp(tracker);
    client.detectProtocol.mockResolvedValue({
      protocolVersion: 1,
      operations: ["git"],
      launchOptions: [],
    });
    await refreshRemoteHostAgents(app, "mac");
    tracker.invalidateHost("mac");
    expect(tracker.get("mac")).toBeUndefined();

    // A read that began before the credential change must not record.
    let release!: () => void;
    client.detectProtocol.mockReturnValue(
      new Promise(
        (r) => (release = () => r({ protocolVersion: 1, operations: [], launchOptions: [] })),
      ),
    );
    const inFlight = refreshRemoteHostAgents(app, "mac");
    tracker.invalidateHost("mac");
    release();
    await inFlight;
    expect(tracker.get("mac")).toBeUndefined();

    // After an update: stale immediately, then refreshed to the new build.
    client.detectProtocol.mockResolvedValue({
      protocolVersion: 1,
      operations: ["git"],
      launchOptions: [],
    });
    await refreshRemoteHostAgents(app, "mac");
    client.detectProtocol.mockResolvedValue({
      protocolVersion: 1,
      operations: ["git", "browser"],
      launchOptions: [],
    });
    refreshHostProtocolSoon(app, "mac");
    // The last known reading is still served while the refresh is pending.
    expect(tracker.get("mac")?.protocol).toMatchObject({ operations: ["git"] });
    expect(tracker.get("mac")?.protocolStale).toBe(true);
    expect(tracker.isStale("mac", 60_000)).toBe(true);
    await vi.waitFor(() => expect(hostSupports(app, "mac", "browser")).toBe(true));
  });
});

describe("forced CLI read (#4881)", () => {
  const forced = client.config.refreshAgents;

  it("is not overwritten by a slower read that started before it", () => {
    const tracker = new HostAgentTracker();
    tracker.recordClis("mac", detectedClis(["codex"]), 2_000);
    tracker.record("mac", {
      clis: detectedClis([]),
      clisReadAt: 1_000,
      capabilities: null,
      mullionVersion: null,
    });
    expect(tracker.cliList("mac").clis).toEqual(detectedClis(["codex"]));
  });

  it("shares one read between askers, and reads again for a later one", async () => {
    let release!: (clis: DetectedAgent[]) => void;
    forced.mockReset().mockImplementation(() => new Promise((r) => (release = r)));
    const app = fakeApp(new HostAgentTracker());
    const first = [forceReadHostClis(app, "mac"), forceReadHostClis(app, "mac")];
    await vi.waitFor(() => expect(forced).toHaveBeenCalledTimes(1));
    const later = forceReadHostClis(app, "mac");
    release(detectedClis([]));
    await Promise.all(first);
    await vi.waitFor(() => expect(forced).toHaveBeenCalledTimes(2));
    release(detectedClis(["codex"]));
    await later;
    expect(app.hostAgentTracker!.cliList("mac").clis).toEqual(detectedClis(["codex"]));
  });

  it("drops a list read under a credential that has since changed", async () => {
    const tracker = new HostAgentTracker();
    forced.mockReset().mockImplementation(async () => {
      tracker.invalidateHost("mac");
      return detectedClis(["codex"]);
    });
    await forceReadHostClis(fakeApp(tracker), "mac");
    expect(tracker.get("mac")).toBeUndefined();
  });
});

describe("requireOperation / requireLaunchOptions (issue #2569)", () => {
  function appWith(protocol: Record<string, unknown> | null) {
    const tracker = new HostAgentTracker();
    tracker.record("peer", {
      clis: null,
      capabilities: null,
      mullionVersion: null,
      protocol: protocol as never,
    });
    return fakeApp(tracker);
  }
  const current = {
    protocolVersion: PROTOCOL_VERSION,
    legacy: false,
    operations: ["sessions", "git"],
    launchOptions: ["env", "model"],
  };

  it("passes the local host, an un-negotiated host and a supported operation", () => {
    expect(requireOperation(appWith(null), "local", "browser")).toEqual({ ok: true });
    expect(requireOperation(appWith(current), "peer", "git")).toEqual({ ok: true });
  });

  it("reads an un-negotiated host as the legacy baseline", () => {
    expect(requireOperation(appWith(null), "peer", "sessions")).toEqual({ ok: true });
    expect(requireOperation(appWith(null), "peer", "updates")).toMatchObject({ ok: false });
  });

  it("reports a channel-down host with no cached protocol as unreachable rather than unsupported", () => {
    const app = appWith(null) as unknown as { agentChannels?: Map<string, unknown> };
    app.agentChannels = new Map();
    const gate = requireOperation(app as never, "peer", "browser-targets");
    expect(gate).toEqual({
      ok: false,
      code: "unreachable",
      message: "Host peer is unreachable",
    });
  });

  it("refuses an operation the host lacks, naming it with the Update hint", () => {
    const gate = requireOperation(appWith(current), "peer", "browser");
    expect(gate).toMatchObject({ ok: false, code: "unsupported", missing: ["browser"] });
    expect(!gate.ok && gate.code === "unsupported" && gate.updateHint).toMatch(/Update/);
    expect(gate.ok === false && gate.message).toContain("peer");
  });

  it("reads a legacy peer through the baseline and refuses every operation on an incompatible one", () => {
    const old = { ...LEGACY_BASELINE, legacy: true };
    expect(requireOperation(appWith(old), "peer", "sessions")).toEqual({ ok: true });
    expect(requireOperation(appWith(old), "peer", "updates")).toMatchObject({ ok: false });
    const future = { ...current, protocolVersion: PROTOCOL_VERSION + 1 };
    expect(requireOperation(appWith(future), "peer", "git")).toMatchObject({
      ok: false,
      message: expect.stringContaining("incompatible"),
    });
    // Update is the remedy for an incompatible protocol, so it is never blocked by one.
    expect(
      requireOperation(appWith({ ...future, operations: ["updates"] }), "peer", "updates"),
    ).toEqual({ ok: true });
  });

  it("refuses the launch options a host does not list, and only those", () => {
    const app = appWith(current);
    expect(requireLaunchOptions(app, "peer", ["env", "model"])).toEqual({ ok: true });
    expect(requireLaunchOptions(app, "peer", [])).toEqual({ ok: true });
    const gate = requireLaunchOptions(app, "peer", ["model", "gitIdentity", "githubAuth"]);
    expect(gate).toMatchObject({ ok: false, missing: ["gitIdentity", "githubAuth"] });
    expect(requireLaunchOptions(appWith(null), "peer", ["model"])).toMatchObject({
      ok: false,
      missing: ["model"],
    });
    expect(requireLaunchOptions(appWith(null), "peer", ["env"])).toEqual({ ok: true });
    expect(requireLaunchOptions(app, "local", ["model"])).toEqual({ ok: true });
  });

  it("builds the same refusal a 404 maps to", () => {
    expect(unsupportedOperation("peer", "git")).toMatchObject({
      code: "unsupported",
      missing: ["git"],
    });
  });
});

describe("bounded protocol read before a gate (issue #2596)", () => {
  const currentProtocol = {
    protocolVersion: PROTOCOL_VERSION,
    operations: ["sessions"],
    launchOptions: ["env", "model"],
  };
  beforeEach(() => {
    vi.clearAllMocks();
    client.config.agents.mockResolvedValue([]);
    client.detectCapabilities.mockResolvedValue({ capabilities: [] });
    client.config.read.mockResolvedValue({ version: "0.3.1" });
  });

  it("refuses a launch needing model on a legacy host and allows it on a current one", async () => {
    client.detectProtocol.mockRejectedValue(new HostRequestError("old", 404, ""));
    const legacy = fakeApp(new HostAgentTracker());
    expect(await gateLaunchOptions(legacy, "old", ["model"])).toMatchObject({
      ok: false,
      missing: ["model"],
    });

    client.detectProtocol.mockResolvedValue(currentProtocol);
    const current = fakeApp(new HostAgentTracker());
    expect(await gateLaunchOptions(current, "new", ["model"])).toEqual({ ok: true });
    expect(await gateOperation(current, "new", "sessions")).toEqual({ ok: true });
  });

  it("keeps a known protocol across a renewal", async () => {
    client.detectProtocol.mockResolvedValue(currentProtocol);
    const tracker = new HostAgentTracker();
    const app = fakeApp(tracker);
    await refreshRemoteHostAgents(app, "mac");
    tracker.markProtocolStale("mac");
    expect(tracker.get("mac")?.protocol).toMatchObject({ launchOptions: ["env", "model"] });
    expect(requireLaunchOptions(app, "mac", ["model"])).toEqual({ ok: true });
  });

  it("falls back to the baseline without caching when the read times out or fails", async () => {
    vi.useFakeTimers();
    try {
      client.config.agents.mockReturnValue(new Promise(() => {}));
      const tracker = new HostAgentTracker();
      const app = fakeApp(tracker);
      const gate = gateLaunchOptions(app, "mac", ["model"]);
      await vi.advanceTimersByTimeAsync(PROTOCOL_READ_TIMEOUT_MS + 1);
      expect(await gate).toMatchObject({ ok: false, missing: ["model"] });
      expect(tracker.get("mac")).toBeUndefined();
      expect(tracker.ensuring.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    // A non-404 failure of the handshake: baseline for this decision, nothing cached.
    client.config.agents.mockResolvedValue([]);
    client.detectProtocol.mockRejectedValue(new HostRequestError("mac", 502, ""));
    const tracker = new HostAgentTracker();
    const app = fakeApp(tracker);
    expect(await gateLaunchOptions(app, "mac", ["model"])).toMatchObject({ ok: false });
    expect(tracker.get("mac")?.protocol ?? null).toBeNull();
  });

  it("shares one read between concurrent gates", async () => {
    client.detectProtocol.mockResolvedValue(currentProtocol);
    const app = fakeApp(new HostAgentTracker());
    const gates = await Promise.all([
      gateLaunchOptions(app, "mac", ["model"]),
      gateLaunchOptions(app, "mac", ["model"]),
      gateOperation(app, "mac", "sessions"),
    ]);
    expect(gates).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(client.detectProtocol).toHaveBeenCalledTimes(1);
  });
});

describe("ensureRemoteHostProtocols and failure cooldown (issue #2625)", () => {
  const currentProtocol = {
    protocolVersion: PROTOCOL_VERSION,
    operations: ["sessions", "git"],
    launchOptions: ["env", "model"],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    client.config.agents.mockResolvedValue([]);
    client.detectCapabilities.mockResolvedValue({ capabilities: [] });
    client.config.read.mockResolvedValue({ version: "0.3.1" });
  });

  it("remembers failed protocol reads for 60 seconds and clears on success, renewal or online", () => {
    expect(PROTOCOL_READ_FAILURE_TTL_MS).toBe(60_000);
    const tracker = new HostAgentTracker();
    expect(tracker.hasRecentProtocolReadFailure("h1")).toBe(false);
    tracker.recordProtocolReadFailure("h1", 1000);
    expect(
      tracker.hasRecentProtocolReadFailure("h1", PROTOCOL_READ_FAILURE_TTL_MS, 1000 + 59_999),
    ).toBe(true);
    expect(
      tracker.hasRecentProtocolReadFailure("h1", PROTOCOL_READ_FAILURE_TTL_MS, 1000 + 60_000),
    ).toBe(false);

    // Stale mark (re-registration / renewal) clears it
    tracker.recordProtocolReadFailure("h1", 1000);
    tracker.markProtocolStale("h1");
    expect(tracker.hasRecentProtocolReadFailure("h1")).toBe(false);

    // Invalidation clears it
    tracker.recordProtocolReadFailure("h1", 1000);
    tracker.invalidateHost("h1");
    expect(tracker.hasRecentProtocolReadFailure("h1")).toBe(false);

    // Recording a protocol clears it
    tracker.recordProtocolReadFailure("h1", 1000);
    tracker.record("h1", {
      clis: null,
      capabilities: null,
      mullionVersion: null,
      protocol: { ...currentProtocol, legacy: false },
    });
    expect(tracker.hasRecentProtocolReadFailure("h1")).toBe(false);

    // pruneMissing prunes failure records
    tracker.recordProtocolReadFailure("h1", 1000);
    tracker.pruneMissing(new Set(["other"]));
    expect(tracker.hasRecentProtocolReadFailure("h1")).toBe(false);
  });

  it("with one unreachable host, a second Auto placement within 60 seconds does not wait", async () => {
    vi.useFakeTimers();
    try {
      client.config.agents.mockImplementation(
        () =>
          new Promise((_, reject) => {
            setTimeout(() => reject(new HostRequestError("unreachable-host", 504, "")), 5000);
          }),
      );
      const tracker = new HostAgentTracker();
      const heartbeatTracker = new HostHeartbeatTracker();
      const hostRows = [{ id: "unreachable-host" }];
      const app = fakeApp(tracker, heartbeatTracker, hostRows);

      // First Auto placement: ensureRemoteHostProtocols runs and waits on the bounded read
      const firstRun = ensureRemoteHostProtocols(app);
      await vi.advanceTimersByTimeAsync(PROTOCOL_READ_TIMEOUT_MS + 1);
      await firstRun;
      await vi.advanceTimersByTimeAsync(3000);

      expect(tracker.get("unreachable-host")).toBeUndefined();
      expect(tracker.hasRecentProtocolReadFailure("unreachable-host")).toBe(true);
      expect(client.config.agents).toHaveBeenCalledTimes(1);

      // Second Auto placement 10 seconds later: skips the unreachable host without waiting
      await vi.advanceTimersByTimeAsync(10_000);
      client.config.agents.mockClear();

      await ensureRemoteHostProtocols(app);
      expect(client.config.agents).toHaveBeenCalledTimes(0);

      // After 60 seconds total, the cooldown expires and the next placement tries again
      await vi.advanceTimersByTimeAsync(50_000);
      const thirdRun = ensureRemoteHostProtocols(app);
      await vi.advanceTimersByTimeAsync(PROTOCOL_READ_TIMEOUT_MS + 1);
      await thirdRun;
      await vi.advanceTimersByTimeAsync(3000);
      expect(client.config.agents).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a host the caller names is read despite a remembered failure", async () => {
    const tracker = new HostAgentTracker();
    const app = fakeApp(tracker, new HostHeartbeatTracker(), [{ id: "named-host" }]);
    tracker.recordProtocolReadFailure("named-host");

    await ensureRemoteHostProtocols(app);
    expect(client.config.agents).toHaveBeenCalledTimes(0);

    await ensureRemoteHostProtocols(app, { target: { hostId: "named-host" } });
    expect(client.config.agents).toHaveBeenCalledTimes(1);
  });

  it("hosts a platform target could match are read despite a remembered failure", async () => {
    const tracker = new HostAgentTracker();
    const app = fakeApp(tracker, new HostHeartbeatTracker(), [
      { id: "mac", platform: "darwin" },
      { id: "linux-box", platform: "linux" },
      { id: "unreported" },
    ]);
    for (const id of ["mac", "linux-box", "unreported"]) tracker.recordProtocolReadFailure(id);

    await ensureRemoteHostProtocols(app, { target: { platform: "Darwin" } });
    // The Mac and the host with no platform yet; not the Linux box.
    expect(client.config.agents).toHaveBeenCalledTimes(2);
    expect(tracker.get("mac")).toBeDefined();
    expect(tracker.get("unreported")).toBeDefined();
    expect(tracker.get("linux-box")).toBeUndefined();
  });

  it("a platform target uses the capacity-reported platform when the column is null", async () => {
    const tracker = new HostAgentTracker();
    const app = fakeApp(tracker, new HostHeartbeatTracker(), [{ id: "h" }]) as unknown as {
      hostCapacityTracker: unknown;
    };
    app.hostCapacityTracker = { get: () => ({ capacity: { platform: "darwin" } }) };
    tracker.recordProtocolReadFailure("h");

    await ensureRemoteHostProtocols(app as unknown as FastifyInstance, {
      target: { platform: "win32" },
    });
    expect(client.config.agents).toHaveBeenCalledTimes(0);
    await ensureRemoteHostProtocols(app as unknown as FastifyInstance, {
      target: { platform: "darwin" },
    });
    expect(client.config.agents).toHaveBeenCalledTimes(1);
  });

  it("an offline host is not read at all", async () => {
    const tracker = new HostAgentTracker();
    const heartbeatTracker = new HostHeartbeatTracker();
    heartbeatTracker.markOffline("offline-host");
    const hostRows = [{ id: "offline-host" }];
    const app = fakeApp(tracker, heartbeatTracker, hostRows);

    await ensureRemoteHostProtocols(app);
    expect(client.config.agents).toHaveBeenCalledTimes(0);
    expect(client.detectProtocol).toHaveBeenCalledTimes(0);
    expect(tracker.get("offline-host")).toBeUndefined();
  });

  it("a drained or parked host is not read at all", async () => {
    const tracker = new HostAgentTracker();
    const heartbeatTracker = new HostHeartbeatTracker();
    const hostRows = [{ id: "parked-host", drained: true }];
    const app = fakeApp(tracker, heartbeatTracker, hostRows);

    await ensureRemoteHostProtocols(app);
    expect(client.config.agents).toHaveBeenCalledTimes(0);
    expect(client.detectProtocol).toHaveBeenCalledTimes(0);
    expect(tracker.get("parked-host")).toBeUndefined();
  });

  it("a host coming back online is read on the next placement", async () => {
    vi.useFakeTimers();
    try {
      client.config.agents.mockImplementation(
        () =>
          new Promise((_, reject) => {
            setTimeout(() => reject(new HostRequestError("peer", 504, "")), 5000);
          }),
      );
      const tracker = new HostAgentTracker();
      const heartbeatTracker = new HostHeartbeatTracker();
      heartbeatTracker.setOnOnline((id) => tracker.clearProtocolReadFailure(id));
      const hostRows = [{ id: "peer" }];
      const app = fakeApp(tracker, heartbeatTracker, hostRows);

      // Initial bounded read times out
      const firstRun = ensureRemoteHostProtocols(app);
      await vi.advanceTimersByTimeAsync(PROTOCOL_READ_TIMEOUT_MS + 1);
      await firstRun;
      await vi.advanceTimersByTimeAsync(3000);
      expect(tracker.hasRecentProtocolReadFailure("peer")).toBe(true);

      // Heartbeat sees the host online
      heartbeatTracker.recordSuccess("peer");
      expect(tracker.hasRecentProtocolReadFailure("peer")).toBe(false);

      // Next placement reads the host now that it came back online
      client.config.agents.mockResolvedValue([]);
      client.detectProtocol.mockResolvedValue(currentProtocol);
      await ensureRemoteHostProtocols(app);

      expect(client.detectProtocol).toHaveBeenCalled();
      expect(tracker.get("peer")?.protocol).toMatchObject({ operations: ["sessions", "git"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("an explicit launch on an unknown host still reads once", async () => {
    vi.useFakeTimers();
    try {
      client.config.agents.mockImplementation(
        () =>
          new Promise((_, reject) => {
            setTimeout(() => reject(new HostRequestError("peer", 504, "")), 5000);
          }),
      );
      const tracker = new HostAgentTracker();
      const heartbeatTracker = new HostHeartbeatTracker();
      const hostRows = [{ id: "peer" }];
      const app = fakeApp(tracker, heartbeatTracker, hostRows);

      // Initial placement times out, recording failure
      const placementRun = ensureRemoteHostProtocols(app);
      await vi.advanceTimersByTimeAsync(PROTOCOL_READ_TIMEOUT_MS + 1);
      await placementRun;
      await vi.advanceTimersByTimeAsync(3000);
      expect(tracker.hasRecentProtocolReadFailure("peer")).toBe(true);

      // Now an explicit launch happens targeting "peer" within the 60s window
      client.config.agents.mockResolvedValue([]);
      client.detectProtocol.mockResolvedValue(currentProtocol);

      const gatePromise = gateLaunchOptions(app, "peer", ["model"]);
      expect(await gatePromise).toEqual({ ok: true });
      expect(client.detectProtocol).toHaveBeenCalledTimes(1);
      expect(tracker.get("peer")?.protocol).toMatchObject({ launchOptions: ["env", "model"] });
      expect(tracker.hasRecentProtocolReadFailure("peer")).toBe(false);
      expect(await ensureHostProtocol(app, "peer")).toMatchObject({
        launchOptions: ["env", "model"],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

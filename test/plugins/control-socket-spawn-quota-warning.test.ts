// Issue #4202 — `sessions.spawn_child`'s fan-out quota warning.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  cleanupControlSocketEnv,
  enableControlSocketAuthEnv,
  createRealSession,
  sessionScopeSocket,
  ask,
} from "../helpers/control-socket.js";

const ptyMock = createControlSocketPtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockControlSocketChildProcess(await importOriginal<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");
const { applySettingsPatch } = await import("../../src/services/settings.js");
const { setRunwayKey, clearRunwayKey } = await import("../../src/services/runway-integration.js");
const { fetchRunwayLimits, resetRunwayCache } = await import("../../src/services/runway-client.js");

const RESET_AT = new Date(Date.now() + 60 * 60_000).toISOString();

describe("sessions.spawn_child quota warning (issue #4202)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    enableControlSocketAuthEnv();
    resetRunwayCache();
    app = await buildApp();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    ptyMock.spawnedPtys.length = 0;
    cleanupControlSocketEnv();
    resetRunwayCache();
    vi.unstubAllGlobals();
  });

  /** Configures Runway and answers its poll with `cards`. */
  async function runway(cards: Array<Record<string, unknown>>) {
    applySettingsPatch(app, {
      runway: { apiUrl: "https://runway.example", providerMap: { anthropic: "claude" } },
      sessions: { fanOutQuotaWarnPercent: 70 },
    });
    setRunwayKey(app, "runway-admin-key"); // pragma: allowlist secret
    const limits = cards.map((card) => ({
      provider_id: "anthropic",
      window_type: "session",
      reset_at: RESET_AT,
      ...card,
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ limits }) })),
    );
    await fetchRunwayLimits(app);
  }

  /** A parent's socket, and a spawn over it that returns the reply's result. */
  async function parent() {
    const { hookToken } = await createRealSession(app, ptyMock);
    const socket = await sessionScopeSocket(app, hookToken);
    return async (command = "claude", requestId?: string) => {
      const reply = await ask(socket, "sessions.spawn_child", { command, requestId });
      expect(reply.ok).toBe(true);
      return reply.result as { id: number; quotaWarning?: unknown };
    };
  }

  it("warns from the second live child on the agent, listing only the windows over the threshold", async () => {
    await runway([
      { pct_used: 85 },
      { pct_used: 40, window_type: "weekly" },
      { pct_used: 99, window_type: "daily", stale: true },
      { pct_used: 99, window_type: "monthly", is_unlimited: true },
      { pct_used: 99, window_type: "rolling", provider_id: "openai" },
    ]);
    const spawn = await parent();

    expect((await spawn()).quotaWarning).toBeUndefined();
    await spawn("bash"); // a child on no agent is not counted
    expect((await spawn()).quotaWarning).toBeDefined();
    expect((await spawn()).quotaWarning).toEqual({
      agent: "claude",
      liveChildrenOnAgent: 3,
      windows: [{ windowType: "session", pctUsed: 85, resetAt: RESET_AT }],
      message:
        "3 live children share this agent's quota, which is 85% used in its session window " +
        `(resets ${RESET_AT.slice(11, 16)}Z). Consider fewer parallel children.`,
    });
  });

  it("stays silent under the threshold, with the warning off, and with Runway unconfigured", async () => {
    await runway([{ pct_used: 50 }]);
    const spawn = await parent();
    await spawn();
    expect(await spawn()).not.toHaveProperty("quotaWarning");

    await runway([{ pct_used: 85 }]);
    resetRunwayCache();
    await fetchRunwayLimits(app);
    applySettingsPatch(app, { sessions: { fanOutQuotaWarnPercent: 0 } });
    expect(await spawn()).not.toHaveProperty("quotaWarning");

    applySettingsPatch(app, { sessions: { fanOutQuotaWarnPercent: 70 } });
    clearRunwayKey(app);
    expect(await spawn()).not.toHaveProperty("quotaWarning");
  });

  it("replays the first answer for a retried requestId instead of recomputing it", async () => {
    await runway([{ pct_used: 85 }]);
    const spawn = await parent();
    const first = await spawn("claude", "first");
    const second = await spawn("claude", "second");

    expect(await spawn("claude", "first")).not.toHaveProperty("quotaWarning");
    applySettingsPatch(app, { sessions: { fanOutQuotaWarnPercent: 0 } });
    expect((await spawn("claude", "second")).quotaWarning).toEqual(second.quotaWarning);
    expect(second.quotaWarning).toBeDefined();
    expect(first.quotaWarning).toBeUndefined();
  });

  it("spawns without waiting on Runway, and without a warning, when the fetch throws", async () => {
    await runway([]);
    resetRunwayCache();
    const fetchMock = vi.fn(async () => {
      throw new Error("runway is down");
    });
    vi.stubGlobal("fetch", fetchMock);
    const spawn = await parent();

    await spawn();
    expect(await spawn()).not.toHaveProperty("quotaWarning");
    expect(fetchMock).toHaveBeenCalled();
  });

  it("answers while the Runway fetch is still pending, starting only one", async () => {
    await runway([]);
    resetRunwayCache();
    const fetchMock = vi.fn(() => new Promise<never>(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    const spawn = await parent();

    await spawn();
    expect(await spawn()).not.toHaveProperty("quotaWarning");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

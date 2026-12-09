// Issue #29 — the per-agent quota quarantine, and the pre-claim gate it
// guards.
//
// The rule the whole feature rests on: a task whose agent's provider is out
// of quota must not be CLAIMED, because claiming it takes a concurrency
// slot it cannot use and then fails later for a reason the operator cannot
// see. And the rule that keeps it safe: an agent with NO mapping is never
// quarantined — absence of data must not stop work.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";

// Same fakes as test/services/task-claim.test.ts — the claim path spawns a
// real session, faked so this file exercises the service directly without a
// real systemd --user session in CI.
vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args?: readonly string[], options?: object) => {
      if (command === "git") return actual.spawn(command, args, options);
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      setImmediate(() => {
        ee.emit("exit", 0);
        ee.stdout = new EventEmitter();
        setImmediate(() => ee.emit("close", 0));
      });
      return ee;
    }),
  };
});

vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

import { buildApp } from "../../src/app.js";
import { tasks } from "../../src/db/schema.js";
import { applySettingsPatch } from "../../src/services/settings.js";
import { enqueueTask } from "../../src/services/task-claim.js";
import {
  targetsForProvider,
  claimTargets,
  isEnforceableTarget,
  quarantinedTarget,
  agentQuarantineInfo,
  applyRunwaySnapshot,
  isAgentQuarantined,
  pollRunwayQuota,
  resetRunwayQuarantine,
} from "../../src/services/runway-quarantine.js";
import { setRunwayKey } from "../../src/services/runway-integration.js";
import { resetRunwayCache } from "../../src/services/runway-client.js";

/** A quota snapshot in the shape the client produces. */
function snapshot(
  cards: Array<{
    providerId: string;
    pctUsed?: number | null;
    resetAt?: string | null;
    stale?: boolean;
    isUnlimited?: boolean;
  }>,
) {
  return {
    fetchedAt: new Date(),
    cards: cards.map((card) => ({
      providerId: card.providerId,
      windowType: "weekly",
      pctUsed: card.pctUsed ?? null,
      usedValue: null,
      limitValue: null,
      isUnlimited: card.isUnlimited ?? false,
      resetAt: card.resetAt ? new Date(card.resetAt) : null,
      stale: card.stale ?? false,
      errorType: null,
    })),
  };
}

describe("the Runway quota quarantine (issue #29)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    resetRunwayQuarantine();
    resetRunwayCache();
    app = await buildApp();
    await app.ready();
    applySettingsPatch(app, {
      // The settings live in the database and outlive a single test, so
      // the poll interval is restored here — a test that turns polling off
      // must not make the next one inherit "never poll".
      runway: {
        providerMap: { anthropic: "claude", opencode: "opencode" },
        pollSeconds: 60,
        headroomPercent: 0,
      },
    });
  });

  afterEach(async () => {
    await app.close();
    resetRunwayQuarantine();
    resetRunwayCache();
    vi.restoreAllMocks();
  });

  it("quarantines an agent whose mapped provider is out of quota", () => {
    applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));
    expect(isAgentQuarantined(app, "claude")).toBe(true);
    expect(isAgentQuarantined(app, "opencode")).toBe(false);
  });

  it("quarantines inside the configured headroom and not outside it", () => {
    applySettingsPatch(app, { runway: { headroomPercent: 10 } });
    applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 89 }]));
    expect(isAgentQuarantined(app, "claude")).toBe(false);
    applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 90 }]));
    expect(isAgentQuarantined(app, "claude")).toBe(true);
  });

  it("NEVER quarantines an agent that is not in the provider map", () => {
    // The most important negative case: absence of data must not stop work.
    // Runway reports providers Mullion has no agent for (gemini, github,
    // ollama, …), and Mullion has agents Runway does not report (agy) —
    // neither may ever be quarantined.
    applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));
    expect(isAgentQuarantined(app, "agy")).toBe(false);
    expect(isAgentQuarantined(app, "codex")).toBe(false);
    expect(isAgentQuarantined(app, "gemini")).toBe(false);
  });

  it("does not quarantine a provider whose card is stale", () => {
    // Runway sets `stale` when its collection is failing: the data is real
    // but old, and quarantining on it would stop work for a provider that
    // may well have quota again.
    applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100, stale: true }]));
    expect(isAgentQuarantined(app, "claude")).toBe(false);
  });

  it("does not quarantine an unlimited plan", () => {
    applyRunwaySnapshot(
      app,
      snapshot([{ providerId: "anthropic", pctUsed: 100, isUnlimited: true }]),
    );
    expect(isAgentQuarantined(app, "claude")).toBe(false);
  });

  it("lifts the quarantine when a fresh snapshot says the provider is fine", () => {
    applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));
    expect(isAgentQuarantined(app, "claude")).toBe(true);
    applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 20 }]));
    expect(isAgentQuarantined(app, "claude")).toBe(false);
  });

  it("lifts the quarantine when the provider's window has reset", () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100, resetAt: past }]));
    expect(isAgentQuarantined(app, "claude")).toBe(false);
  });

  it("lifts a standing quarantine by itself once its window closes", () => {
    // The other half of the same rule: the quarantine is raised while the
    // window is still running, and it lifts BY ITSELF when the window
    // closes — no poll, no operator action. The card's own reset time is
    // the release, so this must not wait for the next reading.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const future = new Date(Date.now() + 60_000).toISOString();
      applyRunwaySnapshot(
        app,
        snapshot([{ providerId: "anthropic", pctUsed: 100, resetAt: future }]),
      );
      expect(isAgentQuarantined(app, "claude")).toBe(true);

      vi.setSystemTime(Date.now() + 61_000);
      expect(isAgentQuarantined(app, "claude")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases an agent the snapshot no longer mentions", () => {
    // Runway stopped reporting the provider: an agent that is not being
    // watched must not stay quarantined on the strength of an old reading.
    applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));
    expect(isAgentQuarantined(app, "claude")).toBe(true);
    applyRunwaySnapshot(app, snapshot([{ providerId: "opencode", pctUsed: 10 }]));
    expect(isAgentQuarantined(app, "claude")).toBe(false);
  });

  it("lifts the quarantine when the LAST of a provider's windows resets", () => {
    // Keeping the EARLIEST reset would lift the quarantine while a later
    // window is still exhausted — and auto-claim would then proceed onto a
    // provider with nothing left.
    const soon = new Date(Date.now() + 60_000).toISOString();
    const later = new Date(Date.now() + 600_000).toISOString();
    applyRunwaySnapshot(
      app,
      snapshot([
        { providerId: "anthropic", pctUsed: 100, resetAt: soon },
        { providerId: "anthropic", pctUsed: 100, resetAt: later },
      ]),
    );
    expect(isAgentQuarantined(app, "claude")).toBe(true);
    const info = agentQuarantineInfo(app, "claude");
    // The LATEST window's reset, not the earliest.
    expect(info.resetAt?.getTime()).toBe(new Date(later).getTime());
  });

  it("quarantines when ANY of a provider's cards is exhausted", () => {
    // Runway can report several cards per provider (per model, per window).
    // A provider is out of quota when ANY of them is — Mullion cannot use
    // the provider at all, so a sibling card with room left does not help.
    applyRunwaySnapshot(
      app,
      snapshot([
        { providerId: "anthropic", pctUsed: 10 },
        { providerId: "anthropic", pctUsed: 100 },
      ]),
    );
    expect(isAgentQuarantined(app, "claude")).toBe(true);
  });

  it("maps a provider to its agent through the settings map", () => {
    expect(targetsForProvider(app, "anthropic")).toEqual(["claude"]);
    expect(targetsForProvider(app, "opencode")).toEqual(["opencode"]);
    expect(targetsForProvider(app, "gemini")).toEqual([]);
  });

  describe("opencode provider targets (issue #2054)", () => {
    beforeEach(() => {
      applySettingsPatch(app, {
        runway: {
          providerMap: {
            opencode: "opencode/opencode-go",
            xai: "opencode/xai",
            minimax: ["mcode", "opencode/minimax-coding-plan"],
          },
        },
      });
    });

    it("quarantines only the exhausted provider's target, not every opencode task", () => {
      applyRunwaySnapshot(app, snapshot([{ providerId: "opencode", pctUsed: 100 }]));
      expect(isAgentQuarantined(app, "opencode/opencode-go")).toBe(true);
      expect(isAgentQuarantined(app, "opencode/xai")).toBe(false);
      expect(isAgentQuarantined(app, "opencode")).toBe(false);
    });

    it("quarantines every target of a provider mapped to a list", () => {
      applyRunwaySnapshot(app, snapshot([{ providerId: "minimax", pctUsed: 100 }]));
      expect(isAgentQuarantined(app, "mcode")).toBe(true);
      expect(isAgentQuarantined(app, "opencode/minimax-coding-plan")).toBe(true);
    });

    it("holds a bare `opencode` target for every opencode task", () => {
      applySettingsPatch(app, { runway: { providerMap: { opencode: "opencode" } } });
      applyRunwaySnapshot(app, snapshot([{ providerId: "opencode", pctUsed: 100 }]));
      const held = quarantinedTarget(app, claimTargets(app, "opencode", "xai/grok-4"));
      expect(held?.target).toBe("opencode");
      expect(quarantinedTarget(app, claimTargets(app, "opencode", null))?.target).toBe("opencode");
    });

    it("derives the claim's targets from the resolved model", () => {
      expect(claimTargets(app, "opencode", "xai/grok-4")).toEqual(["opencode", "opencode/xai"]);
      // A model with a nested path still names its first segment's provider.
      expect(claimTargets(app, "opencode", "openrouter/anthropic/claude")).toEqual([
        "opencode",
        "opencode/openrouter",
      ]);
      // No resolved model: opencode picks its own, so every opencode
      // provider the map names is checked.
      expect(claimTargets(app, "opencode", null)).toEqual([
        "opencode",
        "opencode/opencode-go",
        "opencode/xai",
        "opencode/minimax-coding-plan",
      ]);
      expect(claimTargets(app, "claude", "xai/grok-4")).toEqual(["claude"]);
    });

    it("holds a task on the exhausted provider's model and not on another's", () => {
      applyRunwaySnapshot(app, snapshot([{ providerId: "xai", pctUsed: 100 }]));
      expect(quarantinedTarget(app, claimTargets(app, "opencode", "xai/grok-4"))?.target).toBe(
        "opencode/xai",
      );
      expect(quarantinedTarget(app, claimTargets(app, "opencode", "opencode-go/glm"))).toBeNull();
    });

    it("classifies which targets can ever match a claim", () => {
      expect(isEnforceableTarget("claude")).toBe(true);
      expect(isEnforceableTarget("opencode/xai")).toBe(true);
      expect(isEnforceableTarget("claude-code")).toBe(false); // a display name
      expect(isEnforceableTarget("xai")).toBe(false); // a bare provider id
      expect(isEnforceableTarget("claude/xai")).toBe(false); // only opencode has providers
      expect(isEnforceableTarget("opencode/")).toBe(false);
      expect(isEnforceableTarget("opencode/a/b")).toBe(false);
    });

    it("releases a target the map no longer names", () => {
      applyRunwaySnapshot(app, snapshot([{ providerId: "xai", pctUsed: 100 }]));
      applySettingsPatch(app, { runway: { providerMap: { opencode: "opencode/opencode-go" } } });
      applyRunwaySnapshot(app, snapshot([{ providerId: "xai", pctUsed: 100 }]));
      expect(isAgentQuarantined(app, "opencode/xai")).toBe(false);
    });
  });

  it("reads the settings ONCE for the staleness ceiling, not once per candidate", () => {
    // The ceiling depends on the operator's poll interval, and computing it
    // means reading the settings row — a select plus a JSON.parse of the
    // whole blob. `isAgentQuarantined` runs per candidate in the claim
    // sweep and per card in `GET /api/runway/quota`, so reading the
    // settings per call would make a sidebar render
    // `cards × (select + JSON.parse)`. The ceiling is cached instead.
    applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));

    // Warm the cache the way the claim path would.
    expect(isAgentQuarantined(app, "claude")).toBe(true);

    const selectSpy = vi.spyOn(app.db, "select");
    try {
      for (let i = 0; i < 5; i++) {
        expect(isAgentQuarantined(app, "claude")).toBe(true);
      }
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });

  describe("the poll", () => {
    it("releases every quarantine when the integration is UNCONFIGURED", async () => {
      // Nothing left to refresh the reading with, and nothing that could
      // ever lift it — holding the quarantine would strand every task on
      // that agent until a restart.
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));
      expect(isAgentQuarantined(app, "claude")).toBe(true);

      // The URL is cleared (or the key deleted) — the feature is off.
      applySettingsPatch(app, { runway: { apiUrl: "" } });
      const result = await pollRunwayQuota(app);
      expect(result.quarantinedAgents).toEqual([]);
      expect(isAgentQuarantined(app, "claude")).toBe(false);
    });

    it("keeps the previous reading when a CONFIGURED Runway is unreachable", async () => {
      // A transient outage is not the operator turning the feature off: the
      // reading stands until a later poll succeeds.
      applySettingsPatch(app, { runway: { apiUrl: "https://runway.example" } });
      setRunwayKey(app, "runway-admin"); // pragma: allowlist secret
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));
      expect(isAgentQuarantined(app, "claude")).toBe(true);

      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
      const result = await pollRunwayQuota(app);
      expect(result.quarantinedAgents).toEqual(["claude"]);
      expect(isAgentQuarantined(app, "claude")).toBe(true);
      vi.unstubAllGlobals();
    });

    it("honours the operator's poll interval instead of fetching on every tick", async () => {
      applySettingsPatch(app, {
        runway: { apiUrl: "https://runway.example", pollSeconds: 3600 },
      });
      setRunwayKey(app, "runway-admin"); // pragma: allowlist secret
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ limits: [] }),
      });
      vi.stubGlobal("fetch", fetchMock);

      await pollRunwayQuota(app);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // A second tick inside the interval fetches nothing.
      await pollRunwayQuota(app);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    });

    it("never polls when the interval is 0", async () => {
      applySettingsPatch(app, {
        runway: { apiUrl: "https://runway.example", pollSeconds: 0 },
      });
      setRunwayKey(app, "runway-admin"); // pragma: allowlist secret
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await pollRunwayQuota(app);
      expect(fetchMock).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it("releases a quarantine with NO reset once it has gone stale", async () => {
      // With polling off the reading can never be refreshed, and a card
      // that reported no `reset_at` has no release of its own — so without
      // a staleness release the entry would strand the agent's tasks until
      // a restart. A card WITH a reset is not affected: it lifts on its own
      // when the window closes.
      applySettingsPatch(app, {
        runway: { apiUrl: "https://runway.example", pollSeconds: 0 },
      });
      setRunwayKey(app, "runway-admin"); // pragma: allowlist secret

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));
        expect(isAgentQuarantined(app, "claude")).toBe(true);

        // Still fresh: the quarantine stands.
        vi.setSystemTime(Date.now() + 29 * 60_000);
        await pollRunwayQuota(app);
        expect(isAgentQuarantined(app, "claude")).toBe(true);

        // Past the staleness ceiling: released.
        vi.setSystemTime(Date.now() + 31 * 60_000);
        const result = await pollRunwayQuota(app);
        expect(result.quarantinedAgents).toEqual([]);
        expect(isAgentQuarantined(app, "claude")).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("releases a quarantine when Runway has been unreachable past the ceiling", async () => {
      // The same hole with polling ON: the reading cannot be refreshed
      // while Runway is down, and a card that reported no `reset_at` has no
      // release of its own — so without a staleness ceiling the entry would
      // strand the agent's tasks for good, which is the one outcome this
      // feature must never produce.
      applySettingsPatch(app, {
        runway: { apiUrl: "https://runway.example", pollSeconds: 60 },
      });
      setRunwayKey(app, "runway-admin"); // pragma: allowlist secret

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));
        expect(isAgentQuarantined(app, "claude")).toBe(true);

        // Runway is down: the previous reading stands, for now.
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
        vi.setSystemTime(Date.now() + 29 * 60_000);
        await pollRunwayQuota(app);
        expect(isAgentQuarantined(app, "claude")).toBe(true);

        // Past the ceiling the reading can no longer be refreshed, so the
        // quarantine it rests on is released.
        vi.setSystemTime(Date.now() + 31 * 60_000);
        const result = await pollRunwayQuota(app);
        expect(result.quarantinedAgents).toEqual([]);
        expect(isAgentQuarantined(app, "claude")).toBe(false);
        vi.unstubAllGlobals();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the quarantine while Runway keeps confirming it", async () => {
      // The other side of the ceiling: a reading that still reports the
      // provider as exhausted is a fresh confirmation, so the quarantine
      // must NOT lapse. Otherwise the ceiling would release a genuinely
      // exhausted provider every half hour and the next claim would go
      // straight onto a provider with nothing left.
      applySettingsPatch(app, {
        runway: { apiUrl: "https://runway.example", pollSeconds: 60 },
      });
      setRunwayKey(app, "runway-admin"); // pragma: allowlist secret

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));

        vi.setSystemTime(Date.now() + 31 * 60_000);
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ limits: [{ provider_id: "anthropic", pct_used: 100 }] }),
          }),
        );
        const result = await pollRunwayQuota(app);
        expect(result.quarantinedAgents).toEqual(["claude"]);
        expect(isAgentQuarantined(app, "claude")).toBe(true);
        vi.unstubAllGlobals();
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not lapse between polls when the poll interval is long", async () => {
      // The ceiling is the LARGER of the fixed half hour and twice the
      // poll interval. With a one-hour poll, a half-hour ceiling would
      // release a healthy provider's quarantine in the gap between two
      // polls — and the next claim would land on an exhausted provider.
      applySettingsPatch(app, {
        runway: { apiUrl: "https://runway.example", pollSeconds: 3600 },
      });
      setRunwayKey(app, "runway-admin"); // pragma: allowlist secret

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));

        // 40 minutes later — past the fixed half hour, but inside two poll
        // intervals, so the quarantine stands.
        vi.setSystemTime(Date.now() + 40 * 60_000);
        expect(isAgentQuarantined(app, "claude")).toBe(true);

        // Two full intervals without a confirmation: released.
        vi.setSystemTime(Date.now() + 2 * 60 * 60_000 + 60_000);
        expect(isAgentQuarantined(app, "claude")).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("the pre-claim gate", () => {
    function insertReadyTask(projectId: number, issueNumber: number) {
      const [row] = app.db
        .insert(tasks)
        .values({ projectId, issueNumber, title: "t", body: "some details", status: "ready" })
        .returning()
        .all();
      return row;
    }

    async function createProject(cwd: string): Promise<number> {
      const res = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "runway-p", cwd },
      });
      return res.json().id as number;
    }

    it("refuses an AUTO-claim for a quarantined agent, leaving the task untouched", async () => {
      const cwd = mkdtempSync(path.join(os.tmpdir(), "runway-claim-"));
      const projectId = await createProject(cwd);
      await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { defaultAgent: "claude" },
      });
      const task = insertReadyTask(projectId, 71);
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));

      const outcome = await enqueueTask(app, task.id, { auto: true });

      expect(outcome).toMatchObject({ ok: false, reason: "agent-quarantined" });
      // No reservation: the task takes NO concurrency slot.
      const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(row.status).toBe("ready");
      expect(row.sessionId).toBeNull();
    });

    it("still claims MANUALLY for a quarantined agent", async () => {
      // A human is present, they may know the quota recovered, and refusing
      // a deliberate act would be worse than letting it fail.
      const cwd = mkdtempSync(path.join(os.tmpdir(), "runway-claim-"));
      const projectId = await createProject(cwd);
      await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { defaultAgent: "claude" },
      });
      const task = insertReadyTask(projectId, 72);
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));

      const outcome = await enqueueTask(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(row.status).toBe("claimed");
    });

    it("claims normally for an agent that is not quarantined", async () => {
      const cwd = mkdtempSync(path.join(os.tmpdir(), "runway-claim-"));
      const projectId = await createProject(cwd);
      await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { defaultAgent: "claude" },
      });
      const task = insertReadyTask(projectId, 73);

      const outcome = await enqueueTask(app, task.id, { auto: true });

      expect(outcome.ok).toBe(true);
      const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(row.status).toBe("claimed");
    });

    describe("opencode provider targets (issue #2054)", () => {
      async function opencodeProject(): Promise<number> {
        const cwd = mkdtempSync(path.join(os.tmpdir(), "runway-claim-"));
        const projectId = await createProject(cwd);
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}`,
          payload: { defaultAgent: "opencode" },
        });
        applySettingsPatch(app, {
          runway: { providerMap: { opencode: "opencode/opencode-go", xai: "opencode/xai" } },
        });
        return projectId;
      }

      function insertModelTask(projectId: number, issueNumber: number, model: string | null) {
        const [row] = app.db
          .insert(tasks)
          .values({
            projectId,
            issueNumber,
            title: "t",
            body: "d",
            status: "ready",
            modelOverride: model,
          })
          .returning()
          .all();
        return row;
      }

      it("refuses an auto-claim whose model's provider is out of quota", async () => {
        const projectId = await opencodeProject();
        const task = insertModelTask(projectId, 81, "xai/grok-4");
        applyRunwaySnapshot(app, snapshot([{ providerId: "xai", pctUsed: 100 }]));

        const outcome = await enqueueTask(app, task.id, { auto: true });

        expect(outcome).toMatchObject({ ok: false, reason: "agent-quarantined" });
        expect(outcome.ok === false && outcome.detail).toContain("opencode/xai");
      });

      it("does not hold a task on another provider's model", async () => {
        const projectId = await opencodeProject();
        const task = insertModelTask(projectId, 82, "openrouter/some-model");
        applyRunwaySnapshot(app, snapshot([{ providerId: "xai", pctUsed: 100 }]));

        const outcome = await enqueueTask(app, task.id, { auto: true });

        expect(outcome.ok).toBe(true);
      });

      it("holds a task with no resolved model when any opencode provider it could run on is out", async () => {
        const projectId = await opencodeProject();
        const task = insertModelTask(projectId, 83, null);
        applyRunwaySnapshot(app, snapshot([{ providerId: "xai", pctUsed: 100 }]));

        const outcome = await enqueueTask(app, task.id, { auto: true });

        expect(outcome).toMatchObject({ ok: false, reason: "agent-quarantined" });
      });

      it("claims a task with no resolved model when no opencode provider is out", async () => {
        const projectId = await opencodeProject();
        const task = insertModelTask(projectId, 84, null);
        applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }]));

        const outcome = await enqueueTask(app, task.id, { auto: true });

        expect(outcome.ok).toBe(true);
      });
    });
  });
});

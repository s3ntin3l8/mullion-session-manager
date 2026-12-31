import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";

const mockGetStoredSettings = vi.hoisted(() => vi.fn());

vi.mock("../../src/services/settings.js", () => ({
  getStoredSettings: mockGetStoredSettings,
}));

import { resolveWorkerDelegation } from "../../src/services/task-delegation.js";
import { DEFAULT_MODEL_SETTINGS } from "../../src/shared/model-tiers.js";

const app = { log: { warn: vi.fn() }, db: {} } as unknown as FastifyInstance;

const settings = (tiers: Record<string, unknown>, subagent = "low") => ({
  models: { tiers, steps: { ...DEFAULT_MODEL_SETTINGS.steps, subagent } },
});

const TIERS = { high: "opus", medium: "sonnet", low: "haiku" };

const task = (over: Record<string, unknown> = {}) => ({
  modelOverride: null,
  body: null as string | null,
  ...over,
});

describe("resolveWorkerDelegation", () => {
  beforeEach(() => {
    mockGetStoredSettings.mockReset();
    mockGetStoredSettings.mockReturnValue(settings({ claude: TIERS }));
  });

  it("is null for a plain shell or no command", () => {
    expect(resolveWorkerDelegation(app, "bash", task())).toBeNull();
    expect(resolveWorkerDelegation(app, null, task())).toBeNull();
    expect(resolveWorkerDelegation(app, undefined, task())).toBeNull();
  });

  const own = { modelOverride: "opus" };
  const custom = { modelOverride: "custom" };
  const feature = { featureMode: true };

  it.each<[string, Record<string, string>, string, Record<string, unknown>, string | null]>([
    ["a tier below the worker's", TIERS, "low", {}, "haiku"],
    ["off", TIERS, "off", {}, null],
    ["the worker's own tier", TIERS, "medium", {}, null],
    ["a tier above it", TIERS, "high", {}, null],
    ["the same model", { medium: "sonnet" }, "low", {}, null],
    ["no model in the tier", {}, "low", {}, null],
    ["the task's own model, in a higher cell", TIERS, "medium", own, "sonnet"],
    ["a Model: line in the delegate's cell", TIERS, "low", { body: "Model: haiku" }, null],
    ["a worker model in no cell", TIERS, "high", custom, "opus"],
    ["a worker on the CLI's own default", { low: "haiku" }, "low", {}, "haiku"],
    ["an orchestrator, a tier up", TIERS, "medium", feature, "sonnet"],
  ])("%s", (_name, claude, subagent, over, expected) => {
    mockGetStoredSettings.mockReturnValue(settings({ claude }, subagent));
    expect(resolveWorkerDelegation(app, "claude", task(over))).toBe(expected);
  });

  it("works from opencode's own cells", () => {
    const tiers = { opencode: { medium: "a/opus", low: "a/sonnet" } };
    mockGetStoredSettings.mockReturnValue(settings(tiers));
    expect(resolveWorkerDelegation(app, "opencode", task())).toBe("a/sonnet");
  });
});

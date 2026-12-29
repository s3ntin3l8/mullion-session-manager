import { describe, it, expect, vi } from "vitest";

// Mock the whole service, not the `opencode` binary — the route calls
// listOpenCodeModels() with no arguments (src/routes/opencode-models.ts), so
// there's no exec-injection seam reachable from app.inject(). Mocking the
// binary would make this test depend on `opencode` being installed in CI.
// The service's own 1h in-memory cache is irrelevant here since the whole
// module is replaced — nothing to reset between runs.
vi.mock("../../src/services/opencode-models.js", () => ({
  listOpenCodeModels: vi
    .fn()
    .mockResolvedValue(["anthropic/claude-sonnet-4-5", "openrouter/minimax-m3"]),
  listAgyModels: vi.fn().mockResolvedValue(["gemini-3.1-pro-high", "claude-sonnet-4-6"]),
  listGrokModels: vi.fn().mockResolvedValue(["grok-4.6"]),
  listCodexModels: vi.fn().mockResolvedValue(["gpt-6-astra", "gpt-5.6-sol"]),
}));

// Issue #1784 — mcode's catalog comes from its own config.yaml, so it lives in
// its own service module (src/services/mcode-models.ts) and is mocked here for
// the same reason as the three above: the route takes no arguments, so there is
// no seam to inject a fixture through.
vi.mock("../../src/services/mcode-models.js", () => ({
  listMcodeModels: vi.fn().mockResolvedValue(["minimax/MiniMax-M3.1-Flash", "minimax/MiniMax-M3"]),
}));

import { buildApp } from "../../src/app.js";

describe("GET /api/<cli>/models", () => {
  // Regression: the route used to `return { models }`, an object, while the
  // frontend's client is typed `request<string[]>`. The mismatch typechecked
  // fine but crashed ModelsSection's `.map()` at runtime, so this pins the bare
  // array. Each CLI must also get its own catalog.
  it.each([
    ["opencode", ["anthropic/claude-sonnet-4-5", "openrouter/minimax-m3"]],
    ["agy", ["gemini-3.1-pro-high", "claude-sonnet-4-6"]],
    ["codex", ["gpt-6-astra", "gpt-5.6-sol"]],
    ["mcode", ["minimax/MiniMax-M3.1-Flash", "minimax/MiniMax-M3"]],
    ["grok", ["grok-4.6"]],
  ])("returns %s's models as a bare array", async (cli, models) => {
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: `/api/${cli}/models` });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.json()).toEqual(models);
    await app.close();
  });
});

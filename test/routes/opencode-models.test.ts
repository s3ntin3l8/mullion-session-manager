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

describe("GET /api/opencode/models", () => {
  // Regression: the route used to `return { models }`, an object, while
  // frontend/src/api/system.ts's listOpenCodeModels() is typed
  // `request<string[]>` — a bare array. The mismatch typechecked fine (the
  // client casts the JSON response `as Promise<T>`) but crashed
  // ModelsSection's `.map()` at runtime. This test pins the wire contract so
  // that regression can't silently return.
  it("returns a bare array, not an object wrapping the models", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: "/api/opencode/models" });
    expect(response.statusCode).toBe(200);

    const body = response.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body).toEqual(["anthropic/claude-sonnet-4-5", "openrouter/minimax-m3"]);
    await app.close();
  });
});

describe("GET /api/agy/models", () => {
  it("returns a bare array of model slugs", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: "/api/agy/models" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(["gemini-3.1-pro-high", "claude-sonnet-4-6"]);
    await app.close();
  });
});

describe("GET /api/codex/models", () => {
  it("returns a bare array of model slugs", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: "/api/codex/models" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(["gpt-6-astra", "gpt-5.6-sol"]);
    await app.close();
  });
});

// Issue #1784 — mcode's catalog. Same bare-array contract as the three above;
// the ids are `provider/model`, the shape mcode's `-m, --model` flag takes.
describe("GET /api/mcode/models", () => {
  it("returns a bare array of provider/model ids", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: "/api/mcode/models" });
    expect(response.statusCode).toBe(200);

    const body = response.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body).toEqual(["minimax/MiniMax-M3.1-Flash", "minimax/MiniMax-M3"]);
    await app.close();
  });
});

describe("GET /api/grok/models", () => {
  it("returns a bare array of model ids", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: "/api/grok/models" });
    expect(response.json()).toEqual(["grok-4.6"]);
    await app.close();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { clearLatestCliVersionsForTests } from "../../src/services/cli-latest-versions.js";

vi.unmock("../../src/services/cli-latest-versions.js");

afterEach(() => {
  clearLatestCliVersionsForTests();
  vi.unstubAllGlobals();
});

describe("POST /api/agents/latest/refresh", () => {
  it("reads now, answers the versions and is rate limited", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ version: "9.9.9" })));
    vi.stubGlobal("fetch", fetchMock);
    const app = await buildApp();
    const post = () => app.inject({ method: "POST", url: "/api/agents/latest/refresh" });

    const res = await post();
    expect(res.json().latestCliVersions).toHaveProperty("claude", "9.9.9");
    for (let i = 0; i < 5; i++) await post();
    expect((await post()).statusCode).toBe(429);
    await app.close();
  });
});

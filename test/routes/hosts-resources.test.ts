import { describe, it, expect, vi } from "vitest";
import { buildApp } from "../../src/app.js";

describe("GET /api/hosts capacity resources (#4344)", () => {
  async function localCapacity(app: Awaited<ReturnType<typeof buildApp>>) {
    const response = await app.inject({ method: "GET", url: "/api/hosts" });
    const hosts = response.json() as Array<{ id: string; capacity: Record<string, unknown> }>;
    return hosts.find((host) => host.id === "local")!.capacity;
  }

  it("carries the decision while a background session runs, and omits it otherwise", async () => {
    const app = await buildApp();
    try {
      expect(await localCapacity(app)).not.toHaveProperty("resources");

      const ids = vi.spyOn(app.pty, "backgroundSessionIds").mockReturnValue(["7"]);
      app.resourceManager.evaluate();
      const capacity = await localCapacity(app);
      expect(capacity.resources).toMatchObject({
        otherBusyCores: null,
        sessions: { "7": { busyCores: null, working: false } },
      });

      ids.mockReturnValue([]);
      expect(await localCapacity(app)).not.toHaveProperty("resources");
    } finally {
      await app.close();
    }
  });
});

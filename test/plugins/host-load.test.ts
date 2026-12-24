import { describe, it, expect, vi } from "vitest";

import { buildApp } from "../../src/app.js";

const { start, stop } = vi.hoisted(() => {
  const stop = vi.fn();
  return { start: vi.fn(() => stop), stop };
});

vi.mock("../../src/services/host-load.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  startHostLoadSampling: start,
}));

describe("hostLoadPlugin", () => {
  it("starts the load sampler at boot and stops it when the app closes", async () => {
    const app = await buildApp();
    try {
      await app.ready();
      expect(start).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

import { describe, it, expect } from "vitest";
import { parseMaxTaskWorkers } from "./maxTaskWorkers.js";

describe("parseMaxTaskWorkers (#4016)", () => {
  it("reads empty as no limit and a whole number >= 1 as a limit; anything else is invalid", () => {
    expect(parseMaxTaskWorkers("")).toBeNull();
    expect(parseMaxTaskWorkers("  ")).toBeNull();
    expect(parseMaxTaskWorkers("3")).toBe(3);
    for (const bad of ["0", "-1", "1.5", "two", "1e2"]) {
      expect(parseMaxTaskWorkers(bad)).toBeUndefined();
    }
  });
});

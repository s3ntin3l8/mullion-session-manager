import { describe, it, expect } from "vitest";
import { claudeTaskModelAlias } from "../../../src/services/hook-adapters/delegation.js";

describe("claudeTaskModelAlias", () => {
  it("maps any stored name to the four aliases the Task tool's model enum accepts", () => {
    expect(claudeTaskModelAlias("sonnet")).toBe("sonnet");
    expect(claudeTaskModelAlias("sonnet[1m]")).toBe("sonnet");
    expect(claudeTaskModelAlias("claude-haiku-5-5")).toBe("haiku");
    expect(claudeTaskModelAlias("claude-opus-5-5")).toBe("opus");
    expect(claudeTaskModelAlias("fable")).toBe("fable");
    expect(claudeTaskModelAlias("opusplan")).toBe("sonnet");
    expect(claudeTaskModelAlias("my-custom-model")).toBeNull();
  });

  it("maps each of the four aliases to itself", () => {
    for (const alias of ["haiku", "sonnet", "opus", "fable"] as const) {
      expect(claudeTaskModelAlias(alias)).toBe(alias);
    }
  });
});

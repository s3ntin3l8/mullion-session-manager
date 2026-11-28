import { describe, it, expect } from "vitest";
import { staticEnvUpdateSnippet } from "./agentInstallCommand.js";

describe("staticEnvUpdateSnippet", () => {
  it("sets only the manual agent token", () => {
    expect(staticEnvUpdateSnippet("tok")).toBe("MULLION_AGENT_TOKEN=tok");
  });
});

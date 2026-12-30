import { describe, expect, it } from "vitest";
import { cliUpdates, isOlderVersion } from "../../src/shared/agent-versions.js";

describe("agent CLI version comparison", () => {
  it("compares dotted versions", () => {
    expect(isOlderVersion("0.3.9", "0.3.10")).toBe(true);
    expect(isOlderVersion("0.3.50", "0.3.50")).toBe(false);
    expect(isOlderVersion("1.0.0", "0.9.9")).toBe(false);
    expect(isOlderVersion("v0.3.1", "0.3.2")).toBe(true);
    expect(isOlderVersion("unknown", "0.3.2")).toBe(false);
  });

  it("lists only what is older than the published version, newer counting as current", () => {
    const installed = { claude: "2.1.0", codex: "0.180.0", pi: "2.0.0", mcode: "dev build" };
    const published = { claude: "2.1.1", codex: "0.180.0", pi: "1.12.0", mcode: "0.9.4" };
    // A host with something newer than the published version changes nothing.
    expect(cliUpdates(installed, published, [{ codex: "0.181.0" }])).toEqual([
      { agent: "claude", version: "2.1.0", latest: "2.1.1", published: true },
    ]);
  });

  it("falls back to the newest on any host where nothing is published", () => {
    const fleet: Record<string, string>[] = [{ agy: "1.6.0" }, {}, { agy: "1.7.0", grok: "junk" }];
    expect(cliUpdates({ agy: "1.6.0", grok: "1.0.0" }, undefined, fleet)).toEqual([
      { agent: "agy", version: "1.6.0", latest: "1.7.0", published: false },
    ]);
    expect(cliUpdates(null, {}, fleet)).toEqual([]);
  });
});

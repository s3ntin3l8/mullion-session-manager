import { describe, expect, it, vi } from "vitest";
import { TOOLS } from "../../src/mcp/tools.mjs";

describe("watch_pull_request (issue #3982)", () => {
  const tool = TOOLS.find((t) => t.name === "watch_pull_request")!;

  it("forwards the flag to the client", async () => {
    const client = { watchPullRequest: vi.fn().mockResolvedValue({}) };
    expect(await tool.handler({ enabled: true }, client)).toBe(JSON.stringify({ watching: true }));
    expect(client.watchPullRequest).toHaveBeenCalledWith(true);
  });

  it("takes no session id, so it can only ever act on the caller", () => {
    expect(Object.keys(tool.inputSchema.properties)).toEqual(["enabled"]);
  });

  it("rejects a non-boolean without calling the client", async () => {
    const client = { watchPullRequest: vi.fn() };
    await expect(tool.handler({ enabled: "yes" }, client)).rejects.toThrow(/true or false/);
    expect(client.watchPullRequest).not.toHaveBeenCalled();
  });
});

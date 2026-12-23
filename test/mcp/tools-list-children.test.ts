import { describe, it, expect, vi } from "vitest";
import { TOOLS } from "../../src/mcp/tools.mjs";

describe("list_child_sessions", () => {
  const tool = TOOLS.find((t) => t.name === "list_child_sessions")!;

  it("asks for the compact view by default and returns the client's JSON", async () => {
    const listChildSessions = vi.fn().mockResolvedValue([{ id: 7, sessionStatus: "working" }]);
    const text = await tool.handler({}, { listChildSessions });
    expect(listChildSessions).toHaveBeenCalledWith(undefined, { view: "compact" });
    expect(JSON.parse(text)).toEqual([{ id: 7, sessionStatus: "working" }]);
  });

  it("passes the parent id, the filters and the view through", async () => {
    const listChildSessions = vi.fn().mockResolvedValue([]);
    const filters = {
      status: "exited",
      alive: false,
      sessionStatus: ["done"],
      view: "full",
      includeSubagentSummaries: false,
    };
    await tool.handler({ sessionId: "4", ...filters }, { listChildSessions });
    expect(listChildSessions).toHaveBeenCalledWith("4", filters);
  });
});

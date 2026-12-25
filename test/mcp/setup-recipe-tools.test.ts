import { describe, expect, it, vi } from "vitest";
import { getSetupRecipe, setSetupRecipe, waitForSetup } from "../../src/mcp/setup-recipe-tools.mjs";

// #3592 — the MCP tools pass their arguments to the client unchanged.

describe("get_setup_recipe / set_setup_recipe MCP tools", () => {
  it("forward to the client and return its JSON", async () => {
    const client = {
      getSetupRecipe: vi.fn(async () => ({ projectId: 1, setupRecipe: null })),
      setSetupRecipe: vi.fn(async () => ({ projectId: 1, setupRecipe: "npm ci" })),
    };
    expect(JSON.parse(await getSetupRecipe.handler({}, client))).toEqual({
      projectId: 1,
      setupRecipe: null,
    });
    expect(client.getSetupRecipe).toHaveBeenCalledWith(undefined);
    await setSetupRecipe.handler({ projectId: "1", recipe: "npm ci", run: true }, client);
    expect(client.setSetupRecipe).toHaveBeenCalledWith("1", {
      recipe: "npm ci",
      run: true,
      sessionId: undefined,
    });
    expect(setSetupRecipe.inputSchema.required).toEqual(["recipe"]);
  });
});

describe("wait_for_setup (#4359)", () => {
  it("waits with the client's default, or the asked timeout, and returns the result", async () => {
    const client = { waitForSetup: vi.fn(async () => ({ status: "ok", timedOut: false })) };
    const out = await waitForSetup.handler({}, client, { host: "claude-code" });
    expect(JSON.parse(out)).toEqual({ status: "ok", timedOut: false });
    expect(client.waitForSetup).toHaveBeenLastCalledWith({
      sessionId: undefined,
      timeoutMs: 900_000,
      signal: undefined,
    });
    await waitForSetup.handler({ sessionId: "4", timeoutSeconds: 5 }, client, {});
    expect(client.waitForSetup).toHaveBeenLastCalledWith({
      sessionId: "4",
      timeoutMs: 5000,
      signal: undefined,
    });
    expect(waitForSetup.descriptionFor("codex")).toContain("50s");
  });
});

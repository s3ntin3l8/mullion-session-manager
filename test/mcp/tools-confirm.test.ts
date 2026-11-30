import { describe, it, expect, vi } from "vitest";
import { TOOLS as INFERRED_TOOLS } from "../../src/mcp/tools.mjs";

type Tool = { name: string; description: string };
const TOOLS = INFERRED_TOOLS as unknown as Tool[];

// MCP elicitation (src/mcp/confirm.mjs): which tools ask the human before
// they run, and that a decline means the op never runs.
describe("destructive tools confirm with the human", () => {
  type CtxTool = { handler(args: unknown, client: unknown, ctx?: unknown): Promise<string> };
  const tool = (name: string) => TOOLS.find((t) => t.name === name) as unknown as CtxTool;
  const accept = () => Promise.resolve({ action: "accept", content: { confirm: true } });
  const decline = () => Promise.resolve({ action: "decline" });
  const ctxFor = (answer: () => Promise<unknown>) => ({
    confirm: true,
    clientCapabilities: { elicitation: {} },
    request: vi.fn(answer),
  });
  const askedMessage = (ctx: ReturnType<typeof ctxFor>) =>
    (ctx.request.mock.calls[0] as unknown as [string, { message: string }])[1].message;

  it("each asking tool's description says it may ask and must not be retried", () => {
    for (const name of ["kill_child_session", "set_dock_config", "close_task", "delete_device"]) {
      expect(TOOLS.find((t) => t.name === name)!.description).toContain("do not retry it");
    }
  });

  it("kill_child_session names the child, and does not kill on a decline", async () => {
    const client = {
      getSession: vi.fn().mockResolvedValue({ name: "worker", status: "active" }),
      killChildSession: vi.fn().mockResolvedValue({}),
    };
    const declined = ctxFor(decline);
    await expect(
      tool("kill_child_session").handler({ sessionId: "5" }, client, declined),
    ).rejects.toThrow("The human declined killing session 5");
    expect(askedMessage(declined)).toContain('child session 5 "worker" (active)');
    expect(client.killChildSession).not.toHaveBeenCalled();

    await tool("kill_child_session").handler({ sessionId: "5" }, client, ctxFor(accept));
    expect(client.killChildSession).toHaveBeenCalledWith("5");
  });

  it("kill_child_session with confirmation off makes no extra call", async () => {
    const client = { getSession: vi.fn(), killChildSession: vi.fn().mockResolvedValue({}) };
    const ctx = { ...ctxFor(accept), confirm: false };
    await tool("kill_child_session").handler({ sessionId: "5" }, client, ctx);
    expect(client.getSession).not.toHaveBeenCalled();
    expect(ctx.request).not.toHaveBeenCalled();
    expect(client.killChildSession).toHaveBeenCalledWith("5");
  });

  describe("set_dock_config asks only for `remove` and a whole-list `controls`", () => {
    const current = {
      controls: [
        { id: "web", title: "Web server", command: "npm run dev" },
        { id: "db", command: "docker compose up db" },
      ],
    };
    const clientFor = () => ({
      getDockConfig: vi.fn().mockResolvedValue(current),
      setDockConfig: vi.fn().mockResolvedValue({ ok: true }),
    });

    it("an upsert never asks", async () => {
      const client = clientFor();
      const ctx = ctxFor(decline);
      await tool("set_dock_config").handler({ upsert: { id: "x" } }, client, ctx);
      expect(ctx.request).not.toHaveBeenCalled();
      expect(client.getDockConfig).not.toHaveBeenCalled();
      expect(client.setDockConfig).toHaveBeenCalled();
    });

    it.each([
      ["more than one of upsert/remove/controls", { remove: "web", upsert: { id: "x" } }],
      ["a non-array controls", { controls: null }],
      ["a non-string remove", { remove: 123 }],
      ["an empty remove", { remove: "" }],
      ["a remove id not in the config", { remove: "nope" }],
    ])("a call the op will reject (%s) never asks", async (_label, args) => {
      const client = clientFor();
      const ctx = ctxFor(decline);
      await tool("set_dock_config").handler(args, client, ctx);
      expect(ctx.request).not.toHaveBeenCalled();
      expect(client.setDockConfig).toHaveBeenCalled();
    });

    it("a remove names the control, and a decline leaves the file alone", async () => {
      const client = clientFor();
      const ctx = ctxFor(decline);
      await expect(tool("set_dock_config").handler({ remove: "web" }, client, ctx)).rejects.toThrow(
        "declined removing dock control web",
      );
      expect(askedMessage(ctx)).toContain('Remove dock control "web" (Web server)');
      expect(client.setDockConfig).not.toHaveBeenCalled();
    });

    it("a whole-list replace says which controls it drops, then writes once accepted", async () => {
      const client = clientFor();
      const ctx = ctxFor(accept);
      await tool("set_dock_config").handler(
        { projectId: "2", controls: [{ id: "web" }, { id: "api" }] },
        client,
        ctx,
      );
      expect(client.getDockConfig).toHaveBeenCalledWith("2");
      expect(askedMessage(ctx)).toBe(
        "Replace the whole dock config (2 controls) with 2 controls? Removed: db.",
      );
      expect(client.setDockConfig).toHaveBeenCalledWith("2", {
        controls: [{ id: "web" }, { id: "api" }],
        upsert: undefined,
        remove: undefined,
      });
    });

    it("falls back to a plain question when the config cannot be read", async () => {
      const client = { ...clientFor(), getDockConfig: vi.fn().mockRejectedValue(new Error("x")) };
      const ctx = ctxFor(accept);
      await tool("set_dock_config").handler({ remove: "web" }, client, ctx);
      expect(askedMessage(ctx)).toBe(
        `Remove dock control "web" from the project's .crs/dock.json?`,
      );
    });
  });

  describe("close_task and delete_device ask only on a full-scope connection", () => {
    const fullScopeOps = [
      ["close_task", { taskId: 4 }, "closeTask", "getTask", "Task Master task 4"],
      ["delete_device", { deviceId: "d1" }, "deleteDevice", "getDevice", "device d1"],
    ] as const;

    it.each(fullScopeOps)(
      "%s asks at full scope and stops on a decline",
      async (name, args, op, read, target) => {
        const client = {
          connectionInfo: vi.fn().mockResolvedValue({ scope: "full" }),
          [read]: vi.fn().mockResolvedValue({ name: "thing", status: "s" }),
          [op]: vi.fn().mockResolvedValue({}),
        };
        const ctx = ctxFor(decline);
        await expect(tool(name).handler(args, client, ctx)).rejects.toThrow("The human declined");
        expect(askedMessage(ctx)).toContain(`${target} "thing" (s)`);
        expect(client[op]).not.toHaveBeenCalled();
      },
    );

    it.each(fullScopeOps)(
      "%s at session scope does not ask and lets the op answer",
      async (name, args, op, read) => {
        const client = {
          connectionInfo: vi.fn().mockResolvedValue({ scope: "session" }),
          [read]: vi.fn(),
          [op]: vi.fn().mockResolvedValue({}),
        };
        const ctx = ctxFor(decline);
        await tool(name).handler(args, client, ctx);
        expect(ctx.request).not.toHaveBeenCalled();
        expect(client[read]).not.toHaveBeenCalled();
        expect(client[op]).toHaveBeenCalled();
      },
    );

    it("close_task without a taskId never asks (the op answers 400 as before)", async () => {
      const client = { connectionInfo: vi.fn(), closeTask: vi.fn().mockResolvedValue({}) };
      const ctx = ctxFor(accept);
      await tool("close_task").handler({}, client, ctx);
      expect(client.connectionInfo).not.toHaveBeenCalled();
      expect(ctx.request).not.toHaveBeenCalled();
    });
  });
});

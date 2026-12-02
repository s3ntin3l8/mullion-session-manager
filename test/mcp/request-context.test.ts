import { describe, it, expect, vi, afterEach } from "vitest";
import {
  createRequestContext,
  resolveHost,
  OUTBOUND_REQUEST_TIMEOUT_MS,
  PROGRESS_HEARTBEAT_MS,
} from "../../src/mcp/request-context.mjs";

type Sent = { jsonrpc: string; id?: string; method?: string; params?: Record<string, unknown> };

function harness(env: Record<string, string> = {}, heartbeatMs?: number) {
  const sent: Sent[] = [];
  const ctx = createRequestContext({
    send: (message: object) => sent.push(message as Sent),
    env,
    ...(heartbeatMs !== undefined ? { heartbeatMs } : {}),
  });
  return { sent, ctx };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("resolveHost", () => {
  it("reads MULLION_MCP_HOST and treats unset or empty as unknown", () => {
    expect(resolveHost({ MULLION_MCP_HOST: "claude-code" })).toBe("claude-code");
    expect(resolveHost({ MULLION_MCP_HOST: "" })).toBeUndefined();
    expect(resolveHost({})).toBeUndefined();
    expect(resolveHost(undefined)).toBeUndefined();
  });
});

describe("server->client requests", () => {
  it("sends a request with a string id and resolves with the client's result", async () => {
    const { sent, ctx } = harness();
    const pending = ctx.request("elicitation/create", { message: "ok?" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      jsonrpc: "2.0",
      method: "elicitation/create",
      params: { message: "ok?" },
    });
    expect(typeof sent[0].id).toBe("string");
    ctx.handleResponse({ jsonrpc: "2.0", id: sent[0].id, result: { action: "accept" } });
    await expect(pending).resolves.toEqual({ action: "accept" });
    expect(ctx.pendingRequests).toBe(0);
  });

  it("omits params when none are given", () => {
    const { sent, ctx } = harness();
    void ctx.request("ping").catch(() => {});
    expect(sent[0]).not.toHaveProperty("params");
  });

  it("rejects with the client's error, keeping its code", async () => {
    const { sent, ctx } = harness();
    const pending = ctx.request("elicitation/create", {});
    ctx.handleResponse({ id: sent[0].id, error: { code: -32601, message: "nope" } });
    await expect(pending).rejects.toMatchObject({ message: "nope", code: -32601 });
  });

  it("drops a response to an id it never sent", () => {
    const { ctx } = harness();
    expect(() => ctx.handleResponse({ id: "mullion-999", result: {} })).not.toThrow();
    expect(() => ctx.handleResponse(undefined)).not.toThrow();
  });

  it("gives up after the timeout", async () => {
    vi.useFakeTimers();
    const { ctx } = harness();
    const pending = ctx.request("elicitation/create", {});
    const assertion = expect(pending).rejects.toMatchObject({ code: "ETIMEDOUT" });
    vi.advanceTimersByTime(OUTBOUND_REQUEST_TIMEOUT_MS);
    await assertion;
    expect(ctx.pendingRequests).toBe(0);
  });

  it("honours a per-request timeout", async () => {
    vi.useFakeTimers();
    const { ctx } = harness();
    const pending = ctx.request("x", {}, { timeoutMs: 5_000 });
    const assertion = expect(pending).rejects.toThrow("no answer to x within 5s");
    vi.advanceTimersByTime(5_000);
    await assertion;
  });

  it("on abort tells the client with notifications/cancelled and rejects", async () => {
    const { sent, ctx } = harness();
    const controller = new AbortController();
    const pending = ctx.request("elicitation/create", {}, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(sent[1]).toMatchObject({
      method: "notifications/cancelled",
      params: { requestId: sent[0].id },
    });
    // A late answer is ignored.
    ctx.handleResponse({ id: sent[0].id, result: {} });
    expect(ctx.pendingRequests).toBe(0);
  });

  it("never sends a request whose signal is already aborted", async () => {
    const { sent, ctx } = harness();
    const controller = new AbortController();
    controller.abort();
    await expect(ctx.request("x", {}, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(sent).toHaveLength(0);
  });
});

describe("forCall", () => {
  it("carries the host and the client's initialize details", () => {
    const { ctx } = harness({ MULLION_MCP_HOST: "claude-code" });
    expect(ctx.host).toBe("claude-code");
    const call = ctx.forCall({
      session: { clientInfo: { name: "claude-code" }, clientCapabilities: { elicitation: {} } },
    });
    expect(call.host).toBe("claude-code");
    expect(call.clientInfo).toEqual({ name: "claude-code" });
    expect(call.clientCapabilities).toEqual({ elicitation: {} });
    call.dispose();
  });

  it("is legacy by default, with no input round", () => {
    const { ctx } = harness();
    const call = ctx.forCall({});
    expect(call.era).toBe("legacy");
    expect(call.input).toBeUndefined();
    call.dispose();
  });

  it("on the modern era hands the tool its input round and refuses to send a request", async () => {
    const { sent, ctx } = harness();
    const input = { ask: () => undefined };
    const call = ctx.forCall({ era: "modern", input });
    expect(call.era).toBe("modern");
    expect(call.input).toBe(input);
    await expect(call.request("elicitation/create", {})).rejects.toThrow(
      /not allowed on MCP 2026-07-28/,
    );
    // Nothing was written to stdout, and nothing is left waiting for an answer.
    expect(sent).toHaveLength(0);
    expect(ctx.pendingRequests).toBe(0);
    call.dispose();
  });

  it("sends progress only against a client-supplied token, with a rising count", () => {
    const { sent, ctx } = harness();
    const without = ctx.forCall({});
    without.progress("ignored");
    expect(sent).toHaveLength(0);
    without.dispose();

    const call = ctx.forCall({ progressToken: "tok" });
    call.progress("one");
    call.progress();
    expect(sent).toEqual([
      {
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: "tok", progress: 1, message: "one" },
      },
      {
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: "tok", progress: 2 },
      },
    ]);
    call.dispose();
  });

  it("heartbeats while the call runs and stops on dispose", () => {
    vi.useFakeTimers();
    const { sent, ctx } = harness();
    const call = ctx.forCall({ progressToken: 7 });
    vi.advanceTimersByTime(PROGRESS_HEARTBEAT_MS * 2);
    expect(sent.map((m) => m.params?.progress)).toEqual([1, 2]);
    call.dispose();
    vi.advanceTimersByTime(PROGRESS_HEARTBEAT_MS * 2);
    expect(sent).toHaveLength(2);
  });

  it("no heartbeat without a token, or when disabled", () => {
    vi.useFakeTimers();
    const { sent, ctx } = harness({}, 0);
    ctx.forCall({ progressToken: 1 });
    ctx.forCall({});
    vi.advanceTimersByTime(PROGRESS_HEARTBEAT_MS * 3);
    expect(sent).toHaveLength(0);
  });

  it("sends no progress after the call has ended", () => {
    const { sent, ctx } = harness();
    const call = ctx.forCall({ progressToken: "t" });
    call.dispose();
    call.progress("late");
    expect(sent).toHaveLength(0);
  });

  it("stops reporting progress once the call is cancelled", () => {
    const { sent, ctx } = harness();
    const controller = new AbortController();
    const call = ctx.forCall({ progressToken: "t", signal: controller.signal });
    controller.abort();
    call.progress("late");
    expect(sent).toHaveLength(0);
    call.dispose();
  });

  it("ctx.request is cancelled with the call", async () => {
    const { sent, ctx } = harness();
    const controller = new AbortController();
    const call = ctx.forCall({ signal: controller.signal });
    const pending = call.request("elicitation/create", {});
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(sent.at(-1)).toMatchObject({ method: "notifications/cancelled" });
  });
});

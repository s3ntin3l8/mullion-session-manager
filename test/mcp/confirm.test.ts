import { describe, it, expect, vi } from "vitest";
import {
  confirmDestructive,
  confirmWithHuman,
  declinedError,
  describeTarget,
  isFullScopeConnection,
  supportsFormElicitation,
  wantsConfirm,
} from "../../src/mcp/confirm.mjs";
import { createRequestContext, resolveConfirm } from "../../src/mcp/request-context.mjs";
import { InputRequired, createInputRound } from "../../src/mcp/protocol.mjs";

const FORM = { elicitation: { form: {} } };

function ctxWith(answer: () => Promise<unknown>, extra: Record<string, unknown> = {}) {
  return { confirm: true, clientCapabilities: FORM, request: vi.fn(answer), ...extra };
}

describe("supportsFormElicitation", () => {
  it("reads a bare `elicitation: {}` (2025-06-18) or an explicit `form` as form-capable", () => {
    expect(supportsFormElicitation({ elicitation: {} })).toBe(true);
    expect(supportsFormElicitation({ elicitation: { form: {}, url: {} } })).toBe(true);
  });

  it("rejects a missing capability, a url-only client, and junk", () => {
    expect(supportsFormElicitation(undefined)).toBe(false);
    expect(supportsFormElicitation({})).toBe(false);
    expect(supportsFormElicitation({ elicitation: { url: {} } })).toBe(false);
    expect(supportsFormElicitation({ elicitation: null })).toBe(false);
    expect(supportsFormElicitation({ elicitation: true })).toBe(false);
  });
});

describe("wantsConfirm", () => {
  it("asks only with MULLION_MCP_CONFIRM on, a request function and form support", () => {
    const ok = ctxWith(async () => ({}));
    expect(wantsConfirm(ok)).toBe(true);
    expect(wantsConfirm(undefined)).toBe(false);
    expect(wantsConfirm({ ...ok, confirm: false })).toBe(false);
    expect(wantsConfirm({ ...ok, clientCapabilities: {} })).toBe(false);
    expect(wantsConfirm({ ...ok, request: undefined })).toBe(false);
  });

  it("asks on the modern era through ctx.input, which has no request to send", () => {
    const modern = { confirm: true, clientCapabilities: FORM, input: {} };
    expect(wantsConfirm(modern)).toBe(true);
    expect(wantsConfirm({ ...modern, clientCapabilities: {} })).toBe(false);
    expect(wantsConfirm({ ...modern, confirm: false })).toBe(false);
  });

  it("ctx.confirm comes from MULLION_MCP_CONFIRM=1 exactly", () => {
    expect(resolveConfirm({ MULLION_MCP_CONFIRM: "1" })).toBe(true);
    expect(resolveConfirm({ MULLION_MCP_CONFIRM: "true" })).toBe(false);
    expect(resolveConfirm({})).toBe(false);
    const send = vi.fn();
    expect(
      createRequestContext({ send, env: { MULLION_MCP_CONFIRM: "1" } }).forCall().confirm,
    ).toBe(true);
    expect(createRequestContext({ send, env: {} }).forCall().confirm).toBe(false);
  });
});

describe("confirmWithHuman (modern input_required)", () => {
  const options = { message: "Kill it?", action: "killing it" };

  /** What the server does: a first call that asks, then the retry that
   * carries the answer the client collected. */
  function modernCtx(
    answer?: unknown,
    over: Partial<{ requestState: unknown; args: unknown; tool: string }> = {},
  ) {
    const tool = over.tool ?? "kill_child_session";
    const args = over.args ?? { sessionId: "5" };
    const first = { input: createInputRound({ tool, args }) };
    let signal: InputRequired | undefined;
    return confirmWithHuman(first, options)
      .catch((err) => {
        signal = err as InputRequired;
      })
      .then(() => {
        if (answer === undefined) return { first: signal };
        const input = createInputRound({
          tool,
          args,
          inputResponses: { confirm: answer },
          requestState: "requestState" in over ? over.requestState : signal?.requestState,
        });
        return { first: signal, retry: { input } };
      });
  }

  it("ends the first call with a yes/no question, not a refusal", async () => {
    const { first } = await modernCtx();
    expect(first).toBeInstanceOf(InputRequired);
    expect(first?.inputRequests.confirm).toEqual({
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Kill it?",
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean", title: "Yes, killing it" } },
          required: ["confirm"],
        },
      },
    });
    expect(typeof first?.requestState).toBe("string");
  });

  it("resolves on the retry once the human said yes", async () => {
    const { retry } = await modernCtx({ action: "accept", content: { confirm: true } });
    await expect(confirmWithHuman(retry!, options)).resolves.toBeUndefined();
  });

  it.each([
    ["a decline", { action: "decline" }],
    ["a cancel", { action: "cancel" }],
    ["an accept without the box ticked", { action: "accept", content: { confirm: false } }],
  ])("rejects the retry after %s", async (_label, answer) => {
    const { retry } = await modernCtx(answer);
    await expect(confirmWithHuman(retry!, options)).rejects.toThrow(
      "The human declined killing it; do not retry it or work around it — ask them.",
    );
  });

  it("asks again when the answer's state is missing or does not belong to this call", async () => {
    const yes = { action: "accept", content: { confirm: true } };
    for (const over of [{ requestState: undefined }, { requestState: "forged" }]) {
      const { retry } = await modernCtx(yes, over);
      await expect(confirmWithHuman(retry!, options)).rejects.toBeInstanceOf(InputRequired);
    }
    // A state minted for one call does not unlock another.
    const { first } = await modernCtx(yes);
    const other = {
      input: createInputRound({
        tool: "kill_child_session",
        args: { sessionId: "6" },
        inputResponses: { confirm: yes },
        requestState: first?.requestState,
      }),
    };
    await expect(confirmWithHuman(other, options)).rejects.toBeInstanceOf(InputRequired);
  });

  it("never calls ctx.request on the modern era", async () => {
    const request = vi.fn();
    const ctx = { request, input: createInputRound({ tool: "t", args: {} }) };
    await expect(confirmWithHuman(ctx, options)).rejects.toBeInstanceOf(InputRequired);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("confirmWithHuman (legacy elicitation/create)", () => {
  it("sends a yes/no form and resolves on an accepted, ticked confirm", async () => {
    const ctx = ctxWith(async () => ({ action: "accept", content: { confirm: true } }));
    await expect(
      confirmWithHuman(ctx, { message: "Kill it?", action: "killing it" }),
    ).resolves.toBeUndefined();
    expect(ctx.request).toHaveBeenCalledWith("elicitation/create", {
      mode: "form",
      message: "Kill it?",
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", title: "Yes, killing it" } },
        required: ["confirm"],
      },
    });
  });

  it.each([
    ["a decline", { action: "decline" }],
    ["a cancel", { action: "cancel" }],
    ["an accept without the box ticked", { action: "accept", content: { confirm: false } }],
    ["an empty result", undefined],
  ])("rejects %s", async (_label, result) => {
    const ctx = ctxWith(async () => result);
    await expect(confirmWithHuman(ctx, { message: "m", action: "killing it" })).rejects.toThrow(
      "The human declined killing it; do not retry it or work around it — ask them.",
    );
  });

  it("rejects when the request times out or errors (the op must not run)", async () => {
    const timeout = Object.assign(new Error("no answer to elicitation/create within 600s"), {
      code: "ETIMEDOUT",
    });
    const ctx = ctxWith(() => Promise.reject(timeout));
    await expect(confirmWithHuman(ctx, { message: "m", action: "x" })).rejects.toThrow(
      /declined x.*no answer to elicitation\/create/,
    );
    const ctx2 = ctxWith(() => Promise.reject("boom"));
    await expect(confirmWithHuman(ctx2, { message: "m", action: "x" })).rejects.toThrow("(boom)");
  });

  it("strips control characters from the question and the confirm label", async () => {
    const ctx = ctxWith(async () => ({ action: "accept", content: { confirm: true } }));
    await confirmWithHuman(ctx, { message: 'Kill \u001b[2J"x"\n?', action: "a\u009bb" });
    const params = (ctx.request.mock.calls[0] as unknown[])[1] as {
      message: string;
      requestedSchema: { properties: { confirm: { title: string } } };
    };
    expect(params.message).toBe('Kill  [2J"x" ?');
    expect(params.requestedSchema.properties.confirm.title).toBe("Yes, a b");
  });

  it("declinedError carries an optional reason", () => {
    expect(declinedError("a").message).not.toContain("(");
    expect(declinedError("a", "why").message).toContain("(why)");
  });
});

describe("isFullScopeConnection", () => {
  it("asks connection.info once per client and caches a successful answer", async () => {
    const client = { connectionInfo: vi.fn().mockResolvedValue({ scope: "full" }) };
    expect(await isFullScopeConnection(client)).toBe(true);
    expect(await isFullScopeConnection(client)).toBe(true);
    expect(client.connectionInfo).toHaveBeenCalledTimes(1);

    const session = { connectionInfo: vi.fn().mockResolvedValue({ scope: "session" }) };
    expect(await isFullScopeConnection(session)).toBe(false);
    expect(await isFullScopeConnection(session)).toBe(false);
    expect(session.connectionInfo).toHaveBeenCalledTimes(1);
  });

  it("skips the question only on the socket's own unknown-op 404; any other failure asks; caches neither", async () => {
    const unknownOp = Object.assign(new Error("unknown op: connection.info"), { status: 404 });
    const forbidden = Object.assign(new Error("forbidden"), { status: 403 });
    const client = {
      connectionInfo: vi
        .fn()
        .mockRejectedValueOnce(unknownOp)
        .mockRejectedValueOnce(forbidden)
        .mockRejectedValueOnce(new Error("ECONNRESET"))
        .mockRejectedValueOnce(undefined)
        .mockResolvedValueOnce({ scope: "session" }),
    };
    expect(await isFullScopeConnection(client)).toBe(false);
    expect(await isFullScopeConnection(client)).toBe(true);
    expect(await isFullScopeConnection(client)).toBe(true);
    expect(await isFullScopeConnection(client)).toBe(true);
    expect(await isFullScopeConnection(client)).toBe(false);
    expect(client.connectionInfo).toHaveBeenCalledTimes(5);
  });
});

describe("confirmDestructive", () => {
  const accept = async () => ({ action: "accept", content: { confirm: true } });

  it("does nothing at all (no read, no ask) when the call should not ask", async () => {
    const client = { connectionInfo: vi.fn() };
    const describe = vi.fn();
    for (const ctx of [
      undefined,
      ctxWith(accept, { confirm: false }),
      ctxWith(accept, { clientCapabilities: undefined }),
    ]) {
      await confirmDestructive(ctx, client, { action: "a", describe, fallback: "f" });
    }
    expect(describe).not.toHaveBeenCalled();
    expect(client.connectionInfo).not.toHaveBeenCalled();
  });

  it("skips a full-scope-only ask at session scope", async () => {
    const ctx = ctxWith(accept);
    const client = { connectionInfo: vi.fn().mockResolvedValue({ scope: "session" }) };
    const describe = vi.fn();
    await confirmDestructive(ctx, client, {
      action: "a",
      describe,
      fallback: "f",
      fullScopeOnly: true,
    });
    expect(describe).not.toHaveBeenCalled();
    expect(ctx.request).not.toHaveBeenCalled();
  });

  it("does not ask when the read proves the op will refuse (describe resolves null)", async () => {
    const ctx = ctxWith(accept);
    await confirmDestructive(ctx, {}, { action: "a", describe: async () => null, fallback: "f" });
    expect(ctx.request).not.toHaveBeenCalled();
  });

  it("still asks, with the fallback message, when the cheap read fails", async () => {
    const ctx = ctxWith(accept);
    await confirmDestructive(
      ctx,
      {},
      {
        action: "a",
        describe: () => Promise.reject(new Error("404")),
        fallback: "Delete thing 3?",
      },
    );
    expect(ctx.request).toHaveBeenCalledWith(
      "elicitation/create",
      expect.objectContaining({ message: "Delete thing 3?" }),
    );
  });
});

describe("describeTarget", () => {
  it("names what a read returned and leaves out what it did not", () => {
    expect(describeTarget("task", 4, { title: "Fix it", status: "reviewing" })).toBe(
      'task 4 "Fix it" (reviewing)',
    );
    expect(describeTarget("device", "d1", undefined)).toBe("device d1");
    expect(describeTarget("s", 1, { name: "x".repeat(100) })).toBe(`s 1 "${"x".repeat(79)}…"`);
  });
});

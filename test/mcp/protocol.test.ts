import { describe, it, expect } from "vitest";
import {
  INPUT_STATE_TTL_MS,
  InputRequired,
  LEGACY_VERSIONS,
  META_SERVER_INFO,
  MODERN_VERSION,
  UNSUPPORTED_VERSION,
  createEraTracker,
  createInputRound,
  discoverResult,
  modernEnabled,
  negotiateLegacyVersion,
  readClaim,
  stampResult,
} from "../../src/mcp/protocol.mjs";

const META = {
  "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "c", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};
const claimed = (method: string, version: string = MODERN_VERSION) => ({
  method,
  params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": version } },
});
const init = (protocolVersion = "2025-11-25") => ({
  method: "initialize",
  params: { protocolVersion },
});
const bare = (method: string) => ({ method, params: {} });

describe("readClaim", () => {
  it("reads the version, client info and capabilities from _meta", () => {
    expect(readClaim(claimed("tools/list").params)).toEqual({
      version: MODERN_VERSION,
      clientInfo: { name: "c", version: "1" },
      clientCapabilities: { elicitation: { form: {} } },
    });
  });

  it("is no claim without a string version, or without params", () => {
    expect(readClaim(undefined)).toBeUndefined();
    expect(readClaim({})).toBeUndefined();
    expect(readClaim({ _meta: { "io.modelcontextprotocol/protocolVersion": 20260728 } })).toBe(
      undefined,
    );
  });
});

describe("negotiateLegacyVersion", () => {
  it("echoes a version this server speaks, newest otherwise", () => {
    expect(negotiateLegacyVersion("2025-06-18")).toBe("2025-06-18");
    expect(negotiateLegacyVersion("2025-11-25")).toBe("2025-11-25");
    expect(negotiateLegacyVersion("2024-11-05")).toBe(LEGACY_VERSIONS[0]);
    expect(negotiateLegacyVersion(undefined)).toBe(LEGACY_VERSIONS[0]);
  });
});

describe("modernEnabled", () => {
  it("is on unless MULLION_MCP_PROTOCOL=legacy", () => {
    expect(modernEnabled({})).toBe(true);
    expect(modernEnabled(undefined)).toBe(true);
    expect(modernEnabled({ MULLION_MCP_PROTOCOL: "legacy" })).toBe(false);
    expect(modernEnabled({ MULLION_MCP_PROTOCOL: "modern" })).toBe(true);
  });
});

describe("createEraTracker: which era answers a request", () => {
  it("pins legacy on initialize, and keeps serving legacy afterwards", () => {
    const t = createEraTracker();
    expect(t.classify(init())).toEqual({ kind: "legacy" });
    expect(t.era).toBe("legacy");
    expect(t.classify(bare("tools/list"))).toEqual({ kind: "legacy" });
    // A claim after a legacy pin is not honoured: the process is legacy.
    expect(t.classify(claimed("tools/list"))).toEqual({ kind: "legacy" });
    // ...so server/discover is an unknown method there (the switch's default).
    expect(t.classify(claimed("server/discover"))).toEqual({ kind: "legacy" });
  });

  it("pins legacy on a request with no claim (a client that skipped initialize)", () => {
    const t = createEraTracker();
    expect(t.classify(bare("tools/list"))).toEqual({ kind: "legacy" });
    expect(t.era).toBe("legacy");
  });

  it("pins modern on a request with a valid claim", () => {
    const t = createEraTracker();
    const verdict = t.classify(claimed("tools/list"));
    expect(verdict).toMatchObject({ kind: "modern", claim: { version: MODERN_VERSION } });
    expect(t.era).toBe("modern");
    expect(t.classify(claimed("tools/call")).kind).toBe("modern");
  });

  it("treats server/discover as a probe, not a pin, so initialize can still win", () => {
    const t = createEraTracker();
    expect(t.classify(claimed("server/discover")).kind).toBe("discover");
    expect(t.era).toBe("probe");
    expect(t.classify(init("2025-06-18"))).toEqual({ kind: "legacy" });
    expect(t.era).toBe("legacy");
  });

  it("goes modern when a probe is followed by a modern request", () => {
    const t = createEraTracker();
    t.classify(claimed("server/discover"));
    expect(t.classify(claimed("tools/list")).kind).toBe("modern");
    expect(t.era).toBe("modern");
  });

  it("answers initialize after a modern pin with -32022 and the supported versions", () => {
    const t = createEraTracker();
    t.classify(claimed("tools/list"));
    expect(t.classify(init("2025-11-25"))).toEqual({
      kind: "reject",
      error: {
        code: UNSUPPORTED_VERSION,
        message: "Unsupported protocol version: 2025-11-25",
        data: { supported: [MODERN_VERSION], requested: "2025-11-25" },
      },
    });
    expect(t.era).toBe("modern");
  });

  it("rejects a claim for another version with -32022, and pins nothing", () => {
    const t = createEraTracker();
    const verdict = t.classify(claimed("server/discover", "2099-01-01"));
    expect(verdict).toMatchObject({
      kind: "reject",
      error: { code: UNSUPPORTED_VERSION, data: { requested: "2099-01-01" } },
    });
    expect(t.era).toBeUndefined();
    expect(t.classify(init()).kind).toBe("legacy");
  });

  it("rejects a bare request on a modern pin, and a probe with no claim", () => {
    const t = createEraTracker();
    expect(t.classify(bare("server/discover"))).toMatchObject({
      kind: "reject",
      error: { code: -32602 },
    });
    expect(t.era).toBeUndefined();
    t.classify(claimed("tools/list"));
    expect(t.classify(bare("tools/list"))).toMatchObject({
      kind: "reject",
      error: { code: -32602 },
    });
  });

  it("rejects a claim for a different version on a modern pin", () => {
    const t = createEraTracker();
    t.classify(claimed("tools/list"));
    expect(t.classify(claimed("tools/list", "2099-01-01")).kind).toBe("reject");
  });

  describe("with the modern era turned off", () => {
    it("makes server/discover an unknown method, so a probing client falls back", () => {
      const t = createEraTracker({ modernEnabled: false });
      expect(t.classify(claimed("server/discover"))).toMatchObject({
        kind: "reject",
        error: { code: -32601 },
      });
      expect(t.era).toBeUndefined();
      expect(t.classify(init()).kind).toBe("legacy");
    });

    it("refuses any other request that claims 2026-07-28 before initialize", () => {
      const t = createEraTracker({ modernEnabled: false });
      expect(t.classify(claimed("tools/list"))).toMatchObject({
        kind: "reject",
        error: { code: UNSUPPORTED_VERSION, data: { supported: LEGACY_VERSIONS } },
      });
    });

    it("still serves legacy, with or without initialize", () => {
      const t = createEraTracker({ modernEnabled: false });
      expect(t.classify(bare("tools/list"))).toEqual({ kind: "legacy" });
      const u = createEraTracker({ modernEnabled: false });
      expect(u.classify(init())).toEqual({ kind: "legacy" });
      expect(u.classify(claimed("tools/list"))).toEqual({ kind: "legacy" });
    });
  });
});

describe("stampResult / discoverResult", () => {
  const serverInfo = { name: "mullion", version: "0.1.0" };

  it("adds resultType and the server's identity to a result", () => {
    expect(stampResult("tools/call", { content: [], isError: false }, { serverInfo })).toEqual({
      content: [],
      isError: false,
      resultType: "complete",
      _meta: { [META_SERVER_INFO]: serverInfo },
    });
  });

  it("adds caching hints to tools/list and server/discover only (opencode needs them)", () => {
    expect(stampResult("tools/list", { tools: [] }, { serverInfo })).toMatchObject({
      ttlMs: 0,
      cacheScope: "private",
    });
    expect(stampResult("server/discover", {}, { serverInfo })).toMatchObject({
      ttlMs: 0,
      cacheScope: "private",
    });
    expect(stampResult("tools/call", {}, { serverInfo })).not.toHaveProperty("ttlMs");
  });

  it("keeps an input_required result's type and gives it no caching hints", () => {
    const stamped = stampResult(
      "tools/list",
      { resultType: "input_required", inputRequests: {} },
      { serverInfo },
    );
    expect(stamped.resultType).toBe("input_required");
    expect(stamped).not.toHaveProperty("ttlMs");
  });

  it("keeps a result's own _meta", () => {
    expect(stampResult("tools/call", { _meta: { other: 1 } }, { serverInfo })._meta).toEqual({
      other: 1,
      [META_SERVER_INFO]: serverInfo,
    });
  });

  it("answers server/discover with the version, capabilities and instructions", () => {
    expect(discoverResult({ serverInfo, instructions: "use me" })).toEqual({
      supportedVersions: [MODERN_VERSION],
      capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } },
      instructions: "use me",
      resultType: "complete",
      ttlMs: 0,
      cacheScope: "private",
      _meta: { [META_SERVER_INFO]: serverInfo },
    });
    expect(discoverResult({ serverInfo })).not.toHaveProperty("instructions");
  });
});

describe("createInputRound: asking the human on the modern era", () => {
  const question = { mode: "form", message: "Kill session 5?" };
  const args = { sessionId: "5" };

  /** The question as the server sent it, then the retry that answers it. */
  function ask(now = () => 1_000_000) {
    const first = createInputRound({ tool: "kill_child_session", args, now });
    try {
      first.ask("confirm", question);
    } catch (err) {
      return err as InputRequired;
    }
    throw new Error("ask() must throw");
  }

  it("ends the call with the question and a state, never returning", () => {
    const signal = ask();
    expect(signal).toBeInstanceOf(InputRequired);
    expect(signal.inputRequests).toEqual({
      confirm: { method: "elicitation/create", params: question },
    });
    expect(typeof signal.requestState).toBe("string");
  });

  it("has no answer on a first call", () => {
    const round = createInputRound({ tool: "kill_child_session", args });
    expect(round.answer("confirm", question)).toBeUndefined();
  });

  it("returns the answer on a retry that echoes the state", () => {
    const { requestState } = ask();
    const round = createInputRound({
      tool: "kill_child_session",
      args: { sessionId: "5" },
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      requestState,
      now: () => 1_000_500,
    });
    expect(round.answer("confirm", question)).toEqual({
      action: "accept",
      content: { confirm: true },
    });
  });

  it("does not care about the order of the arguments' keys", () => {
    const a = createInputRound({ tool: "t", args: { a: 1, b: { c: 2, d: 3 } }, now: () => 5 });
    let state = "";
    try {
      a.ask("confirm", question);
    } catch (err) {
      state = (err as InputRequired).requestState;
    }
    const b = createInputRound({
      tool: "t",
      args: { b: { d: 3, c: 2 }, a: 1 },
      inputResponses: { confirm: { action: "accept" } },
      requestState: state,
      now: () => 6,
    });
    expect(b.answer("confirm", question)).toEqual({ action: "accept" });
  });

  const retry = (over: Record<string, unknown>, requestState: unknown, at = 1_000_500) =>
    createInputRound({
      tool: "kill_child_session",
      args,
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      requestState,
      now: () => at,
      ...over,
    });

  it("ignores an answer with no state, a forged state or a garbled one", () => {
    const { requestState } = ask();
    expect(retry({}, undefined).answer("confirm", question)).toBeUndefined();
    expect(retry({}, "garbage").answer("confirm", question)).toBeUndefined();
    expect(retry({}, "1000000.AAAA").answer("confirm", question)).toBeUndefined();
    expect(retry({}, "1000000.nonce.AAAA").answer("confirm", question)).toBeUndefined();
    expect(retry({}, `${requestState}x`).answer("confirm", question)).toBeUndefined();
    expect(retry({}, ".").answer("confirm", question)).toBeUndefined();
  });

  it("ignores an answer carried onto another tool, other arguments or another question", () => {
    const { requestState } = ask();
    expect(retry({ tool: "delete_device" }, requestState).answer("confirm", question)).toBe(
      undefined,
    );
    expect(retry({ args: { sessionId: "6" } }, requestState).answer("confirm", question)).toBe(
      undefined,
    );
    expect(
      retry({}, requestState).answer("confirm", { ...question, message: "Kill session 6?" }),
    ).toBeUndefined();
  });

  it("ignores a state past its time to live, and one from the future", () => {
    const { requestState } = ask();
    expect(
      retry({}, requestState, 1_000_000 + INPUT_STATE_TTL_MS + 1).answer("confirm", question),
    ).toBeUndefined();
    expect(
      retry({}, requestState, 1_000_000 + INPUT_STATE_TTL_MS).answer("confirm", question),
    ).toBeDefined();
    expect(retry({}, requestState, 999_999).answer("confirm", question)).toBeUndefined();
  });

  it("spends a state on its first answer, so a replayed retry asks again", () => {
    const { requestState } = ask();
    expect(retry({}, requestState).answer("confirm", question)).toBeDefined();
    expect(retry({}, requestState).answer("confirm", question)).toBeUndefined();
    // A fresh question gets a fresh state, which works once again.
    const next = ask(() => 1_000_100);
    expect(retry({}, next.requestState).answer("confirm", question)).toBeDefined();
  });

  it("does not spend a state on a retry that carries no answer", () => {
    const { requestState } = ask();
    expect(retry({ inputResponses: {} }, requestState).answer("confirm", question)).toBe(undefined);
    expect(retry({}, requestState).answer("confirm", question)).toBeDefined();
  });

  it("has no answer when inputResponses is missing or not an object", () => {
    const { requestState } = ask();
    expect(retry({ inputResponses: undefined }, requestState).answer("confirm", question)).toBe(
      undefined,
    );
    expect(retry({ inputResponses: null }, requestState).answer("confirm", question)).toBe(
      undefined,
    );
    expect(retry({ inputResponses: {} }, requestState).answer("confirm", question)).toBe(undefined);
  });
});

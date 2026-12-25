import { describe, it, expect, vi, afterEach } from "vitest";
import {
  client,
  fetchMock,
  jsonResponse,
  useRemoteHostClientFetch,
} from "../helpers/remote-host-client-harness.js";

// RemoteHostClient's sessions facet (remote-host-sessions.ts), reached through
// the client; split out of remote-host-client.test.ts (#3705).
vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestViaChannel: (await import("../helpers/remote-host-channel-mock.js")).requestViaChannelMock,
}));

const { HostUnreachableError, HostRequestError } =
  await import("../../src/services/remote-host-client.js");

// The destructuring above shadows the class names with plain consts, so the
// INSTANCE types have to be spelled out for the `as` casts below.
type RequestError = InstanceType<typeof HostRequestError>;

describe("RemoteHostClient", () => {
  useRemoteHostClientFetch();

  it("allows a bounded remote worktree path batch time to finish", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockResolvedValue(
      jsonResponse(200, { generation: "stable", stable: true, relations: ["inside"] }),
    );
    try {
      await client().sessions.compareWorktreePaths("/work/tree", [{ id: "1", cwd: "/work/alias" }]);
      expect(timeout).toHaveBeenCalledWith(30_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it("resolves a remote session's scrollback via /internal/sessions/:id/scrollback, decoding base64 back to a Buffer (Phase 4, #187)", async () => {
    const original = "hello scrollback";
    fetchMock.mockResolvedValue(
      jsonResponse(200, { b64: Buffer.from(original, "utf8").toString("base64") }),
    );
    const result = await client().sessions.scrollback("42");
    expect(Buffer.isBuffer(result)).toBe(true);
    expect(result.toString("utf8")).toBe(original);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/42/scrollback",
      expect.objectContaining({}),
    );
  });

  it("resolveTranscript asks the agent for one page and returns its result (issue #2268)", async () => {
    const page = { ok: true, entries: [], nextSeq: 1999, more: false };
    fetchMock.mockResolvedValue(jsonResponse(200, page));
    expect(
      await client().sessions.transcript("42", { afterSeq: 5, limit: 20, fullTools: true }),
    ).toEqual(page);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/42/transcript?afterSeq=5&limit=20&tools=1",
      expect.anything(),
    );
  });

  it("asks the agent for a tail page without afterSeq, which it would refuse (issue #4383)", async () => {
    const page = { ok: true, entries: [], nextSeq: 1999, more: false, older: false };
    fetchMock.mockImplementation(async () => jsonResponse(200, page));
    const query = { afterSeq: 0, limit: 50, fullTools: false, tail: true };
    await client().sessions.transcript("42", query);
    await client().sessions.transcript("42", { ...query, beforeSeq: 3000 });
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "http://example.invalid:1234/internal/sessions/42/transcript?tail=1&limit=50&tools=0",
      "http://example.invalid:1234/internal/sessions/42/transcript?tail=1&limit=50&tools=0&beforeSeq=3000",
    ]);
  });

  it("resolveRenderedScrollback asks the agent for mode=rendered and returns its text (issue #2112)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { text: "the screen" }));
    expect(await client().sessions.renderedScrollback("42")).toBe("the screen");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/42/scrollback?mode=rendered",
      expect.anything(),
    );
    fetchMock.mockResolvedValue(jsonResponse(200, {}));
    expect(await client().sessions.renderedScrollback("never-spawned")).toBe("");
  });

  it("resolveRenderedScrollback renders the raw bytes itself when an older agent ignores mode=rendered (issue #2112)", async () => {
    // A pre-#2112 agent has no querystring schema: it answers the raw {b64}.
    const raw = "\r\x1b[2K| thinking\r\x1b[2Kfinal answer\r\n";
    fetchMock.mockResolvedValue(
      jsonResponse(200, { b64: Buffer.from(raw, "utf8").toString("base64") }),
    );
    expect(await client().sessions.renderedScrollback("42")).toBe("final answer");
  });

  it("the old-agent fallback drops the leading terminal-mode preamble, so a live alt-screen session keeps its history (issue #2112)", async () => {
    // Exactly what a pre-#2112 agent's getScrollback() sends for a session that is
    // on the alternate screen with mouse tracking and bracketed paste on: the
    // preamble, then the ring (shell output, then the TUI entering the alt screen).
    const preamble = "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h";
    const shell = Array.from({ length: 60 }, (_, i) => `shell line ${i}`).join("\r\n");
    const ring = `${shell}\r\n\x1b[?1049h\x1b[HTUI screen\r\n`;
    fetchMock.mockResolvedValue(
      jsonResponse(200, { b64: Buffer.from(preamble + ring, "utf8").toString("base64") }),
    );
    const text = await client().sessions.renderedScrollback("42");
    expect(text).toContain("shell line 0");
    expect(text).toContain("shell line 59");
    expect(text.endsWith("TUI screen")).toBe(true);
  });

  it("resolves an empty Buffer for a session id the agent has never tracked", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { b64: "" }));
    const result = await client().sessions.scrollback("never-spawned");
    expect(Buffer.isBuffer(result)).toBe(true);
    expect(result.length).toBe(0);
  });

  it("posts a review-gate decision to /internal/sessions/:id/review-gate and returns its ok flag (issue #178)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
    await expect(
      client().sessions.reviewGate("1", undefined, "denied", "looks unsafe"),
    ).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/1/review-gate",
      expect.objectContaining({
        method: "POST",
        // gateId omitted entirely (JSON.stringify drops an undefined value)
        // when none is given — same "resolves the oldest pending gate"
        // fallback contract as the primary's own /api/sessions/:id/review-gate
        // route (issue: correlate concurrent permission gates).
        body: JSON.stringify({ decision: "denied", reason: "looks unsafe" }),
      }),
    );
  });

  it("posts an explicit gateId when given (issue: correlate concurrent permission gates)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
    await expect(client().sessions.reviewGate("1", "gate-42", "approved")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/1/review-gate",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ decision: "approved", reason: undefined, gateId: "gate-42" }),
      }),
    );
  });

  it("resolveReviewGate returns false when the agent reports nothing was pending", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: false }));
    await expect(client().sessions.reviewGate("1", undefined, "approved")).resolves.toBe(false);
  });

  it("posts an attention ack to /internal/sessions/:id/attention/ack and returns its ok flag (issue #1472)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
    await expect(client().sessions.acknowledgeAttention("1")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/1/attention/ack",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("acknowledgeAttention returns false when the agent reports nothing to acknowledge (issue #1472)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: false }));
    await expect(client().sessions.acknowledgeAttention("1")).resolves.toBe(false);
  });

  it("acknowledgeAttention throws HostRequestError on a 404 from an agent that predates this route (version skew, issue #1472)", async () => {
    fetchMock.mockResolvedValue(new Response("Not Found", { status: 404 }));
    const err = await client()
      .sessions.acknowledgeAttention("1")
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as RequestError).statusCode).toBe(404);
  });

  it("posts a prompt to /internal/sessions/:id/prompt and returns the output offset (issue #1951)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { outputOffset: 42 }));
    await expect(client().sessions.prompt("7", { text: "hi", submit: true })).resolves.toEqual({
      outputOffset: 42,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/7/prompt",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ text: "hi", submit: true }),
      }),
    );
  });

  it("posts an interrupt to /internal/sessions/:id/interrupt", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { interrupted: true }));
    await expect(client().sessions.interrupt("7")).resolves.toEqual({ interrupted: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/7/interrupt",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("resolvePrompt surfaces the agent's 422 refusal body as a HostRequestError (issue #1951)", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ status: 501, error: "no framing" }), { status: 422 }),
    );
    const err = await client()
      .sessions.prompt("7", { text: "hi", submit: true })
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as RequestError).statusCode).toBe(422);
    expect(JSON.parse((err as RequestError).body)).toEqual({
      status: 501,
      error: "no framing",
    });
  });

  it("posts a bounded output wait to /internal/sessions/:id/wait-output (issue #1951)", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { matched: false, timedOut: true, outputOffset: 9 }),
    );
    await expect(
      client().sessions.waitOutput("7", {
        match: "OK",
        regex: false,
        timeoutMs: 1000,
        afterOffset: 3,
      }),
    ).resolves.toEqual({ matched: false, timedOut: true, outputOffset: 9 });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/7/wait-output",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ match: "OK", regex: false, timeoutMs: 1000, afterOffset: 3 }),
      }),
    );
  });

  it("resolveWaitOutput throws HostRequestError on a 404 from an agent that predates the route (version skew, issue #1951)", async () => {
    fetchMock.mockResolvedValue(new Response("Not Found", { status: 404 }));
    const err = await client()
      .sessions.waitOutput("7", { match: "OK", regex: false, timeoutMs: 1000 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as RequestError).statusCode).toBe(404);
  });

  it("bypasses fetch entirely for an empty ids array", async () => {
    await expect(client().sessions.liveStatus([], 1000)).resolves.toEqual({});
    await expect(client().sessions.liveness([])).resolves.toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("caches bulkLiveStatus for the same id set within the TTL window", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { "1": null }));
    const c = client();
    await c.sessions.liveStatus(["1"], 1000);
    await c.sessions.liveStatus(["1"], 1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not reuse the cache for a different idleThresholdMs", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { "1": null })));
    const c = client();
    await c.sessions.liveStatus(["1"], 1000);
    await c.sessions.liveStatus(["1"], 2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("dedupes concurrent in-flight bulkLiveStatus calls for the same key (Hermes review, PR #34)", async () => {
    let resolveFetch: (res: Response) => void = () => {};
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const c = client();

    const p1 = c.sessions.liveStatus(["1", "2"], 1000);
    const p2 = c.sessions.liveStatus(["2", "1"], 1000); // same key regardless of id order
    resolveFetch(jsonResponse(200, { "1": null, "2": null }));

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1).toEqual({ "1": null, "2": null });
    expect(r2).toEqual({ "1": null, "2": null });
  });

  describe("bulkLiveStatus against a host that does not answer (#2255)", () => {
    afterEach(() => vi.useRealTimers());

    const refuse = () => Promise.reject(new TypeError("fetch failed"));

    it("fails immediately, without another request, while the host is down", async () => {
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      await expect(c.sessions.liveStatus(["2"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("probes once in the background per cooldown and recovers when the host answers", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      // Cooldown over: the read still fails fast, but one probe goes out. Two
      // reads in the same tick must not fire two probes.
      vi.advanceTimersByTime(10_001);
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { "1": null })));
      const first = c.sessions.liveStatus(["1"], 1000);
      const second = c.sessions.liveStatus(["1"], 1000);
      await expect(first).rejects.toBeInstanceOf(HostUnreachableError);
      await expect(second).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // The probe succeeded, so the next read is served normally.
      await vi.advanceTimersByTimeAsync(0);
      await expect(c.sessions.liveStatus(["1"], 1000)).resolves.toEqual({ "1": null });
    });

    it("stays down, and waits another cooldown, when the probe fails too", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      vi.advanceTimersByTime(10_001);
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("a slow-but-alive host (answers in 3 s) recovers instead of failing every probe", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      vi.advanceTimersByTime(10_001);
      fetchMock.mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => resolve(jsonResponse(200, { "1": null })), 3_000);
          }),
      );
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      await vi.advanceTimersByTimeAsync(3_000);
      await expect(c.sessions.liveStatus(["1"], 1000)).resolves.toEqual({ "1": null });
    });

    it("a successful fresh read clears the down marker", async () => {
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { "1": null })));
      await c.sessions.liveStatus(["1"], 1000, undefined, { fresh: true });

      await expect(c.sessions.liveStatus(["1"], 1000)).resolves.toEqual({ "1": null });
    });

    it("does not treat a host that answers with an error as down", async () => {
      fetchMock.mockImplementation(() => Promise.resolve(new Response("{}", { status: 429 })));
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostRequestError);
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostRequestError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it("bypasses the cache for a fresh bulkLiveStatus, and leaves the cache alone (#1962)", async () => {
    let n = 0;
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { "1": { n: (n += 1) } })),
    );
    const c = client();
    const first = await c.sessions.liveStatus(["1"], 1000);
    // Within the TTL a plain read is served from the cache...
    expect(await c.sessions.liveStatus(["1"], 1000)).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // ...a fresh one always asks the host...
    const fresh = await c.sessions.liveStatus(["1"], 1000, undefined, { fresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fresh).not.toBe(first);
    // ...but does not displace what the dashboard's list poll cached.
    expect(await c.sessions.liveStatus(["1"], 1000)).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not share an in-flight bulkLiveStatus with a fresh one (#1962)", async () => {
    const resolvers: Array<(res: Response) => void> = [];
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const c = client();
    const stale = c.sessions.liveStatus(["1"], 1000);
    const fresh = c.sessions.liveStatus(["1"], 1000, undefined, { fresh: true });
    // The fresh read is its own request: it could otherwise be handed an
    // answer that was already on the wire before the prompt it follows.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolvers[0](jsonResponse(200, { "1": null }));
    resolvers[1](jsonResponse(200, { "1": null }));
    await Promise.all([stale, fresh]);
  });

  it("uploads a raw image body to /internal/uploads with cwd/mime as query params (issue #68)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { path: "/remote/cwd/.mullion-uploads/x.png" }));
    const buffer = Buffer.from("fake png bytes");

    await expect(
      client().sessions.uploadImage("/remote/cwd", buffer, "image/png"),
    ).resolves.toEqual({
      path: "/remote/cwd/.mullion-uploads/x.png",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/uploads?cwd=%2Fremote%2Fcwd&mime=image%2Fpng",
      expect.objectContaining({
        method: "POST",
        body: buffer,
        headers: expect.objectContaining({
          "content-type": "image/png",
        }),
      }),
    );
  });

  it("uploads a generic file to /internal/uploads with cwd/name as query params and an octet-stream body", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { path: "/remote/cwd/.mullion-uploads/u/My_Doc.pdf" }),
    );
    const buffer = Buffer.from("pdf bytes");

    await expect(
      client().sessions.uploadFile("/remote/cwd", buffer, "My Doc.pdf"),
    ).resolves.toEqual({
      path: "/remote/cwd/.mullion-uploads/u/My_Doc.pdf",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/uploads?cwd=%2Fremote%2Fcwd&name=My+Doc.pdf",
      expect.objectContaining({
        method: "POST",
        body: buffer,
        headers: expect.objectContaining({
          "content-type": "application/octet-stream",
        }),
      }),
    );
  });

  it("gives uploadImage a longer timeout than an ordinary request (issue #68 — up to 25 MiB over a WAN link)", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { path: "/x/.mullion-uploads/y.png" })),
    );

    await client().sessions.uploadImage("/x", Buffer.from("a"), "image/png");
    const uploadTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

    timeoutSpy.mockClear();
    await client().config.discover();
    const defaultTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

    expect(uploadTimeout).toBeGreaterThan(defaultTimeout);
    timeoutSpy.mockRestore();
  });
});

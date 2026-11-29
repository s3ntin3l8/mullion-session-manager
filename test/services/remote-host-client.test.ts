import { GIT_CLONE_TIMEOUT_MS } from "../../src/services/git-run.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Readable } from "node:stream";
import {
  buildCanonicalString,
  hashBody,
  NONCE_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  verify,
} from "../../src/services/request-signature.js";

// Issue #249 / roadmap 7.5 — the 5 non-request() sites (streams.attach,
// browser.openSocket, streams.events, previews.ws, streams.sshAgent)
// construct a real `ws` package WebSocket; mocked here the same way
// `fetch` is stubbed above, so
// the exact constructor args (in particular the headers option, which is
// where signing/auth headers land) can be asserted without an actual
// network connection attempt.
const wsConstructorCalls: Array<[string, unknown]> = [];
vi.mock("ws", () => ({
  WebSocket: class MockWebSocket {
    constructor(url: string, options: unknown) {
      wsConstructorCalls.push([url, options]);
    }
  },
}));

const {
  RemoteHostClient,
  HostUnreachableError,
  HostRequestError,
  overrideDefaultRequestTimeoutForTests,
  overrideTransferIdleTimeoutForTests,
} = await import("../../src/services/remote-host-client.js");

// The destructuring above shadows the class names with plain consts, so the
// INSTANCE types have to be spelled out for the `as` casts below.
type UnreachableError = InstanceType<typeof HostUnreachableError>;
type RequestError = InstanceType<typeof HostRequestError>;

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("RemoteHostClient", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    wsConstructorCalls.length = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function client() {
    return new RemoteHostClient({
      hostId: "h1",
      baseUrl: "http://example.invalid:1234/",
      token: "tok",
    });
  }

  // Issue #249 / roadmap 7.5 — a session-credentialed client, the only kind
  // that ever signs anything.
  const DEFAULT_TEST_SESSION_SECRET = "session-secret"; // pragma: allowlist secret
  function sessionClient(sessionSecret = DEFAULT_TEST_SESSION_SECRET) {
    return new RemoteHostClient({
      hostId: "h1",
      baseUrl: "http://example.invalid:1234",
      token: "session-id-as-token",
      sessionSecret,
    });
  }

  it("allows a bounded remote worktree path batch time to finish", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockResolvedValue(
      jsonResponse(200, { generation: "stable", stable: true, relations: ["inside"] }),
    );
    try {
      await client().compareWorktreePaths("/work/tree", [{ id: "1", cwd: "/work/alias" }]);
      expect(timeout).toHaveBeenCalledWith(30_000);
    } finally {
      timeout.mockRestore();
    }
  });

  describe("setTerminalPalette", () => {
    it("PUTs the palette to the agent", async () => {
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
      const palette = { foreground: "#111111", background: "#f2f2f2", cursor: "#111111" };
      await client().setTerminalPalette(palette);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("http://example.invalid:1234/internal/terminal/palette");
      expect(init.method).toBe("PUT");
      expect(JSON.parse(init.body as string)).toEqual(palette);
    });
  });

  describe("statProjectFile", () => {
    it("posts the path and returns the agent's size and mtime", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { path: "a.ts", size: 5, mtimeMs: 123.5 }));
      const res = await client().statProjectFile("/work/app", "a.ts");
      expect(res).toEqual({ path: "a.ts", size: 5, mtimeMs: 123.5 });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("http://example.invalid:1234/internal/project-files/stat");
      expect(JSON.parse(init.body as string)).toEqual({ cwd: "/work/app", path: "a.ts" });
    });
    it("surfaces the agent's refusal with its body", async () => {
      fetchMock.mockResolvedValue(jsonResponse(404, { message: "nope", code: "not_found" }));
      const err = (await client()
        .statProjectFile("/w", "x")
        .catch((e: unknown) => e)) as RequestError;
      expect(err).toBeInstanceOf(HostRequestError);
      expect(JSON.parse(err.body)).toMatchObject({ code: "not_found" });
    });
  });

  describe("streamed file transfer", () => {
    const drain = async (r: Readable) => {
      const chunks: Buffer[] = [];
      for await (const c of r) chunks.push(Buffer.from(c as Uint8Array));
      return Buffer.concat(chunks);
    };

    // A response whose body never finishes, and errors once the request is aborted.
    function stalledBodyResponse(signal: AbortSignal | undefined) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            signal?.addEventListener("abort", () => controller.error(new Error("aborted")), {
              once: true,
            });
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    describe("uploadProjectFile", () => {
      it("streams the body to the agent under its own content type, with a signed-but-unhashed request", async () => {
        fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
          // read what was streamed
          const sent = await new Response(init.body as ReadableStream).text();
          expect(sent).toBe("hello world");
          return jsonResponse(200, { path: "d/a.txt", size: 11 });
        });
        const res = await sessionClient().uploadProjectFile(
          "/work/app",
          "d/a.txt",
          Readable.from(["hello ", "world"]),
          { mkdirs: true },
        );
        expect(res).toEqual({ path: "d/a.txt", size: 11 });
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit & { duplex: string }];
        expect(url).toBe(
          "http://example.invalid:1234/internal/project-files/upload?cwd=%2Fwork%2Fapp&path=d%2Fa.txt&mkdirs=1",
        );
        expect(init.method).toBe("POST");
        expect(init.duplex).toBe("half");
        expect((init.headers as Record<string, string>)["content-type"]).toBe(
          "application/vnd.mullion.file-stream",
        );
        // the body is exempt from hashing, but the request is still signed
        const headers = init.headers as Record<string, string>;
        expect(headers[SIGNATURE_HEADER]).toBeTruthy();
        const canonical = buildCanonicalString({
          method: "POST",
          requestTarget: "/internal/project-files/upload?cwd=%2Fwork%2Fapp&path=d%2Fa.txt&mkdirs=1",
          timestamp: headers[TIMESTAMP_HEADER]!,
          nonce: headers[NONCE_HEADER]!,
          bodyHashed: false,
          bodyHash: "",
        });
        expect(verify(DEFAULT_TEST_SESSION_SECRET, canonical, headers[SIGNATURE_HEADER]!)).toBe(
          true,
        );
      });

      it("turns the agent's 4xx into a HostRequestError carrying its body, and drains the rest", async () => {
        fetchMock.mockResolvedValue(jsonResponse(409, { message: "exists", code: "conflict" }));
        const body = new Readable({ read() {} });
        const ended = new Promise<void>((resolve) => body.on("end", resolve));
        const err = (await client()
          .uploadProjectFile("/w", "a", body)
          .catch((e: unknown) => e)) as RequestError;
        expect(err).toBeInstanceOf(HostRequestError);
        expect(err.statusCode).toBe(409);
        expect(JSON.parse(err.body)).toMatchObject({ code: "conflict" });
        body.push("the rest of a big file");
        body.push(null);
        await ended; // discarded, so the caller can answer its own client
      });

      it("treats a 5xx as the host being unreachable", async () => {
        fetchMock.mockResolvedValue(new Response("boom", { status: 502 }));
        await expect(
          client().uploadProjectFile("/w", "a", Readable.from(["x"])),
        ).rejects.toBeInstanceOf(HostUnreachableError);
      });

      it("maps a connection failure to HostUnreachableError", async () => {
        fetchMock.mockRejectedValue(new TypeError("fetch failed"));
        await expect(
          client().uploadProjectFile("/w", "a", Readable.from(["x"])),
        ).rejects.toBeInstanceOf(HostUnreachableError);
      });

      it("does not hang on a response whose body stalls after the headers arrive", async () => {
        const restore = overrideTransferIdleTimeoutForTests(60);
        try {
          fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
            await new Response(init.body as ReadableStream).text();
            return stalledBodyResponse(init.signal ?? undefined);
          });
          await expect(
            client().uploadProjectFile("/w", "a", Readable.from(["x"])),
          ).rejects.toBeInstanceOf(HostUnreachableError);
        } finally {
          restore();
        }
      });

      it("aborts when the upload itself goes idle", async () => {
        const restore = overrideTransferIdleTimeoutForTests(60);
        try {
          fetchMock.mockImplementation(
            (_url: string, init: RequestInit) =>
              new Promise((_resolve, reject) => {
                init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                  once: true,
                });
              }),
          );
          const body = new Readable({ read() {} }); // never produces a byte
          await expect(client().uploadProjectFile("/w", "a", body)).rejects.toBeInstanceOf(
            HostUnreachableError,
          );
        } finally {
          restore();
        }
      });

      it("rejects a nonsense idle-timeout override", () => {
        expect(() => overrideTransferIdleTimeoutForTests(0)).toThrow(RangeError);
        expect(() => overrideTransferIdleTimeoutForTests(2 ** 31)).toThrow(RangeError);
      });
    });

    describe("downloadProjectFile", () => {
      it("posts the JSON request (hashed) and returns the stream with its size and name", async () => {
        fetchMock.mockResolvedValue(
          new Response("bytes!", { status: 200, headers: { "content-length": "6" } }),
        );
        const dl = await sessionClient().downloadProjectFile("/work/app", "dir/file.bin");
        expect(dl).toMatchObject({ size: 6, path: "dir/file.bin", name: "file.bin" });
        expect((await drain(dl.stream)).toString()).toBe("bytes!");
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("http://example.invalid:1234/internal/project-files/download");
        expect(JSON.parse(init.body as string)).toEqual({ cwd: "/work/app", path: "dir/file.bin" });
        const headers = init.headers as Record<string, string>;
        const canonical = buildCanonicalString({
          method: "POST",
          requestTarget: "/internal/project-files/download",
          timestamp: headers[TIMESTAMP_HEADER]!,
          nonce: headers[NONCE_HEADER]!,
          bodyHashed: true,
          bodyHash: hashBody(init.body as string),
        });
        expect(verify(DEFAULT_TEST_SESSION_SECRET, canonical, headers[SIGNATURE_HEADER]!)).toBe(
          true,
        );
      });

      it.each([
        ["missing", undefined],
        ["empty", ""],
        ["not a number", "abc"],
      ])("reports an unknown size (not 0) when Content-Length is %s", async (_label, value) => {
        const headers: Record<string, string> = {};
        if (value !== undefined) headers["content-length"] = value;
        // a streaming body, so the runtime adds no length of its own
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode("abc"));
            c.close();
          },
        });
        fetchMock.mockResolvedValue(new Response(body, { status: 200, headers }));
        const dl = await client().downloadProjectFile("/w", "f");
        expect(dl.size).toBeNull();
        expect((await drain(dl.stream)).toString()).toBe("abc");
      });

      it("turns the agent's refusal into a HostRequestError before any byte is returned", async () => {
        fetchMock.mockResolvedValue(jsonResponse(404, { message: "nope", code: "not_found" }));
        const err = (await client()
          .downloadProjectFile("/w", "missing")
          .catch((e: unknown) => e)) as RequestError;
        expect(err).toBeInstanceOf(HostRequestError);
        expect(JSON.parse(err.body)).toMatchObject({ code: "not_found" });
      });

      it("maps a 5xx and a connection failure to HostUnreachableError", async () => {
        fetchMock.mockResolvedValueOnce(new Response("x", { status: 503 }));
        await expect(client().downloadProjectFile("/w", "f")).rejects.toBeInstanceOf(
          HostUnreachableError,
        );
        fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
        await expect(client().downloadProjectFile("/w", "f")).rejects.toBeInstanceOf(
          HostUnreachableError,
        );
      });

      it("retries once with refreshed credentials after a 401", async () => {
        const c = new RemoteHostClient({
          hostId: "h1",
          baseUrl: "http://example.invalid:1234",
          token: "old-token",
          sessionSecret: "old-secret", // pragma: allowlist secret
          refreshCredentials: () => ({ token: "new-token", sessionSecret: "new-secret" }), // pragma: allowlist secret
        });
        fetchMock
          .mockResolvedValueOnce(new Response("no", { status: 401 }))
          .mockResolvedValueOnce(
            new Response("ok", { status: 200, headers: { "content-length": "2" } }),
          );
        const dl = await c.downloadProjectFile("/w", "f");
        expect((await drain(dl.stream)).toString()).toBe("ok");
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const second = fetchMock.mock.calls[1]![1] as RequestInit;
        expect((second.headers as Record<string, string>).authorization).toBe("Bearer new-token");
      });

      it("ends the stream with an error when the body goes idle mid-download", async () => {
        const restore = overrideTransferIdleTimeoutForTests(60);
        try {
          fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("partial"));
                  init.signal?.addEventListener(
                    "abort",
                    () => controller.error(new Error("idle")),
                    {
                      once: true,
                    },
                  );
                },
              }),
              { status: 200, headers: { "content-length": "999" } },
            );
          });
          const dl = await client().downloadProjectFile("/w", "f");
          await expect(drain(dl.stream)).rejects.toThrow();
        } finally {
          restore();
        }
      });
    });
  });

  describe("overrideDefaultRequestTimeoutForTests (issue #1634)", () => {
    it("widens the default request budget, restores 5s, and nests cleanly", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(async () => jsonResponse(200, []));
      const restores: Array<() => void> = [];
      try {
        await client().discover();
        expect(timeoutSpy).toHaveBeenLastCalledWith(5_000);
        restores.push(overrideDefaultRequestTimeoutForTests(15_000));
        restores.push(overrideDefaultRequestTimeoutForTests(20_000));
        await client().discover();
        expect(timeoutSpy).toHaveBeenLastCalledWith(20_000);
        restores.pop()!();
        await client().discover();
        expect(timeoutSpy).toHaveBeenLastCalledWith(15_000);
        restores.pop()!();
        await client().discover();
        expect(timeoutSpy).toHaveBeenLastCalledWith(5_000);
      } finally {
        // Unwind in reverse so a failed assertion can't leak a widened
        // budget into later tests.
        while (restores.length > 0) restores.pop()!();
        timeoutSpy.mockRestore();
      }
    });

    it.each([Number.NaN, 0, -1, Number.POSITIVE_INFINITY, 2 ** 31])(
      "rejects the invalid value %s",
      (ms) => {
        expect(() => overrideDefaultRequestTimeoutForTests(ms)).toThrow(RangeError);
      },
    );
  });

  it("sets the bearer token and strips a trailing slash from baseUrl", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, []));
    await client().discover();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/discover",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
  });

  // Issue #245 / roadmap 7.1. Issue #249 / roadmap 7.5: refreshCredentials
  // returns {token, sessionSecret} together (renamed from refreshToken,
  // which only returned a bare string) — see remote-host-client.ts's own
  // comment on why a rotated session must refresh both fields as one unit.
  describe("retry-once-on-401 (session-credentialed hosts only)", () => {
    it("retries once with fresh credentials from refreshCredentials() on a 401, and succeeds", async () => {
      const refreshCredentials = vi
        .fn()
        .mockReturnValue({ token: "fresh-tok", sessionSecret: null });
      const c = new RemoteHostClient({
        hostId: "h1",
        baseUrl: "http://example.invalid:1234",
        token: "stale-tok",
        refreshCredentials,
      });
      fetchMock
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(jsonResponse(200, []));

      await expect(c.discover()).resolves.toEqual([]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "http://example.invalid:1234/internal/discover",
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer stale-tok" }),
        }),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        "http://example.invalid:1234/internal/discover",
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer fresh-tok" }),
        }),
      );
      expect(refreshCredentials).toHaveBeenCalledTimes(1);
    });

    it("never retries more than once, even if the retry also 401s", async () => {
      const refreshCredentials = vi
        .fn()
        .mockReturnValue({ token: "still-fresh-tok", sessionSecret: null });
      const c = new RemoteHostClient({
        hostId: "h1",
        baseUrl: "http://example.invalid:1234",
        token: "stale-tok",
        refreshCredentials,
      });
      fetchMock.mockResolvedValue(new Response(null, { status: 401 }));

      await expect(c.discover()).rejects.toThrow(HostRequestError);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(refreshCredentials).toHaveBeenCalledTimes(1);
    });

    it("does not retry when refreshCredentials() returns unchanged credentials (nothing to gain)", async () => {
      const refreshCredentials = vi
        .fn()
        .mockReturnValue({ token: "stale-tok", sessionSecret: null });
      const c = new RemoteHostClient({
        hostId: "h1",
        baseUrl: "http://example.invalid:1234",
        token: "stale-tok",
        refreshCredentials,
      });
      fetchMock.mockResolvedValue(new Response(null, { status: 401 }));

      await expect(c.discover()).rejects.toThrow(HostRequestError);

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("retries when only sessionSecret changed (token identical)", async () => {
      const refreshCredentials = vi
        .fn()
        .mockReturnValue({ token: "same-tok", sessionSecret: "new-secret" }); // pragma: allowlist secret
      const c = new RemoteHostClient({
        hostId: "h1",
        baseUrl: "http://example.invalid:1234",
        token: "same-tok",
        sessionSecret: "old-secret", // pragma: allowlist secret
        refreshCredentials,
      });
      fetchMock
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(jsonResponse(200, []));

      await expect(c.discover()).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("never retries a manually-registered host (no refreshCredentials at all)", async () => {
      fetchMock.mockResolvedValue(new Response(null, { status: 401 }));

      await expect(client().discover()).rejects.toThrow(HostRequestError);

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("does not retry a non-401 4xx", async () => {
      const refreshCredentials = vi
        .fn()
        .mockReturnValue({ token: "fresh-tok", sessionSecret: null });
      const c = new RemoteHostClient({
        hostId: "h1",
        baseUrl: "http://example.invalid:1234",
        token: "tok",
        refreshCredentials,
      });
      fetchMock.mockResolvedValue(new Response(null, { status: 404 }));

      await expect(c.discover()).rejects.toThrow(HostRequestError);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(refreshCredentials).not.toHaveBeenCalled();
    });
  });

  // Issue #647 / roadmap 7.8.
  describe("agent self-update (getUpdateStatus / applyUpdate)", () => {
    it("resolves this agent's update status via GET /internal/updates/status", async () => {
      const status = { phase: "idle" as const };
      fetchMock.mockResolvedValue(jsonResponse(200, status));
      await expect(client().getUpdateStatus()).resolves.toEqual(status);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/updates/status",
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer tok" }),
        }),
      );
    });

    it("POSTs the version/assetUrl/checksumUrl body to /internal/updates/apply", async () => {
      fetchMock.mockResolvedValue(jsonResponse(202, { phase: "downloading", version: "0.1.5" }));
      const body = {
        version: "0.1.5",
        assetUrl: "https://github.com/x/y/a.tgz",
        checksumUrl: "https://github.com/x/y/a.tgz.sha256",
      };

      await expect(client().applyUpdate(body)).resolves.toEqual({
        phase: "downloading",
        version: "0.1.5",
      });

      const [url, init] = fetchMock.mock.calls[0] as [
        string,
        { method: string; body: string; headers: Record<string, string> },
      ];
      expect(url).toBe("http://example.invalid:1234/internal/updates/apply");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body)).toEqual(body);
    });

    it("signs applyUpdate's body for a session-credentialed client", async () => {
      fetchMock.mockResolvedValue(jsonResponse(202, { phase: "downloading", version: "0.1.5" }));
      const body = {
        version: "0.1.5",
        assetUrl: "https://github.com/x/y/a.tgz",
        checksumUrl: "https://github.com/x/y/a.tgz.sha256",
      };

      await sessionClient("the-secret").applyUpdate(body);

      const [, init] = fetchMock.mock.calls[0] as [
        string,
        { headers: Record<string, string>; body: string },
      ];
      const canonicalString = buildCanonicalString({
        method: "POST",
        requestTarget: "/internal/updates/apply",
        timestamp: init.headers[TIMESTAMP_HEADER],
        nonce: init.headers[NONCE_HEADER],
        bodyHashed: true,
        bodyHash: hashBody(init.body),
      });
      expect(verify("the-secret", canonicalString, init.headers[SIGNATURE_HEADER])).toBe(true);
    });

    it("surfaces a 404 apply response as HostRequestError (old agent build signal)", async () => {
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(
        client().applyUpdate({ version: "0.1.5", assetUrl: "https://x", checksumUrl: "https://x" }),
      ).rejects.toThrow(HostRequestError);
    });
  });

  it("resolves this agent's effective config via /internal/config (issue #247)", async () => {
    const config = {
      role: "agent" as const,
      version: "0.2.20",
      projectsRoots: ["/x"],
      sessionsDir: "/x/sessions",
      crsConfigDir: "/x/.config/crs",
      browserEnabled: false,
      sshAuthSock: null,
    };
    fetchMock.mockResolvedValue(jsonResponse(200, config));
    await expect(client().resolveConfig()).resolves.toEqual(config);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/config",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
  });

  // Issue #1721 / roadmap 8.7 — the agent's own capacity report, and the
  // version-skew distinction that matters most here: a 404 means "this
  // build has no capacity route", NOT "the host is broken" — so it comes
  // back as null rather than as an error the caller might mistake for a
  // health failure.
  describe("resolveCapacity (issue #1721)", () => {
    const report = {
      platform: "darwin",
      logicalCores: 16,
      loadAverage1m: 2.1,
      memory: { totalBytes: 34359738368, freeBytes: 21474836480 },
      sessions: { tracked: 3, alive: 3 },
      sampledAt: "2026-10-24T10:00:00.000Z",
    };

    it("resolves the agent's capacity report via GET /internal/capacity", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, report));
      await expect(client().resolveCapacity()).resolves.toEqual(report);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/capacity",
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer tok" }),
        }),
      );
    });

    it("uses its OWN, shorter timeout — the health ping must not wait on an advisory call", async () => {
      // Capacity is advisory; the health ping next to it decides a verdict.
      // A hung capacity route must not add its own timeout to the sweep.
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      try {
        fetchMock.mockResolvedValue(jsonResponse(200, report));
        await client().resolveCapacity();
        expect(timeoutSpy).toHaveBeenLastCalledWith(2_000);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it("honours the test override for its budget too", async () => {
      // The knob exists because this host's parallel suite blows real
      // budgets; a test that needs a slow capacity route to answer needs
      // the same escape hatch every other call site has.
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const restore = overrideDefaultRequestTimeoutForTests(15_000);
      try {
        fetchMock.mockResolvedValue(jsonResponse(200, report));
        await client().resolveCapacity();
        expect(timeoutSpy).toHaveBeenLastCalledWith(15_000);
      } finally {
        restore();
        timeoutSpy.mockRestore();
      }
    });

    it("returns null for a 404 — an agent build that predates the route", async () => {
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(client().resolveCapacity()).resolves.toBeNull();
    });

    it("still throws for any other 4xx, so the caller can tell it apart", async () => {
      // A 403 is the agent REJECTING the request — a real failure, not an
      // absent route.
      fetchMock.mockResolvedValue(new Response("nope", { status: 403 }));
      await expect(client().resolveCapacity()).rejects.toThrow(HostRequestError);
    });

    it("still throws for a 5xx, so the caller can tell it apart", async () => {
      fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));
      await expect(client().resolveCapacity()).rejects.toThrow(HostUnreachableError);
    });
  });

  it("resolves a remote project's github owner/repo via /internal/github-repo (issue #27)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { owner: "o", repo: "r" }));
    await expect(client().resolveGitHubRepo("/x/y")).resolves.toEqual({ owner: "o", repo: "r" });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/github-repo?cwd=%2Fx%2Fy",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
  });

  it("resolves null when the agent finds no github.com remote", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, null));
    await expect(client().resolveGitHubRepo("/x/y")).resolves.toBeNull();
  });

  it("resolves a remote project's current branch via /internal/git-branch (issue #96)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, "main"));
    await expect(client().resolveGitBranch("/x/y")).resolves.toBe("main");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branch?cwd=%2Fx%2Fy",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
  });

  // Issue #1089 — the client half of the agent-side bundle-disabled query/
  // remove surface (agent-bundle-state.ts's getHostBundleDisabled/
  // removeHostBundle).
  it("resolves this agent's own persisted bundle-disabled flag via /internal/bundle-sync/status", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { disabled: true }));
    await expect(client().getAgentBundleState()).resolves.toEqual({ disabled: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/bundle-sync/status",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
  });

  it("removes bundle content on this agent via POST /internal/bundle-sync/remove, defaulting disabled to true", async () => {
    const result = { removed: 3, legacySwept: 1 };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().removeAgentBundle()).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/bundle-sync/remove",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
        body: JSON.stringify({ disabled: true }),
      }),
    );
  });

  it("removeAgentBundle(false) sends disabled: false, to only clear the flag", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { removed: 0, legacySwept: 0 }));
    await client().removeAgentBundle(false);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/bundle-sync/remove",
      expect.objectContaining({
        body: JSON.stringify({ disabled: false }),
      }),
    );
  });

  // Issue #431 — the client half of the agent-rules triple.
  it("resolves a remote project's agent-rules targets via /internal/agent-rules", async () => {
    const targets = [{ id: "claude-code:project", exists: false }];
    fetchMock.mockResolvedValue(jsonResponse(200, targets));
    await expect(client().resolveAgentRules("/x/y")).resolves.toEqual(targets);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/agent-rules?cwd=%2Fx%2Fy",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
  });

  it("PUTs new content to /internal/agent-rules/:target and returns the updated target", async () => {
    const updated = { id: "claude-code:project", exists: true, content: "hi" };
    fetchMock.mockResolvedValue(jsonResponse(200, updated));
    await expect(client().writeAgentRule("/x/y", "claude-code:project", "hi")).resolves.toEqual(
      updated,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/agent-rules/claude-code%3Aproject?cwd=%2Fx%2Fy",
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({ "Content-Type": "application/json" }),
        body: JSON.stringify({ content: "hi" }),
      }),
    );
  });

  it("DELETEs /internal/agent-rules/:target and resolves undefined on 204", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(client().deleteAgentRule("/x/y", "claude-code:project")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/agent-rules/claude-code%3Aproject?cwd=%2Fx%2Fy",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  // Issue #431, Hermes review on PR #458 — the names-only counterpart.
  it("resolves existing rule filenames via /internal/agent-rules/exists", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, ["CLAUDE.md"]));
    await expect(client().resolveExistingRuleFileNames("/x/y")).resolves.toEqual(["CLAUDE.md"]);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/agent-rules/exists?cwd=%2Fx%2Fy",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
  });

  it("resolves a remote project's git status via /internal/git-status (issue #76)", async () => {
    const status = {
      branch: "main",
      hash: "abc1234",
      ahead: 0,
      behind: 0,
      files: [],
      isClean: true,
      hasConflicts: false,
    };
    // { isRepo, status } envelope, not a bare GitStatus — see
    // /internal/git-status's own comment on why: it lets the primary tell
    // "not a repo" apart from "repo exists but git status failed
    // transiently" for a remote host too.
    fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, status }));
    await expect(client().resolveGitStatus("/x/y")).resolves.toEqual({ isRepo: true, status });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-status?cwd=%2Fx%2Fy",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
  });

  describe("resolveGitStatus problem passthrough (issue #1612)", () => {
    it("passes a valid problem through", async () => {
      const problem = { reason: "bare-repo", message: "bare" };
      fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, status: null, problem }));
      await expect(client().resolveGitStatus("/x")).resolves.toEqual({
        isRepo: true,
        status: null,
        problem,
      });
    });

    it("drops a malformed problem and caps an over-long message", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          isRepo: true,
          status: null,
          problem: { reason: "nope", message: "x" },
        }),
      );
      await expect(client().resolveGitStatus("/x")).resolves.toEqual({
        isRepo: true,
        status: null,
      });

      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          isRepo: true,
          status: null,
          problem: { reason: "failed", message: "y".repeat(1000) },
        }),
      );
      const result = await client().resolveGitStatus("/x");
      expect(result.problem?.message).toHaveLength(300);
    });
  });

  // #484 — opts.fresh appends &fresh=1 and requests the same cache-bypassing
  // read task-promote.ts's dirty-tree gate needs; every other caller omits
  // it and keeps the cached read (unchanged from the test right above).
  it("resolveGitStatus({fresh:true}) appends &fresh=1", async () => {
    const status = {
      branch: "main",
      hash: "abc1234",
      ahead: 0,
      behind: 0,
      files: [],
      isClean: false,
      hasConflicts: false,
    };
    fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, status }));
    await expect(client().resolveGitStatus("/x/y", { fresh: true })).resolves.toEqual({
      isRepo: true,
      status,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-status?cwd=%2Fx%2Fy&fresh=1",
      expect.anything(),
    );
  });

  describe("#484 — task-git proxy methods (host-git.ts's remote branch)", () => {
    it("resolveHostBaseRef hits /internal/git-base-ref and returns { baseRef, sha } verbatim", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { baseRef: "origin/main", sha: "deadbeef" }));
      await expect(client().resolveHostBaseRef("/x/y")).resolves.toEqual({
        baseRef: "origin/main",
        sha: "deadbeef",
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-base-ref?cwd=%2Fx%2Fy",
        expect.anything(),
      );
    });

    it("resolvePushBranch POSTs {cwd, branch, token} to /internal/git-push and returns the PushResult", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
      await expect(
        client().resolvePushBranch("/x/y", "mullion/task-1", "ghp_token"),
      ).resolves.toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-push",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ cwd: "/x/y", branch: "mullion/task-1", token: "ghp_token" }),
        }),
      );
    });

    it("resolveGitClone POSTs {url, name, token} to /internal/git-clone with a request timeout above the agent's clone budget", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(async () =>
        jsonResponse(200, { ok: true, cwd: "/r/w", defaultBranch: "main", reused: false }),
      );
      try {
        await expect(client().resolveGitClone("https://h/o/w.git", "w", "tok")).resolves.toEqual({
          ok: true,
          cwd: "/r/w",
          defaultBranch: "main",
          reused: false,
        });
        expect(fetchMock).toHaveBeenCalledWith(
          "http://example.invalid:1234/internal/git-clone",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ url: "https://h/o/w.git", name: "w", token: "tok" }),
          }),
        );
        expect(timeout).toHaveBeenCalledWith(GIT_CLONE_TIMEOUT_MS + 60_000);
        await client().resolveGitClone("https://h/o/w.git", "w");
        expect(fetchMock).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({
            body: JSON.stringify({ url: "https://h/o/w.git", name: "w" }),
          }),
        );
      } finally {
        timeout.mockRestore();
      }
    });

    it("resolveRunSetup POSTs the recipe to /internal/run-setup with a timeout above the run budget, and resolveSetupLog GETs the log", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(async () =>
        jsonResponse(200, { outcome: "ok", exitCode: 0, logPath: "/s/1.setup.log" }),
      );
      try {
        await expect(client().resolveRunSetup("/r/wt", "npm ci", "1")).resolves.toEqual({
          outcome: "ok",
          exitCode: 0,
          logPath: "/s/1.setup.log",
        });
        expect(fetchMock).toHaveBeenCalledWith(
          "http://example.invalid:1234/internal/run-setup",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ cwd: "/r/wt", recipe: "npm ci", logKey: "1" }),
          }),
        );
        expect(timeout).toHaveBeenLastCalledWith(15 * 60 * 1000 + 60_000);
      } finally {
        timeout.mockRestore();
      }
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "log", truncated: false }));
      await expect(client().resolveSetupLog("a b")).resolves.toEqual({
        content: "log",
        truncated: false,
      });
      expect(fetchMock).toHaveBeenLastCalledWith(
        "http://example.invalid:1234/internal/setup-log?logKey=a%20b",
        expect.anything(),
      );
    });

    it("resolveTaskWorktreeDirs unwraps /internal/git-worktree/task-dirs's { dirs } envelope to a bare string[]", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, { dirs: ["/x/y/.mullion-worktrees/mullion-task-1"] }),
      );
      await expect(client().resolveTaskWorktreeDirs("/x/y")).resolves.toEqual([
        "/x/y/.mullion-worktrees/mullion-task-1",
      ]);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-worktree/task-dirs?cwd=%2Fx%2Fy",
        expect.anything(),
      );
    });

    it("resolveResumeTaskWorktree POSTs {cwd, branchName, fromOrigin} to /internal/git-worktree/resume", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          path: "/x/y/.mullion-worktrees/mullion-task-1",
          branch: "mullion/task-1",
        }),
      );
      await expect(client().resolveResumeTaskWorktree("/x/y", "mullion/task-1")).resolves.toEqual({
        path: "/x/y/.mullion-worktrees/mullion-task-1",
        branch: "mullion/task-1",
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-worktree/resume",
        expect.objectContaining({
          method: "POST",
          // Issue #3194 — `fromOrigin` is always on the wire: `false` for the
          // ordinary resume (the branch is on the host already) and `true`
          // for a retry that was re-placed onto this host. The `true` half
          // lives in remote-host-client-from-origin.test.ts.
          body: JSON.stringify({ cwd: "/x/y", branchName: "mullion/task-1", fromOrigin: false }),
        }),
      );
    });

    it("resolveResumeTaskWorktree resolves null (not an error) for a git-level resume failure", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, null));
      await expect(
        client().resolveResumeTaskWorktree("/x/y", "mullion/task-1"),
      ).resolves.toBeNull();
    });

    // #760
    it("resolveReadTaskReviewFindings GETs /internal/task-review-findings and unwraps { content }", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "## Round 0\n\nLooks good." }));
      await expect(client().resolveReadTaskReviewFindings(7, 0)).resolves.toBe(
        "## Round 0\n\nLooks good.",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-review-findings?taskId=7&round=0",
        expect.anything(),
      );
    });

    it("resolveReadTaskReviewFindings resolves null (not an error) for a genuinely absent file — a real 200 response", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: null }));
      await expect(client().resolveReadTaskReviewFindings(7, 0)).resolves.toBeNull();
    });

    // #760's own stated safety requirement — the #590 lesson (HostRequestError
    // covers ANY 4xx, not just 404) applies directly here: a peer build too
    // old to have this route returns a genuine 404, which must throw, never
    // resolve to `null` the way a real "file absent" response does above. A
    // caller that collapsed these two would misread "this peer doesn't even
    // have the route" as "the review wrote nothing" and post a false
    // inconclusive comment.
    it("resolveReadTaskReviewFindings throws HostRequestError (not null) on a 404 — a peer build too old to have this route (version skew)", async () => {
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(client().resolveReadTaskReviewFindings(7, 0)).rejects.toThrow(HostRequestError);
    });

    it("resolveReadTaskReviewFindings throws HostUnreachableError on a network failure, same as every other call", async () => {
      fetchMock.mockRejectedValue(new TypeError("fetch failed"));
      await expect(client().resolveReadTaskReviewFindings(7, 0)).rejects.toThrow(
        HostUnreachableError,
      );
    });

    it("resolveDeleteTaskReviewFindings DELETEs /internal/task-review-findings with taskId/round", async () => {
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
      await client().resolveDeleteTaskReviewFindings(7, 0);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-review-findings?taskId=7&round=0",
        expect.objectContaining({ method: "DELETE" }),
      );
    });

    // #778 — mirrors resolveReadTaskReviewFindings's own shape/tests exactly.
    it("resolveReadTaskCommitTitle GETs /internal/task-commit-title and unwraps { content }", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "fix: handle the edge case" }));
      await expect(client().resolveReadTaskCommitTitle(7)).resolves.toBe(
        "fix: handle the edge case",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-commit-title?taskId=7",
        expect.anything(),
      );
    });

    it("resolveReadTaskCommitTitle resolves null (not an error) for a genuinely absent file — a real 200 response", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: null }));
      await expect(client().resolveReadTaskCommitTitle(7)).resolves.toBeNull();
    });

    it("resolveReadTaskCommitTitle throws HostRequestError (not null) on a 404 — a peer build too old to have this route (version skew)", async () => {
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(client().resolveReadTaskCommitTitle(7)).rejects.toThrow(HostRequestError);
    });

    it("resolveReadTaskCommitTitle throws HostUnreachableError on a network failure, same as every other call", async () => {
      fetchMock.mockRejectedValue(new TypeError("fetch failed"));
      await expect(client().resolveReadTaskCommitTitle(7)).rejects.toThrow(HostUnreachableError);
    });

    it("resolveReadTaskRereviewRequest GETs /internal/task-rereview-request and unwraps { content }", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "grew into a refactor" }));
      await expect(client().resolveReadTaskRereviewRequest(7, 1234)).resolves.toBe(
        "grew into a refactor",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-rereview-request?taskId=7&key=1234",
        expect.anything(),
      );
    });

    it("resolveReadTaskRereviewRequest resolves null for an absent file, and throws (not null) on a 404 from an old peer", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: null }));
      await expect(client().resolveReadTaskRereviewRequest(7, 1234)).resolves.toBeNull();
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(client().resolveReadTaskRereviewRequest(7, 1234)).rejects.toThrow(
        HostRequestError,
      );
    });

    // These four calls each wrap an agent-side git shell-out well above
    // REQUEST_TIMEOUT_MS's 5s default (git-push.ts 30s, git-refs.ts up to
    // ~50s across its chained calls, git-worktree.ts 15s) — without an
    // override, this client would raise HostUnreachableError while the
    // agent's own git call is still running, e.g. reporting push-failed on
    // a branch that actually landed. See the constants' own comments.
    it("gives each task-git proxy call a longer timeout than an ordinary request", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { ok: true })));

      await client().discover();
      const defaultTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().resolvePushBranch("/x", "mullion/task-1", "tok");
      const pushTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().resolveHostBaseRef("/x");
      const baseRefTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().resolveResumeTaskWorktree("/x", "mullion/task-1");
      const resumeTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().resolveGitStatus("/x", { fresh: true });
      const freshStatusTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      expect(pushTimeout).toBeGreaterThan(defaultTimeout);
      expect(baseRefTimeout).toBeGreaterThan(defaultTimeout);
      expect(resumeTimeout).toBeGreaterThan(defaultTimeout);
      expect(freshStatusTimeout).toBeGreaterThan(defaultTimeout);
      // No fixed ordering asserted between the four — each is sized off its
      // own agent-side budget (git-push.ts/git-refs.ts/git-worktree.ts/
      // git-status.ts's own GIT_TIMEOUT_MS constants), which move
      // independently of each other. Push is now the largest of the four
      // (#722/#725 — its 120s single-op budget was raised so `--no-verify`
      // doesn't also have to cover a slow target-repo pre-push hook), having
      // previously been smaller than base-ref's ~50s chained-calls budget —
      // asserting one specific ordering here just makes this test brittle
      // against either budget changing for an unrelated reason.

      timeoutSpy.mockRestore();
    });

    it("resolveRunGenerationTurn posts the full {cwd, slug, baseRef, agentCommand, prompt, timeoutMs} body and returns the outcome-discriminated result verbatim", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { outcome: "ok", stdout: "generated text" }));

      await expect(
        client().resolveRunGenerationTurn(
          "/x",
          "demo",
          "origin/main",
          "claude",
          "the prompt",
          300_000,
        ),
      ).resolves.toEqual({ outcome: "ok", stdout: "generated text" });

      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/run-generation-turn",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            cwd: "/x",
            slug: "demo",
            baseRef: "origin/main",
            agentCommand: "claude",
            prompt: "the prompt",
            timeoutMs: 300_000,
          }),
        }),
      );
    });

    // Issue #1101 — scaffold-generate.ts's own DEFAULT_GENERATION_TIMEOUT_MS
    // is 5 minutes (one real, non-interactive agent CLI turn), well above
    // every other timeout constant in this file (GIT_PUSH_REQUEST_TIMEOUT_MS
    // tops out at 140s) — resolveRunGenerationTurn needs its own,
    // independently-sized network timeout that stays comfortably above that
    // 5-minute agent-side budget, not a reuse of a neighboring constant sized
    // for a single git shell-out.
    it("sizes resolveRunGenerationTurn's own timeout well above scaffold-generate.ts's DEFAULT_GENERATION_TIMEOUT_MS", async () => {
      const { DEFAULT_GENERATION_TIMEOUT_MS } =
        await import("../../src/services/scaffold-generate.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse(200, { outcome: "ok", stdout: "done" })),
      );

      await client().resolveRunGenerationTurn("/x", "demo", "HEAD", "claude", "prompt", 300_000);
      const generationTurnTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      // Exact margin, not just "greater than" — a mullion-reviewer pass on
      // PR #1134 noted a bare ">" check would still pass even if a future
      // bump to DEFAULT_GENERATION_TIMEOUT_MS silently ate into the 120s
      // (60s worktree lifecycle + 60s network) margin the constant's own
      // comment documents. This pins that margin exactly.
      expect(generationTurnTimeout).toBe(DEFAULT_GENERATION_TIMEOUT_MS + 120_000);

      timeoutSpy.mockRestore();
    });

    it("a plain (non-fresh) resolveGitStatus call keeps the default timeout, unlike its fresh:true sibling", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse(200, { isRepo: false, status: null })),
      );

      await client().resolveGitStatus("/x");
      const plainTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().resolveGitStatus("/x", { fresh: true });
      const freshTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      expect(freshTimeout).toBeGreaterThan(plainTimeout);
      timeoutSpy.mockRestore();
    });
  });

  it("resolves a remote project's branches and worktrees via /internal/git-branches (issue #162)", async () => {
    const result = {
      branches: [{ name: "main", isCurrent: true }],
      worktrees: [{ path: "/x/y", branch: "main", isMain: true }],
    };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().resolveGitBranches("/x/y")).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branches?cwd=%2Fx%2Fy",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
  });

  // Issue #442 — mirrors the public route's own `?detail=1` opt-in.
  it("appends &detail=1 to /internal/git-branches only when detail is truthy", async () => {
    const emptyResult = { branches: [], worktrees: [], remoteBranches: [] };
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, emptyResult)));
    await client().resolveGitBranches("/x/y", true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branches?cwd=%2Fx%2Fy&detail=1",
      expect.anything(),
    );

    fetchMock.mockClear();
    await client().resolveGitBranches("/x/y", false);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branches?cwd=%2Fx%2Fy",
      expect.anything(),
    );
  });

  it("runs the guarded checkout / create / rebase on the agent (issue #1672)", async () => {
    const result = { ok: false, reason: "dirty-tree" };
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, result)));
    await expect(client().resolveGitCheckout("/x/y", "feature")).resolves.toEqual(result);
    await expect(
      client().resolveGitBranchCreate("/x/y", "topic", "origin/main", true),
    ).resolves.toEqual(result);
    await expect(client().resolveGitRebase("/x/y", "origin/main")).resolves.toEqual(result);
    const calls = fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).body]);
    expect(calls).toEqual([
      [
        "http://example.invalid:1234/internal/git-checkout",
        JSON.stringify({ cwd: "/x/y", branch: "feature" }),
      ],
      [
        "http://example.invalid:1234/internal/git-branch-create",
        JSON.stringify({ cwd: "/x/y", name: "topic", startPoint: "origin/main", checkout: true }),
      ],
      [
        "http://example.invalid:1234/internal/git-rebase",
        JSON.stringify({ cwd: "/x/y", onto: "origin/main" }),
      ],
    ]);
  });

  it("deletes a remote branch via /internal/git-branch-delete (issue #442)", async () => {
    const result = { deleted: true };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().resolveDeleteBranch("/x/y", "feature", true)).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branch-delete",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
        body: JSON.stringify({ cwd: "/x/y", name: "feature", force: true }),
      }),
    );
  });

  it("removes a remote listed worktree via /internal/git-worktree/remove-listed (issue #442)", async () => {
    const result = { removed: true };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(
      client().resolveRemoveListedWorktree("/x/y", "/x/y/.mullion-worktrees/foo", true),
    ).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/remove-listed",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
        body: JSON.stringify({
          cwd: "/x/y",
          worktreePath: "/x/y/.mullion-worktrees/foo",
          force: true,
        }),
      }),
    );
  });

  it("prunes remote worktree metadata via /internal/git-worktree/prune-metadata (issue #442)", async () => {
    const result = { pruned: true };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().resolvePruneWorktreeMetadata("/x/y")).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/prune-metadata",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
        body: JSON.stringify({ cwd: "/x/y" }),
      }),
    );
  });

  it("checks out a remote dock-preview branch via /internal/git-worktree/checkout (issue #345)", async () => {
    const result = { path: "/x/y/.mullion-worktrees/dock-preview-main-abc123", branch: "main" };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().resolveCheckoutBranchWorktree("/x/y", "main")).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/checkout",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
        // #3620 — always asks for git's reason on a failure.
        body: JSON.stringify({ cwd: "/x/y", branch: "main", reportFailure: true }),
      }),
    );
  });

  it("returns null when a remote checkout fails for a git-level reason (issue #345)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, null));
    await expect(client().resolveCheckoutBranchWorktree("/x/y", "no-such-branch")).resolves.toBe(
      null,
    );
  });

  it("force-removes a remote dock-preview worktree via /internal/git-worktree/force-remove, unwrapping {removed} (issue #345)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { removed: true }));
    await expect(
      client().resolveRemoveWorktree("/x/y/.mullion-worktrees/foo", "/x/y"),
    ).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/force-remove",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
        body: JSON.stringify({
          worktreePath: "/x/y/.mullion-worktrees/foo",
          parentCwd: "/x/y",
        }),
      }),
    );
  });

  it("syncs a remote dock-preview worktree via /internal/git-worktree/sync, unwrapping {synced} (issue #345)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { synced: false }));
    await expect(client().resolveSyncWorktree("/x/y/.mullion-worktrees/foo", "main")).resolves.toBe(
      false,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/sync",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
        body: JSON.stringify({ worktreePath: "/x/y/.mullion-worktrees/foo", branch: "main" }),
      }),
    );
  });

  it("resolves a remote session's diff stats via /internal/git-diff (issue #202)", async () => {
    const stats = { filesChanged: 2, insertions: 5, deletions: 1 };
    // { isRepo, stats } envelope, same "durable vs. transient" reasoning as
    // resolveGitStatus's own { isRepo, status } above.
    fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, stats }));
    await expect(client().resolveGitDiffStats("/x/y")).resolves.toEqual({ isRepo: true, stats });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-diff?cwd=%2Fx%2Fy",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
  });

  it("asks /internal/git-diff for a fresh read when the workflow-change gate needs one", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        isRepo: true,
        stats: { filesChanged: 0, insertions: 0, deletions: 0, workflowFiles: [] },
      }),
    );
    await client().resolveGitDiffStats("/x/y", "AUTO", { fresh: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-diff?cwd=%2Fx%2Fy&base=AUTO&fresh=1",
      expect.anything(),
    );
  });

  it("resolves a remote session's scrollback via /internal/sessions/:id/scrollback, decoding base64 back to a Buffer (Phase 4, #187)", async () => {
    const original = "hello scrollback";
    fetchMock.mockResolvedValue(
      jsonResponse(200, { b64: Buffer.from(original, "utf8").toString("base64") }),
    );
    const result = await client().resolveScrollback("42");
    expect(Buffer.isBuffer(result)).toBe(true);
    expect(result.toString("utf8")).toBe(original);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/42/scrollback",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
  });

  it("resolveTranscript asks the agent for one page and returns its result (issue #2268)", async () => {
    const page = { ok: true, entries: [], nextSeq: 1999, more: false };
    fetchMock.mockResolvedValue(jsonResponse(200, page));
    expect(
      await client().resolveTranscript("42", { afterSeq: 5, limit: 20, fullTools: true }),
    ).toEqual(page);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/42/transcript?afterSeq=5&limit=20&tools=1",
      expect.anything(),
    );
  });

  it("resolveRenderedScrollback asks the agent for mode=rendered and returns its text (issue #2112)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { text: "the screen" }));
    expect(await client().resolveRenderedScrollback("42")).toBe("the screen");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/42/scrollback?mode=rendered",
      expect.anything(),
    );
    fetchMock.mockResolvedValue(jsonResponse(200, {}));
    expect(await client().resolveRenderedScrollback("never-spawned")).toBe("");
  });

  it("resolveRenderedScrollback renders the raw bytes itself when an older agent ignores mode=rendered (issue #2112)", async () => {
    // A pre-#2112 agent has no querystring schema: it answers the raw {b64}.
    const raw = "\r\x1b[2K| thinking\r\x1b[2Kfinal answer\r\n";
    fetchMock.mockResolvedValue(
      jsonResponse(200, { b64: Buffer.from(raw, "utf8").toString("base64") }),
    );
    expect(await client().resolveRenderedScrollback("42")).toBe("final answer");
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
    const text = await client().resolveRenderedScrollback("42");
    expect(text).toContain("shell line 0");
    expect(text).toContain("shell line 59");
    expect(text.endsWith("TUI screen")).toBe(true);
  });

  it("resolves an empty Buffer for a session id the agent has never tracked", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { b64: "" }));
    const result = await client().resolveScrollback("never-spawned");
    expect(Buffer.isBuffer(result)).toBe(true);
    expect(result.length).toBe(0);
  });

  it("never follows redirects, closing the SSRF bypass a 3xx response would otherwise open (Hermes review, PR #34)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, []));
    await client().discover();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ redirect: "manual" }),
    );

    fetchMock.mockClear();
    await client().ping();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("pins every outbound transport to a validated address (issue #250)", async () => {
    // The complement to the redirect test above: `redirect: "manual"` stops
    // a 3xx from moving the target, this stops DNS from moving it. Only the
    // wiring is asserted here — that the guard itself is correct is
    // pinned-connect.test.ts's job, and neither this fetch stub nor undici's
    // MockAgent can exercise a real connect.
    fetchMock.mockResolvedValue(jsonResponse(200, []));
    await client().discover();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ dispatcher: expect.anything() }),
    );

    // ping() builds its own fetch rather than going through rawFetch, so it
    // has to be checked separately or it silently stays unpinned.
    fetchMock.mockClear();
    await client().ping();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ dispatcher: expect.anything() }),
    );

    // ...and a WS upgrade takes an http(s).Agent, which no dispatcher covers.
    client().streams.attach({ id: "s1", cwd: "/tmp", command: "bash", cols: 80, rows: 24 });
    const [, wsOptions] = wsConstructorCalls[0] as [string, { agent?: unknown }];
    expect(wsOptions.agent).toBeDefined();
  });

  it("streams.attach's request target stays well under Node's 16 KB header limit at max-legal env (issue #822)", () => {
    // streams.attach() has nowhere to put `env` but the WS upgrade's query
    // string — a GET has no body, and `ws` exposes no custom-body-on-upgrade
    // option — so it shares Node's default --max-http-header-size (16 KB)
    // with the request line, the Bearer token, and the three HMAC signature
    // headers. This pins MAX_SESSION_ENV_ENTRIES/MAX_SESSION_ENV_VALUE_LENGTH
    // (session-lifecycle.ts) as load-bearing: raising either without
    // re-running this test is how the old 64x4096 bound (~263 KB encoded,
    // well past --max-http-header-size) would have shipped a remote
    // reattach whose WS upgrade request target can't fit the limit.
    const worstCaseEnv: Record<string, string> = {};
    for (let i = 0; i < 16; i++) {
      worstCaseEnv[`VAR_${i}`] = "x".repeat(256);
    }
    client().streams.attach({
      id: "s1",
      cwd: "/home/bjoern/projects/some-reasonably-long-project-path",
      command: "claude --dangerously-skip-permissions",
      cols: 80,
      rows: 24,
      projectId: 123,
      env: worstCaseEnv,
    });
    const [url] = wsConstructorCalls[0] as [string, unknown];
    const requestTarget = url.slice(url.indexOf("/internal/"));
    // Leaves several KB of headroom for the Bearer token + HMAC headers,
    // which are all short, fixed-shape strings (see signatureHeaders).
    expect(requestTarget.length).toBeLessThan(8 * 1024);
  });

  it("refuses to dial a baseUrl that has since become disallowed (issue #250)", async () => {
    // baseUrl is read from a DB row on every request, so the check that ran
    // when the host was registered isn't a check on what's being dialed now.
    // A lookup would never catch this one — it isn't consulted for a literal.
    const imdsClient = new RemoteHostClient({
      hostId: "h1",
      baseUrl: "http://169.254.169.254",
      token: "tok",
    });
    const err = await imdsClient.discover().catch((e) => e);
    expect(err).toBeInstanceOf(HostUnreachableError);
    expect((err as UnreachableError).ssrfBlocked).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws HostUnreachableError on a network failure", async () => {
    fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
    const err = await client()
      .discover()
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostUnreachableError);
    // An ordinary failure must NOT be reported as a guard block, or the
    // distinction is worthless.
    expect((err as UnreachableError).ssrfBlocked).toBeNull();
  });

  it("throws HostUnreachableError (not HostRequestError) on a 5xx response", async () => {
    fetchMock.mockResolvedValue(new Response("oops", { status: 503 }));
    await expect(client().discover()).rejects.toThrow(HostUnreachableError);
  });

  it("throws HostRequestError, carrying the status, on a 4xx response (Hermes review, PR #34)", async () => {
    fetchMock.mockResolvedValue(new Response("cwd not in roots", { status: 400 }));
    const err = await client()
      .resolveActions("/x")
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect(err).not.toBeInstanceOf(HostUnreachableError);
    expect((err as RequestError).statusCode).toBe(400);
  });

  it("returns undefined for a 204 response without attempting to parse a body", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(client().terminate("1")).resolves.toBeUndefined();
  });

  it("posts a review-gate decision to /internal/sessions/:id/review-gate and returns its ok flag (issue #178)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
    await expect(
      client().resolveReviewGate("1", undefined, "denied", "looks unsafe"),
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
    await expect(client().resolveReviewGate("1", "gate-42", "approved")).resolves.toBe(true);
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
    await expect(client().resolveReviewGate("1", undefined, "approved")).resolves.toBe(false);
  });

  it("posts an attention ack to /internal/sessions/:id/attention/ack and returns its ok flag (issue #1472)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
    await expect(client().acknowledgeAttention("1")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/1/attention/ack",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("acknowledgeAttention returns false when the agent reports nothing to acknowledge (issue #1472)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: false }));
    await expect(client().acknowledgeAttention("1")).resolves.toBe(false);
  });

  it("acknowledgeAttention throws HostRequestError on a 404 from an agent that predates this route (version skew, issue #1472)", async () => {
    fetchMock.mockResolvedValue(new Response("Not Found", { status: 404 }));
    const err = await client()
      .acknowledgeAttention("1")
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as RequestError).statusCode).toBe(404);
  });

  it("posts a prompt to /internal/sessions/:id/prompt and returns the output offset (issue #1951)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { outputOffset: 42 }));
    await expect(client().resolvePrompt("7", { text: "hi", submit: true })).resolves.toEqual({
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

  it("resolvePrompt surfaces the agent's 422 refusal body as a HostRequestError (issue #1951)", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ status: 501, error: "no framing" }), { status: 422 }),
    );
    const err = await client()
      .resolvePrompt("7", { text: "hi", submit: true })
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
      client().resolveWaitOutput("7", {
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
      .resolveWaitOutput("7", { match: "OK", regex: false, timeoutMs: 1000 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as RequestError).statusCode).toBe(404);
  });

  it("PUTs the roots to /internal/projects-roots and returns the agent's fresh config (issue #1951)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { projectsRoots: ["/a"] }));
    await expect(client().resolveSetProjectsRoots(["/a"])).resolves.toEqual({
      projectsRoots: ["/a"],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/projects-roots",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ roots: ["/a"] }) }),
    );
  });

  it("resolveSetProjectsRoots sends null to remove the override, and surfaces a 422 body (issue #1951)", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    await client().resolveSetProjectsRoots(null);
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ body: JSON.stringify({ roots: null }) }),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 400, error: "nope" }), { status: 422 }),
    );
    const err = await client()
      .resolveSetProjectsRoots(["/x"])
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect(JSON.parse((err as RequestError).body)).toEqual({ status: 400, error: "nope" });
  });

  it("bypasses fetch entirely for an empty ids array", async () => {
    await expect(client().bulkLiveStatus([], 1000)).resolves.toEqual({});
    await expect(client().bulkIsMasterAlive([])).resolves.toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("caches bulkLiveStatus for the same id set within the TTL window", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { "1": null }));
    const c = client();
    await c.bulkLiveStatus(["1"], 1000);
    await c.bulkLiveStatus(["1"], 1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not reuse the cache for a different idleThresholdMs", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { "1": null })));
    const c = client();
    await c.bulkLiveStatus(["1"], 1000);
    await c.bulkLiveStatus(["1"], 2000);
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

    const p1 = c.bulkLiveStatus(["1", "2"], 1000);
    const p2 = c.bulkLiveStatus(["2", "1"], 1000); // same key regardless of id order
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
      await expect(c.bulkLiveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await expect(c.bulkLiveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      await expect(c.bulkLiveStatus(["2"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("probes once in the background per cooldown and recovers when the host answers", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.bulkLiveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      // Cooldown over: the read still fails fast, but one probe goes out. Two
      // reads in the same tick must not fire two probes.
      vi.advanceTimersByTime(10_001);
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { "1": null })));
      const first = c.bulkLiveStatus(["1"], 1000);
      const second = c.bulkLiveStatus(["1"], 1000);
      await expect(first).rejects.toBeInstanceOf(HostUnreachableError);
      await expect(second).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // The probe succeeded, so the next read is served normally.
      await vi.advanceTimersByTimeAsync(0);
      await expect(c.bulkLiveStatus(["1"], 1000)).resolves.toEqual({ "1": null });
    });

    it("stays down, and waits another cooldown, when the probe fails too", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.bulkLiveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      vi.advanceTimersByTime(10_001);
      await expect(c.bulkLiveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await expect(c.bulkLiveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("a slow-but-alive host (answers in 3 s) recovers instead of failing every probe", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.bulkLiveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      vi.advanceTimersByTime(10_001);
      fetchMock.mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => resolve(jsonResponse(200, { "1": null })), 3_000);
          }),
      );
      await expect(c.bulkLiveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      await vi.advanceTimersByTimeAsync(3_000);
      await expect(c.bulkLiveStatus(["1"], 1000)).resolves.toEqual({ "1": null });
    });

    it("a successful fresh read clears the down marker", async () => {
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.bulkLiveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { "1": null })));
      await c.bulkLiveStatus(["1"], 1000, undefined, { fresh: true });

      await expect(c.bulkLiveStatus(["1"], 1000)).resolves.toEqual({ "1": null });
    });

    it("does not treat a host that answers with an error as down", async () => {
      fetchMock.mockImplementation(() => Promise.resolve(new Response("{}", { status: 429 })));
      const c = client();
      await expect(c.bulkLiveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostRequestError);
      await expect(c.bulkLiveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostRequestError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it("bypasses the cache for a fresh bulkLiveStatus, and leaves the cache alone (#1962)", async () => {
    let n = 0;
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { "1": { n: (n += 1) } })),
    );
    const c = client();
    const first = await c.bulkLiveStatus(["1"], 1000);
    // Within the TTL a plain read is served from the cache...
    expect(await c.bulkLiveStatus(["1"], 1000)).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // ...a fresh one always asks the host...
    const fresh = await c.bulkLiveStatus(["1"], 1000, undefined, { fresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fresh).not.toBe(first);
    // ...but does not displace what the dashboard's list poll cached.
    expect(await c.bulkLiveStatus(["1"], 1000)).toBe(first);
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
    const stale = c.bulkLiveStatus(["1"], 1000);
    const fresh = c.bulkLiveStatus(["1"], 1000, undefined, { fresh: true });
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

    await expect(client().uploadImage("/remote/cwd", buffer, "image/png")).resolves.toEqual({
      path: "/remote/cwd/.mullion-uploads/x.png",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/uploads?cwd=%2Fremote%2Fcwd&mime=image%2Fpng",
      expect.objectContaining({
        method: "POST",
        body: buffer,
        headers: expect.objectContaining({
          Authorization: "Bearer tok",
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

    await expect(client().uploadFile("/remote/cwd", buffer, "My Doc.pdf")).resolves.toEqual({
      path: "/remote/cwd/.mullion-uploads/u/My_Doc.pdf",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/uploads?cwd=%2Fremote%2Fcwd&name=My+Doc.pdf",
      expect.objectContaining({
        method: "POST",
        body: buffer,
        headers: expect.objectContaining({
          Authorization: "Bearer tok",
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

    await client().uploadImage("/x", Buffer.from("a"), "image/png");
    const uploadTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

    timeoutSpy.mockClear();
    await client().discover();
    const defaultTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

    expect(uploadTimeout).toBeGreaterThan(defaultTimeout);
    timeoutSpy.mockRestore();
  });

  it("ping returns true for a reachable agent and false on failure, without throwing", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect(await client().ping()).toBe(true);

    fetchMock.mockRejectedValueOnce(new Error("refused"));
    expect(await client().ping()).toBe(false);
  });

  // Issue #249 / roadmap 7.5.
  describe("HMAC request signing (session-credentialed hosts only)", () => {
    it("sends no signature headers at all for a static-token (non-session) client", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, []));
      await client().discover();
      const [, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
      expect(init.headers[SIGNATURE_HEADER]).toBeUndefined();
      expect(init.headers[TIMESTAMP_HEADER]).toBeUndefined();
      expect(init.headers[NONCE_HEADER]).toBeUndefined();
    });

    it("sends a signature that verifies against the session secret, plus a fresh timestamp/nonce", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, []));
      await sessionClient("the-secret").discover();

      const [, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
      const signature = init.headers[SIGNATURE_HEADER];
      const timestamp = init.headers[TIMESTAMP_HEADER];
      const nonce = init.headers[NONCE_HEADER];
      expect(signature).toEqual(expect.any(String));
      expect(Number(timestamp)).toBeCloseTo(Date.now(), -2);
      expect(nonce).toEqual(expect.any(String));

      const canonicalString = buildCanonicalString({
        method: "GET",
        requestTarget: "/internal/discover",
        timestamp,
        nonce,
        bodyHashed: true,
        bodyHash: hashBody(""),
      });
      expect(verify("the-secret", canonicalString, signature)).toBe(true);
    });

    it("hashes the actual JSON body for a POST request", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, {}));
      await sessionClient("the-secret").spawn({
        id: "s1",
        cwd: "/x",
        command: "bash",
        cols: 80,
        rows: 24,
      });

      const [, init] = fetchMock.mock.calls[0] as [
        string,
        { headers: Record<string, string>; body: string },
      ];
      const canonicalString = buildCanonicalString({
        method: "POST",
        requestTarget: "/internal/sessions",
        timestamp: init.headers[TIMESTAMP_HEADER],
        nonce: init.headers[NONCE_HEADER],
        bodyHashed: true,
        bodyHash: hashBody(init.body),
      });
      expect(verify("the-secret", canonicalString, init.headers[SIGNATURE_HEADER])).toBe(true);
    });

    it("uses a different nonce on every call", async () => {
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, [])));
      const c = sessionClient();
      await c.discover();
      await c.discover();
      const nonce1 = (fetchMock.mock.calls[0][1] as { headers: Record<string, string> }).headers[
        NONCE_HEADER
      ];
      const nonce2 = (fetchMock.mock.calls[1][1] as { headers: Record<string, string> }).headers[
        NONCE_HEADER
      ];
      expect(nonce1).not.toBe(nonce2);
    });

    it("does not hash the body for an unsigned-body path (uploadImage -> /internal/uploads)", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { path: "/x/y.png" }));
      await sessionClient("the-secret").uploadImage(
        "/x",
        Buffer.from("real-image-bytes"),
        "image/png",
      );

      const [, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
      const canonicalString = buildCanonicalString({
        method: "POST",
        requestTarget: "/internal/uploads?cwd=%2Fx&mime=image%2Fpng",
        timestamp: init.headers[TIMESTAMP_HEADER],
        nonce: init.headers[NONCE_HEADER],
        bodyHashed: false,
        bodyHash: "",
      });
      expect(verify("the-secret", canonicalString, init.headers[SIGNATURE_HEADER])).toBe(true);
    });

    it("re-signs with a fresh nonce and the fresh secret on a 401 retry, not the stale one", async () => {
      const refreshCredentials = vi
        .fn()
        .mockReturnValue({ token: "new-session-id", sessionSecret: "new-secret" }); // pragma: allowlist secret
      const c = new RemoteHostClient({
        hostId: "h1",
        baseUrl: "http://example.invalid:1234",
        token: "old-session-id",
        sessionSecret: "old-secret", // pragma: allowlist secret
        refreshCredentials,
      });
      fetchMock
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(jsonResponse(200, []));

      await expect(c.discover()).resolves.toEqual([]);

      const [, firstInit] = fetchMock.mock.calls[0] as [
        string,
        { headers: Record<string, string> },
      ];
      const [, secondInit] = fetchMock.mock.calls[1] as [
        string,
        { headers: Record<string, string> },
      ];
      // Different nonces — the retry is a fresh signing pass, not a replay
      // of the first attempt's headers.
      expect(firstInit.headers[NONCE_HEADER]).not.toBe(secondInit.headers[NONCE_HEADER]);

      // The second attempt's signature verifies against the NEW secret, not
      // the old one (which would make a second consecutive 401 permanent).
      const secondCanonical = buildCanonicalString({
        method: "GET",
        requestTarget: "/internal/discover",
        timestamp: secondInit.headers[TIMESTAMP_HEADER],
        nonce: secondInit.headers[NONCE_HEADER],
        bodyHashed: true,
        bodyHash: hashBody(""),
      });
      expect(verify("new-secret", secondCanonical, secondInit.headers[SIGNATURE_HEADER])).toBe(
        true,
      );
      expect(verify("old-secret", secondCanonical, secondInit.headers[SIGNATURE_HEADER])).toBe(
        false,
      );
    });

    describe("the 5 non-request() sites", () => {
      it("streams.attach signs the WS upgrade for a session-credentialed host", () => {
        sessionClient("the-secret").streams.attach({
          id: "s1",
          cwd: "/x",
          command: "bash",
          cols: 80,
          rows: 24,
        });
        const [url, options] = wsConstructorCalls[0] as [
          string,
          { headers: Record<string, string> },
        ];
        expect(url).toMatch(/^ws:\/\/example\.invalid:1234\/internal\/ws\/attach\?/);
        const requestTarget = url.replace("ws://example.invalid:1234", "");
        const canonicalString = buildCanonicalString({
          method: "GET",
          requestTarget,
          timestamp: options.headers[TIMESTAMP_HEADER],
          nonce: options.headers[NONCE_HEADER],
          bodyHashed: true,
          bodyHash: hashBody(""),
        });
        expect(verify("the-secret", canonicalString, options.headers[SIGNATURE_HEADER])).toBe(true);
      });

      it("streams.attach sends no signature headers for a static-token host", () => {
        client().streams.attach({ id: "s1", cwd: "/x", command: "bash", cols: 80, rows: 24 });
        const [, options] = wsConstructorCalls[0] as [string, { headers: Record<string, string> }];
        expect(options.headers[SIGNATURE_HEADER]).toBeUndefined();
      });

      it("browser.openSocket signs the WS upgrade for a session-credentialed host", () => {
        sessionClient("the-secret").browser.openSocket(1, { projectId: 2 } as never); // only the signed upgrade is under test
        const [url, options] = wsConstructorCalls[0] as [
          string,
          { headers: Record<string, string> },
        ];
        const requestTarget = url.replace("ws://example.invalid:1234", "");
        const canonicalString = buildCanonicalString({
          method: "GET",
          requestTarget,
          timestamp: options.headers[TIMESTAMP_HEADER],
          nonce: options.headers[NONCE_HEADER],
          bodyHashed: true,
          bodyHash: hashBody(""),
        });
        expect(verify("the-secret", canonicalString, options.headers[SIGNATURE_HEADER])).toBe(true);
      });

      it("streams.events signs the WS upgrade for a session-credentialed host", () => {
        sessionClient("the-secret").streams.events();
        const [url, options] = wsConstructorCalls[0] as [
          string,
          { headers: Record<string, string> },
        ];
        expect(url).toBe("ws://example.invalid:1234/internal/ws/events");
        const canonicalString = buildCanonicalString({
          method: "GET",
          requestTarget: "/internal/ws/events",
          timestamp: options.headers[TIMESTAMP_HEADER],
          nonce: options.headers[NONCE_HEADER],
          bodyHashed: true,
          bodyHash: hashBody(""),
        });
        expect(verify("the-secret", canonicalString, options.headers[SIGNATURE_HEADER])).toBe(true);
      });

      // Issue #1459 — the opt-in cursors flag: `requestTarget` (built BEFORE
      // being used for either the URL or the signature) must be the
      // identical "/internal/ws/events?cursors=1" string in both places, or
      // the agent's own preValidation signature check (request.url, which
      // includes the query string verbatim) would reject a perfectly
      // legitimate request.
      it("streams.events({cursors:true}) signs and dials /internal/ws/events?cursors=1 — the identical requestTarget in both the URL and the signature", () => {
        sessionClient("the-secret").streams.events({ cursors: true });
        const [url, options] = wsConstructorCalls[0] as [
          string,
          { headers: Record<string, string> },
        ];
        expect(url).toBe("ws://example.invalid:1234/internal/ws/events?cursors=1");
        const canonicalString = buildCanonicalString({
          method: "GET",
          requestTarget: "/internal/ws/events?cursors=1",
          timestamp: options.headers[TIMESTAMP_HEADER],
          nonce: options.headers[NONCE_HEADER],
          bodyHashed: true,
          bodyHash: hashBody(""),
        });
        expect(verify("the-secret", canonicalString, options.headers[SIGNATURE_HEADER])).toBe(true);
      });

      it("streams.events() with no options omits the cursors query param — unchanged from before issue #1459", () => {
        sessionClient("the-secret").streams.events();
        const [url] = wsConstructorCalls[0] as [string, unknown];
        expect(url).toBe("ws://example.invalid:1234/internal/ws/events");
      });

      // Regression test (Hermes review, PR #564 round 4): without this,
      // `ws`'s 100 MiB default leaves both callers (relayRemoteEventsHost,
      // remote-event-subscriber.ts) exposed to an oversized frame from a
      // buggy or compromised agent.
      it("streams.events bounds inbound frames at 1 MiB, matching plugins/websocket.ts's own server-side cap", () => {
        sessionClient("the-secret").streams.events();
        const [, options] = wsConstructorCalls[0] as [string, { maxPayload: number }];
        expect(options.maxPayload).toBe(1024 * 1024);
      });

      it("streams.sshAgent signs the WS upgrade for a session-credentialed host", () => {
        sessionClient("the-secret").streams.sshAgent();
        const [url, options] = wsConstructorCalls[0] as [
          string,
          { headers: Record<string, string> },
        ];
        expect(url).toBe("ws://example.invalid:1234/internal/ws/ssh-agent");
        const canonicalString = buildCanonicalString({
          method: "GET",
          requestTarget: "/internal/ws/ssh-agent",
          timestamp: options.headers[TIMESTAMP_HEADER],
          nonce: options.headers[NONCE_HEADER],
          bodyHashed: true,
          bodyHash: hashBody(""),
        });
        expect(verify("the-secret", canonicalString, options.headers[SIGNATURE_HEADER])).toBe(true);
      });

      it("streams.sshAgent bounds inbound frames at 1 MiB, matching plugins/websocket.ts's own server-side cap", () => {
        sessionClient("the-secret").streams.sshAgent();
        const [, options] = wsConstructorCalls[0] as [string, { maxPayload: number }];
        expect(options.maxPayload).toBe(1024 * 1024);
      });

      it("previews.ws signs the WS upgrade for a session-credentialed host", () => {
        sessionClient("the-secret").previews.ws(5173, "/hmr");
        const [url, options] = wsConstructorCalls[0] as [
          string,
          { headers: Record<string, string> },
        ];
        const requestTarget = url.replace("ws://example.invalid:1234", "");
        const canonicalString = buildCanonicalString({
          method: "GET",
          requestTarget,
          timestamp: options.headers[TIMESTAMP_HEADER],
          nonce: options.headers[NONCE_HEADER],
          bodyHashed: true,
          bodyHash: hashBody(""),
        });
        expect(verify("the-secret", canonicalString, options.headers[SIGNATURE_HEADER])).toBe(true);
      });

      it("previews.http signs the request and does not hash the (streamed) body", async () => {
        fetchMock.mockResolvedValue(new Response("upstream body", { status: 200 }));
        await sessionClient("the-secret").previews.http(5173, "/index.html", {
          method: "GET",
          headers: new Headers(),
        });
        const [, init] = fetchMock.mock.calls[0] as [string, { headers: Headers }];
        const canonicalString = buildCanonicalString({
          method: "GET",
          requestTarget: "/internal/preview/5173/index.html",
          timestamp: init.headers.get(TIMESTAMP_HEADER)!,
          nonce: init.headers.get(NONCE_HEADER)!,
          bodyHashed: false,
          bodyHash: "",
        });
        expect(verify("the-secret", canonicalString, init.headers.get(SIGNATURE_HEADER)!)).toBe(
          true,
        );
      });

      // Independent review finding: init.headers here is seeded from a
      // BROWSER-controlled request forwarded through the preview proxy — a
      // browser must not be able to inject its own signature/auth headers
      // and have them survive to the outbound request.
      it("previews.http strips caller-supplied authorization/signature headers before setting its own", async () => {
        fetchMock.mockResolvedValue(new Response("upstream body", { status: 200 }));
        const maliciousHeaders = new Headers({
          authorization: "Bearer attacker-controlled",
          [SIGNATURE_HEADER]: "attacker-controlled-signature",
          [TIMESTAMP_HEADER]: "attacker-controlled-timestamp",
          [NONCE_HEADER]: "attacker-controlled-nonce",
        });
        await sessionClient("the-secret").previews.http(5173, "/index.html", {
          method: "GET",
          headers: maliciousHeaders,
        });

        const [, init] = fetchMock.mock.calls[0] as [string, { headers: Headers }];
        expect(init.headers.get("authorization")).toBe("Bearer session-id-as-token");
        expect(init.headers.get(SIGNATURE_HEADER)).not.toBe("attacker-controlled-signature");
        expect(init.headers.get(TIMESTAMP_HEADER)).not.toBe("attacker-controlled-timestamp");
        expect(init.headers.get(NONCE_HEADER)).not.toBe("attacker-controlled-nonce");
      });

      it("previews.http for a static-token host strips a browser-injected signature header entirely, rather than passing it through unsigned", async () => {
        fetchMock.mockResolvedValue(new Response("upstream body", { status: 200 }));
        const maliciousHeaders = new Headers({
          [SIGNATURE_HEADER]: "attacker-controlled-signature",
          [TIMESTAMP_HEADER]: "attacker-controlled-timestamp",
          [NONCE_HEADER]: "attacker-controlled-nonce",
        });
        await client().previews.http(5173, "/index.html", {
          method: "GET",
          headers: maliciousHeaders,
        });

        const [, init] = fetchMock.mock.calls[0] as [string, { headers: Headers }];
        expect(init.headers.has(SIGNATURE_HEADER)).toBe(false);
        expect(init.headers.has(TIMESTAMP_HEADER)).toBe(false);
        expect(init.headers.has(NONCE_HEADER)).toBe(false);
      });
    });
  });

  // Issue #1851 — the READ-ONLY clone health check. The agent-side check runs
  // `git fsck`, which has a 30s budget of its own (git-doctor.ts's
  // GIT_TIMEOUT_MS), so the proxy's default 5s would abandon the request
  // while the agent is still working and report a perfectly healthy host as
  // unreachable. The call carries its own budget for exactly that reason.
  describe("resolveGitHealth (issue #1851)", () => {
    it("asks the agent for the clone's health, with a budget that outlives its fsck", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          gitDir: "/x/.git",
          zeroByteObjects: [],
          otherZeroByteFiles: [],
          fsckErrors: [],
          healthy: true,
          timedOut: false,
        }),
      );
      try {
        const health = await client().resolveGitHealth("/x/y");
        expect(health.healthy).toBe(true);
        expect(health.timedOut).toBe(false);
        expect(fetchMock.mock.calls[0][0]).toBe(
          "http://example.invalid:1234/internal/git-health?cwd=%2Fx%2Fy",
        );
        // Comfortably above the 30s the agent's own fsck may take, and above
        // the 5s default this call would otherwise have inherited.
        expect(timeoutSpy).toHaveBeenLastCalledWith(75_000);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it("surfaces an agent that REJECTED the request as a HostRequestError, not an unreachable host", async () => {
      fetchMock.mockResolvedValue(jsonResponse(404, "no such route"));
      await expect(client().resolveGitHealth("/x/y")).rejects.toBeInstanceOf(HostRequestError);
    });
  });

  // Issue #1896 — the clone REPAIR on the agent that hosts the clone, and
  // the read-only plan of what it would do.
  describe("resolveGitRepair (issue #1896)", () => {
    it("asks the agent for the plan, without confirming anything", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          gitDir: "/x/.git",
          quarantine: ["abc"],
          willFetch: true,
          indexesToRebuild: ["/x/y"],
          indexesToSkip: [],
          actionable: true,
        }),
      );
      try {
        const plan = await client().resolveGitRepair("/x/y");
        expect((plan as { actionable: boolean }).actionable).toBe(true);
        expect(fetchMock.mock.calls[0][0]).toBe("http://example.invalid:1234/internal/git-repair");
        const [, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
        expect(init.method).toBe("POST");
        expect(JSON.parse(init.body)).toEqual({ cwd: "/x/y", confirm: false });
        // The repair does more than the check — quarantine, a fetch, the
        // index rebuild and a second fsck — so it needs a bigger budget than
        // even the check's 75s.
        expect(timeoutSpy).toHaveBeenLastCalledWith(180_000);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it("confirms the repair when asked to", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          gitDir: "/x/.git",
          zeroByteObjects: [],
          otherZeroByteFiles: [],
          fsckErrors: [],
          healthy: true,
          timedOut: false,
          quarantine: "/x/.git/gc-quarantine-1",
          quarantined: ["abc"],
          recovered: [],
          unrecovered: [],
          refsRestored: true,
          indexesRebuilt: ["/x/y"],
          indexesSkipped: [],
          whole: true,
        }),
      );
      const outcome = await client().resolveGitRepair("/x/y", { confirm: true });
      expect((outcome as { whole: boolean }).whole).toBe(true);
      const [, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
      expect(JSON.parse(init.body)).toEqual({ cwd: "/x/y", confirm: true });
    });

    it("surfaces an agent that REJECTED the repair as a HostRequestError", async () => {
      fetchMock.mockResolvedValue(jsonResponse(404, "no such route"));
      await expect(client().resolveGitRepair("/x/y", { confirm: true })).rejects.toBeInstanceOf(
        HostRequestError,
      );
    });
  });
});

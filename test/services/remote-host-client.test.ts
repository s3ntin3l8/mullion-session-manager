import { describe, it, expect, vi } from "vitest";
import {
  client,
  fetchMock,
  jsonResponse,
  useRemoteHostClientFetch,
} from "../helpers/remote-host-client-harness.js";

// RemoteHostClient's own transport behaviour: the request budget override,
// error classification, ping and files.stat. The per-facet calls have their
// own suites beside the facet modules they reach (remote-host-config,
// remote-host-git, remote-host-sessions; #3705), on the shared harness in
// test/helpers/remote-host-client-harness.ts.
vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestViaChannel: (await import("../helpers/remote-host-channel-mock.js")).requestViaChannelMock,
}));

const { HostUnreachableError, HostRequestError, overrideDefaultRequestTimeoutForTests } =
  await import("../../src/services/remote-host-client.js");

// The destructuring above shadows the class names with plain consts, so the
// INSTANCE types have to be spelled out for the `as` casts below.
type UnreachableError = InstanceType<typeof HostUnreachableError>;
type RequestError = InstanceType<typeof HostRequestError>;

describe("RemoteHostClient", () => {
  useRemoteHostClientFetch();

  describe("files.stat", () => {
    it("posts the path and returns the agent's size and mtime", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { path: "a.ts", size: 5, mtimeMs: 123.5 }));
      const res = await client().files.stat("/work/app", "a.ts");
      expect(res).toEqual({ path: "a.ts", size: 5, mtimeMs: 123.5 });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("http://example.invalid:1234/internal/project-files/stat");
      expect(JSON.parse(init.body as string)).toEqual({ cwd: "/work/app", path: "a.ts" });
    });
    it("surfaces the agent's refusal with its body", async () => {
      fetchMock.mockResolvedValue(jsonResponse(404, { message: "nope", code: "not_found" }));
      const err = (await client()
        .files.stat("/w", "x")
        .catch((e: unknown) => e)) as RequestError;
      expect(err).toBeInstanceOf(HostRequestError);
      expect(JSON.parse(err.body)).toMatchObject({ code: "not_found" });
    });
  });

  describe("overrideDefaultRequestTimeoutForTests (issue #1634)", () => {
    it("widens the default request budget, restores 5s, and nests cleanly", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(async () => jsonResponse(200, []));
      const restores: Array<() => void> = [];
      try {
        await client().config.discover();
        expect(timeoutSpy).toHaveBeenLastCalledWith(5_000);
        restores.push(overrideDefaultRequestTimeoutForTests(15_000));
        restores.push(overrideDefaultRequestTimeoutForTests(20_000));
        await client().config.discover();
        expect(timeoutSpy).toHaveBeenLastCalledWith(20_000);
        restores.pop()!();
        await client().config.discover();
        expect(timeoutSpy).toHaveBeenLastCalledWith(15_000);
        restores.pop()!();
        await client().config.discover();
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

  it("throws HostUnreachableError on a network failure", async () => {
    fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
    const err = await client()
      .config.discover()
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostUnreachableError);
    // An ordinary failure must NOT be reported as a guard block, or the
    // distinction is worthless.
    expect((err as UnreachableError).ssrfBlocked).toBeNull();
  });

  it("throws HostUnreachableError (not HostRequestError) on a 5xx response", async () => {
    fetchMock.mockResolvedValue(new Response("oops", { status: 503 }));
    await expect(client().config.discover()).rejects.toThrow(HostUnreachableError);
  });

  it("throws HostRequestError, carrying the status, on a 4xx response (Hermes review, PR #34)", async () => {
    fetchMock.mockResolvedValue(new Response("cwd not in roots", { status: 400 }));
    const err = await client()
      .config.actions("/x")
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect(err).not.toBeInstanceOf(HostUnreachableError);
    expect((err as RequestError).statusCode).toBe(400);
  });

  it("returns undefined for a 204 response without attempting to parse a body", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(client().sessions.terminate("1")).resolves.toBeUndefined();
  });

  it("ping returns true for a reachable agent and false on failure, without throwing", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect(await client().ping()).toBe(true);

    fetchMock.mockRejectedValueOnce(new Error("refused"));
    expect(await client().ping()).toBe(false);
  });
});

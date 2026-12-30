import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearLatestCliVersionsForTests,
  latestCliVersions,
  refreshLatestCliVersions,
} from "../../src/services/cli-latest-versions.js";
import { NPM_PACKAGES } from "../../src/shared/agent-clis.js";

vi.unmock("../../src/services/cli-latest-versions.js");

const PACKAGES = Object.keys(NPM_PACKAGES).length;
const answer = (body: string, status = 200) => Promise.resolve(new Response(body, { status }));
const version = (v: unknown) => () => answer(JSON.stringify({ version: v }));
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  clearLatestCliVersionsForTests();
  fetchMock.mockReset().mockImplementation(version("1.2.3"));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("latest published CLI versions", () => {
  it("answers from the cache, shares one background read and keeps it for a day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    expect(latestCliVersions(false)).toEqual({});
    expect(latestCliVersions(false)).toEqual({});
    await vi.waitFor(() => expect(Object.keys(latestCliVersions(false))).toHaveLength(PACKAGES));
    expect(fetchMock).toHaveBeenCalledTimes(PACKAGES);
    expect(fetchMock).toHaveBeenCalledWith("https://registry.npmjs.org/@openai/codex/latest", {
      headers: { accept: "application/json" },
      signal: expect.any(AbortSignal),
    });

    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    latestCliVersions(false);
    expect(fetchMock).toHaveBeenCalledTimes(2 * PACKAGES);
  });

  it.each([
    ["a registry failure", () => answer("{}", 503)],
    ["an unreachable registry", () => Promise.reject(new TypeError("fetch failed"))],
    ["an unparseable answer", () => answer("<html>")],
    ["an answer that is no plain version", version("1.2.3-beta.1")],
  ])("reads %s as unknown, keeping the last good version", async (_name, failing) => {
    fetchMock.mockImplementation(failing);
    expect(await refreshLatestCliVersions(false)).toEqual({});

    fetchMock.mockImplementation(version("1.2.3"));
    await refreshLatestCliVersions(false);
    fetchMock.mockImplementation(failing);
    expect(await refreshLatestCliVersions(false)).toHaveProperty("codex", "1.2.3");
  });

  it("gives up after the timeout and retries an hour later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const timeout = new AbortController();
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new Error("timed out"))),
        ),
    );
    const read = refreshLatestCliVersions(false);
    timeout.abort();
    expect(await read).toEqual({});
    expect(spy).toHaveBeenCalledWith(5_000);

    fetchMock.mockImplementation(version("1.2.3"));
    latestCliVersions(false);
    expect(fetchMock).toHaveBeenCalledTimes(PACKAGES);
    vi.advanceTimersByTime(60 * 60 * 1000);
    latestCliVersions(false);
    expect(fetchMock).toHaveBeenCalledTimes(2 * PACKAGES);
  });

  it("never reaches the registry from a demo", async () => {
    expect(latestCliVersions(true)).toEqual(await refreshLatestCliVersions(true));
    expect(latestCliVersions(true)).toHaveProperty("codex");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

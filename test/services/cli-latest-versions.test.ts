import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { cliReleases } from "../../src/db/schema.js";
import {
  clearLatestCliVersionsForTests,
  cliRelease,
  latestCliVersions,
  refreshLatestCliVersions,
} from "../../src/services/cli-latest-versions.js";

vi.unmock("../../src/services/cli-latest-versions.js");

// Five npm packages (version and date), Grok's text, Antigravity's three manifests.
const REQUESTS = 5 * 2 + 1 + 3;
const PUBLISHED = "Tue, 29 Dec 2026 01:12:23 GMT";
const DAY_MS = 24 * 60 * 60 * 1000;
const fetchMock = vi.fn<typeof fetch>();
/** Every vendor answers `v`, and a date where it has one. */
const answering = (v: string) => async (url: unknown) =>
  new Response(String(url).includes("x.ai") ? `${v}\n` : JSON.stringify({ version: v }), {
    headers: { "last-modified": PUBLISHED },
  });

let app: FastifyInstance;
beforeAll(async () => void (app = await buildApp()));
afterAll(() => app.close());
beforeEach(() => {
  clearLatestCliVersionsForTests();
  app.db.delete(cliReleases).run();
  fetchMock.mockReset().mockImplementation(answering("1.2.3"));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("latest published CLI versions", () => {
  it("answers what is stored, shares one background read and keeps it for a day", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2027-01-01") });
    expect(latestCliVersions(app)).toEqual({});
    await vi.waitFor(() => expect(Object.keys(latestCliVersions(app))).toHaveLength(7));
    expect(fetchMock).toHaveBeenCalledTimes(REQUESTS);
    // Nothing about this install goes along.
    for (const [, init] of fetchMock.mock.calls)
      expect(Object.keys(init!).sort()).toEqual(["method", "signal"]);
    expect(cliRelease(app, "codex")?.releasedAt).toEqual(new Date(PUBLISHED));
    expect(cliRelease(app, "grok")?.releasedAt).toEqual(new Date(PUBLISHED));
    // Antigravity gives no date: when it was first seen, also after a restart.
    vi.advanceTimersByTime(DAY_MS);
    clearLatestCliVersionsForTests();
    await refreshLatestCliVersions(app);
    expect(cliRelease(app, "agy")?.releasedAt).toEqual(new Date("2027-01-01"));
  });

  it("offers Antigravity only once every platform has the version", async () => {
    fetchMock.mockImplementation((url) =>
      answering(String(url).includes("windows") ? "1.2.2" : "1.2.3")(url),
    );
    expect(await refreshLatestCliVersions(app)).not.toHaveProperty("agy");
  });

  it.each([
    ["a failure", async () => new Response("{}", { status: 503 })],
    ["an unreachable vendor", () => Promise.reject(new TypeError("fetch failed"))],
    ["an unparseable answer", async () => new Response("<html>")],
    ["an answer that is no plain version", answering("1.2.3-beta.1")],
    ["an endless answer", async () => new Response(" ".repeat(70_000) + '{"version":"1.2.4"}')],
  ])("reads %s as unknown, keeps the last good version and retries in an hour", async (_n, bad) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetchMock.mockImplementation(bad);
    expect(await refreshLatestCliVersions(app)).toEqual({});
    fetchMock.mockImplementation(answering("1.2.3"));
    await refreshLatestCliVersions(app);
    fetchMock.mockImplementation(bad);
    expect(await refreshLatestCliVersions(app)).toHaveProperty("codex", "1.2.3");

    fetchMock.mockClear();
    latestCliVersions(app);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60 * 60 * 1000);
    latestCliVersions(app);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("never reaches a vendor from a demo", async () => {
    const demo = { config: { MULLION_DEMO: true } } as FastifyInstance;
    expect(latestCliVersions(demo)).toEqual(await refreshLatestCliVersions(demo));
    expect(latestCliVersions(demo)).toHaveProperty("codex");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

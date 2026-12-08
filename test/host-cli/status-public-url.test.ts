import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  agentPublicUrl,
  collectStatus,
  dashboardUrlFor,
  fetchPrimaryPublicUrl,
  formatStatus,
  ownPublicUrl,
  UPDATE_CACHE_TTL_MS,
  UPDATE_FAILURE_TTL_MS,
  validPublicOrigin,
  type PublicUrlFetch,
  type ReadyProbe,
} from "../../src/host-cli/status.js";
import { loadLayout } from "../../src/host-cli/layout.js";
import { makeHome, rmAll } from "./fixtures.js";

const dirs: string[] = [];
afterEach(() => {
  rmAll(dirs);
  vi.unstubAllGlobals();
});

const ENV = { MULLION_ROLE: "agent", MULLION_PRIMARY_URL: "http://192.168.2.152:3100" };
const down: ReadyProbe = async () => null;
const noCheck = async () => {
  throw new Error("not called");
};

function agentHome() {
  return makeHome(dirs, { env: ENV, identity: true });
}

describe("agent dashboard link from the primary's public URL", () => {
  it("uses the public URL the primary reports, in status and the Dashboard line", async () => {
    const fetchPublicUrl = vi.fn<PublicUrlFetch>(async () => "https://mullion.example.com");
    const s = await collectStatus(agentHome(), {
      probe: down,
      checkLatest: noCheck,
      fetchPublicUrl,
    });
    expect(s.dashboardUrl).toBe("https://mullion.example.com");
    expect(fetchPublicUrl).toHaveBeenCalledWith("http://192.168.2.152:3100", expect.anything());
    expect(formatStatus(s)).toContain("Dashboard: https://mullion.example.com");
  });

  it.each([
    ["null", null],
    ["a non-http scheme", "ftp://mullion.example.com"],
    ["credentials", "https://u:p@mullion.example.com"], // pragma: allowlist secret
    ["a path", "https://mullion.example.com/app"],
    ["a query", "https://mullion.example.com?x=1"],
    ["a non-string", 42],
  ])("falls back to the primary origin for %s", async (_name, value) => {
    const s = await collectStatus(agentHome(), {
      probe: down,
      checkLatest: noCheck,
      fetchPublicUrl: async () => value,
    });
    expect(s.dashboardUrl).toBe("http://192.168.2.152:3100");
  });

  it("falls back when the primary errors", async () => {
    const s = await collectStatus(agentHome(), {
      probe: down,
      checkLatest: noCheck,
      fetchPublicUrl: async () => {
        throw new Error("boom");
      },
    });
    expect(s.dashboardUrl).toBe("http://192.168.2.152:3100");
  });

  it("does not delay status beyond the budget when the primary hangs, and remembers it", async () => {
    const home = agentHome();
    const hang = vi.fn<PublicUrlFetch>(() => new Promise(() => {}));
    const layout = loadLayout(home);
    const started = Date.now();
    expect(await agentPublicUrl(layout, hang, { budgetMs: 30 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await agentPublicUrl(layout, hang, { budgetMs: 30 })).toBeNull();
    expect(hang).toHaveBeenCalledTimes(1);
  });

  it("status stays within the budget when the primary hangs on a cold cache", async () => {
    const hang = vi.fn<PublicUrlFetch>(() => new Promise(() => {}));
    const started = Date.now();
    const s = await collectStatus(agentHome(), {
      probe: down,
      checkLatest: noCheck,
      fetchPublicUrl: hang,
    });
    expect(s.dashboardUrl).toBe("http://192.168.2.152:3100");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("serves a second call within the TTL from the cache, then refetches after it", async () => {
    const home = agentHome();
    const layout = loadLayout(home);
    const f = vi.fn<PublicUrlFetch>(async () => "https://mullion.example.com");
    const t0 = 1_000_000;
    expect(await agentPublicUrl(layout, f, { now: t0 })).toBe("https://mullion.example.com");
    expect(await agentPublicUrl(layout, f, { now: t0 + 1000 })).toBe("https://mullion.example.com");
    expect(f).toHaveBeenCalledTimes(1);
    // A reported "none" is cached too, and the stale public URL does not outlive the TTL.
    f.mockResolvedValue(null);
    expect(await agentPublicUrl(layout, f, { now: t0 + UPDATE_CACHE_TTL_MS })).toBeNull();
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("retries a failure after the failure TTL and never reuses an older good answer", async () => {
    const layout = loadLayout(agentHome());
    const f = vi.fn<PublicUrlFetch>(async () => "https://mullion.example.com");
    await agentPublicUrl(layout, f, { now: 0 });
    f.mockRejectedValue(new Error("down"));
    expect(await agentPublicUrl(layout, f, { now: UPDATE_CACHE_TTL_MS })).toBeNull();
    expect(await agentPublicUrl(layout, f, { now: UPDATE_CACHE_TTL_MS + 1000 })).toBeNull();
    expect(f).toHaveBeenCalledTimes(2);
    f.mockResolvedValue("https://again.example.com");
    expect(
      await agentPublicUrl(layout, f, { now: UPDATE_CACHE_TTL_MS + UPDATE_FAILURE_TTL_MS }),
    ).toBe("https://again.example.com");
  });

  it("ignores a poisoned cache file and one written for another primary", async () => {
    const home = agentHome();
    const layout = loadLayout(home);
    const file = path.join(home, "data", "public-url-check.json");
    const f = vi.fn<PublicUrlFetch>(async () => null);
    fs.writeFileSync(
      file,
      JSON.stringify({
        checkedAt: 5,
        publicUrl: "https://evil.example.com/x",
        primary: "http://192.168.2.152:3100",
      }),
    );
    expect(await agentPublicUrl(layout, f, { now: 5 })).toBeNull();
    expect(f).not.toHaveBeenCalled();
    fs.writeFileSync(
      file,
      JSON.stringify({
        checkedAt: 5,
        publicUrl: "https://old.example.com",
        primary: "http://other:1",
      }),
    );
    expect(await agentPublicUrl(layout, f, { now: 5 })).toBeNull();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("leaves a primary's dashboardUrl and an agent without a public URL unchanged", () => {
    const primary = loadLayout(makeHome(dirs, { env: { MULLION_ROLE: "primary", PORT: "4000" } }));
    expect(dashboardUrlFor(primary)).toBe("http://localhost:4000");
    expect(dashboardUrlFor(loadLayout(agentHome()))).toBe("http://192.168.2.152:3100");
  });

  it("validPublicOrigin accepts a bare origin only", () => {
    expect(validPublicOrigin("https://a.example.com:8443")).toBe("https://a.example.com:8443");
    expect(validPublicOrigin("https://a.example.com/")).toBe("https://a.example.com");
    expect(validPublicOrigin("https://a.example.com/x")).toBeNull();
    expect(validPublicOrigin("javascript:alert(1)")).toBeNull();
    expect(validPublicOrigin("https://Mullion.example.com")).toBe("https://mullion.example.com");
    expect(validPublicOrigin("https://x.example.com:443")).toBe("https://x.example.com");
    expect(validPublicOrigin("https://x.example.com/#")).toBe("https://x.example.com");
    expect(validPublicOrigin("https://x.example.com/#frag")).toBeNull();
  });
});

describe("ownPublicUrl session cookie", () => {
  it.each([
    ["127.0.0.1", true],
    ["0.0.0.0", true],
    ["::", true],
    ["192.168.2.6", false],
    ["mullion.lan", false],
  ])("with HOST=%s sends a cookie: %s", async (host, sends) => {
    const env = { MULLION_ROLE: "primary", HOST: host, MULLION_SESSION_SECRET: "x".repeat(32) };
    const f = vi.fn<PublicUrlFetch>(async () => "https://p.example.com");
    expect(await ownPublicUrl(loadLayout(makeHome(dirs, { env })), f)).toBe(
      "https://p.example.com",
    );
    expect(Boolean(f.mock.calls[0]?.[2]?.cookie)).toBe(sends);
  });
});

describe("fetchPrimaryPublicUrl", () => {
  const ctrl = () => new AbortController().signal;

  it("asks only the configured primary, with no credentials and no redirects", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ publicUrl: "https://p.example.com" })),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchPrimaryPublicUrl("http://10.0.0.1:3100", ctrl())).toBe(
      "https://p.example.com",
    );
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://10.0.0.1:3100/api/server-info");
    expect(init.redirect).toBe("manual");
    expect(JSON.stringify(init.headers)).not.toMatch(/authorization|cookie/i);
  });

  it("rejects a redirect, an error status and an oversized body", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response(null, { status: 302, headers: { location: "http://x" } }),
    );
    await expect(fetchPrimaryPublicUrl("http://h", ctrl())).rejects.toThrow();
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
    await expect(fetchPrimaryPublicUrl("http://h", ctrl())).rejects.toThrow();
    vi.stubGlobal("fetch", async () => new Response("x".repeat(300 * 1024)));
    await expect(fetchPrimaryPublicUrl("http://h", ctrl())).rejects.toThrow(/too large/);
  });
});

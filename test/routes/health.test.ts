import { describe, it, expect, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { probeReady } from "../../src/host-cli/status.js";
import { agentAuth, seedAgentIdentity, clearAgentIdentity } from "../helpers/internal-routes.js";
import {
  PREVIEW_BASE_HOST,
  createProjectPreview,
  createProjectWithDevServer,
} from "../helpers/preview-proxy-harness.js";

// No value by default (as off macOS), so these cases pass on a Mac too.
const probe = vi.hoisted(() => vi.fn<() => string | undefined>());
vi.mock("../../src/services/macos-full-disk-access.js", () => ({ macosFullDiskAccess: probe }));
// Likewise null by default, and no real `caffeinate` on a Mac.
const keepAwakeState = vi.hoisted(() => vi.fn<() => string | null>(() => null));
vi.mock("../../src/services/keep-awake.js", () => ({
  startKeepAwake: () => ({ sync() {}, stop() {}, isArmed: () => false, state: keepAwakeState }),
}));

describe("GET /health", () => {
  it("returns healthy status", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "healthy" });
    await app.close();
  });
});

describe("GET /ready", () => {
  it("returns ready when the database is reachable", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: "/ready" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "ready",
      sessions: { tracked: 0, alive: 0 },
    });
    await app.close();
  });

  // Regression for issue #246's /ready fix — the agent role never registers
  // dbPlugin (src/app.ts's agent branch), so app.db is undefined there. This
  // route unconditionally probed it before, 503ing every agent-role process
  // (see health.ts's `if (app.db)` guard).
  it("returns ready on the agent role, which has no app.db", async () => {
    process.env.MULLION_ROLE = "agent";
    seedAgentIdentity();
    process.env.PROJECTS_ROOTS = "/tmp";
    try {
      const app = await buildApp();
      const response = await app.inject({ method: "GET", url: "/ready" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        status: "ready",
        sessions: { tracked: 0, alive: 0 },
      });
      await app.close();
    } finally {
      delete process.env.MULLION_ROLE;
      clearAgentIdentity();
      delete process.env.PROJECTS_ROOTS;
    }
  });
});

// Issue #3959: only a direct, same-machine caller learns about Full Disk Access.
describe("GET /ready macosFullDiskAccess", () => {
  const cases: [string, string, Record<string, string>, boolean][] = [
    ["IPv4 loopback", "127.0.0.1", {}, true],
    ["IPv6 loopback", "::1", { host: "[::1]:3000" }, true],
    ["mapped loopback", "::ffff:127.0.0.1", { host: "localhost:3000" }, true],
    ["a LAN caller", "192.168.1.20", {}, false],
    ["a tunnelled caller", "channel:peer", {}, false],
    ["a LAN caller forging XFF", "192.168.1.20", { "x-forwarded-for": "127.0.0.1" }, false],
    ["a same-host proxy (XFF)", "127.0.0.1", { "x-forwarded-for": "127.0.0.1" }, false],
    ["a same-host proxy (Forwarded)", "127.0.0.1", { forwarded: "for=203.0.113.9" }, false],
    ["a same-host proxy (public Host)", "127.0.0.1", { host: "mullion.example.com" }, false],
  ];

  // The headers `mullion-host status` really sends must pass the check.
  it("includes it for the CLI's own probe over a real socket", async () => {
    probe.mockReturnValue("granted");
    const app = await buildApp();
    try {
      const base = await app.listen({ port: 0, host: "127.0.0.1" });
      const answer = await probeReady(`${base}/ready`);
      expect(answer?.body).toMatchObject({ macosFullDiskAccess: "granted" });
    } finally {
      probe.mockReset();
      await app.close();
    }
  });

  it.each(cases)("%s", async (_name, remoteAddress, headers, included) => {
    probe.mockReturnValue("denied");
    keepAwakeState.mockReturnValue("armed");
    const app = await buildApp();
    try {
      const response = await app.inject({ method: "GET", url: "/ready", remoteAddress, headers });
      expect(response.json()).toEqual({
        status: "ready",
        sessions: { tracked: 0, alive: 0 },
        ...(included ? { macosFullDiskAccess: "denied", macosKeepAwake: "armed" } : {}),
      });
    } finally {
      keepAwakeState.mockReturnValue(null);
      probe.mockReset();
      await app.close();
    }
  });

  // A preview of the server's own port reaches /ready from loopback, with a
  // loopback Host and no forwarding header: only the hop's own mark tells.
  it("omits it for a visitor coming through a preview of the server's own port", async () => {
    probe.mockReturnValue("granted");
    keepAwakeState.mockReturnValue("armed");
    process.env.PREVIEW_BASE_HOST = PREVIEW_BASE_HOST;
    const app = await buildApp();
    try {
      const { port } = new URL(await app.listen({ port: 0, host: "127.0.0.1" }));
      const slug = await createProjectPreview(app, await createProjectWithDevServer(app, port));
      const response = await app.inject({
        method: "GET",
        url: "/ready",
        remoteAddress: "203.0.113.9",
        headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
      });
      expect(response.json()).toMatchObject({ status: "ready" });
      expect(response.json()).not.toHaveProperty("macosFullDiskAccess");
      expect(response.json()).not.toHaveProperty("macosKeepAwake");
    } finally {
      delete process.env.PREVIEW_BASE_HOST;
      keepAwakeState.mockReturnValue(null);
      probe.mockReset();
      await app.close();
    }
  });

  it("omits it for the agent-side preview hop to its own port", async () => {
    probe.mockReturnValue("granted");
    keepAwakeState.mockReturnValue("armed");
    process.env.MULLION_ROLE = "agent";
    seedAgentIdentity();
    process.env.PROJECTS_ROOTS = "/tmp";
    const app = await buildApp();
    try {
      const { port } = new URL(await app.listen({ port: 0, host: "127.0.0.1" }));
      const response = await app.inject({
        method: "GET",
        url: `/internal/preview/${port}/ready`,
        headers: agentAuth(app),
      });
      expect(response.json()).toMatchObject({ status: "ready" });
      expect(response.json()).not.toHaveProperty("macosFullDiskAccess");
      expect(response.json()).not.toHaveProperty("macosKeepAwake");
    } finally {
      delete process.env.MULLION_ROLE;
      clearAgentIdentity();
      delete process.env.PROJECTS_ROOTS;
      keepAwakeState.mockReturnValue(null);
      probe.mockReset();
      await app.close();
    }
  });
});

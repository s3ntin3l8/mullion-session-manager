import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { settings as settingsTable } from "../../src/db/schema.js";
import { collectStatus } from "../../src/host-cli/status.js";
import { decodePairingPayload } from "../../src/services/bridge-registry.js";
import { getStoredSettings } from "../../src/services/settings.js";
import { parsePairingLink } from "../../src/shared/pairing-link.js";
import { makeHome, rmAll } from "../host-cli/fixtures.js";
import { resetSettings } from "../helpers/stored-settings.js";

// Issue #3938 — the dashboard and pairing addresses set in Settings -> Hosts.
const tmpDb = path.join(os.tmpdir(), `host-addresses-test-${process.pid}.db`);
const HOST = { host: "primary.test:4000" };
const REQUEST_URL = "http://primary.test:4000";
const ENV_URL = "https://env.example.com";

let app: FastifyInstance;
const dirs: string[] = [];

beforeAll(() => {
  fs.rmSync(tmpDb, { force: true });
  process.env.DATABASE_URL = `file:${tmpDb}`;
});
afterAll(() => {
  closeDb();
  fs.rmSync(tmpDb, { force: true });
  delete process.env.DATABASE_URL;
});
afterEach(async () => {
  await app.close();
  rmAll(dirs);
  delete process.env.MULLION_PUBLIC_URL;
  delete process.env.MULLION_AUTH_TOKEN;
  delete process.env.MULLION_SESSION_SECRET;
});

async function start(env: Record<string, string> = {}) {
  Object.assign(process.env, env);
  app = await buildApp();
  await resetSettings(app);
}

const save = (hosts: Record<string, unknown>, headers: Record<string, string> = {}) =>
  app.inject({ method: "PATCH", url: "/api/settings", headers, payload: { hosts } });
const get = async (url: string) => (await app.inject({ method: "GET", url, headers: HOST })).json();
const publicUrl = async () => (await get("/api/server-info")).publicUrl as string | null;
const pairingUrl = async () => {
  const res = await app.inject({
    method: "POST",
    url: "/api/host-pairings",
    headers: HOST,
    payload: {},
  });
  return parsePairingLink(res.json().pairing_link)?.url;
};
const bridgeUrl = async () => {
  const res = await app.inject({ method: "POST", url: "/api/bridges", headers: HOST });
  return decodePairingPayload(res.json().pairing_payload)?.baseUrl;
};

describe("operator-set addresses", () => {
  beforeEach(() => start({ MULLION_PUBLIC_URL: ENV_URL }));

  it("starts from MULLION_PUBLIC_URL, and clearing it does not bring the variable back", async () => {
    expect([await publicUrl(), await pairingUrl(), await bridgeUrl()]).toEqual([
      ENV_URL,
      ENV_URL,
      REQUEST_URL,
    ]);

    const saved = await save({
      publicUrl: " https://dash.example.com/ ",
      agentUrl: "http://10.0.0.5:3000",
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().hosts.publicUrl).toBe("https://dash.example.com");
    expect([await publicUrl(), await pairingUrl(), await bridgeUrl()]).toEqual([
      "https://dash.example.com",
      "http://10.0.0.5:3000",
      "http://10.0.0.5:3000",
    ]);
    expect(await get("/api/settings/addresses")).toEqual({
      publicUrl: { value: "https://dash.example.com", source: "setting" },
      agentUrl: { value: "http://10.0.0.5:3000", source: "setting" },
    });

    await save({ agentUrl: "" });
    expect(await get("/api/settings/addresses")).toMatchObject({
      agentUrl: { value: "https://dash.example.com", source: "publicUrl" },
    });

    expect((await save({ publicUrl: "", agentUrl: "" })).statusCode).toBe(200);
    expect([await publicUrl(), await pairingUrl(), await bridgeUrl()]).toEqual([
      null,
      REQUEST_URL,
      REQUEST_URL,
    ]);
  });

  it.each([
    ["a path", "https://a.example.com/app"],
    ["a query", "https://a.example.com?x=1"],
    ["credentials", "https://u:p@a.example.com"], // pragma: allowlist secret
    ["file:", "file:///etc/passwd"],
    ["garbage", "not a url"],
    ["a non-string", 42],
  ])("refuses %s with a 400 and stores nothing", async (_name, value) => {
    for (const key of ["publicUrl", "agentUrl"]) {
      const res = await save({ [key]: value });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain(`hosts.${key}`);
    }
    expect(getStoredSettings(app.db).hosts).toMatchObject({ publicUrl: ENV_URL, agentUrl: "" });
  });

  it("ignores an invalid value already in the database", async () => {
    const data = JSON.stringify({
      hosts: { publicUrl: "file:///x", agentUrl: "https://a.example.com/app" },
    });
    app.db.update(settingsTable).set({ data }).run();
    expect([await publicUrl(), await pairingUrl(), await bridgeUrl()]).toEqual([
      null,
      REQUEST_URL,
      REQUEST_URL,
    ]);
  });
});

describe("with nothing stored and no MULLION_PUBLIC_URL", () => {
  it("reports no public URL and derives pairing addresses from the request", async () => {
    await start();
    expect([await publicUrl(), await pairingUrl(), await bridgeUrl()]).toEqual([
      null,
      REQUEST_URL,
      REQUEST_URL,
    ]);
    expect(await get("/api/settings/addresses")).toEqual({
      publicUrl: { value: null, source: null },
      agentUrl: { value: REQUEST_URL, source: "request" },
    });
  });
});

describe("with in-app auth on", () => {
  const AUTH = {
    MULLION_AUTH_TOKEN: "operator-token-for-tests", // pragma: allowlist secret
    MULLION_SESSION_SECRET: "session-secret-for-tests-0123456789", // pragma: allowlist secret
  };
  const operator = { authorization: `Bearer ${AUTH.MULLION_AUTH_TOKEN}` };

  it("lets only the operator write the addresses", async () => {
    await start(AUTH);
    const refused: Record<string, string>[] = [{}, { authorization: "Bearer mat_nope" }];
    for (const headers of refused) {
      const res = await save({ agentUrl: "https://evil.example.com" }, headers);
      expect(res.statusCode).toBe(401);
    }
    expect(getStoredSettings(app.db).hosts.agentUrl).toBe("");
    expect((await save({ agentUrl: "https://a.example.com" }, operator)).statusCode).toBe(200);
  });

  it("`mullion-host status` reads a stored publicUrl from its own server", async () => {
    await start(AUTH);
    await save({ publicUrl: "https://dash.example.com" }, operator);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const home = makeHome(dirs, {
      env: {
        MULLION_ROLE: "primary",
        PORT: String(port),
        MULLION_PUBLIC_URL: ENV_URL,
        MULLION_SESSION_SECRET: AUTH.MULLION_SESSION_SECRET,
      },
    });
    const deps = {
      checkLatest: async () => {
        throw new Error("offline");
      },
    };
    expect((await collectStatus(home, deps)).dashboardUrl).toBe("https://dash.example.com");
    // Server unreachable: the env file's value, as before.
    const down = await collectStatus(home, { ...deps, probe: async () => null });
    expect(down.dashboardUrl).toBe(ENV_URL);
    // A server that answers /ready but not server-info falls back the same way.
    const broken = await collectStatus(home, {
      ...deps,
      fetchPublicUrl: async () => {
        throw new Error("HTTP 401");
      },
    });
    expect(broken.dashboardUrl).toBe(ENV_URL);
  });
});

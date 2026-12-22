import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { getStoredSettings } from "../../src/services/settings.js";

const tmpDb = path.join(os.tmpdir(), `settings-mcp-test-${process.pid}.db`);

type App = Awaited<ReturnType<typeof buildApp>>;
const patch = (app: App, payload: object) =>
  app.inject({ method: "PATCH", url: "/api/settings", payload });

describe("settings.mcpServers", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  it("stores the map, keyed by the user's names, and replaces it wholesale on the next PATCH", async () => {
    const app = await buildApp();
    let res = await patch(app, {
      mcpServers: {
        alpha: { enabled: true, command: "npx", args: ["-y", "x"], env: { K: "${V}" } },
        beta: { enabled: false, url: "https://h.example/mcp" },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(getStoredSettings(app.db).mcpServers)).toEqual(["alpha", "beta"]);

    // Sending the map without `beta` removes it.
    res = await patch(app, { mcpServers: { alpha: { command: "npx" } } });
    expect(res.statusCode).toBe(200);
    expect(getStoredSettings(app.db).mcpServers).toEqual({
      alpha: { enabled: true, command: "npx" },
    });
    await app.close();
  });

  it.each([
    ["a reserved name", { mullion: { command: "x" } }],
    ["an entry with neither command nor url", { s: { enabled: true } }],
    ["null", null],
  ])("refuses %s with a 400 and changes nothing", async (_l, mcpServers) => {
    const app = await buildApp();
    await patch(app, { mcpServers: { keep: { command: "k" } } });
    expect((await patch(app, { mcpServers })).statusCode).toBe(400);
    expect(Object.keys(getStoredSettings(app.db).mcpServers)).toEqual(["keep"]);
    await app.close();
  });
});

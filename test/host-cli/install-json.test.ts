import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { ensureInstallJson } from "../../src/host-cli/install-json.js";
import { clearAgentIdentity, seedAgentIdentity } from "../helpers/internal-routes.js";

let home: string;
const warn = vi.fn();
const log = { warn };
const file = () => path.join(home, "install.json");

beforeEach(() => {
  warn.mockClear();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-install-json-"));
  fs.mkdirSync(path.join(home, "releases", "0.3.75"), { recursive: true });
  fs.symlinkSync(path.join("releases", "0.3.75"), path.join(home, "current"));
  fs.writeFileSync(path.join(home, ".env"), "MULLION_ROLE=agent\n");
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearAgentIdentity();
  fs.chmodSync(home, 0o755);
  fs.rmSync(home, { recursive: true, force: true });
});

function expectRepaired() {
  const info = JSON.parse(fs.readFileSync(file(), "utf8"));
  expect(info).toMatchObject({
    role: "agent",
    home,
    envFile: path.join(home, ".env"),
    logFile: path.join(home, "logs", "mullion.log"),
    node: process.execPath,
    hostCli: [process.execPath, path.join(home, "current", "dist", "cli", "host.mjs")],
    version: "0.3.75",
  });
  expect(fs.statSync(file()).mode & 0o777).toBe(0o644);
  expect(fs.readdirSync(home).filter((n) => n.endsWith(".tmp"))).toEqual([]);
}

describe("ensureInstallJson", () => {
  it("creates install.json when absent", async () => {
    await expect(ensureInstallJson({ home, role: "agent", log, platform: "linux" })).resolves.toBe(
      "written",
    );
    expectRepaired();
    expect(JSON.parse(fs.readFileSync(file(), "utf8")).service).toBe("mullion-agent.service");
  });

  it("uses the launchd label on darwin and the primary unit for a primary", async () => {
    await ensureInstallJson({ home, role: "agent", log, platform: "darwin" });
    expect(JSON.parse(fs.readFileSync(file(), "utf8")).service).toBe("com.mullion.agent");
    fs.rmSync(file());
    await ensureInstallJson({ home, role: "primary", log, platform: "linux" });
    expect(JSON.parse(fs.readFileSync(file(), "utf8")).service).toBe("mullion.service");
  });

  it("leaves an existing valid install.json byte-identical", async () => {
    const original = '{"role":"agent","macosAppWrapper":{"state":"ok"}}';
    fs.writeFileSync(file(), original);
    await expect(ensureInstallJson({ home, role: "agent", log, platform: "linux" })).resolves.toBe(
      "exists",
    );
    expect(fs.readFileSync(file(), "utf8")).toBe(original);
    expect(warn).not.toHaveBeenCalled();
  });

  it("leaves a malformed install.json untouched and warns once", async () => {
    fs.writeFileSync(file(), "{ not json");
    await ensureInstallJson({ home, role: "agent", log, platform: "linux" });
    expect(fs.readFileSync(file(), "utf8")).toBe("{ not json");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toEqual({ path: file() });
  });

  it("does nothing without MULLION_HOME, without current, or on win32", async () => {
    await ensureInstallJson({ home: "", role: "agent", log, platform: "linux" });
    await ensureInstallJson({ home: undefined, role: "agent", log, platform: "linux" });
    await ensureInstallJson({ home, role: "agent", log, platform: "win32" });
    fs.rmSync(path.join(home, "current"));
    await ensureInstallJson({ home, role: "agent", log, platform: "linux" });
    expect(fs.existsSync(file())).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips quietly when current is a real directory (no release to name)", async () => {
    fs.rmSync(path.join(home, "current"));
    fs.mkdirSync(path.join(home, "current"));
    await expect(ensureInstallJson({ home, role: "agent", log, platform: "linux" })).resolves.toBe(
      "skipped",
    );
    expect(fs.existsSync(file())).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it.skipIf(process.getuid?.() === 0)(
    "warns once and does not throw when the home is unwritable",
    async () => {
      fs.chmodSync(home, 0o555);
      await expect(
        ensureInstallJson({ home, role: "agent", log, platform: "linux" }),
      ).resolves.toBe("failed");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(file())).toBe(false);
    },
  );
});

describe("buildApp startup", () => {
  async function boot(env: Record<string, string>) {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    seedAgentIdentity();
    return buildApp();
  }

  it("repairs a missing install.json", async () => {
    const app = await boot({ MULLION_ROLE: "agent", MULLION_HOME: home });
    await app.close();
    if (process.platform === "darwin" || process.platform === "linux") expectRepaired();
  });

  it("boots with a malformed install.json and leaves it untouched", async () => {
    fs.writeFileSync(file(), "{ not json");
    const app = await boot({ MULLION_ROLE: "agent", MULLION_HOME: home });
    await app.close();
    expect(fs.readFileSync(file(), "utf8")).toBe("{ not json");
  });

  it("writes nothing when MULLION_HOME is unset", async () => {
    const app = await boot({ MULLION_ROLE: "agent", MULLION_HOME: "" });
    await app.close();
    expect(fs.existsSync(file())).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("still boots with an unwritable home", async () => {
    fs.chmodSync(home, 0o555);
    const app = await boot({ MULLION_ROLE: "agent", MULLION_HOME: home });
    await app.close();
    expect(fs.existsSync(file())).toBe(false);
  });
});

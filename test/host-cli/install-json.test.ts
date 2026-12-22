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

  it("records the stable node path the launcher exports, not the versioned execPath", async () => {
    const stableNode = path.join(home, "node");
    fs.writeFileSync(stableNode, "");
    vi.stubEnv("MULLION_TOOL_NODE", stableNode);
    await ensureInstallJson({ home, role: "agent", log, platform: "darwin" });
    const info = JSON.parse(fs.readFileSync(file(), "utf8"));
    expect(info.node).toBe(stableNode);
    expect(info.hostCli[0]).toBe(stableNode);
  });

  it("uses the launchd label on darwin and the primary unit for a primary", async () => {
    await ensureInstallJson({ home, role: "agent", log, platform: "darwin" });
    expect(JSON.parse(fs.readFileSync(file(), "utf8")).service).toBe("com.mullion.agent");
    fs.rmSync(file());
    await ensureInstallJson({ home, role: "primary", log, platform: "linux" });
    expect(JSON.parse(fs.readFileSync(file(), "utf8")).service).toBe("mullion.service");
  });

  it("leaves a complete, current install.json byte-identical and keeps its mtime", async () => {
    const original = JSON.stringify(
      {
        role: "agent",
        service: "mullion-agent.service",
        hostCli: ["node", "x"],
        version: "0.3.75",
        macosAppWrapper: { state: "ok" },
      },
      null,
      4,
    );
    fs.writeFileSync(file(), original);
    const past = new Date(Date.now() - 3_600_000);
    fs.utimesSync(file(), past, past);
    const before = fs.statSync(file()).mtimeMs;
    await expect(ensureInstallJson({ home, role: "agent", log, platform: "linux" })).resolves.toBe(
      "exists",
    );
    expect(fs.readFileSync(file(), "utf8")).toBe(original);
    expect(fs.statSync(file()).mtimeMs).toBe(before);
    expect(warn).not.toHaveBeenCalled();
  });

  const windowsShaped = {
    role: "agent",
    version: "0.3.60",
    home: "C:/Users/x/AppData/Local/Mullion",
    taskName: "Mullion-agent",
    node: "C:\\nonexistent\\node.exe",
    envFile: "C:\\Users\\x\\AppData\\Local\\Mullion\\.env",
    futureKey: { a: 1 },
  };

  it("repairs a Windows-shaped install.json (no service/hostCli, stale version)", async () => {
    fs.writeFileSync(file(), JSON.stringify(windowsShaped));
    await expect(ensureInstallJson({ home, role: "agent", log, platform: "win32" })).resolves.toBe(
      "repaired",
    );
    const info = JSON.parse(fs.readFileSync(file(), "utf8"));
    expect(info).toEqual({
      ...windowsShaped,
      service: "Mullion-agent",
      version: "0.3.75",
      hostCli: [process.execPath, path.posix.join(home, "current", "dist", "cli", "host.mjs")],
    });
    expect(Object.keys(info).slice(0, 7)).toEqual(Object.keys(windowsShaped));
    expect(fs.readdirSync(home).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("bases hostCli on MULLION_HOME, not a stale install.json home, and repairs a degenerate argv", async () => {
    fs.writeFileSync(
      file(),
      JSON.stringify({
        role: "agent",
        home: "/old/root",
        hostCli: ["node", " "],
        version: "0.3.75",
      }),
    );
    await ensureInstallJson({ home, role: "agent", log, platform: "linux" });
    const info = JSON.parse(fs.readFileSync(file(), "utf8"));
    expect(info.hostCli[1]).toBe(path.join(home, "current", "dist", "cli", "host.mjs"));
    expect(info.home).toBe("/old/root");
    fs.writeFileSync(file(), JSON.stringify({ ...info, hostCli: ["node"] }));
    await ensureInstallJson({ home, role: "agent", log, platform: "linux" });
    expect(JSON.parse(fs.readFileSync(file(), "utf8")).hostCli).toHaveLength(2);
  });

  it("uses info.node when it exists, and the platform service name without a taskName", async () => {
    const node = path.join(home, "mynode");
    fs.writeFileSync(node, "");
    fs.writeFileSync(file(), JSON.stringify({ role: "agent", home, node, version: "0.3.75" }));
    await ensureInstallJson({ home, role: "agent", log, platform: "linux" });
    expect(JSON.parse(fs.readFileSync(file(), "utf8"))).toMatchObject({
      service: "mullion-agent.service",
      hostCli: [node, path.join(home, "current", "dist", "cli", "host.mjs")],
    });
  });

  it("replaces a non-string-array hostCli and keeps macosAppWrapper and unknown keys", async () => {
    fs.writeFileSync(
      file(),
      JSON.stringify({
        role: "agent",
        service: "com.mullion.agent",
        hostCli: "nope",
        version: "0.3.75",
        macosAppWrapper: { state: "active" },
        extra: [1, 2],
      }),
    );
    await ensureInstallJson({ home, role: "agent", log, platform: "darwin" });
    const info = JSON.parse(fs.readFileSync(file(), "utf8"));
    expect(info.macosAppWrapper).toEqual({ state: "active" });
    expect(info.extra).toEqual([1, 2]);
    expect(info.service).toBe("com.mullion.agent");
    expect(info.hostCli[1]).toBe(path.join(home, "current", "dist", "cli", "host.mjs"));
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
    await ensureInstallJson({ home, role: "agent", log, platform: "win32" }); // absent: not created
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

  it("repairs an incomplete install.json through startup", async () => {
    fs.writeFileSync(
      file(),
      JSON.stringify({ role: "agent", version: "0.3.60", taskName: "Mullion-agent", keep: 1 }),
    );
    const app = await boot({ MULLION_ROLE: "agent", MULLION_HOME: home });
    await app.close();
    const info = JSON.parse(fs.readFileSync(file(), "utf8"));
    expect(info).toMatchObject({ version: "0.3.75", service: "Mullion-agent", keep: 1 });
    expect(info.hostCli[1]).toBe(path.join(home, "current", "dist", "cli", "host.mjs"));
  });

  it("writes nothing when MULLION_HOME is unset", async () => {
    const app = await boot({ MULLION_ROLE: "agent", MULLION_HOME: "" });
    await app.close();
    expect(fs.existsSync(file())).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    "still boots when repairing in an unwritable home",
    async () => {
      const original = JSON.stringify({ role: "agent", version: "0.3.60" });
      fs.writeFileSync(file(), original);
      fs.chmodSync(home, 0o555);
      const app = await boot({ MULLION_ROLE: "agent", MULLION_HOME: home });
      await app.close();
      expect(fs.readFileSync(file(), "utf8")).toBe(original);
    },
  );

  it.skipIf(process.getuid?.() === 0)("still boots with an unwritable home", async () => {
    fs.chmodSync(home, 0o555);
    const app = await boot({ MULLION_ROLE: "agent", MULLION_HOME: home });
    await app.close();
    expect(fs.existsSync(file())).toBe(false);
  });
});

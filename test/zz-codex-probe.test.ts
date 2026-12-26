// TEMPORARY probe: real Codex, real shell, isolated CODEX_HOME, fake key.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as pty from "node-pty";
import { describe, expect, it } from "vitest";
import { gitEnv } from "../src/services/git-env.js";
import { buildCodexMcpFlags, buildCodexTrustFlag } from "../src/services/hook-adapters/codex.js";
import { shellQuote, tomlString } from "../src/services/hook-adapters/shared.js";
import { sessionShell } from "../src/services/session-shell.js";

const real = process.platform;
const as = <T>(p: string, f: () => T): T => {
  Object.defineProperty(process, "platform", { value: p, configurable: true });
  try {
    return f();
  } finally {
    Object.defineProperty(process, "platform", { value: real, configurable: true });
  }
};

async function run(label: string, mode: "new" | "old" | "notrust", yolo = false) {
  const base = realpathSync(
    mkdtempSync(path.join(process.env.PROBE_DIR ?? os.tmpdir(), "codex-probe-")),
  );
  const odd = real === "win32" ? "my O'Brien.dir" : "my O'Brien\\.dir";
  const cwd = path.join(base, odd, "work tree");
  const home = path.join(base, "codex-home");
  const marker = path.join(base, "mcp-started.json");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync("git", ["init", "-q", cwd], { env: gitEnv() });
  writeFileSync(
    path.join(home, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "sk-not-a-real-key" }), // pragma: allowlist secret
  );
  writeFileSync(
    path.join(home, "config.toml"),
    'check_for_update_on_startup = false\nopenai_base_url = "http://127.0.0.1:9/v1"\n',
  );
  mkdirSync(path.join(base, "my O'Brien mcp"));
  const stub = path.join(base, "my O'Brien mcp", "server stub.mjs");
  writeFileSync(
    stub,
    `import { writeFileSync } from "node:fs";\n` +
      `writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv: process.argv.slice(1), host: process.env.MULLION_MCP_HOST }));\n` +
      `await import(${JSON.stringify(pathToFileURL(path.resolve("src/mcp/server.mjs")).href)});\n`,
  );
  const mcp = () => buildCodexMcpFlags(stub, process.execPath);
  const flags =
    mode === "old"
      ? `-c ${shellQuote(`projects={${tomlString(cwd)}={trust_level="trusted"}}`)}`
      : as("win32", () => `${mcp()}${mode === "new" ? ` ${buildCodexTrustFlag(cwd)}` : ""}`);
  const term = pty.spawn(
    sessionShell(),
    [
      "-lc",
      `codex --disable daemon_auto_start --disable mcp_lazy_stdio_startup ${yolo ? "--dangerously-bypass-approvals-and-sandbox " : ""}${flags} -- hi`,
    ],
    {
      cwd,
      cols: 200,
      rows: 50,
      env: { ...process.env, CODEX_HOME: home } as Record<string, string>,
    },
  );
  let out = "";
  let exit: number | null = null;
  term.onData((d) => {
    out += d;
    if (d.includes("\x1b[6n")) term.write("\x1b[1;1R");
  });
  term.onExit((e) => (exit = e.exitCode));
  await new Promise((r) => setTimeout(r, 20_000));
  try {
    term.kill();
  } catch {
    // already gone
  }
  /* eslint-disable no-control-regex */
  const text = out.replace(
    /\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b./g,
    "",
  );
  console.log(`PROBE ${label} home=${base}`);
  /* eslint-enable no-control-regex */
  const result = {
    exit,
    trustPrompt: /do\s*you\s*trust|trust\s*this\s*folder/i.test(text),
    mcp: existsSync(marker) ? readFileSync(marker, "utf8") : null,
    tail: text.replace(/[\u2500-\u28ff]+/g, " ").slice(-700),
  };
  console.log(`PROBE ${label} ${JSON.stringify(result, null, 1)}`);
  return result;
}

describe.skipIf(!process.env.CODEX_PROBE)("temporary codex probe", () => {
  it("behaves", async () => {
    console.log("PROBE cwd-case", real);
    const control = await run("control-no-trust-flag", "notrust");
    const old = real === "win32" ? await run("old-form", "old") : null;
    const fixed = await run("new-form", "new");
    const launch = await run("new-form-skip-permissions", "new", true);
    expect(launch.exit).toBeNull();
    expect(launch.trustPrompt).toBe(false);
    expect(launch.mcp).toContain('"host":"codex"');
    expect(control.trustPrompt).toBe(true);
    if (old) expect(old.exit).not.toBeNull();
    expect(fixed.exit).toBeNull();
    expect(fixed.trustPrompt).toBe(false);
  }, 200_000);
});

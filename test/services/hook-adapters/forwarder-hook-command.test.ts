import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureForwarderShim,
  forwarderHookCommand,
  isForwarderHookCommand,
  resolveWindowsSh,
} from "../../../src/services/hook-adapters/forwarder-shim.js";
import { __testing as agy } from "../../../src/services/hook-adapters/agy.js";
import { codexAdapter, isCurrentMullionGroup } from "../../../src/services/hook-adapters/codex.js";
import type { HookAdapterContext } from "../../../src/services/hook-adapters/types.js";

const REAL_SHIM_SOURCE = fileURLToPath(
  new URL("../../../src/hooks/forwarder-shim.sh", import.meta.url),
);
const POSIX_SHIM = "/home/alice/.mullion/hooks/mullion-forwarder-shim.sh";
const WIN_SHIM = "C:\\Users\\A Lice\\.mullion\\hooks\\mullion-forwarder-shim.sh";
const WIN_SH = "C:\\Program Files\\Git\\bin\\sh.exe";
const OLD_WINDOWS_COMMAND = `'${WIN_SHIM}' agy Stop || printf '%s\\n' '{}'`;

describe("forwarderHookCommand — the string per platform", () => {
  it("keeps the POSIX string byte for byte", () => {
    expect(forwarderHookCommand("agy", "Stop", POSIX_SHIM, "linux")).toBe(
      `'${POSIX_SHIM}' agy Stop || printf '%s\\n' '{}'`,
    );
    expect(forwarderHookCommand("agy", "PreToolUse", POSIX_SHIM, "darwin")).toBe(
      `'${POSIX_SHIM}' agy PreToolUse || printf '%s\\n' '{"decision":"allow"}'`,
    );
  });

  it("writes a cmd.exe command for agy on Windows", () => {
    expect(forwarderHookCommand("agy", "PreToolUse", WIN_SHIM, "win32", WIN_SH)).toBe(
      `"${WIN_SH}" "C:/Users/A Lice/.mullion/hooks/mullion-forwarder-shim.sh" agy PreToolUse || echo {"decision":"allow"}`,
    );
  });

  it("writes a PowerShell command for Codex on Windows, doubling an apostrophe", () => {
    const shim = "C:\\Users\\O'Neil\\.mullion\\hooks\\mullion-forwarder-shim.sh";
    const command = forwarderHookCommand("codex", "Stop", shim, "win32", WIN_SH);
    expect(command).toBe(
      `try { & '${WIN_SH}' 'C:/Users/O''Neil/.mullion/hooks/mullion-forwarder-shim.sh' codex Stop; ` +
        `if ($LASTEXITCODE -ne 0) { '{}' } } catch { '{}' }; exit 0`,
    );
    expect(isForwarderHookCommand(command, "codex", "Stop", "win32")).toBe(true);
  });

  it("recognises only its own whole command for the platform", () => {
    const windows = forwarderHookCommand("codex", "Stop", WIN_SHIM, "win32", WIN_SH);
    const posix = forwarderHookCommand("codex", "Stop", POSIX_SHIM, "linux");
    const group = (command: string) => ({ hooks: [{ command }] });

    expect(isCurrentMullionGroup(group(windows), "Stop", "win32")).toBe(true);
    expect(isCurrentMullionGroup(group(posix), "Stop", "win32")).toBe(false);
    expect(isCurrentMullionGroup(group(posix), "Stop", "linux")).toBe(true);
    expect(isCurrentMullionGroup(group(windows), "Stop", "linux")).toBe(false);
    expect(isCurrentMullionGroup(group(windows), "SessionEnd", "win32")).toBe(false);
    expect(isCurrentMullionGroup(group(`echo mine; ${windows}`), "Stop", "win32")).toBe(false);
    expect(isCurrentMullionGroup(group(`${windows}; echo mine`), "Stop", "win32")).toBe(false);
  });
});

describe("resolveWindowsSh — the same answer for every instance on the host", () => {
  const installed = "C:\\Program Files\\Git\\bin\\bash.exe";
  const usrBin = "C:\\Program Files\\Git\\usr\\bin\\bash.exe";
  const custom = "D:\\msys64\\usr\\bin\\bash.exe";
  const exists = (files: string[]) => (p: string) =>
    files.flatMap((f) => [f, f.replace(/bash\.exe$/, "sh.exe")]).includes(p);
  const env = { ProgramFiles: "C:\\Program Files" };

  it("ignores SHELL and CLAUDE_CODE_GIT_BASH_PATH while Git is installed", () => {
    const found = exists([installed, usrBin, custom]);
    expect(resolveWindowsSh(env, found)).toBe(WIN_SH);
    expect(resolveWindowsSh({ ...env, SHELL: usrBin }, found)).toBe(WIN_SH);
    expect(resolveWindowsSh({ ...env, CLAUDE_CODE_GIT_BASH_PATH: custom }, found)).toBe(WIN_SH);
  });

  it("uses an override when nothing else finds Git Bash", () => {
    expect(resolveWindowsSh({ ...env, SHELL: custom }, exists([custom]))).toBe(
      "D:\\msys64\\usr\\bin\\sh.exe",
    );
    expect(resolveWindowsSh(env, exists([]))).toBe("sh");
  });
});

describe.runIf(process.platform === "win32")("forwarderHookCommand — SHELL on this host", () => {
  const originalShell = process.env.SHELL;
  afterEach(() => {
    if (originalShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = originalShell;
  });

  it("writes the same command with SHELL naming usr\\bin\\bash.exe and unset", () => {
    delete process.env.SHELL;
    const unset = forwarderHookCommand("codex", "Stop", WIN_SHIM);
    const bin = path.win32.dirname(resolveWindowsSh());
    process.env.SHELL = path.win32.join(bin, "..", "usr", "bin", "bash.exe");
    expect(forwarderHookCommand("codex", "Stop", WIN_SHIM)).toBe(unset);
  });
});

describe("mergeCodexHooks — a broken entry from an earlier release", () => {
  let dir: string;
  const saved = ["HOME", "USERPROFILE", "CODEX_HOME"].map((k) => [k, process.env[k]] as const);

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-codex-replace-"));
    for (const [key] of saved) process.env[key] = dir;
  });

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves one Mullion group in place of the old one, and keeps the user's own", async () => {
    const hooksPath = path.join(dir, "hooks.json");
    const mine = { hooks: [{ type: "command", command: "echo mine" }] };
    const old = `'${WIN_SHIM}' codex Stop || printf '%s\\n' '{}'`;
    writeFileSync(
      hooksPath,
      JSON.stringify({ hooks: { Stop: [mine, { hooks: [{ type: "command", command: old }] }] } }),
    );

    await codexAdapter.prepareLaunch({} as HookAdapterContext).managedInstall?.();

    const stop = JSON.parse(readFileSync(hooksPath, "utf8")).hooks.Stop;
    expect(stop).toHaveLength(2);
    expect(stop[0]).toEqual(mine);
    expect(stop[1].hooks[0].command).toBe(forwarderHookCommand("codex", "Stop"));
  });
});

describe("mergeAgyHooks — a broken entry from an earlier release", () => {
  let dir: string;
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-agy-replace-"));
    // mergeAgyHooks installs the shim under the home directory.
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalProfile;
    rmSync(dir, { recursive: true, force: true });
  });

  it("replaces the old Windows entry rather than adding one, and keeps the user's own", () => {
    const hooksPath = path.join(dir, "hooks.json");
    const mine = { Stop: [{ type: "command", command: "echo mine" }] };
    writeFileSync(
      hooksPath,
      JSON.stringify({
        "my-hook": mine,
        [agy.MULLION_HOOK_NAME]: { Stop: [{ type: "command", command: OLD_WINDOWS_COMMAND }] },
      }),
    );

    agy.mergeAgyHooks({} as HookAdapterContext, hooksPath);

    const written = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(Object.keys(written)).toEqual(["my-hook", agy.MULLION_HOOK_NAME]);
    expect(written["my-hook"]).toEqual(mine);
    expect(written[agy.MULLION_HOOK_NAME].Stop).toHaveLength(1);
    expect(written[agy.MULLION_HOOK_NAME].Stop[0].command).toBe(
      forwarderHookCommand("agy", "Stop"),
    );
    expect(written[agy.MULLION_HOOK_NAME].Stop[0].command).not.toBe(OLD_WINDOWS_COMMAND);
  });
});

// The generated command run by the shell each CLI uses on Windows. Git for
// Windows lives under "Program Files" by default, and the home here has a space.
describe.runIf(process.platform === "win32")("Windows hook commands — real execution", () => {
  let dir: string;
  let shim: string;
  let forwarder: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion hook cmd-"));
    shim = path.join(dir, ".mullion", "hooks", "mullion-forwarder-shim.sh");
    mkdirSync(path.dirname(shim), { recursive: true });
    ensureForwarderShim(REAL_SHIM_SOURCE, shim);
    forwarder = path.join(dir, "stub forwarder.mjs");
    writeFileSync(
      forwarder,
      `let data = "";\nprocess.stdin.setEncoding("utf8");\nprocess.stdin.on("data", (c) => { data += c; });\n` +
        `process.stdin.on("end", () => console.log(JSON.stringify({ argv: process.argv.slice(2), data })));\n`,
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(exe: string, args: string[], env: Record<string, string> = {}) {
    return spawnSync(exe, args, {
      input: "stdin é ✓",
      encoding: "utf8",
      // agy puts the command between quotes itself, unescaped.
      windowsVerbatimArguments: exe === "cmd.exe",
      env: {
        ...process.env,
        MULLION_FORWARDER_PATH: forwarder,
        MULLION_FORWARDER_NODE: process.execPath,
        ...env,
      },
    });
  }
  const runAgy = (command: string, env?: Record<string, string>) =>
    run("cmd.exe", ["/s", "/c", `"${command}"`], env);
  const runCodex = (shell: string, command: string, env?: Record<string, string>) =>
    run(shell, ["-NoProfile", "-Command", command], env);

  it("agy: agent, kind and stdin reach the forwarder and its JSON comes back", () => {
    const result = runAgy(forwarderHookCommand("agy", "Stop", shim));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ argv: ["agy", "Stop"], data: "stdin é ✓" });
  });

  it.each([
    ["the shim", () => path.join(dir, "no shim", "mullion-forwarder-shim.sh"), undefined, {}],
    ["sh", () => shim, "C:\\no such dir\\sh.exe", {}],
    ["node", () => shim, undefined, { MULLION_FORWARDER_NODE: "C:\\no such dir\\node.exe" }],
  ])("agy PreToolUse fails open with %s missing", (_what, shimPath, sh, env) => {
    const command = forwarderHookCommand("agy", "PreToolUse", shimPath(), "win32", sh);
    const result = runAgy(command, env);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ decision: "allow" });
  });

  // powershell.exe (5.1) is on every Windows; Codex prefers pwsh when present.
  const shells = ["powershell.exe", "pwsh.exe"].filter(
    (shell) =>
      process.platform === "win32" &&
      spawnSync(shell, ["-NoProfile", "-Command", "1"]).status === 0,
  );

  it.each(shells)("Codex in %s: forwards, and fails open without the shim or sh", (shell) => {
    const ok = runCodex(shell, forwarderHookCommand("codex", "Stop", shim));
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({ argv: ["codex", "Stop"], data: "stdin é ✓" });

    for (const command of [
      forwarderHookCommand("codex", "Stop", path.join(dir, "mullion-forwarder-shim.sh")),
      forwarderHookCommand("codex", "Stop", shim, "win32", "C:\\no such dir\\sh.exe"),
    ]) {
      const result = runCodex(shell, command);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({});
    }
  });
});

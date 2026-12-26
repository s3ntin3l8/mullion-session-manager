import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildCodexExtraMcpOverrides,
  buildCodexMcpFlags,
  buildCodexTrustFlag,
} from "../../../src/services/hook-adapters/codex.js";
import { shellQuote } from "../../../src/services/hook-adapters/shared.js";
import { sessionShell } from "../../../src/services/session-shell.js";

// Git Bash turns `\\` into `\` when it reads the `bash.exe -lc "<command>"`
// line, so on Windows Codex's `-c` strings must not contain one.

const realPlatform = process.platform;
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

const NODE = "C:\\Program Files\\nodejs\\node.exe";
const SERVER = "C:\\Users\\O'Brien\\mullion app\\server.mjs";
const EXTRA = {
  name: "local",
  command: NODE,
  args: ['\\\\srv\\share\\a "b".mjs'],
  env: { DIR: "D:\\x y\\" },
};

/** The `-c` values a flag string holds, as a POSIX shell would read them. */
function overrides(flags: string): string[] {
  return [...flags.matchAll(/-c '((?:[^']|'\\'')*)'/g)].map((m) => m[1]!.replace(/'\\''/g, "'"));
}

describe("codex -c strings for Windows", () => {
  let base: string;

  beforeAll(() => {
    base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mullion-codex-win-")));
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  afterEach(() => setPlatform(realPlatform));

  it.each(["with space", "O'Brien", "plain.dot", "Jürgen"])(
    "trust key for '%s' holds no doubled backslash or inner quote, and decodes to the path",
    (name) => {
      const cwd = path.join(base, name);
      mkdirSync(cwd, { recursive: true });
      setPlatform("win32");
      const [override] = overrides(buildCodexTrustFlag(cwd));

      expect(override).not.toContain("\\\\");
      expect(override).not.toContain("'");
      expect(parse(override!)).toEqual({ projects: { [cwd]: { trust_level: "trusted" } } });
    },
  );

  it("encodes MCP commands, args and env the same way", () => {
    setPlatform("win32");
    const flags = overrides(buildCodexMcpFlags(SERVER, NODE, false, false, [EXTRA]));

    for (const override of flags) expect(override).not.toContain("\\\\");
    const servers = parse(flags.join("\n")).mcp_servers as Record<string, unknown>;
    expect(servers.mullion).toMatchObject({ command: NODE, args: [SERVER] });
    expect(servers.local).toEqual({ command: NODE, args: EXTRA.args, env: EXTRA.env });
  });

  it.each(["linux", "darwin"] as const)("leaves %s output as ordinary TOML escapes", (platform) => {
    setPlatform(platform);

    expect(buildCodexExtraMcpOverrides([EXTRA])).toEqual([
      `mcp_servers.local.command="C:\\\\Program Files\\\\nodejs\\\\node.exe"`,
      `mcp_servers.local.args=["\\\\\\\\srv\\\\share\\\\a \\"b\\".mjs"]`,
      `mcp_servers.local.env={"DIR"="D:\\\\x y\\\\"}`,
    ]);
    expect(buildCodexMcpFlags(SERVER, NODE)).toContain(
      `-c 'mcp_servers.mullion.args=["C:\\\\Users\\\\O'\\''Brien\\\\mullion app\\\\server.mjs"]'`,
    );
  });
});

// The real thing, run by CI's test-windows job: what a program started by
// Git Bash actually receives.
describe.skipIf(realPlatform !== "win32")("codex -c strings through a real Git Bash", () => {
  function received(args: string): string[] {
    const print = shellQuote("console.log(JSON.stringify(process.argv.slice(1)))");
    const out = execFileSync(sessionShell(), ["-lc", `node -e ${print} -- ${args}`], {
      encoding: "utf8",
    });
    return JSON.parse(out.trim().split("\n").at(-1)!) as string[];
  }

  it("collapses a doubled backslash, which is why the ordinary escape fails", () => {
    expect(received(shellQuote('x="D:\\\\Projects"'))).toEqual(['x="D:\\Projects"']);
  });

  it("delivers the MCP and trust overrides unchanged", () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "mullion O'Brien "));
    try {
      const flags = `${buildCodexMcpFlags(SERVER, NODE, true, true, [EXTRA])} ${buildCodexTrustFlag(cwd)}`;
      expect(received(flags)).toEqual(overrides(flags).flatMap((value) => ["-c", value]));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 60_000);
});

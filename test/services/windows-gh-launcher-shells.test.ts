import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cscCandidates, ensureWindowsGhLauncher } from "../../src/services/windows-gh-launcher.js";
import { findGitBash } from "../../src/services/session-shell.js";

// The real `gh` entry point, run from each Windows shell, with a stub gh.exe
// (never the real one, never GitHub) and a stub hook socket. Nothing runs `gh`
// unless the launcher was built, so no run can open the "Select an app" dialog.
// Runs in CI's test-windows job.

const STUB = `
using System;
using System.IO;
using System.Text;
static class Stub
{
    static string B(string s) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(s)); }
    static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "auth" && args[1] == "token")
            return Environment.GetEnvironmentVariable("STUB_LOGIN") == "1" ? 0 : 1;
        StringBuilder log = new StringBuilder();
        foreach (string a in args) log.Append("arg " + B(a) + "\\n");
        log.Append("token " + Environment.GetEnvironmentVariable("GH_TOKEN") + "\\n");
        if (Environment.GetEnvironmentVariable("STUB_STDIN") == "1")
        {
            MemoryStream bytes = new MemoryStream();
            Console.OpenStandardInput().CopyTo(bytes);
            log.Append("stdin " + Convert.ToBase64String(bytes.ToArray()) + "\\n");
        }
        File.WriteAllText(Environment.GetEnvironmentVariable("STUB_LOG"), log.ToString());
        Console.Out.Write("https://github.com/o/r/issues/7\\n");
        return int.Parse(Environment.GetEnvironmentVariable("STUB_EXIT") ?? "0");
    }
}
`;

const TOKEN = "stub-token-4680"; // pragma: allowlist secret
const ARGS = [
  "pr",
  "review",
  "--body",
  'line one\nline "two"\n\nline three',
  "",
  "50% & done ^ | < > (ok) !x! %PATH%",
  "/approve",
  "it's $HOME `x` *",
  "trailing\\",
  "naïve ✓",
];
// cmd.exe cannot hold a line break, so no command typed there can have one.
const CMD_ARGS = ["pr", "review", "--body", "a b", "", "50% & done ^ | < >", "/approve"];

describe.skipIf(process.platform !== "win32")("gh.exe from the Windows shells", () => {
  let root: string;
  let bin: string;
  let real: string;
  let server: net.Server;
  let reply: Record<string, unknown>;
  let reported: string[];
  const pipe = `\\\\.\\pipe\\mullion-gh-test-${process.pid}`;
  const bash = findGitBash(process.env)!;
  const system32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const powershell = path.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
  const pwsh = (process.env.Path ?? process.env.PATH ?? "")
    .split(";")
    .map((dir) => path.join(dir, "pwsh.exe"))
    .find((file) => fs.existsSync(file));

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-shells-"));
    const hooks = path.join(root, "hooks");
    fs.cpSync(fileURLToPath(new URL("../../src/hooks", import.meta.url)), hooks, {
      recursive: true,
      filter: (file) => !/\.(exe|cmd)$/.test(file),
    });
    bin = path.join(hooks, "bin");
    ensureWindowsGhLauncher(bin);
    if (!fs.existsSync(path.join(bin, "gh.exe"))) throw new Error("gh.exe was not built");

    real = path.join(root, "real");
    fs.mkdirSync(real);
    const source = path.join(root, "stub.cs");
    fs.writeFileSync(source, STUB);
    const csc = cscCandidates().find((file) => fs.existsSync(file))!;
    execFileSync(csc, ["/nologo", `/out:${path.join(real, "gh.exe")}`, source]);

    server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          const message = JSON.parse(line) as { kind?: string; url?: string };
          if (message.kind === "github_token") socket.write(`${JSON.stringify(reply)}\n`);
          if (message.kind === "issue_created") reported.push(message.url!);
        }
      });
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => server.listen(pipe, resolve));
  }, 120_000);

  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  beforeEach(() => {
    reply = { token: TOKEN, hostFirst: false };
    reported = [];
  });

  function environment(dirs: string[], extra: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      const dropped = /^(path|original_.*|gh_.*|github_token|bash_env|mullion_.*|msys.*)$/i;
      if (!dropped.test(key)) env[key] = value;
    }
    return {
      ...env,
      PATH: [...dirs, system32].join(";"),
      // Should a real gh ever be reached, it has no login to use.
      GH_CONFIG_DIR: path.join(root, "gh-config"),
      MULLION_GH_BASH: bash,
      MULLION_HOOK_SOCKET: pipe,
      MULLION_HOOK_TOKEN: "hook",
      MULLION_FORWARDER_NODE: process.execPath,
      STUB_LOG: path.join(root, "stub.log"),
      ...extra,
    };
  }

  type Shell = "Windows PowerShell" | "pwsh" | "cmd.exe" | "Git Bash" | "direct";

  /** Runs `command` (a path or a bare name) with `args` from `shell`. The
   * values reach the shell in variables, so its own quoting is all that the
   * command line goes through. */
  function invoke(
    shell: Shell,
    command: string,
    args: string[],
    { stdin = "", env = {} as Record<string, string>, dirs = [bin, real] } = {},
  ) {
    const vars = Object.fromEntries(args.map((value, i) => [`A${i}`, value]));
    const log = path.join(root, "stub.log");
    fs.rmSync(log, { force: true });
    const childEnv = environment(dirs, { ...vars, ...env });
    let file: string;
    let argv: string[];
    let verbatim = false;
    if (shell === "cmd.exe") {
      const line = [command, ...args.map((value) => `"${value}"`)].join(" ");
      file = path.join(system32, "cmd.exe");
      argv = ["/d", "/s", "/c", `"${line}"`];
      verbatim = true;
    } else if (shell === "Git Bash") {
      // PATH is set by hand, with no profile: a login shell could rebuild it from
      // the outer shell's and reach the real gh.
      const posix = (dir: string) => `'${dir.replace(/^(\w):/, "/$1").replaceAll("\\", "/")}'`;
      const words = [posix(command), ...args.map((_, i) => `"$A${i}"`)];
      file = bash;
      argv = ["--noprofile", "--norc", "-c"];
      argv.push(`export PATH=${dirs.map(posix).join(":")}:/usr/bin; ${words.join(" ")}`);
    } else if (shell === "direct") {
      file = command;
      argv = args;
    } else {
      // An empty variable does not exist on Windows, so it is written out.
      const words = args.map((value, i) => (value === "" ? `''` : `$env:A${i}`));
      const script = `$ProgressPreference='SilentlyContinue'; & '${command}' ${words.join(" ")}; exit $LASTEXITCODE`;
      file = shell === "pwsh" ? pwsh! : powershell;
      argv = ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand"];
      argv.push(Buffer.from(script, "utf16le").toString("base64"));
    }
    return new Promise<{ code: number; stdout: string; stderr: string; log: string }>(
      (resolve, reject) => {
        const child = spawn(file, argv, {
          env: childEnv,
          cwd: root,
          windowsVerbatimArguments: verbatim,
          timeout: 60_000,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (code) => {
          const written = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
          resolve({ code: code ?? -1, stdout, stderr, log: written });
        });
        child.stdin.end(stdin);
      },
    );
  }

  const argsOf = (log: string) =>
    log
      .split("\n")
      .filter((line) => line.startsWith("arg "))
      .map((line) => Buffer.from(line.slice(4), "base64").toString("utf8"));

  const shells: Shell[] = ["Windows PowerShell", "pwsh", "cmd.exe", "Git Bash", "direct"];

  describe.each(shells)("%s", (shell) => {
    const skip = shell === "pwsh" && !pwsh;
    const args = shell === "cmd.exe" ? CMD_ARGS : ARGS;

    it.skipIf(skip)(
      "passes arguments, exit code and output through as a direct gh would",
      async () => {
        const env = { STUB_EXIT: "7" };
        // What the shell hands the stub gh.exe with no wrapper in the way.
        const plain = await invoke(shell, path.join(real, "gh.exe"), args, { env });
        const wrapped = await invoke(shell, "gh", args, { env });
        expect(wrapped.stderr).toBe(plain.stderr);
        expect(argsOf(wrapped.log)).toEqual(argsOf(plain.log));
        expect(wrapped.stdout).toBe(plain.stdout);
        expect(wrapped.code).toBe(7);
        // Windows PowerShell itself loses quotes and empty strings on the way
        // to any program; the others deliver exactly what was written.
        if (shell !== "Windows PowerShell" && shell !== "Git Bash") {
          expect(argsOf(wrapped.log)).toEqual(args);
        }
        expect(wrapped.log).toContain(`token ${TOKEN}`);
        expect(wrapped.stdout + wrapped.stderr).not.toContain(TOKEN);
      },
      120_000,
    );

    it.skipIf(skip)(
      "prints the message and fails without a token",
      async () => {
        reply = { error: "connect GitHub in Mullion Settings", hostFirst: false };
        const result = await invoke(shell, "gh", ["pr", "list"]);
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("mullion: connect GitHub in Mullion Settings");
        expect(result.log).toBe("");
      },
      60_000,
    );
  });

  it("passes stdin through", async () => {
    const text = "one\ntwo\r\nthree %";
    const result = await invoke("direct", "gh", ["pr", "comment"], {
      stdin: text,
      env: { STUB_STDIN: "1" },
    });
    expect(result.log).toContain(`stdin ${Buffer.from(text).toString("base64")}`);
  }, 60_000);

  it("uses the host's own login first in a manual session", async () => {
    reply = { token: TOKEN, hostFirst: true };
    const result = await invoke("direct", "gh", ["pr", "list"], { env: { STUB_LOGIN: "1" } });
    expect(result.code).toBe(0);
    expect(result.log).toContain("token \n");
  }, 60_000);

  it("reports the issue a task session creates", async () => {
    const result = await invoke("direct", "gh", ["issue", "create", "--body", "/x\ny"]);
    expect(result.code).toBe(0);
    expect(argsOf(result.log)).toEqual(["issue", "create", "--body", "/x\ny"]);
    await expect.poll(() => reported).toEqual(["https://github.com/o/r/issues/7"]);
  }, 60_000);

  it("does not find itself under another spelling of its directory", async () => {
    const dirs = [bin, bin.toUpperCase(), `${bin}\\`, real];
    const result = await invoke("direct", "gh", ["pr", "list"], { dirs });
    expect(result.code).toBe(0);
    expect(argsOf(result.log)).toEqual(["pr", "list"]);
  }, 60_000);

  it("runs a batch-file gh, but never with arguments cmd.exe would change", async () => {
    const batch = path.join(root, "batch");
    fs.mkdirSync(batch, { recursive: true });
    fs.writeFileSync(path.join(batch, "gh.cmd"), "@echo batch-ran\r\n@exit /b 0\r\n");
    const dirs = [bin, batch];
    const safe = await invoke("direct", "gh", ["pr", "list"], { dirs });
    expect(safe.stdout).toContain("batch-ran");
    for (const body of ["a\nb", 'a "b"', "100%", "a&b", "a^b"]) {
      const result = await invoke("direct", "gh", ["pr", "comment", "--body", body], { dirs });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("--body-file");
      expect(result.stdout).not.toContain("batch-ran");
    }
  }, 120_000);
});

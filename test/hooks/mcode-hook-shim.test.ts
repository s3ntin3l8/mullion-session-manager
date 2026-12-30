import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  buildMcodeHookHandoff,
  buildMcodeHooksJson,
  buildMcodePermissionHooksJson,
} from "../../src/services/hook-adapters/mcode.js";
import { resolveWindowsSh } from "../../src/services/hook-adapters/forwarder-shim.js";
import type { HookAdapterContext } from "../../src/services/hook-adapters/types.js";

// The shim is a plain POSIX shell script (like forwarder-shim.sh), so it is
// exercised by RUNNING it — with a stub forwarder standing in for Mullion's
// real one. Nothing here starts mcode: the shim's whole job is to resolve the
// per-session socket + token and hand them to the forwarder, and that
// contract is what these tests pin down.
const here = path.dirname(fileURLToPath(import.meta.url));
const SHIM_PATH = path.join(here, "..", "..", "src", "hooks", "mcode-hook-shim.sh");

/** A stub forwarder that prints what it was handed, so a test can assert the
 * shim passed the right socket + token through. */
function writeStubForwarder(dir: string): string {
  const p = path.join(dir, "fwd.mjs");
  writeFileSync(
    p,
    [
      'import net from "node:net";',
      "console.error(`SOCKET=${process.env.MULLION_HOOK_SOCKET}`);",
      "console.error(`TOKEN=${process.env.MULLION_HOOK_TOKEN}`);",
      'console.error(`WT=${process.env.MULLION_WORKTREES_IN_DOT_WT ?? "unset"}`);',
      "console.error(`ARGV=${process.argv.slice(2).join(",
      ")}`);",
      'console.log(JSON.stringify({ decision: "allow" }));',
    ].join("\n"),
  );
  return p;
}

function runShim(args: {
  env?: Record<string, string | undefined>;
  stdin?: string;
  argv?: string[];
  /** Run an arbitrary command line through `sh -c`, the way mcode runs a
   * hook's `command` (mcode's own runner shells out to `sh -c`). */
  commandLine?: string;
}): {
  stdout: string;
  stderr: string;
  status: number;
} {
  const env = { ...process.env, ...args.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  // spawnSync (not execFileSync) so the child's stderr is readable on SUCCESS
  // too — the stub forwarder reports what it was handed on stderr.
  const ret = args.commandLine
    ? spawnSync("sh", ["-c", args.commandLine], {
        env,
        input: args.stdin ?? "",
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      })
    : spawnSync("sh", [SHIM_PATH, ...(args.argv ?? [])], {
        env,
        input: args.stdin ?? "",
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
  return {
    stdout: ret.stdout ?? "",
    stderr: ret.stderr ?? "",
    status: ret.status ?? 1,
  };
}

describe("mcode-hook-shim.sh", () => {
  let dir: string;
  let tmpDir: string;
  let forwarderPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mcode-shim-test-"));
    tmpDir = path.join(dir, "tmp");
    mkdirSync(tmpDir, { recursive: true });
    forwarderPath = writeStubForwarder(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("re-exports the .wt worktree-convention flag from the handoff (issue #1979)", () => {
    const write = (worktreesInDotWt?: string) =>
      writeFileSync(
        path.join(tmpDir, "mullion-hook.json"),
        JSON.stringify({
          socket: "/tmp/hooks.sock",
          token: "tok-abc",
          forwarderPath,
          nodePath: process.execPath,
          ...(worktreesInDotWt === undefined ? {} : { worktreesInDotWt }),
        }),
      );
    write("1");
    expect(runShim({ env: { TMPDIR: tmpDir } }).stderr).toContain("WT=1");
    // An older handoff without the field reads as off, never as a stray value.
    write();
    expect(runShim({ env: { TMPDIR: tmpDir } }).stderr).toContain("WT=\n");
  });

  it("fails open with an empty JSON object when the handoff file is missing", () => {
    const result = runShim({ env: { TMPDIR: tmpDir } });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("{}");
  });

  it("fails open when TMPDIR is unset entirely", () => {
    // No TMPDIR means no channel to the handoff file at all. The shim must
    // fail open rather than look at some absolute path.
    const result = runShim({ env: { TMPDIR: undefined } });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("{}");
  });

  it("fails open when the forwarder path is missing", () => {
    writeFileSync(
      path.join(tmpDir, "mullion-hook.json"),
      JSON.stringify({
        socket: "/tmp/hooks.sock",
        token: "tok-abc",
        forwarderPath: path.join(dir, "does-not-exist.mjs"),
        nodePath: process.execPath,
      }),
    );
    const result = runShim({ env: { TMPDIR: tmpDir } });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("{}");
  });

  it("fails open on a malformed handoff file", () => {
    writeFileSync(path.join(tmpDir, "mullion-hook.json"), "not json at all\n");
    const result = runShim({ env: { TMPDIR: tmpDir } });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("{}");
  });

  it("ignores a MULLION_MCODE_HOOK_FILE pointing elsewhere (mcode strips it)", () => {
    // The env var is NOT a real channel — mcode's hook child env whitelist
    // drops every MULLION_* var, so it can never point the shim at a
    // different file. TMPDIR is the only thing consulted.
    writeFileSync(
      path.join(tmpDir, "mullion-hook.json"),
      JSON.stringify({
        socket: "/tmp/tmpdir.sock",
        token: "tok-tmpdir",
        forwarderPath,
        nodePath: process.execPath,
      }),
    );
    const elsewhere = path.join(dir, "elsewhere-hook.json");
    writeFileSync(
      elsewhere,
      JSON.stringify({
        socket: "/tmp/elsewhere.sock",
        token: "tok-elsewhere",
        forwarderPath: "/nonexistent.mjs",
        nodePath: process.execPath,
      }),
    );

    const result = runShim({
      env: { TMPDIR: tmpDir, MULLION_MCODE_HOOK_FILE: elsewhere },
    });
    expect(result.status).toBe(0);
    // The TMPDIR file won — the ignored env var's broken forwarder path was
    // never consulted.
    expect(result.stdout).toContain('"decision":"allow"');
  });
});

// mcode's two shells (issue #4897): `sh -c` for the CLAUDE-format plugin, and the
// platform shell (`cmd.exe` on Windows) for the CODEX-format one.
const sh = process.platform === "win32" ? resolveWindowsSh() : "sh";

describe.skipIf(spawnSync(sh, ["-c", "true"]).status !== 0)(
  "mcode hook command, end to end",
  () => {
    // Every event the two plugins register, with a payload the forwarder sends on.
    const EVENTS: Record<string, object> = {
      SessionStart: { source: "startup" },
      UserPromptSubmit: { prompt: "hi" },
      PreToolUse: { tool_name: "ExitPlanMode", tool_input: { plan: "p" } },
      PostToolUse: { tool_name: "Bash", tool_input: { command: "ls" }, tool_response: {} },
      Stop: {},
      SessionEnd: { reason: "other" },
      PermissionRequest: { tool_name: "Bash", tool_input: { command: "ls" } },
    };

    it.each(["win32", ...(process.platform === "win32" ? [] : ["linux"])] as NodeJS.Platform[])(
      "delivers every registered event with the %s command",
      async (platform) => {
        // A space in the path, like a Windows user profile.
        const dir = mkdtempSync(path.join(os.tmpdir(), "mcode e2e-"));
        const socketPath =
          process.platform === "win32"
            ? `\\\\.\\pipe\\mcode-e2e-${process.pid}`
            : path.join(dir, "h.sock");
        let received = "";
        const server = net.createServer((socket) => {
          socket.on("error", () => {});
          socket.on("data", (chunk) => {
            received += chunk;
            if (String(chunk).includes('"kind"')) {
              socket.end(`${JSON.stringify({ type: "ack", decision: "approved" })}\n`);
            }
          });
        });
        await new Promise<void>((resolve) => server.listen(socketPath, resolve));
        try {
          writeFileSync(
            path.join(dir, "mullion-hook.json"),
            buildMcodeHookHandoff(
              { hookSocketPath: socketPath, hookToken: "tok-e2e" } as HookAdapterContext,
              path.join(here, "..", "..", "src", "hooks", "forwarder.mjs"),
              process.execPath,
            ),
          );
          // What mcode's env whitelist leaves; on Windows without Git's tools.
          const env = {
            PATH:
              process.platform === "win32"
                ? `${process.env.SystemRoot}\\System32`
                : process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            TMPDIR: dir,
          };
          const claude = JSON.parse(buildMcodeHooksJson(SHIM_PATH, platform)).hooks;
          const codex = JSON.parse(buildMcodePermissionHooksJson(SHIM_PATH, platform)).hooks;
          expect(Object.keys({ ...claude, ...codex }).sort()).toEqual(Object.keys(EVENTS).sort());
          for (const [event, payload] of Object.entries(EVENTS)) {
            // The win32 Stop command has no `exec`: only on Windows does the
            // Stop worker survive the hook shell's exit.
            if (event === "Stop" && platform === "win32" && process.platform !== "win32") continue;
            received = "";
            const command: string = (claude[event] ?? codex[event])[0].hooks[0].command;
            const child = claude[event]
              ? spawn(sh, ["-c", command], { env })
              : spawn(command, { env, shell: true });
            child.stdin.end(JSON.stringify(payload));
            await new Promise((resolve) => child.on("close", resolve));
            // Stop is delivered by a detached worker that outlives the command.
            await vi.waitFor(() => expect(received, event).toContain('"kind"'), {
              timeout: 10_000,
            });
            expect(received, event).toContain('"token":"tok-e2e"');
          }
        } finally {
          server.close();
          rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
      },
      120_000,
    );
  },
);

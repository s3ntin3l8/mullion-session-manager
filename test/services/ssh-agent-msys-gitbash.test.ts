import { describe, it, expect, vi } from "vitest";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { materializeSshAgentSocket } from "../../src/services/ssh-agent-socket.js";
import {
  parseMsysSocketFile,
  writeMsysSocketFile,
  type MsysSocketFileWriter,
} from "../../src/services/msys-socket.js";
import { SocketAlreadyListeningError } from "../../src/services/unix-socket.js";
import { sessionShellOrNull } from "../../src/services/session-shell.js";
import type { MuxChannel } from "../../src/services/ssh-agent-mux.js";

// Issue #2131 — the whole Windows path, for real: the socket file created by
// Windows PowerShell with its protected DACL, and Git Bash's own `ssh-add -l`
// (an MSYS build, started the way a session starts its shell) talking to the
// bridge through it. Runs in CI's test-windows job.

const run = promisify(execFile);

// One time budget for the whole test (#2824). CALL_TIMEOUT_MS bounds every
// child process the test waits on: each Windows PowerShell call (the create
// inside materializeSshAgentSocket, and the "never overwrite" write below)
// and Git Bash's `ssh-add`. writeMsysSocketFile retries once when powershell
// never started, so a PowerShell call can take two timeouts. ssh-add is
// attempted a second time only when the first call returns empty stdout
// without being killed (#3635). That first call has already returned — a
// timeout sets `killed` and is not retried — so it does not add another
// CALL_TIMEOUT_MS. The worst case is therefore create (2x) + write (2x) +
// ssh-add (1x); the test timeout sits above that sum, so a slow runner fails
// on a call's own error (exit code, signal, "killed (timed out)") and never
// on an opaque vitest timeout.
// Keep the whole file inside the test-windows job's timeout-minutes.
//
// Open question: the original cause of the intermittent generic
// "could not create the MSYS socket file" error (#2809) was never reproduced.
// This budget only makes a recurrence diagnosable; it is tracked in #2824,
// which is to be closed only if test-windows has not hit that error again in
// 30 days of runs.
const CALL_TIMEOUT_MS = 60_000;
const WORST_CASE_CALLS = 2 + 2 + 1;
const TEST_TIMEOUT_MS = WORST_CASE_CALLS * CALL_TIMEOUT_MS + 30_000;

/** The real writer with the shared timeout; a failure is printed to the CI log
 * (exit code and signal are in the message) before it propagates. */
const writeSocketFile: MsysSocketFileWriter = (socketPath, contents) =>
  writeMsysSocketFile(socketPath, contents, { timeoutMs: CALL_TIMEOUT_MS }).catch(
    (err: unknown) => {
      if (!(err instanceof SocketAlreadyListeningError)) {
        console.error(`[msys-socket] writeMsysSocketFile failed: ${String(err)}`);
      }
      throw err;
    },
  );

/** Answers every agent request as "no identities" (SSH2_AGENT_IDENTITIES_ANSWER, 0 keys). */
function identitiesChannel(): MuxChannel {
  let onData: ((chunk: Buffer) => void) | null = null;
  let onClose: (() => void) | null = null;
  let closed = false;
  return {
    id: 1,
    sendWindow: 256 * 1024,
    get closed() {
      return closed;
    },
    send: () => onData?.(Buffer.from("000000050c00000000", "hex")),
    eof: () => undefined,
    close: () => {
      if (closed) return;
      closed = true;
      onClose?.();
    },
    onData: (l) => {
      onData = l;
    },
    onEof: () => undefined,
    onClose: (l) => {
      onClose = l;
    },
    onDrain: () => undefined,
    acknowledgeConsumed: () => undefined,
  };
}

const bash = process.platform === "win32" ? sessionShellOrNull() : null;

type BashCall = {
  stdout: string;
  stderr: string;
  /** Process exit code, or null when the process never exited (timeout, signal). */
  code: number | string | null;
  signal: string | null;
  killed: boolean;
};

type BashRunner = (
  command: string,
  args: readonly string[],
  opts: { env: NodeJS.ProcessEnv; timeout: number },
) => Promise<{ stdout?: string | Buffer; stderr?: string | Buffer }>;

const SSH_ADD_ARGV = ["-lc", "ssh-add -l; echo rc=$?"] as const;

function asText(value: string | Buffer | undefined): string {
  if (value === undefined) return "";
  return typeof value === "string" ? value : value.toString("utf8");
}

/** What the assertion prints when Git Bash did not produce the expected lines.
 * The `.catch((err) => err)` used to drop exit, signal, killed and stderr, so
 * an empty stdout read as `expected '' to contain …` with no cause (#3635). */
function describeBashCall(call: BashCall): string {
  return [
    `exit=${String(call.code)}`,
    `signal=${call.signal ?? ""}`,
    `killed=${call.killed}`,
    `stderr=${JSON.stringify(call.stderr)}`,
    `stdout=${JSON.stringify(call.stdout)}`,
  ].join(" ");
}

async function oneBashCall(
  bashPath: string,
  env: NodeJS.ProcessEnv,
  runner: BashRunner,
): Promise<BashCall> {
  try {
    const result = await runner(bashPath, SSH_ADD_ARGV, { env, timeout: CALL_TIMEOUT_MS });
    return {
      stdout: asText(result.stdout),
      stderr: asText(result.stderr),
      code: 0,
      signal: null,
      killed: false,
    };
  } catch (err) {
    const failed = err as {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      code?: number | string | null;
      signal?: NodeJS.Signals | null;
      killed?: boolean;
    };
    return {
      stdout: asText(failed.stdout),
      stderr: asText(failed.stderr),
      code: failed.code ?? null,
      signal: failed.signal ?? null,
      killed: failed.killed === true,
    };
  }
}

/**
 * Run Git Bash's `ssh-add -l` the way a session starts its shell.
 *
 * #3635: a console-attach failure (`AttachConsole failed` in the job log)
 * returns completely empty stdout — not even the `rc=` line — and is not a
 * timeout. Retry that once. A killed call is a timeout; do not retry it, and
 * do not raise `CALL_TIMEOUT_MS` (nothing has shown `killed`).
 */
async function runGitBashSshAdd(
  bashPath: string,
  env: NodeJS.ProcessEnv,
  runner: BashRunner = run,
): Promise<{ call: BashCall; detail: string }> {
  const first = await oneBashCall(bashPath, env, runner);
  // Empty stdout is the AttachConsole symptom: the shell produced nothing,
  // so there is no `rc=` line either. A non-empty stdout, even one without
  // `rc=`, is a different failure and is not retried.
  const empty = first.stdout.trim() === "";
  if (first.killed || !empty) {
    return { call: first, detail: describeBashCall(first) };
  }
  // A green retry would otherwise drop the only evidence the flake still
  // happens (#3635). Same log the msys writer failure already uses.
  console.warn(
    `[ssh-agent-msys] Git Bash returned empty stdout; retrying once (#3635): ${describeBashCall(first)}`,
  );
  const second = await oneBashCall(bashPath, env, runner);
  return {
    call: second,
    detail: `attempt 1: ${describeBashCall(first)}; attempt 2: ${describeBashCall(second)}`,
  };
}

function expectNoIdentities(outcome: { call: BashCall; detail: string }): void {
  expect(outcome.call.stdout, outcome.detail).toContain("The agent has no identities.");
  expect(outcome.call.stdout, outcome.detail).toContain("rc=1");
}

describe.runIf(bash)("ssh-agent bridge over an MSYS socket, with Git Bash's ssh-add", () => {
  it(
    "lets Git Bash's ssh-add reach the bridge, from a file only this user and SYSTEM can read",
    async () => {
      // A short base: MSYS socket paths are capped at 107 bytes.
      const dir = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), "msys-"));
      const socketPath = path.join(dir, "ssh-agent.sock");
      const handle = await materializeSshAgentSocket({
        socketPath,
        openChannel: () => Promise.resolve(identitiesChannel()),
        writeMsysSocketFile: writeSocketFile,
      });
      try {
        const attrib = await run("attrib", [socketPath]);
        expect(attrib.stdout).toMatch(/^\s*A?\s*S\s/);

        const acl = await run("icacls", [socketPath]);
        expect(acl.stdout).toMatch(/NT AUTHORITY\\SYSTEM:\(F\)/);
        expect(acl.stdout).not.toMatch(/Users|Everyone|Administrators|\(I\)/);

        // The real script never overwrites a file that is already there.
        await expect(writeSocketFile(socketPath, "!<socket >1 s x")).rejects.toBeInstanceOf(
          SocketAlreadyListeningError,
        );

        const result = await runGitBashSshAdd(bash!, {
          ...process.env,
          SSH_AUTH_SOCK: socketPath,
        });
        expectNoIdentities(result);

        // And a connection that does not know the secret gets nothing.
        const { port } = parseMsysSocketFile(readFileSync(socketPath, "latin1"))!;
        const stranger = net.createConnection({ host: "127.0.0.1", port });
        const echoed: Buffer[] = [];
        stranger.on("data", (d: Buffer) => echoed.push(d));
        stranger.on("error", () => undefined);
        stranger.write(Buffer.alloc(16));
        await new Promise((resolve) => stranger.once("close", resolve));
        expect(echoed).toEqual([]);
      } finally {
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("Git Bash ssh-add helper (#3635)", () => {
  const env = { SSH_AUTH_SOCK: "sock" };
  const ok = {
    stdout: "The agent has no identities.\nrc=1\n",
    stderr: "",
  };

  function failing(over: Partial<BashCall> & { message?: string } = {}) {
    const err = new Error(over.message ?? "spawn failed") as Error & BashCall;
    err.stdout = over.stdout ?? "";
    err.stderr = over.stderr ?? "AttachConsole failed";
    err.code = over.code === undefined ? 1 : over.code;
    err.signal = over.signal ?? null;
    err.killed = over.killed ?? false;
    return err;
  }

  it("retries once when stdout is empty and the call was not killed, then accepts the second", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const runner = viRunner([failing(), ok]);

      const outcome = await runGitBashSshAdd("bash", env, runner.fn);

      expect(runner.calls).toBe(2);
      expect(runner.lastTimeout).toBe(CALL_TIMEOUT_MS);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("retrying once (#3635): exit=1 signal= killed=false"),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("AttachConsole failed"));
      expectNoIdentities(outcome);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not retry a timeout, and the assertion names killed, signal, exit and stderr", async () => {
    const runner = viRunner([
      failing({ killed: true, code: null, signal: "SIGTERM", stderr: "", stdout: "" }),
    ]);

    await expect(runGitBashSshAdd("bash", env, runner.fn).then(expectNoIdentities)).rejects.toThrow(
      /killed=true/,
    );
    expect(runner.calls).toBe(1);
  });

  it("names both attempts when the retry is empty too", async () => {
    const runner = viRunner([
      failing({ code: null, signal: null, stderr: "AttachConsole failed", stdout: "" }),
      failing({ code: null, signal: null, stderr: "AttachConsole failed", stdout: "" }),
    ]);

    await expect(runGitBashSshAdd("bash", env, runner.fn).then(expectNoIdentities)).rejects.toThrow(
      /attempt 1:.*exit=null.*killed=false.*AttachConsole failed.*attempt 2:/,
    );
    expect(runner.calls).toBe(2);
  });

  it("does not retry a non-empty stdout that has no rc= line", async () => {
    const runner = viRunner([
      failing({ stdout: "bash: ssh-add: command not found\n", stderr: "" }),
    ]);

    await expect(runGitBashSshAdd("bash", env, runner.fn).then(expectNoIdentities)).rejects.toThrow(
      /command not found/,
    );
    expect(runner.calls).toBe(1);
  });

  it("does not retry a call that already printed rc=", async () => {
    const runner = viRunner([{ stdout: "The agent has no identities.\nrc=1\n", stderr: "" }]);

    const outcome = await runGitBashSshAdd("bash", env, runner.fn);

    expect(runner.calls).toBe(1);
    expectNoIdentities(outcome);
  });
});

function viRunner(
  scripted: Array<{ stdout?: string; stderr?: string } | (Error & Partial<BashCall>)>,
) {
  let calls = 0;
  let lastTimeout = 0;
  const fn: BashRunner = (_command, _args, opts) => {
    calls += 1;
    lastTimeout = opts.timeout;
    const next = scripted.shift();
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(next ?? { stdout: "", stderr: "" });
  };
  return {
    fn,
    get calls() {
      return calls;
    },
    get lastTimeout() {
      return lastTimeout;
    },
  };
}

// Issue #4341 — the Windows scope backend against real processes: a real
// pty-host master on a real named pipe, found through the real CIM listing and
// stopped with the real taskkill. Windows only (the test-windows CI job). The
// session's job object is hidden from the backend, so this is the path that
// depends on the listing; test/pty-host/job.test.ts covers the job path.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WindowsScopeBackend } from "../../src/services/scope/windows.js";
import { sessionSocketPath } from "../../src/services/scope/dtach.js";
import { probeSocket } from "../../src/services/unix-socket.js";

vi.mock("../../src/pty-host/job.mjs", () => ({ openSessionJob: () => null }));

// Non-ASCII, a surrogate pair, an unpaired surrogate and a control character.
const ODD_ARGUMENT = "a→b é 😀 \ud800 \u001a end";

describe.skipIf(process.platform !== "win32")("WindowsScopeBackend with real processes", () => {
  // A unique dir gives pipe names no other Mullion instance on the host has.
  let sessionsDir: string;
  let bystander: ChildProcess;

  beforeAll(async () => {
    // The master must come from this checkout, not an installed release.
    vi.stubEnv("MULLION_HOME", "");
    sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-windows-real-"));
    bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", ODD_ARGUMENT], {
      stdio: "ignore",
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      bystander.once("spawn", resolve);
      bystander.once("error", reject);
    });
  });

  afterAll(() => {
    bystander.kill();
    vi.unstubAllEnvs();
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  });

  it("stops a session while another process has an odd command line", async () => {
    const backend = new WindowsScopeBackend({ sessionsDir });
    const endpoint = sessionSocketPath(sessionsDir, "1");
    await backend.start({
      id: "1",
      argv: [
        "dtach",
        "-n",
        endpoint,
        process.execPath,
        "-e",
        "setInterval(() => {}, 1000)",
        "session→argument",
      ],
      cwd: sessionsDir,
      env: process.env,
      timeoutMs: 30_000,
      label: "master bootstrap",
    });
    try {
      expect(await probeSocket(endpoint)).toBe("live");

      const processes = await backend.listProcesses("1");
      expect(processes.flatMap((p) => p.cmdline)).toContain("session→argument");

      await backend.stop("1");
      expect(await probeSocket(endpoint)).toBe("dead");
    } finally {
      // Ends the session if an assertion above failed first.
      await backend.stop("1").catch(() => {});
    }
  }, 90_000);
});

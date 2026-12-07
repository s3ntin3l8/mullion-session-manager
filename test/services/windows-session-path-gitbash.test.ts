import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runLoginShell } from "../../src/services/login-shell.js";

// The real thing: Git for Windows' bash.exe as a login shell, handed the env
// buildSessionEnv() builds. Proves /etc/profile keeps a CLI that lives in a
// Windows PATH entry findable (`command -v` is how agent detection works) —
// the unit tests only prove the env we hand it. Runs in CI's test-windows job.

describe.skipIf(process.platform !== "win32")("Windows login shell PATH (real Git Bash)", () => {
  it("command -v finds a CLI placed in a Windows PATH entry", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mullion-winpath-"));
    const savedPath = process.env.Path;
    try {
      writeFileSync(path.join(dir, "mullion-fake-cli"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      process.env.Path = `${dir};${savedPath ?? ""}`;
      const found = await runLoginShell("command -v mullion-fake-cli");
      expect(found).not.toBeNull();
      expect(found).toContain("mullion-fake-cli");
    } finally {
      if (savedPath === undefined) delete process.env.Path;
      else process.env.Path = savedPath;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

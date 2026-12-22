// Issue #1801 — scripts/macos-launchd-check.sh is the only way the macOS
// launchd deployment can be checked without a full install, so two things
// about it are worth guarding in CI (which runs Linux, where the script
// itself refuses to run):
//
//   1. it must refuse cleanly on a non-macOS host, with a clear message
//      rather than a confusing failure — that is what the Linux CI run of
//      this file exercises;
//   2. its HEADER's numbered list and its BODY's sections must not drift
//      apart. The drift was real: the header promised "the installer
//      refuses a role switch (one role per install root)" while the body
//      had no such check, so a checklist item (#1794's) was silently
//      uncovered. The body also drifted the other way — the platform-branch
//      check the header listed was a SKIP in the body.
//
// The rest of this file pins the specific ways the script once could not
// fail: the sandbox it runs the installer in, the `uname` shim it writes,
// and the order it does those in.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WRAPPER_EXE,
  writeCodesignShim,
  writeDittoShim,
  writeShippedLauncher,
} from "../helpers/macos-app-wrapper-shims.js";
import { pinnedPath } from "../helpers/pinned-path.js";

const execFileAsync = promisify(execFile);

const SCRIPT = fileURLToPath(new URL("../../scripts/macos-launchd-check.sh", import.meta.url));
const SOURCE = fs.readFileSync(SCRIPT, "utf8");

describe("scripts/macos-launchd-check.sh", () => {
  // On a macOS host the script runs for real (it takes a few seconds), so
  // the "refuses on a non-macOS host" case only applies where the script
  // refuses — which is where CI runs it.
  it.skipIf(process.platform === "darwin")(
    "refuses to run on a non-macOS host, with a clear message",
    async () => {
      let failed = false;
      let output = "";
      try {
        await execFileAsync("bash", [SCRIPT], { timeout: 20_000 });
      } catch (err) {
        failed = true;
        const e = err as { code?: number; stdout?: string; stderr?: string };
        output = `${e.stdout ?? ""}${e.stderr ?? ""}`;
        expect(e.code).toBe(2);
      }
      expect(failed).toBe(true);
      expect(output).toContain("this check only makes sense on macOS");
    },
  );

  it("lists the same numbered sections in its header and its body", () => {
    // The header's list: `#   1. …`, `#   2. …`, … (continuation lines do
    // not match, so each entry is counted once).
    const headerNumbers = [...SOURCE.matchAll(/^#\s+(\d+)\.\s/gm)].map((m) => Number(m[1]));
    // The body's sections: `echo "=== 1. … ==="`.
    // Section 7 lives in a function (so --wrapper-only can run it alone),
    // defined above section 1 and indented, so the body's sections are
    // compared in numeric order; a number promised twice or never still shows.
    const bodyNumbers = [...SOURCE.matchAll(/^\s*echo "=== (\d+)\./gm)]
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);

    expect(headerNumbers.length).toBeGreaterThan(0);
    expect(bodyNumbers.length).toBeGreaterThan(0);
    // Same sections, same order — a header that promises a check the body
    // does not perform (or the other way round) is the drift this guards.
    expect(headerNumbers).toEqual(bodyNumbers);
  });

  it("never writes through a symlink when it creates the uname shim", () => {
    // The earlier version symlinked /usr/bin/uname into the sandbox and then
    // wrote the shim THROUGH that symlink, which macOS refuses (SIP) — so
    // the shim never existed and the check ran against the real platform.
    // The shim must be created as a real file, and the symlink it would
    // have been written through must be removed FIRST.
    const writes = SOURCE.match(/cat >"\$SBX_BIN\/uname"/g) ?? [];
    expect(writes.length).toBe(1);
    expect(SOURCE).toMatch(/rm -f "\$SBX_BIN\/uname"/);
    expect(SOURCE.indexOf('rm -f "$SBX_BIN/uname"')).toBeLessThan(
      SOURCE.indexOf('cat >"$SBX_BIN/uname"'),
    );
  });

  it("sandbox the installer: a temp HOME and a PATH without /bin", () => {
    // PATH="$SBX_BIN" alone is what makes launchctl (which lives in /bin)
    // genuinely unreachable — a PATH that still contained the real /bin
    // could never prove the refusal. The pre-fix shape was
    // PATH="$FAKEBIN:$PATH", and this assertion is that it is gone.
    const sandboxed = SOURCE.match(/PATH="\$SBX_BIN" HOME="\$SBX_HOME"/g) ?? [];
    // Both installer runs (the missing-launchctl one and the role-switch
    // one) must be sandboxed.
    expect(sandboxed.length).toBe(2);
    expect(SOURCE).not.toMatch(/PATH="\$SBX_BIN:\$PATH"/);
  });

  it("fails loudly when a binary the installer needs is missing", () => {
    // The sandbox used to skip a binary it could not resolve, which made the
    // role-switch check pass on the installer's DEFAULT role instead of on
    // the seeded .env (issue #1801) — the check could not fail. A missing
    // binary must now stop the script with a clear message.
    expect(SOURCE).toMatch(/the sandbox cannot run the installer/);
    // …and the binaries the installer reaches for before its role check
    // (grep | tail | cut) must all be in the sandbox.
    for (const cmd of ["grep", "tail", "cut"]) {
      expect(SOURCE).toMatch(new RegExp(`for cmd in [^\\n]*\\b${cmd}\\b`));
    }
  });

  it("seeds the role-switch check with the OPPOSITE role, so a broken parse cannot look like a refusal", () => {
    // The seeded .env says "agent" and the request is for "primary": if the
    // installer could not read the .env, it would fall back to its default
    // ("primary") and ACCEPT the request — so a broken parse shows up as a
    // failure instead of a pass.
    expect(SOURCE).toMatch(/MULLION_ROLE=agent/);
    expect(SOURCE).toMatch(/--role primary\s*\\?$/m);
    expect(SOURCE).toMatch(/MULLION_ROLE=agent" "\$ROLE_HOME\/\.env"/);
  });

  // Section 7 (issue #3784): an installed host's "Mullion Server.app",
  // reported through `macos-app-wrapper.sh check --json`. --wrapper-only runs
  // it alone, with `uname` shimmed to Darwin, codesign and ditto to the model
  // in test/helpers/macos-app-wrapper-shims.ts and a fake shipped launcher
  // (MULLION_LAUNCHER_DIR), so CI runs the real script.
  describe.skipIf(process.platform !== "linux")("the wrapper section (--wrapper-only)", () => {
    let tmp: string;
    let binDir: string;
    let home: string;
    let fakeHome: string;
    let node: string;
    let shipped: string;

    function writeNode(version: string): void {
      fs.writeFileSync(node, `#!/bin/sh\necho v${version}\n`);
      fs.chmodSync(node, 0o755);
    }

    function env(): NodeJS.ProcessEnv {
      return { PATH: pinnedPath(binDir), HOME: fakeHome, MULLION_LAUNCHER_DIR: shipped };
    }

    async function report(): Promise<{ code: number; out: string }> {
      try {
        const { stdout } = await execFileAsync("bash", [SCRIPT, "--wrapper-only", "--home", home], {
          env: env(),
        });
        return { code: 0, out: stdout };
      } catch (err) {
        const e = err as { code?: number; stdout?: string };
        return { code: e.code ?? -1, out: e.stdout ?? "" };
      }
    }

    function install(state: string, nodeBin: string): void {
      fs.writeFileSync(
        path.join(home, "install.json"),
        JSON.stringify({ role: "primary", macosAppWrapper: { state } }, null, 2) + "\n",
      );
      const dir = path.join(fakeHome, "Library", "LaunchAgents");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "com.mullion.primary.plist"),
        `<dict>\n  <key>MULLION_NODE_BIN</key>\n  <string>${nodeBin}</string>\n</dict>\n`,
      );
    }

    async function build(): Promise<void> {
      await execFileAsync(
        "bash",
        [
          fileURLToPath(new URL("../../scripts/macos-app-wrapper.sh", import.meta.url)),
          "build",
          "--home",
          home,
        ],
        { env: env() },
      );
    }

    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "launchd-check-wrapper-"));
      binDir = path.join(tmp, "bin");
      home = path.join(tmp, "mullion");
      fakeHome = path.join(tmp, "home");
      for (const dir of [binDir, home, fakeHome]) fs.mkdirSync(dir);
      fs.writeFileSync(
        path.join(binDir, "uname"),
        '#!/usr/bin/env bash\nif [ "$1" = "-s" ]; then echo Darwin; else echo Linux; fi\n',
      );
      fs.chmodSync(path.join(binDir, "uname"), 0o755);
      writeCodesignShim(binDir);
      writeDittoShim(binDir);
      shipped = path.join(tmp, "shipped");
      fs.mkdirSync(shipped);
      writeShippedLauncher(shipped);
      node = path.join(binDir, "node");
      writeNode("26.1.0");
    });

    afterEach(() => {
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it("passes a present, verified wrapper the job's plist runs", async () => {
      await build();
      install("active", path.join(home, WRAPPER_EXE));
      const { code, out } = await report();
      expect(out).toContain("PASS  the wrapper exists");
      expect(out).toContain("PASS  the wrapper's signature verifies");
      expect(out).toContain("PASS  the job's MULLION_NODE_BIN runs the wrapper");
      expect(out).not.toContain("WARN");
      expect(code).toBe(0);
    });

    it("fails a missing wrapper, a bad signature and a plist that runs plain node", async () => {
      install("active", node);
      let { code, out } = await report();
      expect(out).toContain("FAIL  the wrapper is missing");
      expect(out).toContain("FAIL  the job's MULLION_NODE_BIN does not run the wrapper");
      expect(code).toBe(1);

      await build();
      fs.appendFileSync(path.join(home, WRAPPER_EXE), "# tampered\n");
      ({ code, out } = await report());
      expect(out).toContain("FAIL  the wrapper's signature does not verify");
      expect(code).toBe(1);
    });

    it("warns, without failing, when the launcher is not the one this release ships", async () => {
      await build();
      install("active", path.join(home, WRAPPER_EXE));
      writeShippedLauncher(shipped, '# v2\nexec "$MULLION_REAL_NODE" "$@"');
      const { code, out } = await report();
      expect(out).toContain("WARN  the wrapper's launcher is outdated");
      expect(code).toBe(0);
    });

    it("does not warn when only node changed", async () => {
      await build();
      install("active", path.join(home, WRAPPER_EXE));
      writeNode("26.2.0");
      const { code, out } = await report();
      expect(out).not.toContain("WARN");
      expect(code).toBe(0);
    });

    it("exempts the opt-out and the fallback", async () => {
      for (const state of ["opt-out", "fallback"]) {
        install(state, node);
        const { code, out } = await report();
        expect(out).toContain(`SKIP  the install's wrapper state is '${state}'`);
        expect(out).not.toContain("FAIL");
        expect(code).toBe(0);
      }
    });
  });
});

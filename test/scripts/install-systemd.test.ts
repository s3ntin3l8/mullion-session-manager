// deploy/install.sh — systemd unit generation, the systemctl invocation
// sequence and skipping the unit installation.
// Split out of test/scripts/install.test.ts, whose header explains the
// sandbox every test here runs in (test/helpers/install-sandbox.ts).

import { describe, it, expect } from "vitest";
import path from "node:path";
import fs from "node:fs";
import {
  binDir,
  describeOnLinux,
  fakeHome,
  freshMullionHome,
  readSystemctlLog,
  runScript,
  skipDownload,
  useInstallSandbox,
  writeShim,
} from "../helpers/install-sandbox.js";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describeOnLinux("deploy/install.sh", () => {
  useInstallSandbox();

  describe("systemd unit generation", () => {
    it("substitutes every CHANGEME placeholder in the generated primary unit and links the CLI", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome, { withCli: true });
      await runScript(["--role", "primary", mullionHome]);

      const unitPath = path.join(fakeHome, ".config", "systemd", "user", "mullion.service");
      const unit = fs.readFileSync(unitPath, "utf8");
      const nonCommentLines = unit.split("\n").filter((line) => !line.trimStart().startsWith("#"));
      for (const line of nonCommentLines) {
        expect(line).not.toContain("CHANGEME");
      }

      const homeReal = fs.realpathSync(mullionHome);
      expect(unit).toMatch(
        new RegExp(`^WorkingDirectory=${escapeRegExp(path.join(homeReal, "current"))}$`, "m"),
      );
      expect(unit).toMatch(
        new RegExp(`^ExecStart=${escapeRegExp(path.join(binDir, "node"))} dist/server\\.js$`, "m"),
      );
      expect(unit).toMatch(
        new RegExp(`^EnvironmentFile=${escapeRegExp(path.join(homeReal, ".env"))}$`, "m"),
      );

      // The resource-priority settings reach the installed unit unchanged.
      for (const setting of ["CPUWeight=1000", "IOWeight=1000", "MemoryMax=8G"]) {
        expect(nonCommentLines).toContain(setting);
      }

      expect(fs.readlinkSync(path.join(mullionHome, "current"))).toBe(
        path.join(homeReal, "releases", "9.9.9"),
      );
      expect(fs.realpathSync(path.join(fakeHome, ".local", "bin", "mullion"))).toBe(
        fs.realpathSync(path.join(mullionHome, "releases", "9.9.9", "dist", "cli", "mullion.mjs")),
      );
      // Issue #2194 — install.json on Linux too, written atomically (no temp left).
      expect(JSON.parse(fs.readFileSync(path.join(mullionHome, "install.json"), "utf8"))).toEqual({
        role: "primary",
        version: "9.9.9",
        home: homeReal,
        envFile: `${homeReal}/.env`,
        logFile: `${homeReal}/logs/mullion.log`,
        service: "mullion.service",
        node: path.join(binDir, "node"),
        hostCli: [path.join(binDir, "node"), `${homeReal}/current/dist/cli/host.mjs`],
      });
      expect(fs.existsSync(path.join(mullionHome, "install.json.tmp"))).toBe(false);
    });

    it("substitutes every CHANGEME placeholder in the generated agent unit", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      await runScript(["--role", "agent", mullionHome], {
        env: {
          MULLION_AGENT_PROJECTS_ROOTS: "/srv/projects",
        },
      });

      const unitPath = path.join(fakeHome, ".config", "systemd", "user", "mullion-agent.service");
      const unit = fs.readFileSync(unitPath, "utf8");
      const nonCommentLines = unit.split("\n").filter((line) => !line.trimStart().startsWith("#"));
      for (const line of nonCommentLines) {
        expect(line).not.toContain("CHANGEME");
      }
      for (const setting of ["CPUWeight=1000", "IOWeight=1000", "MemoryMax=8G"]) {
        expect(nonCommentLines).toContain(setting);
      }
    });
  });

  describe("systemctl invocation sequence", () => {
    it("runs daemon-reload and enable --now for the primary unit", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      await runScript(["--role", "primary", mullionHome]);
      const log = readSystemctlLog();
      expect(log).toContainEqual("--user daemon-reload");
      expect(log.some((line) => line.includes("is-enabled mullion-agent.service"))).toBe(true);
      expect(log).toContainEqual("--user enable --now mullion.service");
    });

    it("disables the other role's unit when it reports active", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      // Overrides the default shim (which always reports is-enabled/
      // is-active as "not found") for this one test, to exercise the
      // disable-other-unit branch (deploy/install.sh's "Disabling
      // $OTHER_UNIT_NAME" step) specifically.
      writeShim(
        binDir,
        "systemctl",
        `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/systemctl.log"
case "$*" in
  *"is-active mullion-agent.service"*)
    exit 0
    ;;
  *is-enabled*|*is-active*)
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
`,
      );
      await runScript(["--role", "primary", mullionHome]);
      const log = readSystemctlLog();
      expect(log).toContainEqual("--user disable --now mullion-agent.service");
    });

    // Pre-seeds the OTHER role's systemd unit in the fake home, as an
    // earlier install of that role would have written it. Its
    // EnvironmentFile= says which install root the other unit belongs to
    // (issue #1800).
    function seedOtherSystemdUnit(unitName: string, otherHome: string): string {
      const dir = path.join(fakeHome, ".config", "systemd", "user");
      fs.mkdirSync(dir, { recursive: true });
      const p = path.join(dir, unitName);
      fs.writeFileSync(
        p,
        `[Unit]
Description=Mullion (other role)

[Service]
WorkingDirectory=${otherHome}/current
EnvironmentFile=${otherHome}/.env
`,
      );
      return p;
    }

    it("leaves the other role's unit enabled when it is installed in a DIFFERENT install root", async () => {
      // Issue #1800 — the systemd counterpart of the launchd scoping: two
      // roles in two install roots can coexist on one host.
      const mullionHome = freshMullionHome();
      const otherHome = freshMullionHome();
      skipDownload(mullionHome);
      seedOtherSystemdUnit("mullion-agent.service", otherHome);
      // The shim reports the other unit as active, so the teardown branch is
      // the one under test.
      writeShim(
        binDir,
        "systemctl",
        `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/systemctl.log"
case "$*" in
  *"is-active mullion-agent.service"*)
    exit 0
    ;;
  *is-enabled*|*is-active*)
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
`,
      );

      const { stdout } = await runScript(["--role", "primary", mullionHome]);

      const log = readSystemctlLog();
      expect(log).not.toContainEqual("--user disable --now mullion-agent.service");
      expect(stdout).toMatch(/Leaving mullion-agent\.service enabled/);
    });

    it("disables the other role's unit when it is installed in THIS install root", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      seedOtherSystemdUnit("mullion-agent.service", mullionHome);
      writeShim(
        binDir,
        "systemctl",
        `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/systemctl.log"
case "$*" in
  *"is-active mullion-agent.service"*)
    exit 0
    ;;
  *is-enabled*|*is-active*)
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
`,
      );

      await runScript(["--role", "primary", mullionHome]);

      const log = readSystemctlLog();
      expect(log).toContainEqual("--user disable --now mullion-agent.service");
    });

    it("reads the install root from the /.env line even when the unit carries a shared defaults file first", async () => {
      // A unit that ALSO points at a shared defaults file must not resolve
      // to THAT — the installer's own <root>/.env is what names the root,
      // whatever order the EnvironmentFile lines are in.
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const dir = path.join(fakeHome, ".config", "systemd", "user");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "mullion-agent.service"),
        `[Unit]
Description=Mullion (other role)

[Service]
EnvironmentFile=-/etc/default/mullion
EnvironmentFile=${mullionHome}/.env
WorkingDirectory=${mullionHome}/current
`,
      );
      writeShim(
        binDir,
        "systemctl",
        `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/systemctl.log"
case "$*" in
  *"is-active mullion-agent.service"*)
    exit 0
    ;;
  *is-enabled*|*is-active*)
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
`,
      );

      await runScript(["--role", "primary", mullionHome]);

      const log = readSystemctlLog();
      expect(log).toContainEqual("--user disable --now mullion-agent.service");
    });

    it("warns about a port collision on the systemd branch too", async () => {
      const mullionHome = freshMullionHome();
      const otherHome = freshMullionHome();
      skipDownload(mullionHome);
      seedOtherSystemdUnit("mullion-agent.service", otherHome);
      writeShim(
        binDir,
        "systemctl",
        `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/systemctl.log"
case "$*" in
  *"is-active mullion-agent.service"*)
    exit 0
    ;;
  *is-enabled*|*is-active*)
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
`,
      );

      const { stderr } = await runScript(["--role", "primary", mullionHome]);

      // Neither .env sets a PORT, so both roots would bind 3000.
      expect(stderr).toMatch(/BOTH bind port 3000/);
    });
  });

  describe("systemd unit installation skipping", () => {
    it("skips systemd installation and systemctl calls when --no-systemd is passed", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stdout } = await runScript(["--no-systemd", "--role", "primary", mullionHome]);
      expect(stdout).toMatch(/Skipping systemd user unit installation/);
      expect(readSystemctlLog()).toEqual([]);
      const unitPath = path.join(fakeHome, ".config", "systemd", "user", "mullion.service");
      expect(fs.existsSync(unitPath)).toBe(false);
    });

    it("skips systemd installation and systemctl calls when MULLION_SKIP_SYSTEMD=1 is set", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stdout } = await runScript(["--role", "primary", mullionHome], {
        env: { MULLION_SKIP_SYSTEMD: "1" },
      });
      expect(stdout).toMatch(/Skipping systemd user unit installation/);
      expect(readSystemctlLog()).toEqual([]);
      const unitPath = path.join(fakeHome, ".config", "systemd", "user", "mullion.service");
      expect(fs.existsSync(unitPath)).toBe(false);
    });
  });
});

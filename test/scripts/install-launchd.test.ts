// deploy/install.sh — the launchd launcher (scripts/run-with-env.sh) and the
// macOS launchd branch.
// Split out of test/scripts/install.test.ts, whose header explains the
// sandbox every test here runs in (test/helpers/install-sandbox.ts).

import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  baseEnv,
  binDir,
  describeOnLinux,
  fakeHome,
  freshMullionHome,
  runScript,
  skipDownload,
  useInstallSandbox,
  writeShim,
  execFileAsync,
} from "../helpers/install-sandbox.js";

const LAUNCHER_SCRIPT = fileURLToPath(new URL("../../scripts/run-with-env.sh", import.meta.url));

describeOnLinux("deploy/install.sh", () => {
  useInstallSandbox();

  describe("the launchd launcher (scripts/run-with-env.sh)", () => {
    it("PARSES the .env instead of executing it", async () => {
      // systemd's EnvironmentFile= parses KEY=VALUE literally; sourcing the
      // file would EXECUTE it — so `MULLION_AGENT_NAME=Studio Mac` would run
      // `Mac` and leave the variable unset, and a secret holding `$` or a
      // backtick would be expanded or executed. The launcher must behave
      // like EnvironmentFile=, not like `. .env`.
      const envFile = path.join(fakeHome, ".env");
      fs.writeFileSync(
        envFile,
        // The values are fixtures, not secrets — the point is that a value
        // with a space, and one holding `$` and a backtick, survive parsing.
        "MULLION_AGENT_NAME=Studio Mac\nMULLION_TOKEN='a$b`c`d'\n# a comment\n\n", // pragma: allowlist secret
      );
      const outFile = path.join(fakeHome, "env.out");
      writeShim(
        binDir,
        "fake-node",
        `#!/usr/bin/env bash
env > "$OUT"
`,
      );

      await execFileAsync("sh", [LAUNCHER_SCRIPT], {
        env: {
          ...baseEnv,
          HOME: fakeHome,
          MULLION_HOME: fakeHome,
          MULLION_NODE_BIN: path.join(binDir, "fake-node"),
          OUT: outFile,
        },
      });

      const printed = fs.readFileSync(outFile, "utf8");
      expect(printed).toMatch(/^MULLION_AGENT_NAME=Studio Mac$/m);
      expect(printed).toMatch(/^MULLION_TOKEN=a\$b`c`d$/m);
      // The comment line and the blank one are not variables.
      expect(printed).not.toMatch(/^# a comment$/m);
    });

    // The server rotates its own log (launchd never rotates StandardOutPath),
    // into a file that is NOT one of launchd's own out/err files.
    async function logFileSeenByServer(dotenv: string): Promise<string | undefined> {
      fs.writeFileSync(path.join(fakeHome, ".env"), dotenv);
      const outFile = path.join(fakeHome, "env.out");
      writeShim(binDir, "fake-node", `#!/usr/bin/env bash\nenv > "$OUT"\n`);
      await execFileAsync("sh", [LAUNCHER_SCRIPT], {
        env: {
          ...baseEnv,
          HOME: fakeHome,
          MULLION_HOME: fakeHome,
          MULLION_NODE_BIN: path.join(binDir, "fake-node"),
          OUT: outFile,
        },
      });
      return /^MULLION_LOG_FILE=(.*)$/m.exec(fs.readFileSync(outFile, "utf8"))?.[1];
    }

    it("points the server at a per-role rotated log, distinct from launchd's out/err files", async () => {
      expect(await logFileSeenByServer("")).toBe(
        path.join(fakeHome, "logs/com.mullion.primary.log"),
      );
      expect(await logFileSeenByServer("MULLION_ROLE=agent\n")).toBe(
        path.join(fakeHome, "logs/com.mullion.agent.log"),
      );
    });

    it("lets the .env override the log file, or turn it off with an empty value", async () => {
      expect(await logFileSeenByServer("MULLION_LOG_FILE=/var/log/m.log\n")).toBe("/var/log/m.log");
      expect(await logFileSeenByServer("MULLION_LOG_FILE=\n")).toBe("");
    });
  });

  // The macOS branch (issue #1718, roadmap 8.4). The platform detection goes
  // through `uname -s`, so a shimmed `uname` exercises the launchd branch on
  // a Linux runner — the same trick the systemctl shim plays for the
  // systemd branch. The shim is removed after each test, so the Linux tests
  // above still see the real platform.
  describe("macOS launchd branch", () => {
    function writeDarwinShim(): void {
      writeShim(
        binDir,
        "uname",
        `#!/usr/bin/env bash
if [ "$1" = "-s" ]; then echo Darwin; else echo Linux; fi
`,
      );
    }

    function readLaunchctlLog(): string[] {
      const p = path.join(binDir, "launchctl.log");
      if (!fs.existsSync(p)) return [];
      return fs
        .readFileSync(p, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0);
    }

    // Registers a label with the shimmed launchd, so `launchctl print` on it
    // reports it as still loaded — the state a re-install finds the job in.
    function seedLoadedLabel(label: string): void {
      fs.appendFileSync(path.join(binDir, "launchctl.loaded"), `${label}\n`);
    }

    afterEach(() => {
      fs.rmSync(path.join(binDir, "uname"), { force: true });
    });

    it("writes a launchd plist (not a systemd unit) with every CHANGEME substituted", async () => {
      writeDarwinShim();
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome, { withCli: true });
      await runScript(["--role", "primary", mullionHome]);

      // No systemd unit on darwin.
      expect(
        fs.existsSync(path.join(fakeHome, ".config", "systemd", "user", "mullion.service")),
      ).toBe(false);

      const plistPath = path.join(fakeHome, "Library", "LaunchAgents", "com.mullion.primary.plist");
      const plist = fs.readFileSync(plistPath, "utf8");
      // The plist's own header comment mentions the CHANGEME placeholders
      // (like the systemd unit's header comment mentions its own) — the
      // assertion is about the VALUES, so the comment is stripped first. The
      // comment is the file's FIRST element, so everything after its closing
      // "-->" is the part under test.
      const withoutComments = plist.slice(plist.indexOf("-->") + 3);
      expect(withoutComments).not.toContain("CHANGEME");

      const homeReal = fs.realpathSync(mullionHome);
      expect(plist).toContain(path.join(homeReal, "current"));
      expect(plist).toContain(path.join(binDir, "node"));
      expect(plist).toContain("com.mullion.primary");
      expect(plist).toContain("run-with-env.sh");
    });

    it("keeps the dtach masters alive across a restart (AbandonProcessGroup)", async () => {
      // Load-bearing: launchd otherwise SIGTERMs "all child processes of the
      // job" when the job stops, which would take every live dtach master —
      // and every live session — down with it on each app restart.
      writeDarwinShim();
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      await runScript(["--role", "primary", mullionHome]);
      const plist = fs.readFileSync(
        path.join(fakeHome, "Library", "LaunchAgents", "com.mullion.primary.plist"),
        "utf8",
      );
      expect(plist).toMatch(/<key>AbandonProcessGroup<\/key>\s*<true\/>/);
    });

    it("bootstraps and enables the job, and leaves the other role's job alone", async () => {
      writeDarwinShim();
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      await runScript(["--role", "primary", mullionHome]);
      const log = readLaunchctlLog();
      const domain = `gui/${process.getuid?.() ?? 501}`;
      expect(log.some((line) => line.startsWith(`bootstrap ${domain} `))).toBe(true);
      expect(log).toContainEqual(`enable ${domain}/com.mullion.primary`);
      // The other role's job was never loaded, so it is never booted out.
      // (This role's OWN label IS booted out first — that is what makes a
      // re-run work, since `launchctl bootstrap` refuses an already-loaded
      // label.)
      expect(
        log.some((line) => line.includes("bootout") && line.includes("com.mullion.agent")),
      ).toBe(false);
      // Issue #2194 — install.json on macOS too, naming the launchd label.
      const homeReal = fs.realpathSync(mullionHome);
      const info = JSON.parse(fs.readFileSync(path.join(mullionHome, "install.json"), "utf8"));
      expect(info).toMatchObject({
        role: "primary",
        version: "9.9.9",
        service: "com.mullion.primary",
        hostCli: [path.join(binDir, "node"), `${homeReal}/current/dist/cli/host.mjs`],
      });
      expect(info).not.toHaveProperty("taskName");
    });

    it("gives the job a PATH that can resolve dtach", async () => {
      // The app spawns `dtach` by bare name (and passes its inherited PATH
      // into every session), but a launchd job's default PATH is only
      // /usr/bin:/bin:/usr/sbin:/sbin — where a Homebrew dtach is not. The
      // install resolves dtach's real directory and writes it into the job.
      writeDarwinShim();
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      await runScript(["--role", "primary", mullionHome]);
      const plist = fs.readFileSync(
        path.join(fakeHome, "Library", "LaunchAgents", "com.mullion.primary.plist"),
        "utf8",
      );
      expect(plist).toMatch(/<key>PATH<\/key>/);
      expect(plist).toContain(binDir);
    });

    it("boots the label out before bootstrapping it, so a re-run works", async () => {
      // `launchctl bootstrap` refuses an already-loaded label ("Bootstrap
      // failed: 5: Input/output error"), so without this the second run
      // would abort — after the plist was already overwritten, leaving the
      // old definition loaded.
      writeDarwinShim();
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      await runScript(["--role", "primary", mullionHome]);
      const log = readLaunchctlLog();
      const domain = `gui/${process.getuid?.() ?? 501}`;
      const bootout = log.indexOf(`bootout ${domain}/com.mullion.primary`);
      const bootstrap = log.findIndex((line) => line.startsWith(`bootstrap ${domain} `));
      expect(bootout).toBeGreaterThanOrEqual(0);
      expect(bootstrap).toBeGreaterThan(bootout);
    });

    // Issue #1924 — the bootout is NOT enough on its own.
    //
    // `launchctl bootout` returns BEFORE launchd has finished unloading the
    // label, and `launchctl bootstrap` refuses a label that is still
    // registered. Measured on real hardware, the immediate re-bootstrap
    // failed about half the time — and because the abort happens after the
    // plist was overwritten and the running job booted out, the losing side
    // left the host with NO job loaded at all.
    it("waits for the label to be unloaded before bootstrapping it back", async () => {
      writeDarwinShim();
      // The label is registered (a re-install finds it that way) AND keeps
      // reporting itself as registered for 3 probes after the bootout —
      // launchd's own teardown, lagging the bootout's return.
      seedLoadedLabel("com.mullion.primary");
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stdout } = await runScript(["--role", "primary", mullionHome], {
        env: { LAUNCHCTL_TEST_LINGER: "3" },
      });
      expect(stdout).not.toMatch(/still registered/);

      const log = readLaunchctlLog();
      const domain = `gui/${process.getuid?.() ?? 501}`;
      const bootout = log.indexOf(`bootout ${domain}/com.mullion.primary`);
      const bootstrap = log.findIndex((line) => line.startsWith(`bootstrap ${domain} `));
      expect(bootout).toBeGreaterThanOrEqual(0);
      expect(bootstrap).toBeGreaterThan(bootout);
      // The probes came BETWEEN the bootout and the bootstrap: the installer
      // asked launchd whether the label was still there, and waited. (Only
      // the probes BEFORE the bootstrap count — the installer's own status
      // dump prints the label once more, after it.)
      const probes = log
        .slice(bootout, bootstrap)
        .filter((line) => line === `print ${domain}/com.mullion.primary`);
      expect(probes.length).toBeGreaterThanOrEqual(2);
    });

    it("fails loudly and does not bootstrap when the label never goes away", async () => {
      writeDarwinShim();
      seedLoadedLabel("com.mullion.primary");
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      // The label never finishes unloading. The bootstrap would be refused
      // with launchd's own opaque "Input/output error" — so the installer
      // must NOT attempt it, and must say what happened instead.
      const failure = await runScript(["--role", "primary", mullionHome], {
        env: { LAUNCHCTL_TEST_LINGER: "9999" },
      }).then(
        () => {
          throw new Error("expected the installer to fail");
        },
        (err: Error & { stdout?: string; stderr?: string }) => err,
      );
      expect(failure.stderr).toMatch(/still registered/);
      expect(failure.stderr).toMatch(/com\.mullion\.primary/);
      expect(failure.stderr).toMatch(/launchctl print/);
      expect(failure.stdout).not.toMatch(/==> Done\. Status:/);

      // And, the load-bearing part: no bootstrap was attempted at all, so
      // the host is not left in the state the race used to produce.
      const log = readLaunchctlLog();
      expect(log.some((line) => line.startsWith("bootstrap "))).toBe(false);
    });

    it("does not wait when the label was never loaded (a fresh install)", async () => {
      // A fresh install has no label to unload, so the wait must cost
      // nothing: the installer asks once, is told the label is not there,
      // and bootstraps immediately.
      writeDarwinShim();
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      await runScript(["--role", "primary", mullionHome]);
      const log = readLaunchctlLog();
      const domain = `gui/${process.getuid?.() ?? 501}`;
      const probes = log.filter((line) => line === `print ${domain}/com.mullion.primary`);
      expect(probes).toHaveLength(2); // the wait's probe, then the status dump
      const bootstrap = log.findIndex((line) => line.startsWith(`bootstrap ${domain} `));
      expect(bootstrap).toBeGreaterThan(log.indexOf(`print ${domain}/com.mullion.primary`));
    });

    it("boots out the other role's job when launchd reports it loaded", async () => {
      writeDarwinShim();
      // Registers the other role's label with the shimmed launchd, so the
      // bootout-the-other-role branch is exercised specifically.
      seedLoadedLabel("com.mullion.agent");
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      await runScript(["--role", "primary", mullionHome]);
      const log = readLaunchctlLog();
      const domain = `gui/${process.getuid?.() ?? 501}`;
      expect(log).toContainEqual(`bootout ${domain}/com.mullion.agent`);
    });

    // Pre-seeds the OTHER role's launchd job definition in the fake home, as
    // an earlier install of that role would have written it. Its
    // MULLION_HOME is what tells the installer which install root the other
    // job belongs to (issue #1800).
    function seedOtherLaunchdJob(label: string, otherHome: string): string {
      const dir = path.join(fakeHome, "Library", "LaunchAgents");
      fs.mkdirSync(dir, { recursive: true });
      const p = path.join(dir, `${label}.plist`);
      fs.writeFileSync(
        p,
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MULLION_HOME</key>
    <string>${otherHome}</string>
  </dict>
</dict>
</plist>
`,
      );
      return p;
    }

    // Every job reports as loaded, so the other-role teardown is the branch
    // under test. The shimmed launchd now models state rather than exit
    // codes, so "everything is loaded" means registering the label the
    // installer is about to install AND the one it tears down — the state a
    // host is in when BOTH roles are installed.
    function writeLoadedLaunchctlShim(): void {
      seedLoadedLabel("com.mullion.primary");
      seedLoadedLabel("com.mullion.agent");
    }

    // A stub for macOS's plutil — enough for the installer's plist reads
    // (`plutil -extract KEYPATH raw -o - FILE`). Linux CI has no plutil, so
    // without this stub the plutil branch of the installer is never run
    // there. The stub answers only the two key paths the installer uses, and
    // FAILS for any other: that is what proves the installer asks for the
    // NESTED key path (EnvironmentVariables.MULLION_HOME) rather than a
    // top-level one.
    function writePlutilStub(dir: string): void {
      writeShim(
        dir,
        "plutil",
        `#!/usr/bin/env bash
[ "$1" = "-extract" ] || exit 2
KEY="$2"
# The file is the LAST argument (plutil -extract KEY raw -o - FILE).
for last in "$@"; do FILE="$last"; done
[ -f "$FILE" ] || exit 1
case "$KEY" in
  "EnvironmentVariables.MULLION_HOME"|"WorkingDirectory") ;;
  *) echo "stub plutil: unexpected key path '$KEY'" >&2; exit 3 ;;
esac
LEAF="\${KEY##*.}"
sed -n "/<key>$LEAF<\\/key>/{n;s/.*<string>\\(.*\\)<\\/string>.*/\\1/p;}" "$FILE" | head -1
`,
      );
    }

    it("leaves the other role's job alone when it is installed in a DIFFERENT install root", async () => {
      // Issue #1800 — two roles in two install roots (two .env files, two
      // SESSIONS_DIRs, two ports) can coexist on one host. Booting the other
      // one out (and deleting its plist) would destroy a working, unrelated
      // deployment.
      writeDarwinShim();
      writeLoadedLaunchctlShim();
      const mullionHome = freshMullionHome();
      const otherHome = freshMullionHome();
      skipDownload(mullionHome);
      const otherPlist = seedOtherLaunchdJob("com.mullion.agent", otherHome);

      const { stdout, stderr } = await runScript(["--role", "primary", mullionHome]);

      const log = readLaunchctlLog();
      expect(
        log.some((line) => line.includes("bootout") && line.includes("com.mullion.agent")),
      ).toBe(false);
      // The other role's definition is left on disk.
      expect(fs.existsSync(otherPlist)).toBe(true);
      expect(stdout).toMatch(/Leaving com\.mullion\.agent alone/);
      // Neither .env sets a PORT, so both roots would bind 3000 — the
      // operator has to hear about it (one of the two would crash-loop).
      expect(stderr).toMatch(/BOTH bind port 3000/);
    });

    it("does not warn about a port collision when the other root binds a different port", async () => {
      writeDarwinShim();
      writeLoadedLaunchctlShim();
      const mullionHome = freshMullionHome();
      const otherHome = freshMullionHome();
      skipDownload(mullionHome);
      fs.writeFileSync(path.join(otherHome, ".env"), "PORT=4001\n");
      seedOtherLaunchdJob("com.mullion.agent", otherHome);

      const { stderr } = await runScript(["--role", "primary", mullionHome]);

      expect(stderr).not.toMatch(/BOTH bind port/);
    });

    it("reads a quoted PORT the way the installer reads a quoted MULLION_ROLE", async () => {
      // PORT="4001" must read as 4001 — the same trim the installer does for
      // MULLION_ROLE.
      //
      // BOTH roots carry the SAME quoted port, so the warning fires only if
      // the quote is stripped from BOTH sides: before the fix, one side read
      // "4001" with the quote still on it, the two differed, and no warning
      // printed at all — which is what made this case unable to fail.
      writeDarwinShim();
      writeLoadedLaunchctlShim();
      const mullionHome = freshMullionHome();
      const otherHome = freshMullionHome();
      skipDownload(mullionHome);
      // This root's own .env is left as-is by the installer.
      fs.writeFileSync(path.join(mullionHome, ".env"), 'PORT="4001"\n');
      fs.writeFileSync(path.join(otherHome, ".env"), 'PORT="4001"\n');
      seedOtherLaunchdJob("com.mullion.agent", otherHome);

      const { stderr } = await runScript(["--role", "primary", mullionHome]);

      expect(stderr).toMatch(/BOTH bind port 4001/);
      expect(stderr).not.toMatch(/4001"/);
    });

    it("still warns when a quoted PORT collides with this root's port", async () => {
      writeDarwinShim();
      writeLoadedLaunchctlShim();
      const mullionHome = freshMullionHome();
      const otherHome = freshMullionHome();
      skipDownload(mullionHome);
      fs.writeFileSync(path.join(otherHome, ".env"), 'PORT="3000"\n');
      seedOtherLaunchdJob("com.mullion.agent", otherHome);

      const { stderr } = await runScript(["--role", "primary", mullionHome]);

      expect(stderr).toMatch(/BOTH bind port 3000/);
    });

    it("boots the other role's job out when its root is this root spelled through a symlink", async () => {
      // The same directory reached by two paths is still the same install
      // root — a symlinked path must not read as "a different root" and skip
      // the teardown.
      writeDarwinShim();
      writeLoadedLaunchctlShim();
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const linked = path.join(os.tmpdir(), `mullion-link-${Date.now()}`);
      fs.symlinkSync(mullionHome, linked);
      try {
        const otherPlist = seedOtherLaunchdJob("com.mullion.agent", linked);

        await runScript(["--role", "primary", mullionHome]);

        const log = readLaunchctlLog();
        const domain = `gui/${process.getuid?.() ?? 501}`;
        expect(log).toContainEqual(`bootout ${domain}/com.mullion.agent`);
        expect(fs.existsSync(otherPlist)).toBe(false);
      } finally {
        fs.rmSync(linked, { force: true });
      }
    });

    it("boots the other role's job out when it is installed in THIS install root", async () => {
      writeDarwinShim();
      writeLoadedLaunchctlShim();
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const otherPlist = seedOtherLaunchdJob("com.mullion.agent", mullionHome);

      await runScript(["--role", "primary", mullionHome]);

      const log = readLaunchctlLog();
      const domain = `gui/${process.getuid?.() ?? 501}`;
      expect(log).toContainEqual(`bootout ${domain}/com.mullion.agent`);
      // Same install root, same .env, same PORT — the definition goes too.
      expect(fs.existsSync(otherPlist)).toBe(false);
    });

    it("warns on stderr, naming the plist, when removing the other role's plist fails", async () => {
      // A shim `rm` FIRST on PATH that fails (and unlinks nothing) for the
      // other role's plist only, delegating everything else to /bin/rm. The
      // file surviving alone is ambiguous ("never ran" vs "failed"); the
      // warning text is what proves the failure was reported.
      writeDarwinShim();
      writeLoadedLaunchctlShim();
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const otherPlist = seedOtherLaunchdJob("com.mullion.agent", mullionHome);
      const failDir = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-failrm-"));
      try {
        const shim = path.join(failDir, "rm");
        fs.writeFileSync(
          shim,
          `#!/bin/bash\nfor a in "$@"; do\n  if [ "$a" = "$FAIL_RM_PATH" ]; then exit 1; fi\ndone\nexec /bin/rm "$@"\n`,
          { mode: 0o755 },
        );

        const { stderr } = await runScript(["--role", "primary", mullionHome], {
          env: { PATH: `${failDir}:${baseEnv.PATH}`, FAIL_RM_PATH: otherPlist },
        });

        expect(fs.existsSync(otherPlist)).toBe(true);
        expect(stderr).toContain(`WARNING: failed to remove ${otherPlist}`);
      } finally {
        fs.rmSync(failDir, { recursive: true, force: true });
      }
    });

    it("boots the other role's job out when its install root cannot be determined", async () => {
      // No MULLION_HOME to read (an unreadable or pre-#1718 definition):
      // fail safe — tear it down, exactly as before the scoping.
      writeDarwinShim();
      writeLoadedLaunchctlShim();
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const otherPlist = path.join(fakeHome, "Library", "LaunchAgents", "com.mullion.agent.plist");
      fs.mkdirSync(path.dirname(otherPlist), { recursive: true });
      fs.writeFileSync(otherPlist, "<plist><dict></dict></plist>");

      await runScript(["--role", "primary", mullionHome]);

      const log = readLaunchctlLog();
      const domain = `gui/${process.getuid?.() ?? 501}`;
      expect(log).toContainEqual(`bootout ${domain}/com.mullion.agent`);
      expect(fs.existsSync(otherPlist)).toBe(false);
    });

    it("reads the other role's root through plutil (the path macOS actually takes)", async () => {
      // Linux CI has no plutil, so every other case here takes the sed
      // fallback. The stub proves the plutil branch works AND that the
      // installer asks for the NESTED key path.
      writeDarwinShim();
      writeLoadedLaunchctlShim();
      writePlutilStub(binDir);
      const mullionHome = freshMullionHome();
      const otherHome = freshMullionHome();
      skipDownload(mullionHome);
      const otherPlist = seedOtherLaunchdJob("com.mullion.agent", otherHome);

      const { stdout } = await runScript(["--role", "primary", mullionHome]);

      // The root was read (through plutil), so the other job was left alone.
      expect(stdout).toMatch(/Leaving com\.mullion\.agent alone/);
      expect(fs.existsSync(otherPlist)).toBe(true);
    });

    it("writes the agent plist for --role agent", async () => {
      writeDarwinShim();
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      await runScript(["--role", "agent", mullionHome], {
        env: {
          MULLION_AGENT_PROJECTS_ROOTS: "/srv/projects",
        },
      });
      const plistPath = path.join(fakeHome, "Library", "LaunchAgents", "com.mullion.agent.plist");
      const plist = fs.readFileSync(plistPath, "utf8");
      expect(plist.slice(plist.indexOf("-->") + 3)).not.toContain("CHANGEME");
      expect(plist).toContain("com.mullion.agent");
      expect(plist).toContain("<string>agent</string>");
    });
  });
});

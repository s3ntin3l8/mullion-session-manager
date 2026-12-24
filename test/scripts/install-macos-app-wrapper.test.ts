// deploy/install.sh's launchd branch runs the server from the fixed, prebuilt
// "Mullion Server.app" launcher (issues #3784, #4013). The sandbox is
// test/helpers/install-sandbox.ts's (its header and install.test.ts's explain
// it); `uname` is shimmed to Darwin, and codesign and ditto to
// test/helpers/macos-app-wrapper-shims.ts's model. The shipped bundle is a fake
// one there (the real one is a Mach-O binary), found through
// MULLION_LAUNCHER_DIR.
//
// The $MULLION_HOME here has no space in it; the bundle's own name does, which
// is the case the plist substitution has to survive.
import { it, expect, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  binDir,
  describeOnLinux,
  fakeHome,
  freshMullionHome,
  runScript,
  skipDownload,
  useInstallSandbox,
  writeShim,
} from "../helpers/install-sandbox.js";
import {
  OLD_WRAPPER_EXE,
  WRAPPER_DIR,
  WRAPPER_EXE,
  readCodesignLog,
  sealBundle,
  sha256File,
  writeCodesignShim,
  writeDittoShim,
  writeShippedLauncher,
} from "../helpers/macos-app-wrapper-shims.js";

const PLIST_TEMPLATE = fileURLToPath(
  new URL("../../deploy/launchd/com.mullion.primary.plist", import.meta.url),
);

describeOnLinux("deploy/install.sh — the macOS app wrapper", () => {
  useInstallSandbox();

  // PATH's node is a symlink into a "Cellar", the way Homebrew's is: the job
  // must be handed the symlink (MULLION_REAL_NODE), not the Cellar path.
  let cellarNode: string;
  let shipped: string;
  let launcher: ReturnType<typeof writeShippedLauncher>;

  beforeEach(() => {
    writeShim(
      binDir,
      "uname",
      '#!/usr/bin/env bash\nif [ "$1" = "-s" ]; then echo Darwin; elif [ "$1" = "-m" ]; then echo x86_64; else echo Linux; fi\n',
    );
    writeCodesignShim(binDir);
    writeDittoShim(binDir);
    const cellar = path.join(binDir, "Cellar");
    fs.mkdirSync(cellar);
    cellarNode = path.join(cellar, "node");
    fs.renameSync(path.join(binDir, "node"), cellarNode);
    fs.symlinkSync(cellarNode, path.join(binDir, "node"));
    shipped = fs.mkdtempSync(path.join(os.tmpdir(), "shipped-launcher-"));
    launcher = writeShippedLauncher(shipped);
  });

  function readPlist(): string {
    return fs.readFileSync(
      path.join(fakeHome, "Library", "LaunchAgents", "com.mullion.primary.plist"),
      "utf8",
    );
  }

  function plistValue(plist: string, key: string): string | undefined {
    return new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1];
  }

  function readInstallJson(home: string): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(path.join(home, "install.json"), "utf8")) as Record<
      string,
      unknown
    >;
  }

  async function install(home: string, env: Record<string, string> = {}) {
    return runScript(["--role", "primary", home], {
      env: { MULLION_LAUNCHER_DIR: shipped, ...env },
    });
  }

  const signings = () => readCodesignLog(binDir).filter((line) => line.startsWith("--force"));

  it("runs the job from the shipped launcher, handing it the unresolved node", async () => {
    const home = freshMullionHome();
    skipDownload(home);
    await install(home);

    const app = path.join(home, WRAPPER_DIR);
    // The shipped bundle, byte for byte; nothing was signed.
    const exe = path.join(home, WRAPPER_EXE);
    expect(fs.lstatSync(exe).isFile()).toBe(true);
    expect(sha256File(exe)).toBe(sha256File(launcher.exe));
    expect(signings()).toEqual([]);

    const plist = readPlist();
    expect(plistValue(plist, "MULLION_NODE_BIN")).toBe(exe);
    // The install's node as it was found on PATH: a symlink, not the Cellar
    // path a `brew upgrade` renames.
    expect(plistValue(plist, "MULLION_REAL_NODE")).toBe(path.join(binDir, "node"));
    expect(plistValue(plist, "PATH")?.split(":")).toContain(binDir);

    expect(readInstallJson(home).macosAppWrapper).toEqual({
      path: app,
      state: "active",
      nodeSource: path.join(binDir, "node"),
    });
    // `node` and `hostCli` stay on the real node.
    expect(readInstallJson(home).node).toBe(path.join(binDir, "node"));
  });

  it("leaves the wrapper alone on a re-run and after a node change, and replaces it only when the launcher changed", async () => {
    const home = freshMullionHome();
    skipDownload(home);
    await install(home);
    const exe = path.join(home, WRAPPER_EXE);
    const inode = fs.statSync(exe).ino;

    // Unchanged: the bundle is only verified (read-only), never re-signed or
    // copied again, since a new signature would drop the user's grant.
    await install(home);
    expect(signings()).toEqual([]);
    expect(fs.statSync(exe).ino).toBe(inode);

    // A new node build: nothing to do for the bundle.
    fs.copyFileSync(cellarNode, `${cellarNode}.new`);
    fs.appendFileSync(`${cellarNode}.new`, "\n");
    fs.renameSync(`${cellarNode}.new`, cellarNode);
    const same = await install(home);
    expect(`${same.stdout}${same.stderr}`).not.toContain("granted again");
    expect(fs.statSync(exe).ino).toBe(inode);

    // A different launcher in the release: replaced, with the grant warning.
    launcher = writeShippedLauncher(shipped, '# v2\nexec "$MULLION_REAL_NODE" "$@"');
    const { stdout, stderr } = await install(home);
    expect(`${stdout}${stderr}`).toContain('for "Mullion Server" must be granted again');
    expect(sha256File(exe)).toBe(sha256File(launcher.exe));
    expect(signings()).toEqual([]);
  });

  it("replaces an old-layout bundle, once", async () => {
    const home = freshMullionHome();
    skipDownload(home);
    const old = path.join(home, OLD_WRAPPER_EXE);
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, "#!/bin/sh\necho copy of node\n", { mode: 0o755 });
    sealBundle(path.join(home, WRAPPER_DIR));
    // The job still runs it: `build` alone refuses that, so the installer has
    // to say it rewrites the plist itself.
    const agents = path.join(fakeHome, "Library", "LaunchAgents");
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(
      path.join(agents, "com.mullion.primary.plist"),
      `<key>MULLION_NODE_BIN</key>\n<string>${old}</string>\n`,
    );

    const first = await install(home);
    expect(`${first.stdout}${first.stderr}`.match(/must be granted again/g)).toHaveLength(1);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(path.join(home, WRAPPER_EXE))).toBe(true);
    const second = await install(home);
    expect(`${second.stdout}${second.stderr}`).not.toContain("granted again");
  });

  it("falls back to the real node with a warning when the bundle cannot be verified, and still installs the job", async () => {
    const home = freshMullionHome();
    skipDownload(home);
    const { stderr } = await install(home, { CODESIGN_TEST_FAIL: "1" });

    expect(stderr).toMatch(/WARNING: could not install or start .*Mullion Server\.app/);
    expect(plistValue(readPlist(), "MULLION_NODE_BIN")).toBe(path.join(binDir, "node"));
    expect(fs.existsSync(path.join(home, WRAPPER_DIR))).toBe(false);
    const launchctl = fs.readFileSync(path.join(binDir, "launchctl.log"), "utf8");
    expect(launchctl).toMatch(/^bootstrap gui\/\d+ /m);
    expect(readInstallJson(home).macosAppWrapper).toEqual({
      path: path.join(home, WRAPPER_DIR),
      state: "fallback",
      nodeSource: null,
      reason: expect.stringContaining("codesign --verify"),
    });
  });

  it("keeps the job on node, and records why, when the launcher does not start", async () => {
    const home = freshMullionHome();
    skipDownload(home);
    writeShippedLauncher(shipped, 'echo "dyld: Library not loaded" >&2; exit 134');
    const { stderr } = await install(home);

    expect(stderr).toContain("dyld: Library not loaded");
    expect(stderr).toMatch(/WARNING: could not install or start .*Mullion Server\.app/);
    expect(plistValue(readPlist(), "MULLION_NODE_BIN")).toBe(path.join(binDir, "node"));
    expect(fs.existsSync(path.join(home, WRAPPER_DIR))).toBe(false);
    expect(readInstallJson(home).macosAppWrapper).toMatchObject({
      state: "fallback",
      nodeSource: null,
      reason: expect.stringContaining("dyld: Library not loaded"),
    });
  });

  it("writes today's plist exactly with MULLION_MACOS_APP_WRAPPER=0", async () => {
    const home = freshMullionHome();
    skipDownload(home);
    await install(home, { MULLION_MACOS_APP_WRAPPER: "0" });

    const nodePath = path.join(binDir, "node");
    const expected = fs
      .readFileSync(PLIST_TEMPLATE, "utf8")
      .replace("CHANGEME_LAUNCHER", `${home}/current/scripts/run-with-env.sh`)
      .replace("CHANGEME_PATH", `${binDir}:${binDir}:/usr/bin:/bin:/usr/sbin:/sbin`)
      .replace("CHANGEME_WORKING_DIRECTORY", `${home}/current`)
      .replace("CHANGEME_HOME", home)
      .replace("CHANGEME_NODE", nodePath)
      .replace("CHANGEME_REAL_NODE", nodePath)
      .replace("CHANGEME_LOG_DIR", `${home}/logs`)
      .replace("CHANGEME_LOG_DIR", `${home}/logs`);
    expect(readPlist()).toBe(expected);
    expect(readCodesignLog(binDir)).toEqual([]);
    expect(fs.existsSync(path.join(home, WRAPPER_DIR))).toBe(false);
    expect(readInstallJson(home).macosAppWrapper).toMatchObject({ state: "opt-out" });
  });

  it("keeps the recorded wrapper when a re-run leaves the job alone (--no-systemd)", async () => {
    const home = freshMullionHome();
    skipDownload(home);
    await install(home);
    const recorded = readInstallJson(home).macosAppWrapper;
    await runScript(["--role", "primary", "--no-systemd", home], {
      env: { MULLION_LAUNCHER_DIR: shipped },
    });
    expect(readInstallJson(home).macosAppWrapper).toEqual(recorded);
  });
});

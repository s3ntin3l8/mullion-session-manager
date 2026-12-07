// deploy/install.sh's launchd branch runs the server from the
// "Mullion Server.app" wrapper (issue #3784). The sandbox is
// test/helpers/install-sandbox.ts's (its header and install.test.ts's explain
// it); `uname` is shimmed to Darwin, and codesign to
// test/helpers/macos-app-wrapper-shims.ts's model of a signature.
//
// The $MULLION_HOME here has no space in it; the bundle's own name does, which
// is the case the plist substitution has to survive.
import { it, expect, beforeEach } from "vitest";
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
  WRAPPER_DIR,
  WRAPPER_EXE,
  readCodesignLog,
  sha256File,
  writeCodesignShim,
  writeOtoolShim,
} from "../helpers/macos-app-wrapper-shims.js";

const PLIST_TEMPLATE = fileURLToPath(
  new URL("../../deploy/launchd/com.mullion.primary.plist", import.meta.url),
);

describeOnLinux("deploy/install.sh — the macOS app wrapper", () => {
  useInstallSandbox();

  // PATH's node is a symlink into a "Cellar", the way Homebrew's is, so the
  // copy in the bundle can be told apart from a copied symlink.
  let cellarNode: string;

  beforeEach(() => {
    writeShim(
      binDir,
      "uname",
      '#!/usr/bin/env bash\nif [ "$1" = "-s" ]; then echo Darwin; else echo Linux; fi\n',
    );
    writeCodesignShim(binDir);
    const cellar = path.join(binDir, "Cellar");
    fs.mkdirSync(cellar);
    cellarNode = path.join(cellar, "node");
    fs.renameSync(path.join(binDir, "node"), cellarNode);
    fs.symlinkSync(cellarNode, path.join(binDir, "node"));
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
    return runScript(["--role", "primary", home], { env });
  }

  it("runs the job from a signed copy of the resolved node, keeping the real node on PATH", async () => {
    const home = freshMullionHome();
    skipDownload(home);
    await install(home);

    const app = path.join(home, WRAPPER_DIR);
    const info = fs.readFileSync(path.join(app, "Contents", "Info.plist"), "utf8");
    expect(info).toMatch(/<key>CFBundleName<\/key>\s*<string>Mullion Server<\/string>/);
    expect(info).toMatch(/<key>CFBundleDisplayName<\/key>\s*<string>Mullion Server<\/string>/);
    expect(info).toMatch(/<key>CFBundleIdentifier<\/key>\s*<string>com\.mullion\.server<\/string>/);
    expect(info).toMatch(/<key>CFBundleExecutable<\/key>\s*<string>mullion-node<\/string>/);
    expect(info).toMatch(/<key>CFBundlePackageType<\/key>\s*<string>APPL<\/string>/);
    expect(info).toMatch(/<key>LSUIElement<\/key>\s*<true\/>/);
    expect(info).toMatch(
      new RegExp(
        `<key>CFBundleShortVersionString</key>\\s*<string>${process.versions.node}</string>`,
      ),
    );
    expect(info).toMatch(/<key>MullionNodeSource<\/key>/);
    expect(info).toContain(`<string>${cellarNode}</string>`);

    // A regular file copied from the RESOLVED node, not the PATH symlink.
    const exe = path.join(home, WRAPPER_EXE);
    expect(fs.lstatSync(exe).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(exe).isFile()).toBe(true);
    expect(sha256File(exe)).toBe(sha256File(cellarNode));

    const plist = readPlist();
    expect(plistValue(plist, "MULLION_NODE_BIN")).toBe(exe);
    expect(plistValue(plist, "PATH")?.split(":")).toContain(binDir);

    expect(readInstallJson(home).macosAppWrapper).toEqual({
      path: app,
      state: "active",
      nodeSource: cellarNode,
      nodeSha256: sha256File(cellarNode),
    });
    // `node` and `hostCli` stay on the real node.
    expect(readInstallJson(home).node).toBe(path.join(binDir, "node"));
  });

  it("leaves an unchanged wrapper alone on a re-run, and rebuilds it when node changed", async () => {
    const home = freshMullionHome();
    skipDownload(home);
    await install(home);
    const signings = () => readCodesignLog(binDir).filter((line) => line.startsWith("--force"));
    expect(signings()).toHaveLength(1);

    // Unchanged node: the bundle is only verified (read-only), never re-signed,
    // since a new signature would drop the user's grant.
    await install(home);
    expect(signings()).toHaveLength(1);

    // A new node build: same binary plus one byte, so it still runs. Written
    // beside it and renamed over it, as an upgrade replaces a file: a node
    // the last run started may still have the old one open.
    fs.copyFileSync(cellarNode, `${cellarNode}.new`);
    fs.appendFileSync(`${cellarNode}.new`, "\n");
    fs.renameSync(`${cellarNode}.new`, cellarNode);
    const { stdout, stderr } = await install(home);
    expect(signings()).toHaveLength(2);
    expect(`${stdout}${stderr}`).toContain(
      'Node changed, so Full Disk Access (and any other privacy permission) for "Mullion Server" must be granted again',
    );
    expect(sha256File(path.join(home, WRAPPER_EXE))).toBe(sha256File(cellarNode));
    expect(readInstallJson(home).macosAppWrapper).toMatchObject({
      state: "active",
      nodeSha256: sha256File(cellarNode),
    });
  });

  it("falls back to the real node with a warning when codesign fails, and still installs the job", async () => {
    const home = freshMullionHome();
    skipDownload(home);
    const { stderr } = await install(home, { CODESIGN_TEST_FAIL: "1" });

    expect(stderr).toMatch(/WARNING: could not build or sign .*Mullion Server\.app/);
    expect(plistValue(readPlist(), "MULLION_NODE_BIN")).toBe(path.join(binDir, "node"));
    expect(fs.existsSync(path.join(home, WRAPPER_DIR))).toBe(false);
    const launchctl = fs.readFileSync(path.join(binDir, "launchctl.log"), "utf8");
    expect(launchctl).toMatch(/^bootstrap gui\/\d+ /m);
    expect(readInstallJson(home).macosAppWrapper).toEqual({
      path: path.join(home, WRAPPER_DIR),
      state: "fallback",
      nodeSource: null,
      nodeSha256: null,
    });
  });

  it("keeps the job on node, and records why, when node cannot run from the bundle", async () => {
    const home = freshMullionHome();
    skipDownload(home);
    writeOtoolShim(binDir, ["@rpath/libnode.147.dylib"]);
    const { stderr } = await install(home);

    expect(stderr).toContain("@rpath/libnode.147.dylib");
    expect(stderr).toMatch(/WARNING: could not build or sign .*Mullion Server\.app/);
    expect(plistValue(readPlist(), "MULLION_NODE_BIN")).toBe(path.join(binDir, "node"));
    expect(fs.existsSync(path.join(home, WRAPPER_DIR))).toBe(false);
    expect(readInstallJson(home).macosAppWrapper).toMatchObject({
      state: "fallback",
      nodeSource: null,
      reason: expect.stringContaining("@rpath/libnode.147.dylib"),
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
    await runScript(["--role", "primary", "--no-systemd", home]);
    expect(readInstallJson(home).macosAppWrapper).toEqual(recorded);
  });
});

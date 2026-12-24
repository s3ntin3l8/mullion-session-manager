// scripts/macos-app-wrapper.sh (issues #3784, #4013): `build` installs the
// shipped launcher bundle and `check --json` is the contract
// `mullion-host status --json` and the tray consume (#2194).
//
// The shipped bundle is a fake one (a shell-script launcher, since the real
// one is a Mach-O binary) and codesign and ditto are shims
// (test/helpers/macos-app-wrapper-shims.ts), so this runs without macOS in
// milliseconds. The installer's own use of the script is covered by
// test/scripts/install-macos-app-wrapper.test.ts.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  OLD_WRAPPER_EXE,
  WRAPPER_DIR,
  WRAPPER_EXE,
  fakeCdhash,
  readCodesignLog,
  sealBundle,
  sha256File,
  writeCodesignShim,
  writeDittoShim,
  writeShippedLauncher,
} from "../helpers/macos-app-wrapper-shims.js";
import { pinnedPath } from "../helpers/pinned-path.js";

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../../scripts/macos-app-wrapper.sh", import.meta.url));
const describeOffWindows = process.platform === "win32" ? describe.skip : describe;

describeOffWindows("scripts/macos-app-wrapper.sh", () => {
  let tmp: string;
  let binDir: string;
  let home: string;
  let fakeHome: string;
  let shipped: string;
  let cellarNode: string;
  let launcher: ReturnType<typeof writeShippedLauncher>;

  // A "node" that answers --version.
  function writeNode(version: string, file = cellarNode): void {
    fs.writeFileSync(file, `#!/bin/sh\necho v${version}\n`);
    fs.chmodSync(file, 0o755);
  }

  function run(args: string[], env: Record<string, string> = {}) {
    return execFileAsync("bash", [SCRIPT, ...args], {
      env: {
        PATH: pinnedPath(binDir),
        HOME: fakeHome,
        MULLION_LAUNCHER_DIR: shipped,
        ...env,
      },
    });
  }

  async function check(): Promise<Record<string, unknown>> {
    const { stdout } = await run(["check", "--json", "--home", home]);
    return JSON.parse(stdout) as Record<string, unknown>;
  }

  const signings = () => readCodesignLog(binDir).filter((line) => line.startsWith("--force"));
  const stagingDirs = () =>
    fs.readdirSync(home).filter((name) => name.startsWith(".mullion-server-app."));
  const installed = (...parts: string[]) => path.join(home, WRAPPER_DIR, ...parts);

  function writeInstallJson(state: string, role = "primary", extra: object = {}): void {
    fs.writeFileSync(
      path.join(home, "install.json"),
      JSON.stringify(
        { role, home, macosAppWrapper: { path: path.join(home, WRAPPER_DIR), state, ...extra } },
        null,
        2,
      ) + "\n",
    );
  }

  function writeJobPlist(nodeBin: string, realNode?: string, role = "primary"): void {
    const dir = path.join(fakeHome, "Library", "LaunchAgents");
    fs.mkdirSync(dir, { recursive: true });
    const real = realNode
      ? `\n    <key>MULLION_REAL_NODE</key>\n    <string>${realNode}</string>`
      : "";
    fs.writeFileSync(
      path.join(dir, `com.mullion.${role}.plist`),
      `<plist version="1.0">\n<dict>\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>MULLION_NODE_BIN</key>\n    <string>${nodeBin}</string>${real}\n  </dict>\n</dict>\n</plist>\n`,
    );
  }

  /** A bundle in the layout before #4013: a copy of node, signed. */
  function writeOldLayoutBundle(): void {
    const exe = path.join(home, OLD_WRAPPER_EXE);
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, "#!/bin/sh\necho old copy of node\n", { mode: 0o755 });
    fs.writeFileSync(path.join(home, WRAPPER_DIR, "Contents", "Info.plist"), "<plist/>\n");
    sealBundle(path.join(home, WRAPPER_DIR));
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "macos-app-wrapper-"));
    binDir = path.join(tmp, "bin");
    home = path.join(tmp, "mullion");
    fakeHome = path.join(tmp, "home");
    shipped = path.join(tmp, "release", "deploy", "macos");
    for (const dir of [binDir, home, fakeHome, shipped, path.join(tmp, "Cellar")]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    writeCodesignShim(binDir);
    writeDittoShim(binDir);
    launcher = writeShippedLauncher(shipped);
    // PATH's node is a symlink into a "Cellar", the way Homebrew's is.
    cellarNode = path.join(tmp, "Cellar", "node");
    writeNode("26.1.0");
    fs.symlinkSync(cellarNode, path.join(binDir, "node"));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("build", () => {
    it("installs the shipped bundle byte for byte, verified, without signing anything", async () => {
      const { stdout, stderr } = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(stdout)).toEqual({
        path: path.join(home, WRAPPER_DIR),
        state: "active",
        rebuilt: true,
        nodeSource: path.join(binDir, "node"),
      });
      expect(stderr).toContain("grant");
      expect(sha256File(installed("Contents", "MacOS", "mullion-server"))).toBe(
        sha256File(launcher.exe),
      );
      expect(fs.readFileSync(installed("Contents", "Info.plist"), "utf8")).toBe(
        fs.readFileSync(path.join(launcher.bundle, "Contents", "Info.plist"), "utf8"),
      );
      expect(fs.statSync(installed("Contents", "MacOS", "mullion-server")).mode & 0o111).not.toBe(
        0,
      );
      // The copy is verified, and nothing is ever signed.
      expect(signings()).toEqual([]);
      expect(readCodesignLog(binDir)).toEqual(
        expect.arrayContaining([expect.stringMatching(/^--verify --deep --strict /)]),
      );
      expect(stagingDirs()).toEqual([]);
      expect(await check()).toMatchObject({ exists: true, signatureValid: true, stale: false });
    });

    it("leaves a bundle with the shipped cdhash untouched: no copy, no re-sign", async () => {
      await run(["build", "--home", home]);
      const before = fs.statSync(installed());
      const exeBefore = fs.statSync(installed("Contents", "MacOS", "mullion-server"));
      const dittos = () =>
        fs.existsSync(path.join(binDir, "ditto.log"))
          ? fs.readFileSync(path.join(binDir, "ditto.log"), "utf8").trim().split("\n").length
          : 0;
      expect(dittos()).toBe(1);

      const again = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(again.stdout)).toMatchObject({ rebuilt: false });
      expect(again.stderr).not.toContain("granted again");
      expect(dittos()).toBe(1);
      expect(signings()).toEqual([]);
      const after = fs.statSync(installed());
      expect(after.ino).toBe(before.ino);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      expect(fs.statSync(installed("Contents", "MacOS", "mullion-server")).ino).toBe(exeBefore.ino);
    });

    it("does not care which node is wrapped: a node upgrade leaves the bundle alone", async () => {
      await run(["build", "--home", home]);
      writeNode("26.2.0");
      const again = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(again.stdout)).toMatchObject({ rebuilt: false });
      expect(await check()).toMatchObject({ stale: false });
    });

    it("replaces a bundle whose launcher is not the shipped one, and says to grant again", async () => {
      await run(["build", "--home", home]);
      const oldCdhash = fakeCdhash(installed("Contents", "MacOS", "mullion-server"));
      launcher = writeShippedLauncher(
        shipped,
        '# a newer launcher\nexec "$MULLION_REAL_NODE" "$@"',
      );
      expect(await check()).toMatchObject({ stale: true });

      const { stdout, stderr } = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(stdout)).toMatchObject({ rebuilt: true });
      expect(stderr).toContain("launcher");
      expect(stderr).toContain("must be granted again");
      expect(fakeCdhash(installed("Contents", "MacOS", "mullion-server"))).toBe(launcher.cdhash);
      expect(launcher.cdhash).not.toBe(oldCdhash);
      expect(signings()).toEqual([]);
      expect(await check()).toMatchObject({ stale: false });
    });

    it("replaces an old-layout bundle (a copy of node), printing the grant-again message once", async () => {
      writeOldLayoutBundle();
      const { stdout, stderr } = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(stdout)).toMatchObject({ rebuilt: true });
      expect(stderr.match(/must be granted again/g)).toHaveLength(1);
      expect(stderr).toContain("old layout");
      expect(fs.existsSync(installed("Contents", "MacOS", "mullion-node"))).toBe(false);
      expect(fs.existsSync(installed("Contents", "MacOS", "mullion-server"))).toBe(true);
      expect(stagingDirs()).toEqual([]);

      // And only once: the next run finds the shipped launcher.
      const again = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(again.stdout)).toMatchObject({ rebuilt: false });
      expect(again.stderr).not.toContain("granted again");
    });

    it.each([
      ["its executable no longer matches its signature", "exe"],
      ["its signature is gone", "seal"],
    ])("replaces a bundle when %s", async (_label, damage) => {
      // `build` repairs exactly what `check` reports as broken: whatever
      // fails `codesign --verify`.
      await run(["build", "--home", home]);
      if (damage === "exe") {
        fs.appendFileSync(installed("Contents", "MacOS", "mullion-server"), "# tampered\n");
      } else {
        fs.rmSync(installed("Contents", "_CodeSignature"), { recursive: true });
      }
      expect(await check()).toMatchObject({ signatureValid: false });

      const { stdout, stderr } = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(stdout)).toMatchObject({ rebuilt: true });
      expect(stderr).toContain("must be granted again");
      expect(await check()).toMatchObject({ exists: true, signatureValid: true, stale: false });
      expect(signings()).toEqual([]);
    });

    it("keeps an active install.json's nodeSource in step, and drops the retired hash", async () => {
      // install.json is edited by the node being wrapped, so this one needs a
      // real node.
      const real = process.execPath;
      writeInstallJson("active", "primary", { nodeSource: "/old/node", nodeSha256: "ab" });
      await run(["build", "--home", home, "--node", real]);
      const info = JSON.parse(fs.readFileSync(path.join(home, "install.json"), "utf8"));
      expect(info.macosAppWrapper).toEqual({
        path: path.join(home, WRAPPER_DIR),
        state: "active",
        nodeSource: real,
      });
    });

    it("smoke-tests the staged copy with MULLION_REAL_NODE and refuses a launcher that does not start", async () => {
      launcher = writeShippedLauncher(shipped, 'echo "dyld: broken" >&2; exit 134');
      const err = await run(["build", "--json", "--home", home]).catch((e) => e);
      expect(err).toMatchObject({ code: 3 });
      expect(err.stderr).toContain("does not start");
      const out = JSON.parse(err.stdout);
      expect(out).toMatchObject({ state: "fallback", rebuilt: false });
      expect(out.reason).toContain("dyld: broken");
      expect(fs.existsSync(installed())).toBe(false);
      expect(stagingDirs()).toEqual([]);
    });

    it("refuses a launcher that does not run the node it was given", async () => {
      launcher = writeShippedLauncher(shipped, "echo v0.0.0");
      const err = await run(["build", "--json", "--home", home]).catch((e) => e);
      expect(err).toMatchObject({ code: 3 });
      expect(JSON.parse(err.stdout).reason).toContain("reports node version v0.0.0, not v26.1.0");
      expect(fs.existsSync(installed())).toBe(false);
    });

    it("leaves a working bundle in place when the new launcher does not start", async () => {
      await run(["build", "--home", home]);
      const before = sha256File(installed("Contents", "MacOS", "mullion-server"));
      writeShippedLauncher(shipped, "exit 134");
      await expect(run(["build", "--home", home])).rejects.toMatchObject({ code: 3 });
      expect(sha256File(installed("Contents", "MacOS", "mullion-server"))).toBe(before);
      expect(stagingDirs()).toEqual([]);
    });

    it("refuses a shipped bundle whose cdhash is not the recorded one", async () => {
      fs.writeFileSync(
        path.join(shipped, "launcher.cdhash"),
        `arm64=${"0".repeat(40)}\nx86_64=${"0".repeat(40)}\n`,
      );
      const err = await run(["build", "--json", "--home", home]).catch((e) => e);
      expect(err).toMatchObject({ code: 3 });
      expect(JSON.parse(err.stdout).reason).toContain("not the");
      expect(fs.existsSync(installed())).toBe(false);
    });

    it("refuses a shipped bundle that does not verify", async () => {
      fs.rmSync(path.join(launcher.bundle, "Contents", "_CodeSignature"), { recursive: true });
      const err = await run(["build", "--json", "--home", home]).catch((e) => e);
      expect(err).toMatchObject({ code: 3 });
      expect(JSON.parse(err.stdout).reason).toContain("does not pass codesign --verify");
      expect(fs.existsSync(installed())).toBe(false);
    });

    it("fails without touching an existing bundle when codesign fails", async () => {
      await run(["build", "--home", home]);
      const before = sha256File(installed("Contents", "MacOS", "mullion-server"));
      writeShippedLauncher(shipped, '# newer\nexec "$MULLION_REAL_NODE" "$@"');
      await expect(
        run(["build", "--home", home], { CODESIGN_TEST_FAIL: "1" }),
      ).rejects.toMatchObject({ code: 3 });
      expect(sha256File(installed("Contents", "MacOS", "mullion-server"))).toBe(before);
      expect(stagingDirs()).toEqual([]);
    });

    // A host's own /usr/bin/codesign cannot be taken off the pinned PATH.
    it.skipIf(process.platform === "darwin")(
      "refuses before copying anything when there is no codesign",
      async () => {
        fs.rmSync(path.join(binDir, "codesign"));
        await expect(run(["build", "--home", home])).rejects.toMatchObject({
          stderr: expect.stringContaining("codesign not found"),
        });
        expect(fs.existsSync(installed())).toBe(false);
      },
    );

    it("refuses when the release ships no launcher bundle", async () => {
      fs.rmSync(launcher.bundle, { recursive: true });
      await expect(run(["build", "--home", home])).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("ships no launcher bundle"),
      });
    });

    it("takes the cdhash for the host's architecture, or a bare line for any", async () => {
      const arch = ["arm64", "aarch64"].includes(os.arch()) ? "x86_64" : "arm64";
      // The OTHER architecture's line is wrong; only the host's counts.
      fs.writeFileSync(
        path.join(shipped, "launcher.cdhash"),
        `${arch}=${"0".repeat(40)}\n${os.arch() === "x64" ? "x86_64" : "arm64"}=${launcher.cdhash}\n`,
      );
      expect(JSON.parse((await run(["build", "--json", "--home", home])).stdout)).toMatchObject({
        rebuilt: true,
      });
      fs.rmSync(installed(), { recursive: true });
      fs.writeFileSync(path.join(shipped, "launcher.cdhash"), `${launcher.cdhash}\n`);
      expect(JSON.parse((await run(["build", "--json", "--home", home])).stdout)).toMatchObject({
        rebuilt: true,
      });
    });

    it("refuses a node that is not an executable file", async () => {
      await expect(
        run(["build", "--home", home, "--node", path.join(tmp, "no-such-node")]),
      ).rejects.toMatchObject({ stderr: expect.stringContaining("is not an executable file") });
    });
  });

  describe("check --json", () => {
    it("reports a fresh, active wrapper, with the node the launcher will start", async () => {
      await run(["build", "--home", home]);
      writeInstallJson("active");
      writeJobPlist(path.join(home, WRAPPER_EXE), cellarNode);
      expect(await check()).toEqual({
        exists: true,
        signatureValid: true,
        plistPointsAtWrapper: true,
        state: "active",
        nodeSource: cellarNode,
        currentNode: path.join(binDir, "node"),
        stale: false,
        oldLayout: false,
      });
    });

    it("resolves nodeSource by the launcher's rule: the plist's node if it is executable, else null here", async () => {
      await run(["build", "--home", home]);
      writeInstallJson("active");
      // A node path in the plist that does not exist, and (on this host) no
      // /opt/homebrew or /usr/local node to fall back to, is "none found".
      writeJobPlist(path.join(home, WRAPPER_EXE), path.join(tmp, "gone", "node"));
      const { nodeSource } = await check();
      expect([null, "/opt/homebrew/bin/node", "/usr/local/bin/node"]).toContain(nodeSource);
      // A symlink is not resolved.
      writeJobPlist(path.join(home, WRAPPER_EXE), path.join(binDir, "node"));
      expect(await check()).toMatchObject({ nodeSource: path.join(binDir, "node") });
    });

    it("reports a stale wrapper once the shipped launcher is not the installed one", async () => {
      await run(["build", "--home", home]);
      writeInstallJson("active");
      writeJobPlist(path.join(home, WRAPPER_EXE), cellarNode);
      writeShippedLauncher(shipped, '# newer\nexec "$MULLION_REAL_NODE" "$@"');
      expect(await check()).toMatchObject({ exists: true, signatureValid: true, stale: true });
    });

    it("reports an intact old-layout bundle as such, not just as missing", async () => {
      writeOldLayoutBundle();
      writeJobPlist(path.join(home, OLD_WRAPPER_EXE));
      expect(await check()).toMatchObject({
        exists: false,
        stale: false,
        oldLayout: true,
        state: "active",
        plistPointsAtWrapper: false,
      });
    });

    it("does not call a damaged old-layout bundle, a new or a missing one old-layout", async () => {
      expect(await check()).toMatchObject({ exists: false, oldLayout: false });
      writeOldLayoutBundle();
      fs.appendFileSync(path.join(home, OLD_WRAPPER_EXE), "# tampered\n");
      expect(await check()).toMatchObject({ exists: false, oldLayout: false });
      fs.rmSync(installed(), { recursive: true });
      await run(["build", "--home", home]);
      expect(await check()).toMatchObject({ exists: true, oldLayout: false });
      fs.appendFileSync(installed("Contents", "MacOS", "mullion-server"), "# tampered\n");
      expect(await check()).toMatchObject({ signatureValid: false, oldLayout: false });
    });

    it("is not stale just because node changed", async () => {
      await run(["build", "--home", home]);
      writeNode("26.9.0");
      expect(await check()).toMatchObject({ stale: false });
    });

    it("reports a missing wrapper, with the state the install recorded", async () => {
      writeInstallJson("active", "agent");
      writeJobPlist(path.join(home, WRAPPER_EXE), cellarNode, "agent");
      expect(await check()).toEqual({
        exists: false,
        signatureValid: false,
        plistPointsAtWrapper: true,
        state: "active",
        nodeSource: cellarNode,
        currentNode: path.join(binDir, "node"),
        stale: false,
        oldLayout: false,
      });
    });

    it("reports a bad signature", async () => {
      await run(["build", "--home", home]);
      writeInstallJson("active");
      fs.appendFileSync(installed("Contents", "MacOS", "mullion-server"), "# tampered\n");
      expect(await check()).toMatchObject({ exists: true, signatureValid: false });
    });

    it("reports the opt-out and fallback states, and a plist running plain node", async () => {
      writeInstallJson("fallback");
      writeJobPlist(cellarNode);
      expect(await check()).toMatchObject({ state: "fallback", plistPointsAtWrapper: false });
      writeInstallJson("opt-out");
      expect(await check()).toMatchObject({ state: "opt-out" });
    });

    it("derives the state for an install that recorded none", async () => {
      expect(await check()).toMatchObject({ state: "opt-out", exists: false });
      await run(["build", "--home", home]);
      expect(await check()).toMatchObject({ state: "fallback" });
      writeJobPlist(path.join(home, WRAPPER_EXE));
      expect(await check()).toMatchObject({ state: "active" });
    });

    it("keeps exactly the contract's key set", async () => {
      expect(Object.keys(await check()).sort()).toEqual(
        [
          "currentNode",
          "exists",
          "nodeSource",
          "oldLayout",
          "plistPointsAtWrapper",
          "signatureValid",
          "stale",
          "state",
        ].sort(),
      );
    });
  });

  describe("build over an old-layout bundle", () => {
    beforeEach(() => {
      writeOldLayoutBundle();
    });

    it("refuses while the job's plist still runs it, naming migrate", async () => {
      writeJobPlist(path.join(home, OLD_WRAPPER_EXE));
      await expect(run(["build", "--home", home])).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("macos-app-wrapper.sh migrate"),
      });
      expect(fs.existsSync(path.join(home, OLD_WRAPPER_EXE))).toBe(true);
      expect(stagingDirs()).toEqual([]);
    });

    it("goes ahead with the installer's --rewrites-plist", async () => {
      writeJobPlist(path.join(home, OLD_WRAPPER_EXE));
      const { stdout } = await run(["build", "--json", "--rewrites-plist", "--home", home]);
      expect(JSON.parse(stdout)).toMatchObject({ rebuilt: true });
      expect(fs.existsSync(installed("Contents", "MacOS", "mullion-server"))).toBe(true);
    });
  });

  describe("migrate", () => {
    // migrate rewrites the plist with the node it names, so it has to be a
    // real one (the one running this test).
    const realNode = process.execPath;
    const plistPath = () =>
      path.join(fakeHome, "Library", "LaunchAgents", "com.mullion.primary.plist");
    const readPlist = () => fs.readFileSync(plistPath(), "utf8");
    const backups = () =>
      fs.readdirSync(home).filter((name) => name.startsWith(".mullion-wrapper-migrate."));

    function writeInstall(node: string, state = "active"): void {
      fs.writeFileSync(
        path.join(home, "install.json"),
        JSON.stringify(
          {
            role: "primary",
            node,
            macosAppWrapper: { path: path.join(home, WRAPPER_DIR), state },
          },
          null,
          2,
        ) + "\n",
      );
    }

    async function migrate(): Promise<Record<string, unknown>> {
      const { stdout } = await run(["migrate", "--json", "--home", home]);
      return JSON.parse(stdout) as Record<string, unknown>;
    }

    // Everything under the bundle, and the plist, as bytes.
    function snapshot(): Record<string, string> {
      const files: Record<string, string> = { plist: readPlist() };
      for (const name of fs.readdirSync(installed(), { recursive: true }) as string[]) {
        const file = installed(name);
        if (fs.statSync(file).isFile()) files[name] = sha256File(file);
      }
      return files;
    }

    it.each([
      ["with a MULLION_REAL_NODE to replace", "/somewhere/else/node"],
      ["without a MULLION_REAL_NODE", undefined],
    ])("moves an old-layout install to the launcher, %s", async (_label, previous) => {
      writeOldLayoutBundle();
      writeInstall(realNode);
      writeJobPlist(path.join(home, OLD_WRAPPER_EXE), previous);
      const before = readPlist();

      const { stdout, stderr } = await run(["migrate", "--json", "--home", home]);
      expect(JSON.parse(stdout)).toEqual({ migrated: true, plist: plistPath() });
      expect(stderr.match(/must be granted again/g)).toHaveLength(1);
      expect(fs.existsSync(path.join(home, OLD_WRAPPER_EXE))).toBe(false);
      expect(await check()).toMatchObject({ exists: true, signatureValid: true, oldLayout: false });

      // Only the two keys differ.
      const after = readPlist();
      writeJobPlist(path.join(home, WRAPPER_EXE), realNode);
      expect(after).toBe(readPlist());
      expect(after).not.toBe(before);
      expect(backups()).toEqual([]);

      fs.writeFileSync(plistPath(), after);
      expect(await migrate()).toMatchObject({ migrated: false });
    });

    it("fixes a plist that still names the old executable after the bundle was replaced", async () => {
      await run(["build", "--home", home]);
      writeInstall(realNode);
      writeJobPlist(path.join(home, OLD_WRAPPER_EXE));
      expect(await migrate()).toMatchObject({ migrated: true });
      expect(readPlist()).toContain(`<string>${path.join(home, WRAPPER_EXE)}</string>`);
    });

    it.each(["opt-out", "fallback"])("is a no-op for a wrapper in state %s", async (state) => {
      writeOldLayoutBundle();
      writeInstall(realNode, state);
      writeJobPlist(path.join(home, OLD_WRAPPER_EXE));
      const before = snapshot();
      expect(await migrate()).toMatchObject({ migrated: false });
      expect(snapshot()).toEqual(before);
    });

    it("is a no-op for an install already on the launcher", async () => {
      await run(["build", "--home", home]);
      writeInstall(realNode);
      writeJobPlist(path.join(home, WRAPPER_EXE), cellarNode);
      const before = snapshot();
      expect(await migrate()).toMatchObject({ migrated: false });
      expect(snapshot()).toEqual(before);
    });

    it.each([
      ["the bundle's own copy of node", () => path.join(home, OLD_WRAPPER_EXE)],
      ["the launcher", () => path.join(home, WRAPPER_EXE)],
      ["a node inside another app", () => "/Applications/X.app/Contents/MacOS/node"],
      ["a symlink to the bundle's copy", () => path.join(tmp, "link-node")],
      ["a node that is gone", () => path.join(tmp, "gone", "node")],
      ["nothing", () => ""],
    ])("never writes %s into MULLION_REAL_NODE", async (_label, node) => {
      writeOldLayoutBundle();
      fs.symlinkSync(path.join(home, OLD_WRAPPER_EXE), path.join(tmp, "link-node"));
      writeInstall(node());
      writeJobPlist(path.join(home, OLD_WRAPPER_EXE));
      const before = snapshot();
      await expect(run(["migrate", "--home", home])).rejects.toMatchObject({ code: 1 });
      expect(snapshot()).toEqual(before);
    });

    it("leaves bundle and plist as they were when the launcher does not start", async () => {
      writeOldLayoutBundle();
      writeInstall(realNode);
      writeJobPlist(path.join(home, OLD_WRAPPER_EXE));
      writeShippedLauncher(shipped, "exit 134");
      const before = snapshot();
      await expect(run(["migrate", "--home", home])).rejects.toMatchObject({ code: 1 });
      expect(snapshot()).toEqual(before);
      expect(backups()).toEqual([]);
    });

    // A cp that runs out of room on one backup, leaving part of it behind.
    it.each([
      ["bundle", "-Rp", "*.app", `mkdir -p "$3"`],
      ["plist", "-p", "job.plist", `echo partial > "$3"`],
    ])(
      "touches neither when backing up the %s fails partway",
      async (_label, flag, dest, partial) => {
        writeOldLayoutBundle();
        writeInstall(realNode);
        writeJobPlist(path.join(home, OLD_WRAPPER_EXE));
        const before = snapshot();
        fs.writeFileSync(
          path.join(binDir, "cp"),
          `#!/bin/bash\nif [[ "$1" == ${flag} && "$3" == */.mullion-wrapper-migrate.*/${dest} ]]; then\n  ${partial}\n  exit 1\nfi\nexec /bin/cp "$@"\n`,
          { mode: 0o755 },
        );
        await expect(run(["migrate", "--home", home])).rejects.toMatchObject({
          stderr: expect.stringContaining("cannot back up"),
        });
        expect(snapshot()).toEqual(before);
        expect(backups()).toEqual([]);
      },
    );

    it("restores the replaced bundle and the plist when the rewrite fails", async () => {
      // Passes the smoke test, then fails to edit the plist.
      const node = path.join(tmp, "Cellar", "no-eval-node");
      fs.writeFileSync(node, '#!/bin/sh\n[ "$1" = "-e" ] && exit 1\necho v1.0.0\n', {
        mode: 0o755,
      });
      writeOldLayoutBundle();
      writeInstall(node);
      writeJobPlist(path.join(home, OLD_WRAPPER_EXE));
      const before = snapshot();
      await expect(run(["migrate", "--home", home])).rejects.toMatchObject({
        stderr: expect.stringContaining("could not rewrite"),
      });
      expect(snapshot()).toEqual(before);
      expect(backups()).toEqual([]);
      expect(fs.readdirSync(path.dirname(plistPath()))).toEqual(["com.mullion.primary.plist"]);
    });
  });
});

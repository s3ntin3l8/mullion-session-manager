// scripts/macos-app-wrapper.sh (issue #3784): `build` and the `check --json`
// contract `mullion-host status --json` and the tray consume (#2194).
//
// The node it wraps is a tiny shell script here (it only has to answer
// `--version` and be hashed), and codesign is a shim
// (test/helpers/macos-app-wrapper-shims.ts), so this runs on Linux in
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
  WRAPPER_DIR,
  WRAPPER_EXE,
  brokenWhenBundledNode,
  readCodesignLog,
  sha256File,
  writeCodesignShim,
  writeIconShims,
  writeInstallNameToolShim,
  writeOtoolShim,
} from "../helpers/macos-app-wrapper-shims.js";
import { pinnedPath } from "../helpers/pinned-path.js";

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../../scripts/macos-app-wrapper.sh", import.meta.url));
const describeOnLinux = process.platform === "linux" ? describe : describe.skip;

describeOnLinux("scripts/macos-app-wrapper.sh", () => {
  let tmp: string;
  let binDir: string;
  let home: string;
  let fakeHome: string;
  let cellarNode: string;

  // A "node" that answers --version; its content is what gets hashed.
  function writeNode(version: string): void {
    fs.writeFileSync(cellarNode, `#!/bin/sh\necho v${version}\n`);
    fs.chmodSync(cellarNode, 0o755);
  }

  function run(args: string[], env: Record<string, string> = {}) {
    return execFileAsync("bash", [SCRIPT, ...args], {
      env: { PATH: pinnedPath(binDir), HOME: fakeHome, ...env },
    });
  }

  async function check(): Promise<Record<string, unknown>> {
    const { stdout } = await run(["check", "--json", "--home", home]);
    return JSON.parse(stdout) as Record<string, unknown>;
  }

  function writeInstallJson(state: string, role = "primary"): void {
    fs.writeFileSync(
      path.join(home, "install.json"),
      JSON.stringify(
        { role, home, macosAppWrapper: { path: path.join(home, WRAPPER_DIR), state } },
        null,
        2,
      ) + "\n",
    );
  }

  function writeJobPlist(nodeBin: string, role = "primary"): void {
    const dir = path.join(fakeHome, "Library", "LaunchAgents");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `com.mullion.${role}.plist`),
      `<plist version="1.0">\n<dict>\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>MULLION_NODE_BIN</key>\n    <string>${nodeBin}</string>\n  </dict>\n</dict>\n</plist>\n`,
    );
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "macos-app-wrapper-"));
    binDir = path.join(tmp, "bin");
    home = path.join(tmp, "mullion");
    fakeHome = path.join(tmp, "home");
    for (const dir of [binDir, home, fakeHome, path.join(tmp, "Cellar")]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    writeCodesignShim(binDir);
    writeIconShims(binDir);
    // PATH's node is a symlink into a "Cellar", the way Homebrew's is.
    cellarNode = path.join(tmp, "Cellar", "node");
    writeNode("26.1.0");
    fs.symlinkSync(cellarNode, path.join(binDir, "node"));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("build", () => {
    it("lays out a signed bundle around a copy of the resolved node", async () => {
      const { stdout, stderr } = await run(["build", "--json", "--home", home]);
      const info = fs.readFileSync(path.join(home, WRAPPER_DIR, "Contents", "Info.plist"), "utf8");
      for (const [key, value] of [
        ["CFBundleName", "Mullion Server"],
        ["CFBundleDisplayName", "Mullion Server"],
        ["CFBundleIdentifier", "com.mullion.server"],
        ["CFBundleExecutable", "mullion-node"],
        ["CFBundlePackageType", "APPL"],
        ["CFBundleShortVersionString", "26.1.0"],
      ]) {
        expect(info).toMatch(new RegExp(`<key>${key}</key>\\s*<string>${value}</string>`));
      }
      expect(info).toMatch(/<key>LSUIElement<\/key>\s*<true\/>/);
      expect(info).toContain(`<string>${cellarNode}</string>`);
      expect(info).toContain(`<string>${sha256File(cellarNode)}</string>`);

      const exe = path.join(home, WRAPPER_EXE);
      expect(fs.lstatSync(exe).isFile()).toBe(true);
      expect(sha256File(exe)).toBe(sha256File(cellarNode));
      expect(readCodesignLog(binDir)).toEqual([
        expect.stringMatching(
          /^--force --sign - .*\.mullion-server-app\.\w+\/Mullion Server\.app$/,
        ),
        expect.stringMatching(/^--verify --deep --strict /),
      ]);
      expect(JSON.parse(stdout)).toEqual({
        path: path.join(home, WRAPPER_DIR),
        state: "active",
        rebuilt: true,
        nodeSource: cellarNode,
        nodeSha256: sha256File(cellarNode),
      });
      expect(stderr).toContain("grant");
      // The staging dir is gone.
      expect(
        fs.readdirSync(home).filter((name) => name.startsWith(".mullion-server-app.")),
      ).toEqual([]);
    });

    it("leaves an up-to-date bundle untouched, and rebuilds a stale one", async () => {
      await run(["build", "--home", home]);
      const again = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(again.stdout)).toMatchObject({ rebuilt: false });
      // Verified (read-only), never re-signed: a new signature drops the grant.
      expect(readCodesignLog(binDir).slice(2)).toEqual([
        `--verify --strict ${path.join(home, WRAPPER_DIR)}`,
      ]);

      writeNode("26.2.0");
      const rebuilt = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(rebuilt.stdout)).toMatchObject({ rebuilt: true });
      expect(rebuilt.stderr).toContain("must be granted again");
      expect(readCodesignLog(binDir).filter((line) => line.startsWith("--force"))).toHaveLength(2);
      expect(sha256File(path.join(home, WRAPPER_EXE))).toBe(sha256File(cellarNode));
    });

    it.each([
      ["its executable no longer matches its signature", "exe"],
      ["its signature is gone", "seal"],
    ])("repairs a bundle when %s", async (_label, damage) => {
      // `build` repairs exactly what `check` reports as broken: whatever
      // fails `codesign --verify`, not only a changed executable.
      await run(["build", "--home", home]);
      if (damage === "exe") {
        fs.appendFileSync(path.join(home, WRAPPER_EXE), "tampered\n");
      } else {
        fs.rmSync(path.join(home, WRAPPER_DIR, "Contents", "_CodeSignature"), {
          recursive: true,
        });
      }
      expect(await check()).toMatchObject({ signatureValid: false });

      const { stdout, stderr } = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(stdout)).toMatchObject({ rebuilt: true });
      expect(stderr).toContain("failed codesign --verify and has been rebuilt");
      expect(await check()).toMatchObject({ exists: true, signatureValid: true, stale: false });
    });

    it("keeps an active install.json's node fields in step with a rebuild", async () => {
      // install.json is edited by the node being wrapped, so this one needs a
      // real node; a byte appended to it is the "upgrade".
      fs.copyFileSync(process.execPath, cellarNode);
      await run(["build", "--home", home]);
      writeInstallJson("active");
      fs.copyFileSync(cellarNode, `${cellarNode}.new`);
      fs.appendFileSync(`${cellarNode}.new`, "\n");
      fs.renameSync(`${cellarNode}.new`, cellarNode);
      await run(["build", "--home", home]);
      const info = JSON.parse(fs.readFileSync(path.join(home, "install.json"), "utf8"));
      expect(info.macosAppWrapper).toEqual({
        path: path.join(home, WRAPPER_DIR),
        state: "active",
        nodeSource: cellarNode,
        nodeSha256: sha256File(cellarNode),
      });
    });

    it("fails without touching an existing bundle when codesign fails", async () => {
      await run(["build", "--home", home]);
      const before = sha256File(path.join(home, WRAPPER_EXE));
      writeNode("26.2.0");
      await expect(
        run(["build", "--home", home], { CODESIGN_TEST_FAIL: "1" }),
      ).rejects.toMatchObject({ stderr: expect.stringContaining("could not sign") });
      expect(sha256File(path.join(home, WRAPPER_EXE))).toBe(before);
      expect(
        fs.readdirSync(home).filter((name) => name.startsWith(".mullion-server-app.")),
      ).toEqual([]);
    });

    it("refuses before copying anything when there is no codesign", async () => {
      fs.rmSync(path.join(binDir, "codesign"));
      await expect(run(["build", "--home", home])).rejects.toMatchObject({
        stderr: expect.stringContaining("codesign not found"),
      });
      expect(fs.existsSync(path.join(home, WRAPPER_DIR))).toBe(false);
    });
  });

  describe("build and the bundle's icon", () => {
    const bundled = (...parts: string[]) => path.join(home, WRAPPER_DIR, "Contents", ...parts);
    const icns = () => bundled("Resources", "mullion-server.icns");
    const infoPlist = () => fs.readFileSync(bundled("Info.plist"), "utf8");
    const removeIconTools = () => {
      for (const tool of ["sips", "iconutil"]) fs.rmSync(path.join(binDir, tool));
    };

    it("makes the .icns from every iconset size and names it in Info.plist", async () => {
      const { stderr } = await run(["build", "--home", home]);
      const sizes = [16, 32, 128, 256, 512].flatMap((n) => [
        `icon_${n}x${n}.png`,
        `icon_${n}x${n}@2x.png`,
      ]);
      // The shim's iconutil writes the iconset's listing into the .icns.
      expect(fs.readFileSync(icns(), "utf8").trim().split("\n").sort()).toEqual(sizes.sort());
      expect(infoPlist()).toMatch(
        /<key>CFBundleIconFile<\/key>\s*<string>mullion-server<\/string>/,
      );
      const log = fs.readFileSync(path.join(binDir, "icon.log"), "utf8");
      expect(log).toMatch(/^sips -z 1024 1024 \S+\/assets\/mullion-server\.png --out /m);
      expect(stderr).not.toContain("note:");
    });

    it("ships a square source PNG of at least 1024px", () => {
      const png = fs.readFileSync(path.join(path.dirname(SCRIPT), "assets", "mullion-server.png"));
      expect(png.toString("latin1", 12, 16)).toBe("IHDR");
      expect(png.readUInt32BE(16)).toBeGreaterThanOrEqual(1024);
      expect(png.readUInt32BE(20)).toBe(png.readUInt32BE(16));
    });

    it.each([
      ["sips fails", { SIPS_TEST_FAIL: "1" }],
      ["iconutil fails", { ICONUTIL_TEST_FAIL: "1" }],
      ["there is no sips or iconutil", null],
    ])("builds without an icon, once, when %s", async (_label, env) => {
      if (!env) removeIconTools();
      const first = await run(["build", "--json", "--home", home], env ?? {});
      expect(JSON.parse(first.stdout)).toMatchObject({ state: "active", rebuilt: true });
      expect(first.stderr).toContain("note: could not make the icon");
      expect(fs.existsSync(bundled("Resources"))).toBe(false);
      expect(infoPlist()).not.toContain("CFBundleIconFile");
      expect(await check()).toMatchObject({ signatureValid: true });

      // No rebuild, so no lost grant, for as long as the icon cannot be made.
      const again = await run(["build", "--json", "--home", home], env ?? {});
      expect(JSON.parse(again.stdout)).toMatchObject({ state: "active", rebuilt: false });
      expect(again.stderr).not.toContain("granted again");
      expect(readCodesignLog(binDir).filter((line) => line.startsWith("--force"))).toHaveLength(1);
      expect(fs.readdirSync(home)).toEqual([WRAPPER_DIR]);
    });

    it("rebuilds an intact bundle that has no icon once, then leaves it alone", async () => {
      removeIconTools();
      await run(["build", "--home", home]);
      writeIconShims(binDir);

      const rebuilt = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(rebuilt.stdout)).toMatchObject({ state: "active", rebuilt: true });
      expect(rebuilt.stderr).toContain("rebuilt to give it an icon");
      expect(rebuilt.stderr).toContain("must be granted again");
      expect(fs.existsSync(icns())).toBe(true);
      expect(infoPlist()).toContain("CFBundleIconFile");

      const again = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(again.stdout)).toMatchObject({ rebuilt: false });
      expect(readCodesignLog(binDir).filter((line) => line.startsWith("--force"))).toHaveLength(2);
    });

    it("says the icon source is missing, not that sips failed", async () => {
      const scripts = path.join(tmp, "scripts");
      fs.mkdirSync(scripts);
      for (const file of ["macos-app-wrapper.sh", "portable.sh"]) {
        fs.copyFileSync(path.join(path.dirname(SCRIPT), file), path.join(scripts, file));
      }
      const { stderr } = await execFileAsync(
        "bash",
        [path.join(scripts, "macos-app-wrapper.sh"), "build", "--home", home],
        { env: { PATH: pinnedPath(binDir), HOME: fakeHome } },
      );
      expect(stderr).toContain("assets/mullion-server.png is missing");
      expect(fs.existsSync(icns())).toBe(false);
    });

    it("keeps the intact bundle when the rebuild for its icon fails", async () => {
      removeIconTools();
      await run(["build", "--home", home]);
      writeIconShims(binDir);
      // Verifies the existing bundle, but cannot sign a new one.
      const codesign = path.join(binDir, "codesign");
      fs.writeFileSync(
        codesign,
        fs
          .readFileSync(codesign, "utf8")
          .replace('case "$1" in', '[ "$1" != --force ] || exit 1\n$&'),
      );
      const before = infoPlist();

      const { stdout, stderr } = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(stdout)).toMatchObject({ state: "active", rebuilt: false });
      expect(stderr).toContain("existing bundle is left as it is");
      expect(infoPlist()).toBe(before);
      expect(fs.readdirSync(home)).toEqual([WRAPPER_DIR]);
    });
  });

  describe("build with a node that cannot run from the bundle", () => {
    const stagingDirs = () =>
      fs.readdirSync(home).filter((name) => name.startsWith(".mullion-server-app."));

    it("refuses a node whose dylib is missing, before copying or signing anything", async () => {
      writeOtoolShim(binDir, ["@rpath/libfoo.dylib"], ["@loader_path/../lib"]);
      const err = await run(["build", "--json", "--home", home]).catch((e) => e);
      expect(err).toMatchObject({ code: 3 });
      expect(err.stderr).toContain("@rpath/libfoo.dylib");
      const out = JSON.parse(err.stdout);
      expect(out).toMatchObject({ state: "fallback", rebuilt: false, nodeSource: cellarNode });
      expect(out.reason).toContain("@rpath/libfoo.dylib");
      expect(fs.existsSync(path.join(home, WRAPPER_DIR))).toBe(false);
      expect(readCodesignLog(binDir)).toEqual([]);
      expect(stagingDirs()).toEqual([]);
    });

    it("still builds an active bundle for a node linking system libraries only", async () => {
      writeOtoolShim(binDir, [
        "/usr/lib/libc++.1.dylib",
        "/System/Library/Frameworks/CoreFoundation",
      ]);
      const { stdout } = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(stdout)).toMatchObject({ state: "active", rebuilt: true });
    });

    it("smoke-tests the signed copy and refuses a bundle that does not start", async () => {
      // No otool here (as on a host without the command-line tools): the
      // smoke test is what catches it.
      fs.writeFileSync(cellarNode, brokenWhenBundledNode("26.1.0"));
      const err = await run(["build", "--json", "--home", home]).catch((e) => e);
      expect(err).toMatchObject({ code: 3 });
      const out = JSON.parse(err.stdout);
      expect(out).toMatchObject({ state: "fallback", rebuilt: false });
      expect(out.reason).toContain("does not start");
      expect(out.reason).toContain("libnode.147.dylib");
      expect(fs.existsSync(path.join(home, WRAPPER_DIR))).toBe(false);
      expect(stagingDirs()).toEqual([]);
    });

    it("leaves a working bundle in place when the new node's copy does not start", async () => {
      await run(["build", "--home", home]);
      const before = sha256File(path.join(home, WRAPPER_EXE));
      fs.writeFileSync(cellarNode, brokenWhenBundledNode("26.2.0"));
      await expect(run(["build", "--home", home])).rejects.toMatchObject({ code: 3 });
      expect(sha256File(path.join(home, WRAPPER_EXE))).toBe(before);
      expect(stagingDirs()).toEqual([]);
    });

    it("does not call an existing bundle up to date when it no longer starts", async () => {
      // The field state: built, signed and verifying, yet it cannot start.
      await run(["build", "--home", home]);
      const exe = path.join(home, WRAPPER_EXE);
      fs.writeFileSync(exe, brokenWhenBundledNode("26.1.0"));
      fs.writeFileSync(
        path.join(home, WRAPPER_DIR, "Contents", "_CodeSignature", "CodeResources"),
        `${sha256File(exe)}\n`,
      );
      expect(await check()).toMatchObject({ signatureValid: true });
      const { stdout, stderr } = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(stdout)).toMatchObject({ state: "active", rebuilt: true });
      expect(stderr).toContain("has been rebuilt");
      expect(fs.readFileSync(exe, "utf8")).not.toContain("dyld");
    });
  });

  describe("build with a node that links dylibs beside itself (Homebrew)", () => {
    const DEP = "@rpath/libnode.147.dylib";
    let dylib: string;
    const bundled = (...parts: string[]) => path.join(home, WRAPPER_DIR, "Contents", ...parts);

    beforeEach(() => {
      dylib = path.join(tmp, "lib", "libnode.147.dylib");
      fs.mkdirSync(path.dirname(dylib));
      fs.writeFileSync(dylib, "libnode one\n", { mode: 0o444 });
      writeOtoolShim(
        binDir,
        [DEP, "/opt/homebrew/opt/llhttp/lib/libllhttp.dylib", "/usr/lib/libz.1.dylib"],
        ["@loader_path/../lib"],
      );
    });

    it("copies the dylib to where the rpath leads and signs it before the bundle", async () => {
      const { stdout } = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(stdout)).toMatchObject({ state: "active", rebuilt: true });
      expect(sha256File(bundled("lib", "libnode.147.dylib"))).toBe(sha256File(dylib));
      expect(fs.readdirSync(bundled("lib"))).toEqual(["libnode.147.dylib"]);
      expect(readCodesignLog(binDir)).toEqual([
        expect.stringMatching(/^--force --sign - .*\/Contents\/lib\/libnode\.147\.dylib$/),
        expect.stringMatching(/^--force --sign - .*\/Mullion Server\.app$/),
        expect.stringMatching(/^--verify --deep --strict /),
      ]);
    });

    it("keeps an unchanged bundle, and rebuilds it once only the dylib changes", async () => {
      await run(["build", "--home", home]);
      const again = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(again.stdout)).toMatchObject({ rebuilt: false });
      // Verified (read-only), never re-signed: a new signature drops the grant.
      // The first build logged three calls (dylib, bundle, deep verify).
      expect(readCodesignLog(binDir).slice(3)).toEqual([
        `--verify --strict ${path.join(home, WRAPPER_DIR)}`,
      ]);
      expect(await check()).toMatchObject({ stale: false });

      fs.rmSync(dylib);
      fs.writeFileSync(dylib, "libnode two\n");
      expect(await check()).toMatchObject({ stale: true });
      const logged = readCodesignLog(binDir).length;
      const rebuilt = await run(["build", "--json", "--home", home]);
      expect(JSON.parse(rebuilt.stdout)).toMatchObject({ rebuilt: true });
      // Nested code is re-signed before the bundle that seals it.
      expect(readCodesignLog(binDir).slice(logged)).toEqual([
        expect.stringMatching(/^--force --sign - .*\/Contents\/lib\/libnode\.147\.dylib$/),
        expect.stringMatching(/^--force --sign - .*\/Mullion Server\.app$/),
        expect.stringMatching(/^--verify --deep --strict /),
      ]);
      expect(rebuilt.stderr).toContain("must be granted again");
      expect(sha256File(bundled("lib", "libnode.147.dylib"))).toBe(sha256File(dylib));
      expect(await check()).toMatchObject({ stale: false });
    });

    it("falls back, leaving nothing behind, when the bundle still does not start", async () => {
      fs.writeFileSync(cellarNode, brokenWhenBundledNode("26.1.0"));
      writeJobPlist(cellarNode);
      const plist = path.join(fakeHome, "Library", "LaunchAgents", "com.mullion.primary.plist");
      const before = fs.readFileSync(plist, "utf8");
      const err = await run(["build", "--json", "--home", home]).catch((e) => e);
      expect(err).toMatchObject({ code: 3 });
      expect(JSON.parse(err.stdout)).toMatchObject({ state: "fallback" });
      expect(fs.readdirSync(home)).toEqual([]);
      expect(fs.readFileSync(plist, "utf8")).toBe(before);
    });

    // A node one level further down, so that "../.." from it is still in tmp.
    function nestedNode(): string {
      const nested = path.join(tmp, "Cellar", "bin", "node");
      fs.mkdirSync(path.dirname(nested));
      fs.copyFileSync(cellarNode, nested);
      return nested;
    }

    it("adds an rpath when the node's own one would leave the bundle", async () => {
      writeInstallNameToolShim(binDir);
      writeOtoolShim(binDir, [DEP], ["@loader_path/../../lib"]);
      await run(["build", "--home", home, "--node", nestedNode()]);
      expect(fs.existsSync(bundled("lib", "libnode.147.dylib"))).toBe(true);
      expect(fs.readFileSync(path.join(binDir, "install_name_tool.log"), "utf8")).toMatch(
        /^-add_rpath @loader_path\/\.\.\/lib .*mullion-node\n$/,
      );
    });

    it("keeps the intact bundle when install_name_tool fails during its icon rebuild", async () => {
      // An rpath out of the bundle, so every build has to add one.
      writeOtoolShim(binDir, [DEP], ["@loader_path/../../lib"]);
      const node = nestedNode();
      const build = ["build", "--json", "--home", home, "--node", node];
      writeInstallNameToolShim(binDir);
      for (const tool of ["sips", "iconutil"]) fs.rmSync(path.join(binDir, tool));
      await run(build);
      writeIconShims(binDir);
      fs.writeFileSync(path.join(binDir, "install_name_tool"), "#!/bin/sh\nexit 1\n");
      const snapshot = () =>
        fs
          .readdirSync(bundled(), { recursive: true, encoding: "utf8" })
          .sort()
          .map((rel) => {
            const file = bundled(rel);
            return [rel, fs.statSync(file).isFile() ? sha256File(file) : "dir"];
          });
      const before = snapshot();

      const { stdout, stderr } = await run(build);
      expect(JSON.parse(stdout)).toMatchObject({ state: "active", rebuilt: false });
      expect(stderr).toContain("install_name_tool could not add the rpath");
      expect(stderr).toContain("existing bundle is left as it is");
      expect(snapshot()).toEqual(before);
      expect(fs.readdirSync(home)).toEqual([WRAPPER_DIR]);
    });

    it.each(["@rpath/../../escape.dylib", "@loader_path/../../escape.dylib"])(
      "refuses %s, which would not stay inside the bundle",
      async (dep) => {
        // Present where the node would find it, so only containment refuses it.
        fs.writeFileSync(path.join(tmp, "escape.dylib"), "x");
        writeOtoolShim(binDir, [dep], ["@loader_path"]);
        const err = await run(["build", "--json", "--home", home, "--node", nestedNode()]).catch(
          (e) => e,
        );
        expect(err).toMatchObject({ code: 3 });
        expect(JSON.parse(err.stdout).reason).toContain("would not stay inside");
        expect(fs.readdirSync(home)).toEqual([]);
      },
    );
  });

  describe("check --json", () => {
    it("reports a fresh, active wrapper", async () => {
      await run(["build", "--home", home]);
      writeInstallJson("active");
      writeJobPlist(path.join(home, WRAPPER_EXE));
      expect(await check()).toEqual({
        exists: true,
        signatureValid: true,
        plistPointsAtWrapper: true,
        state: "active",
        nodeSource: cellarNode,
        currentNode: cellarNode,
        stale: false,
      });
    });

    it("reports a stale wrapper once node has changed", async () => {
      await run(["build", "--home", home]);
      writeInstallJson("active");
      writeJobPlist(path.join(home, WRAPPER_EXE));
      writeNode("26.2.0");
      expect(await check()).toMatchObject({ exists: true, signatureValid: true, stale: true });
    });

    it("reports a missing wrapper, with the state the install recorded", async () => {
      writeInstallJson("active", "agent");
      writeJobPlist(path.join(home, WRAPPER_EXE), "agent");
      expect(await check()).toEqual({
        exists: false,
        signatureValid: false,
        plistPointsAtWrapper: true,
        state: "active",
        nodeSource: null,
        currentNode: cellarNode,
        stale: false,
      });
    });

    it("reports a bad signature", async () => {
      await run(["build", "--home", home]);
      writeInstallJson("active");
      fs.appendFileSync(path.join(home, WRAPPER_EXE), "tampered\n");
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
  });
});

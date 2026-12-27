// deploy/install.sh — the download-and-install branch (issue #4447): what a
// failed run leaves behind, and what a rerun does about it. Same sandbox as
// test/scripts/install.test.ts, plus a local tarball and fake npm/npx.

import { it, expect, beforeEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  RELEASE_STUBS,
  binDir,
  describeOnLinux,
  fakeHome,
  freshMullionHome,
  runScript,
  skipDownload,
  useInstallSandbox,
  writeShim,
  writeReleaseStubs,
} from "../helpers/install-sandbox.js";

describeOnLinux("deploy/install.sh release install", () => {
  useInstallSandbox();

  let base: string;

  beforeEach(() => {
    base = path.join(fakeHome, "served");
    const payload = path.join(fakeHome, "payload");
    // node_modules is npm ci's to create, not the tarball's.
    const stubs = Object.entries(RELEASE_STUBS);
    const isModule = ([file]: [string, string]) => file.startsWith("node_modules/");
    writeReleaseStubs(payload, Object.fromEntries(stubs.filter((s) => !isModule(s))));
    writeReleaseStubs(path.join(fakeHome, "modules"), Object.fromEntries(stubs.filter(isModule)));
    fs.mkdirSync(base);
    const tarball = path.join(base, "mullion-9.9.9.tgz");
    execFileSync("tar", ["-czf", tarball, "-C", payload, "."]);
    const sum = createHash("sha256").update(fs.readFileSync(tarball)).digest("hex");
    fs.writeFileSync(`${tarball}.sha256`, `${sum}  mullion-9.9.9.tgz\n`);

    writeShim(
      binDir,
      "curl",
      `#!/usr/bin/env bash\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && out="$2"; shift; done\ncp "\${1#file://}" "$out"\n`,
    );
    // Fails while `npm.fail` exists, the way a missing compiler would.
    writeShim(
      binDir,
      "npm",
      `#!/usr/bin/env bash
echo "$PWD" >> "${binDir}/npm.log"
mkdir -p node_modules
[ ! -e "${binDir}/npm.fail" ] || exit 1
cp -R "${fakeHome}/modules/node_modules/." node_modules/
`,
    );
    writeShim(binDir, "npx", `#!/usr/bin/env bash\necho "$PWD" >> "${binDir}/npx.log"\n`);
  });

  const install = (home: string) =>
    runScript(["--role", "agent", "--no-systemd", home], {
      env: { MULLION_INSTALL_TAG: "v9.9.9", MULLION_INSTALL_BASE_URL: `file://${base}` },
    });
  const failNpm = () => fs.writeFileSync(path.join(binDir, "npm.fail"), "");
  const fixNpm = () => fs.rmSync(path.join(binDir, "npm.fail"));
  const log = (name: string) => fs.readFileSync(path.join(binDir, name), "utf8").trim().split("\n");
  const releases = (home: string) => fs.readdirSync(path.join(home, "releases")).sort();
  const current = (home: string) => fs.readlinkSync(path.join(home, "current"));
  const isComplete = (dir: string) =>
    Object.keys(RELEASE_STUBS).every((file) => fs.existsSync(path.join(dir, file)));

  it("installs a complete release on the rerun after a failed npm ci, then reuses it", async () => {
    const home = fs.realpathSync(freshMullionHome());
    const releaseDir = path.join(home, "releases", "9.9.9");
    failNpm();
    await expect(install(home)).rejects.toThrow();
    expect(releases(home)).toEqual([]);
    expect(fs.existsSync(path.join(home, "current"))).toBe(false);

    fixNpm();
    await install(home);
    expect(log("npm.log")).toHaveLength(2);
    expect(releases(home)).toEqual(["9.9.9"]);
    expect(current(home)).toBe(releaseDir);
    expect(isComplete(releaseDir)).toBe(true);
    // Chromium is installed in staging, then registered from the final path.
    expect(log("npx.log").at(-1)).toBe(releaseDir);

    const { stdout } = await install(home);
    expect(stdout).toContain("already exists, reusing it");
    expect(log("npm.log")).toHaveLength(2);
  });

  it("leaves current on the old release when the run fails, and removes stale leftovers", async () => {
    const home = fs.realpathSync(freshMullionHome());
    const old = path.join(home, "releases", "9.9.8");
    fs.renameSync(skipDownload(home), old);
    fs.symlinkSync(old, path.join(home, "current"));
    fs.mkdirSync(path.join(home, "releases", ".staging-9.9.9.1"));
    fs.mkdirSync(path.join(home, "releases", ".replaced-9.9.9.1"));
    failNpm();

    await expect(install(home)).rejects.toThrow();

    expect(current(home)).toBe(old);
    expect(releases(home)).toEqual(["9.9.8"]);
  });

  it("repairs an incomplete release current points at, keeping it until the replacement is ready", async () => {
    const home = fs.realpathSync(freshMullionHome());
    const releaseDir = path.join(home, "releases", "9.9.9");
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.writeFileSync(path.join(releaseDir, "half"), "");
    fs.symlinkSync(releaseDir, path.join(home, "current"));

    failNpm();
    await expect(install(home)).rejects.toThrow();
    expect(current(home)).toBe(releaseDir);
    expect(releases(home)).toEqual(["9.9.9"]);
    expect(fs.existsSync(path.join(releaseDir, "half"))).toBe(true);

    fixNpm();
    const { stdout } = await install(home);
    expect(stdout).toContain("is not usable");
    expect(current(home)).toBe(releaseDir);
    expect(releases(home)).toEqual(["9.9.9"]);
    expect(isComplete(releaseDir)).toBe(true);
    expect(fs.existsSync(path.join(releaseDir, "half"))).toBe(false);
  });
});

// scripts/assemble-release-tarball.sh is the only thing that decides what
// the published release tarball contains — the workflow used to do that
// inline, so the payload's shape was only ever observable by publishing a
// release and downloading it.
//
// The shape is load-bearing in both directions:
//
//   - src/plugins/env.ts's cwd-relative defaults (FRONTEND_DIST=./frontend/dist,
//     drizzle/ via path.resolve("drizzle")) and scripts/self-update.sh both
//     resolve against the extracted release directory, so the entries must
//     keep their positions and there must be NO wrapping directory;
//   - deploy/ must be IN there. Without it, install.sh and the launchd plist
//     templates exist only in a git checkout, so a macOS install needs a
//     clone in addition to the published tarball — the gap this change
//     closes.
//
// So this suite pins the layout rather than the script's internals: it
// assembles a real tarball from a fixture tree and asserts what is and is
// not inside it.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ASSEMBLER = path.join(REPO_ROOT, "scripts", "assemble-release-tarball.sh");

const VERSION = "9.9.9";
const TARBALL = `mullion-${VERSION}.tgz`;

let tmpDir: string;
let fixture: string;
let outDir: string;

function run(cmd: string, args: string[], opts: { cwd?: string } = {}) {
  return execFileAsync(cmd, args, { cwd: opts.cwd ?? tmpDir, timeout: 30_000 });
}

/**
 * A fixture tree shaped like the repo: the assembler resolves its repo root
 * from its own location ($HERE/..), so the script is copied INTO the fixture
 * and the fixture becomes "the repo" for that run. deploy/ is the REAL
 * directory, copied verbatim — so the exclusions below are tested against
 * the files that are actually there, not against a hand-written mock that
 * could drift away from them.
 */
function buildFixture() {
  fs.mkdirSync(path.join(fixture, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixture, "dist"), { recursive: true });
  fs.mkdirSync(path.join(fixture, "frontend", "dist"), { recursive: true });
  fs.mkdirSync(path.join(fixture, "drizzle"), { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  fs.copyFileSync(ASSEMBLER, path.join(fixture, "scripts", "assemble-release-tarball.sh"));
  fs.writeFileSync(path.join(fixture, "scripts", "portable.sh"), "# portable helpers\n");
  fs.writeFileSync(path.join(fixture, "dist", "index.js"), "// backend\n");
  fs.writeFileSync(path.join(fixture, "frontend", "dist", "index.html"), "<html></html>\n");
  fs.writeFileSync(path.join(fixture, "drizzle", "0000_init.sql"), "SELECT 1;\n");
  fs.writeFileSync(path.join(fixture, "package.json"), '{"name":"mullion"}\n');
  fs.writeFileSync(path.join(fixture, "package-lock.json"), '{"lockfileVersion":3}\n');

  // The real icon source, which the macOS wrapper reads from the release.
  fs.cpSync(path.join(REPO_ROOT, "scripts", "assets"), path.join(fixture, "scripts", "assets"), {
    recursive: true,
  });

  fs.cpSync(path.join(REPO_ROOT, "deploy"), path.join(fixture, "deploy"), { recursive: true });

  // macOS's Finder metadata: gitignored, so it never reaches the repository,
  // but `cp -R` copies the working tree — a developer who has merely browsed
  // deploy/ in Finder has one there. It must not ship.
  fs.writeFileSync(path.join(fixture, "deploy", ".DS_Store"), "finder junk\n");
}

function tarballEntries(): string[] {
  const stdout = execFileSync("tar", ["-tzf", path.join(outDir, TARBALL)], {
    encoding: "utf8",
  });
  return stdout.split("\n").filter((line) => line.length > 0);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-assemble-"));
  fixture = path.join(tmpDir, "fixture");
  outDir = path.join(tmpDir, "out");
  buildFixture();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("scripts/assemble-release-tarball.sh", () => {
  it("produces the tarball and its checksum", async () => {
    await run("bash", [
      path.join(fixture, "scripts", "assemble-release-tarball.sh"),
      VERSION,
      outDir,
    ]);

    expect(fs.existsSync(path.join(outDir, TARBALL))).toBe(true);
    expect(fs.existsSync(path.join(outDir, `${TARBALL}.sha256`))).toBe(true);

    // The checksum must be in the standard sha256sum format ("<hex>  <file>",
    // two spaces) so `sha256sum -c` / `shasum -a 256 -c` can read it — both
    // deploy/install.sh and scripts/self-update.sh consume it that way.
    const checksum = fs.readFileSync(path.join(outDir, `${TARBALL}.sha256`), "utf8");
    expect(checksum).toMatch(/^[0-9a-f]{64} {2}mullion-9\.9\.9\.tgz\n?$/);
  });

  it("keeps the payload's root layout — no wrapping directory", async () => {
    await run("bash", [
      path.join(fixture, "scripts", "assemble-release-tarball.sh"),
      VERSION,
      outDir,
    ]);

    const entries = tarballEntries();
    // Everything is relative to the tarball's root ("./"), never nested one
    // level deeper — `tar -czf x.tgz staging/` would produce exactly that
    // mistake, and self-update.sh's `tar -xzf ... -C "$RELEASE_DIR"` would
    // then land the payload in releases/<version>/staging/.
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.startsWith("./")).toBe(true);
      expect(entry.startsWith("./staging/")).toBe(false);
    }
  });

  it("carries the runtime payload the app and the updater resolve against", async () => {
    await run("bash", [
      path.join(fixture, "scripts", "assemble-release-tarball.sh"),
      VERSION,
      outDir,
    ]);

    const entries = new Set(tarballEntries());
    for (const expected of [
      "./dist/index.js",
      "./frontend/dist/index.html",
      "./drizzle/0000_init.sql",
      "./scripts/portable.sh",
      "./scripts/assets/mullion-server.png",
      "./package.json",
      "./package-lock.json",
    ]) {
      expect(entries.has(expected)).toBe(true);
    }
  });

  it("carries the installer, so a macOS install needs no clone", async () => {
    await run("bash", [
      path.join(fixture, "scripts", "assemble-release-tarball.sh"),
      VERSION,
      outDir,
    ]);

    const entries = new Set(tarballEntries());
    for (const expected of [
      "./deploy/install.sh",
      "./deploy/mullion-install.sh",
      "./deploy/launchd/com.mullion.primary.plist",
      "./deploy/launchd/com.mullion.agent.plist",
      "./deploy/mullion.service",
      "./deploy/mullion-agent.service",
      "./deploy/README.md",
    ]) {
      expect(entries.has(expected)).toBe(true);
    }
  });

  it("carries the Windows scripts, so a Windows host installs and updates from the release alone", async () => {
    await run("bash", [
      path.join(fixture, "scripts", "assemble-release-tarball.sh"),
      VERSION,
      outDir,
    ]);

    const entries = new Set(tarballEntries());
    for (const expected of [
      // The bootstrap (also uploaded as a release asset), the task registration
      // install.sh runs, and the in-use check the updater prunes by.
      "./deploy/windows/mullion-install.ps1",
      "./deploy/windows/register-task.ps1",
      "./deploy/windows/releases-in-use.ps1",
    ]) {
      expect(entries.has(expected)).toBe(true);
    }
  });

  it("ships deploy/macos (the prebuilt Mullion Server.app launcher) unchanged", async () => {
    await run("bash", [
      path.join(fixture, "scripts", "assemble-release-tarball.sh"),
      VERSION,
      outDir,
    ]);

    const entries = tarballEntries();
    for (const expected of [
      "./deploy/macos/launcher.c",
      "./deploy/macos/launcher.cdhash",
      "./deploy/macos/Mullion Server.app/Contents/Info.plist",
      "./deploy/macos/Mullion Server.app/Contents/MacOS/mullion-server",
      "./deploy/macos/Mullion Server.app/Contents/Resources/mullion-server.icns",
      "./deploy/macos/Mullion Server.app/Contents/_CodeSignature/CodeResources",
    ]) {
      expect(entries).toContain(expected);
    }

    // The signature seals every byte of the bundle, so a shipped copy that
    // differs from the committed one, or lost its executable bit, would cost
    // every user their Full Disk Access grant.
    const unpacked = path.join(tmpDir, "unpacked");
    fs.mkdirSync(unpacked);
    execFileSync("tar", ["-xzf", path.join(outDir, TARBALL), "-C", unpacked]);
    const shipped = path.join(unpacked, "deploy", "macos");
    const source = path.join(REPO_ROOT, "deploy", "macos");
    const files = (dir: string): string[] =>
      fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
        .sort();
    expect(files(shipped)).toEqual(files(source));
    for (const rel of files(source)) {
      expect(
        fs.readFileSync(path.join(shipped, rel)).equals(fs.readFileSync(path.join(source, rel))),
      ).toBe(true);
      expect(fs.statSync(path.join(shipped, rel)).mode & 0o111).toBe(
        fs.statSync(path.join(source, rel)).mode & 0o111,
      );
    }
  });

  it("ships the reverse-proxy examples the installer's own 'Next steps' names", async () => {
    await run("bash", [
      path.join(fixture, "scripts", "assemble-release-tarball.sh"),
      VERSION,
      outDir,
    ]);

    // install.sh's post-install output ends by pointing operators at these
    // two paths. On the clone-free path they have to exist on the host — a
    // shipped installer that names two missing files is not a usable one.
    const entries = new Set(tarballEntries());
    expect(entries.has("./deploy/traefik-dynamic.yml")).toBe(true);
    expect(entries.has("./deploy/authentik-middleware-example.yml")).toBe(true);
  });

  it("keeps macOS's Finder metadata out of the payload", async () => {
    await run("bash", [
      path.join(fixture, "scripts", "assemble-release-tarball.sh"),
      VERSION,
      outDir,
    ]);

    expect(tarballEntries().filter((e) => e.endsWith(".DS_Store"))).toEqual([]);
  });

  it("preserves the installer's executable bit", async () => {
    await run("bash", [
      path.join(fixture, "scripts", "assemble-release-tarball.sh"),
      VERSION,
      outDir,
    ]);

    const extractDir = path.join(tmpDir, "extracted");
    fs.mkdirSync(extractDir, { recursive: true });
    await run("tar", ["-xzf", path.join(outDir, TARBALL), "-C", extractDir]);

    const mode = fs.statSync(path.join(extractDir, "deploy", "install.sh")).mode;
    expect(mode & 0o111).not.toBe(0);
  });

  it("produces a payload whose installer resolves its own ../scripts/portable.sh", async () => {
    // The relative layout is what makes the extracted payload self-sufficient:
    // install.sh sources $SCRIPT_DIR/../scripts/portable.sh and reads
    // $SCRIPT_DIR/launchd/*.plist. If the archive nested anything one level
    // deeper, both would break — silently, at install time on a Mac.
    await run("bash", [
      path.join(fixture, "scripts", "assemble-release-tarball.sh"),
      VERSION,
      outDir,
    ]);

    const extractDir = path.join(tmpDir, "extracted");
    fs.mkdirSync(extractDir, { recursive: true });
    await run("tar", ["-xzf", path.join(outDir, TARBALL), "-C", extractDir]);

    // `install.sh --help` reaches its own usage output only if portable.sh
    // resolved — the source line is above the argument parsing, so a missing
    // sibling script aborts the run before anything is printed.
    const { stdout, stderr } = await run("bash", [
      path.join(extractDir, "deploy", "install.sh"),
      "--help",
    ]);
    expect(`${stdout}${stderr}`).toContain("usage: deploy/install.sh");
  });

  it("refuses a version that could escape the output directory", async () => {
    await expect(
      run("bash", [
        path.join(fixture, "scripts", "assemble-release-tarball.sh"),
        "../../etc/passwd",
        outDir,
      ]),
    ).rejects.toThrow(/invalid version/);
  });

  it("refuses to run before the build outputs exist", async () => {
    fs.rmSync(path.join(fixture, "dist"), { recursive: true, force: true });
    await expect(
      run("bash", [path.join(fixture, "scripts", "assemble-release-tarball.sh"), VERSION, outDir]),
    ).rejects.toThrow(/missing 'dist'/);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ExitCode } from "../../src/host-cli/exit-codes.js";
import { loadLayout } from "../../src/host-cli/layout.js";
import { collectStatus, formatStatus } from "../../src/host-cli/status.js";
import { checkWrapper, refreshWrapper, type ScriptRunner } from "../../src/host-cli/wrapper.js";
import {
  WRAPPER_DIR,
  WRAPPER_EXE,
  writeCodesignShim,
  writeDittoShim,
  writeShippedLauncher,
} from "../helpers/macos-app-wrapper-shims.js";
import { pinnedPath } from "../helpers/pinned-path.js";
import { makeHome, rmAll } from "./fixtures.js";

// Issue #3855 — the macOS wrapper through `mullion-host`: `status --json`'s
// macosAppWrapper and `wrapper refresh`. The real scripts/macos-app-wrapper.sh
// runs, from the fixture release's scripts/, against codesign and ditto shims, a
// fake shipped launcher bundle (MULLION_LAUNCHER_DIR) and a shell-script
// "node", so this runs on Linux; the job restart is stubbed.

const dirs: string[] = [];
const SCRIPTS = fileURLToPath(new URL("../../scripts/", import.meta.url));
const describeOnLinux = process.platform === "linux" ? describe : describe.skip;
const offline = async () => {
  throw new Error("offline");
};

describeOnLinux("mullion-host and the macOS wrapper", () => {
  let home: string;
  let binDir: string;
  let fakeHome: string;
  let node: string;
  let shipped: string;
  let run: ScriptRunner;

  function writeNode(version: string): void {
    fs.writeFileSync(node, `#!/bin/sh\necho v${version}\n`);
    fs.chmodSync(node, 0o755);
  }

  function setup(state: string | null): void {
    home = makeHome(dirs, { env: { MULLION_ROLE: "primary" } });
    const scripts = path.join(home, "current", "scripts");
    fs.mkdirSync(scripts);
    for (const f of ["macos-app-wrapper.sh", "portable.sh"]) {
      fs.copyFileSync(path.join(SCRIPTS, f), path.join(scripts, f));
    }
    // install.json as install.sh writes it (one field per line: the script greps it).
    fs.writeFileSync(
      path.join(home, "install.json"),
      JSON.stringify(
        {
          role: "primary",
          node,
          ...(state ? { macosAppWrapper: { path: path.join(home, WRAPPER_DIR), state } } : {}),
        },
        null,
        2,
      ) + "\n",
    );
    const plists = path.join(fakeHome, "Library", "LaunchAgents");
    fs.mkdirSync(plists, { recursive: true });
    fs.writeFileSync(
      path.join(plists, "com.mullion.primary.plist"),
      `<plist>\n<dict>\n  <key>MULLION_NODE_BIN</key>\n  <string>${path.join(home, WRAPPER_EXE)}</string>\n  <key>MULLION_REAL_NODE</key>\n  <string>${node}</string>\n</dict>\n</plist>\n`,
    );
  }

  beforeEach(() => {
    const tmp = makeHome(dirs, { env: null });
    binDir = path.join(tmp, "bin");
    fakeHome = path.join(tmp, "user");
    fs.mkdirSync(binDir);
    fs.mkdirSync(fakeHome);
    writeCodesignShim(binDir);
    writeDittoShim(binDir);
    shipped = path.join(tmp, "shipped");
    fs.mkdirSync(shipped);
    writeShippedLauncher(shipped);
    node = path.join(tmp, "node");
    writeNode("26.1.0");
    run = (file, args, timeout) =>
      new Promise((resolve) => {
        execFile(
          "bash",
          [file, ...args],
          {
            timeout,
            env: { PATH: pinnedPath(binDir), HOME: fakeHome, MULLION_LAUNCHER_DIR: shipped },
          },
          (err, stdout, stderr) =>
            resolve({ code: err ? Number(err.code) || 1 : 0, stdout, stderr }),
        );
      });
  });
  afterEach(() => rmAll(dirs));

  it("status: null off macOS and when opted out; the check object plus path on macOS", async () => {
    setup("active");
    const restart = vi.fn(async () => ({ ok: true as const }));
    expect(await checkWrapper(loadLayout(home, "darwin"), "linux", run)).toBeNull();
    expect(
      (await refreshWrapper(loadLayout(home, "darwin"), "darwin", { run, restart })).rebuilt,
    ).toBe(true);

    const s = await collectStatus(home, {
      probe: async () => null,
      checkLatest: offline,
      platform: "darwin",
      runWrapperScript: run,
    });
    expect(s.macosAppWrapper).toEqual({
      path: path.join(home, WRAPPER_DIR),
      exists: true,
      signatureValid: true,
      plistPointsAtWrapper: true,
      state: "active",
      nodeSource: node,
      currentNode: node,
      stale: false,
    });
    expect(formatStatus(s)).toMatch(/Wrapper: {3}active/);

    // A node upgrade is not stale: the bundle does not contain the node.
    writeNode("26.2.0");
    const upgraded = await collectStatus(home, {
      probe: async () => null,
      checkLatest: offline,
      platform: "darwin",
      runWrapperScript: run,
    });
    expect(upgraded.macosAppWrapper?.stale).toBe(false);

    // The release ships another launcher: stale, and status says what to do.
    writeShippedLauncher(shipped, '# v2\nexec "$MULLION_REAL_NODE" "$@"');
    const stale = await collectStatus(home, {
      probe: async () => null,
      checkLatest: offline,
      platform: "darwin",
      runWrapperScript: run,
    });
    expect(stale.macosAppWrapper?.stale).toBe(true);
    expect(formatStatus(stale)).toMatch(/launcher outdated.*wrapper refresh/);
    const moved = { ...stale.macosAppWrapper!, plistPointsAtWrapper: false };
    expect(formatStatus({ ...stale, macosAppWrapper: moved })).toMatch(/re-run the installer/);

    setup("opt-out");
    expect(await checkWrapper(loadLayout(home, "darwin"), "darwin", run)).toBeNull();
  });

  it("status: a check that cannot answer is null, never an error", async () => {
    setup("active");
    const layout = loadLayout(home, "darwin");
    const answers: Array<ReturnType<ScriptRunner>> = [
      Promise.resolve({ code: 1, stdout: "", stderr: "boom" }),
      Promise.resolve({ code: 0, stdout: "not json", stderr: "" }),
      Promise.reject(new Error("spawn failed")),
    ];
    for (const a of answers) expect(await checkWrapper(layout, "darwin", () => a)).toBeNull();
    fs.rmSync(path.join(home, "current", "scripts", "macos-app-wrapper.sh"));
    expect(await checkWrapper(layout, "darwin", run)).toBeNull();
  });

  it("refresh: replaces an outdated launcher and restarts; an intact bundle is left as is, whatever node", async () => {
    setup("active");
    const restart = vi.fn(async () => ({ ok: true as const }));
    const first = await refreshWrapper(loadLayout(home, "darwin"), "darwin", { run, restart });
    expect(first).toMatchObject({ exitCode: 0, rebuilt: true, restarted: true, nodeSource: node });
    const again = await refreshWrapper(loadLayout(home, "darwin"), "darwin", { run, restart });
    expect(again).toMatchObject({ exitCode: 0, rebuilt: false, restarted: true });
    writeNode("26.2.0");
    const upgraded = await refreshWrapper(loadLayout(home, "darwin"), "darwin", { run, restart });
    expect(upgraded).toMatchObject({ exitCode: 0, rebuilt: false });
    writeShippedLauncher(shipped, '# v2\nexec "$MULLION_REAL_NODE" "$@"');
    const changed = await refreshWrapper(loadLayout(home, "darwin"), "darwin", { run, restart });
    expect(changed).toMatchObject({ exitCode: 0, rebuilt: true });
    expect(restart).toHaveBeenCalledTimes(4);
    expect(restart).toHaveBeenCalledWith("com.mullion.primary");
  });

  it("refresh: refused off macOS and unless active; build and restart failures are reported", async () => {
    setup("fallback");
    const restart = vi.fn(async () => ({ ok: false as const, message: "launchctl said no" }));
    expect(
      (await refreshWrapper(loadLayout(home, "darwin"), "linux", { run, restart })).exitCode,
    ).toBe(ExitCode.BadArguments);
    const notActive = await refreshWrapper(loadLayout(home, "darwin"), "darwin", { run, restart });
    expect(notActive.exitCode).toBe(ExitCode.WrapperNotActive);
    expect(notActive.error).toMatch(/re-run the installer/);

    setup("active");
    const failed = await refreshWrapper(loadLayout(home, "darwin"), "darwin", {
      run: async (file, args, t) =>
        args[0] === "build"
          ? { code: 1, stdout: "", stderr: "codesign not found\n" }
          : run(file, args, t),
      restart,
    });
    expect(failed).toMatchObject({ exitCode: ExitCode.WrapperBuildFailed });
    expect(failed.error).toMatch(/codesign not found/);
    expect(restart).not.toHaveBeenCalled();

    const noKick = await refreshWrapper(loadLayout(home, "darwin"), "darwin", { run, restart });
    expect(noKick).toMatchObject({ exitCode: ExitCode.RestartFailed, rebuilt: true });
    expect(noKick.error).toMatch(/launchctl said no/);
  });

  it("refresh: a launcher that does not start fails the build, restarts nothing and keeps the bundle", async () => {
    setup("active");
    const restart = vi.fn(async () => ({ ok: true as const }));
    await refreshWrapper(loadLayout(home, "darwin"), "darwin", { run, restart });
    restart.mockClear();
    const exe = path.join(home, WRAPPER_EXE);
    const before = fs.readFileSync(exe, "utf8");

    writeShippedLauncher(shipped, 'echo "dyld: Library not loaded" >&2; exit 134');
    const out = await refreshWrapper(loadLayout(home, "darwin"), "darwin", { run, restart });
    expect(out).toMatchObject({ exitCode: ExitCode.WrapperBuildFailed });
    expect(out.error).toMatch(/does not start/);
    expect(restart).not.toHaveBeenCalled();
    expect(fs.readFileSync(exe, "utf8")).toBe(before);
  });

  it("status: shows the reason the installer recorded for a fallback", async () => {
    setup("fallback");
    const info = JSON.parse(fs.readFileSync(path.join(home, "install.json"), "utf8"));
    info.macosAppWrapper.reason = "node links @rpath/libnode.147.dylib";
    fs.writeFileSync(path.join(home, "install.json"), JSON.stringify(info, null, 2) + "\n");
    const s = await collectStatus(home, {
      probe: async () => null,
      checkLatest: offline,
      platform: "darwin",
      runWrapperScript: run,
    });
    expect(s.macosAppWrapper).toMatchObject({
      state: "fallback",
      reason: "node links @rpath/libnode.147.dylib",
    });
    expect(formatStatus(s)).toContain("libnode.147.dylib");
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ExitCode } from "../../src/host-cli/exit-codes.js";
import { loadLayout } from "../../src/host-cli/layout.js";
import { collectStatus, formatStatus } from "../../src/host-cli/status.js";
import { reloadLaunchdJob } from "../../src/host-cli/service.js";
import { checkWrapper, refreshWrapper, type ScriptRunner } from "../../src/host-cli/wrapper.js";
import {
  OLD_WRAPPER_EXE,
  WRAPPER_DIR,
  WRAPPER_EXE,
  sealBundle,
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
      oldLayout: false,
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

  it("refresh: an old-layout install is migrated and reloaded, not restarted", async () => {
    setup("active");
    // migrate edits the plist with the install's node, so a real one.
    node = process.execPath;
    const info = path.join(home, "install.json");
    const json = JSON.parse(fs.readFileSync(info, "utf8"));
    fs.writeFileSync(info, JSON.stringify({ ...json, node }, null, 2) + "\n");
    const old = path.join(home, OLD_WRAPPER_EXE);
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(home, WRAPPER_DIR, "Contents", "Info.plist"), "<plist/>\n");
    sealBundle(path.join(home, WRAPPER_DIR));
    const plist = path.join(fakeHome, "Library", "LaunchAgents", "com.mullion.primary.plist");
    fs.writeFileSync(
      plist,
      fs.readFileSync(plist, "utf8").replace("mullion-server", "mullion-node"),
    );

    const restart = vi.fn(async () => ({ ok: true as const }));
    const reload = vi.fn(async () => ({ ok: true as const }));
    const out = await refreshWrapper(loadLayout(home, "darwin"), "darwin", {
      run,
      restart,
      reload,
    });
    expect(out).toMatchObject({ exitCode: 0, rebuilt: true, restarted: true, nodeSource: node });
    expect(reload).toHaveBeenCalledWith("com.mullion.primary", plist);
    expect(restart).not.toHaveBeenCalled();
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.readFileSync(plist, "utf8")).toContain(path.join(home, WRAPPER_EXE));
  });

  it("refresh: a failed migration restarts nothing; a failed reload is reported", async () => {
    setup("active");
    const restart = vi.fn(async () => ({ ok: true as const }));
    const reload = vi.fn(async () => ({ ok: false as const, message: "bootstrap said no" }));
    const answer =
      (migrate: { code: number; stdout: string; stderr: string }): ScriptRunner =>
      async (file, args, t) =>
        args[0] === "check"
          ? { code: 0, stdout: JSON.stringify({ state: "active", oldLayout: true }), stderr: "" }
          : args[0] === "migrate"
            ? migrate
            : run(file, args, t);

    const failed = await refreshWrapper(loadLayout(home, "darwin"), "darwin", {
      run: answer({ code: 1, stdout: "", stderr: "no node\n" }),
      restart,
      reload,
    });
    expect(failed).toMatchObject({ exitCode: ExitCode.WrapperBuildFailed });
    expect(failed.error).toMatch(/no node/);
    expect(reload).not.toHaveBeenCalled();

    const unloaded = await refreshWrapper(loadLayout(home, "darwin"), "darwin", {
      run: answer({ code: 0, stdout: '{"migrated":true,"plist":"/p.plist"}\n', stderr: "" }),
      restart,
      reload,
    });
    expect(unloaded).toMatchObject({ exitCode: ExitCode.RestartFailed, rebuilt: true });
    expect(unloaded.error).toMatch(/bootstrap said no/);
    expect(restart).not.toHaveBeenCalled();
  });

  it("reloadLaunchdJob: bootstraps only once the label is gone", async () => {
    const calls: string[] = [];
    let registered = 2;
    const fake = async (_file: string, args: string[]) => {
      calls.push(args[0]);
      return { code: args[0] === "print" && registered-- <= 0 ? 113 : 0, output: "" };
    };
    expect(
      await reloadLaunchdJob("com.mullion.primary", "/p.plist", { uid: 501, run: fake }),
    ).toEqual({ ok: true });
    expect(calls).toEqual(["bootout", "print", "print", "print", "bootstrap"]);

    const refused = await reloadLaunchdJob("com.mullion.primary", "/p.plist", {
      uid: 501,
      waitMs: 0,
      run: async (_f, args) => ({ code: args[0] === "bootstrap" ? 5 : 0, output: "I/O error" }),
    });
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("I/O error") });
    expect(await reloadLaunchdJob("bad name!", "/p.plist", { uid: 501, run: fake })).toMatchObject({
      ok: false,
    });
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

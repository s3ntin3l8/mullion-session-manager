// scripts/run-with-env.sh — the launchd launcher's native-module preflight
// (issue #4012). better-sqlite3 and node-pty ship N-API prebuilds, so a Node
// major upgrade does not by itself invalidate them; a source build, a binary
// for another architecture, or a future addon that is not N-API can still
// fail dlopen. The launcher rebuilds those packages once per release
// directory and Node ABI when that happens, and still execs the server when
// it cannot heal.
//
// The .env is still PARSED, not sourced — the same contract as
// test/scripts/install-launchd.test.ts, re-checked here because the preflight
// now runs between the parse and the exec.

import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const LAUNCHER = fileURLToPath(new URL("../../scripts/run-with-env.sh", import.meta.url));

const describeWhereShRuns = process.platform === "win32" ? describe.skip : describe;

function writeShim(dir: string, name: string, body: string): void {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
}

interface Fixture {
  root: string;
  home: string;
  release: string;
  bin: string;
  other: string;
}

const roots: string[] = [];

function writeAddon(release: string, parts: string[], file: string): void {
  const dir = path.join(release, "node_modules", ...parts);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), "");
}

// What a macOS `npm ci` actually ships, plus one source build, plus two files
// the discovery must ignore: a `.node` outside prebuilds/build/Release, and a
// `build/Release` nested deeper than the package (node-gyp fixtures).
function seedRelease(release: string): void {
  fs.mkdirSync(release, { recursive: true });
  writeAddon(release, ["better-sqlite3", "prebuilds", "darwin-arm64"], "better_sqlite3.node");
  writeAddon(release, ["node-pty", "prebuilds", "darwin-arm64"], "pty.node");
  writeAddon(release, ["@scope", "native", "prebuilds", "linux-x64"], "native.node");
  writeAddon(release, ["some-nan-addon", "build", "Release"], "addon.node");
  writeAddon(release, ["decoy", "lib"], "decoy.node");
  writeAddon(release, ["node-gyp", "test", "fixtures", "build", "Release"], "fixture.node");
}

const REBUILD = "rebuild @scope/native better-sqlite3 node-pty some-nan-addon";

function makeFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-run-with-env-"));
  roots.push(root);
  const home = path.join(root, "home");
  const release = path.join(root, "releases", "1.2.3");
  const bin = path.join(root, "bin");
  const other = path.join(root, "other");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  seedRelease(release);
  fs.writeFileSync(
    path.join(home, ".env"),
    // A space, a `$` and a backtick: sourcing the file would execute it.
    "MULLION_AGENT_NAME=Studio Mac\nMULLION_TOKEN='a$b`c`d'\n# a comment\n\n",
  );
  writeShim(
    bin,
    "node",
    `#!/bin/sh
printf '%s\\n' "$*" >> "$NODE_LOG"
if [ "$1" = "-p" ]; then
  printf '%s\\n' "\${FAKE_NODE_ABI:-127}"
  exit 0
fi
if [ "$1" = "dist/server.js" ]; then
  printf 'EXEC agent=%s token=%s\\n' "$MULLION_AGENT_NAME" "$MULLION_TOKEN" >> "$NODE_LOG"
  exit 0
fi
mode=$(cat "$NODE_MODE" 2>/dev/null || echo ok)
case "$mode" in
  abi)
    echo "Error: was compiled against a different Node.js version using NODE_MODULE_VERSION 115. ERR_DLOPEN_FAILED" >&2
    exit 1
    ;;
  abi-once)
    n=0
    [ -f "$NODE_COUNT" ] && n=$(cat "$NODE_COUNT")
    n=$((n + 1))
    printf '%s\\n' "$n" > "$NODE_COUNT"
    if [ "$n" -eq 1 ]; then
      echo "Error: ERR_DLOPEN_FAILED" >&2
      exit 1
    fi
    exit 0
    ;;
  other)
    echo "Error: Cannot find module './missing'" >&2
    exit 1
    ;;
esac
exit 0
`,
  );
  // The npm that belongs next to a binary named `node`. PATH is arranged so
  // a different npm comes first; the rebuild links this one in ahead of it.
  // The wrapper install has no npm beside `mullion-node`; that layout is its
  // own test. This shim also records `command -v node`, which has to be
  // `$MULLION_NODE_BIN` and not whatever `node` was already on PATH.
  writeShim(
    bin,
    "npm",
    `#!/bin/sh
# The marker is written before npm runs, so a kill during the rebuild is
# already recorded. Moving that write to after the rebuild fails this check.
if [ ! -s "$MULLION_HOME/native-module-rebuild" ]; then
  echo "marker missing while npm is running" >> "$NPM_LOG"
  exit 3
fi
printf 'PATH=%s\\n' "$PATH" >> "$NPM_LOG"
_node=$(command -v node)
printf 'NODE=%s\\n' "$_node" >> "$NPM_LOG"
# Captured while the rebuild's directory still exists. "none" means the
# node on PATH is not a symlink to $MULLION_NODE_BIN.
printf 'NODE_TARGET=%s\\n' "$(readlink "$_node" 2>/dev/null || echo none)" >> "$NPM_LOG"
if [ -e "$(dirname "$_node")/npm" ]; then
  echo NODE_DIR_HAS_NPM >> "$NPM_LOG"
fi
printf '%s\\n' "$*" >> "$NPM_LOG"
if [ -n "\${NPM_SLEEP_PLAIN:-}" ]; then
  sleep "$NPM_SLEEP_PLAIN"
  echo slept >> "$NPM_LOG"
fi
if [ -n "\${NPM_SLEEP:-}" ]; then
  trap '' TERM
  # A shell that itself ignores TERM, not an exec'd sleep. The group SIGTERM
  # leaves this pid alive; only the process-group SIGKILL makes it die.
  sh -c 'printf "%s\\n" "$$" > "$NPM_CHILD_PID"; trap "" TERM; while :; do sleep 1; done' &
  while :; do sleep 1; done
fi
code=$(cat "$NPM_EXIT" 2>/dev/null || echo 0)
exit "$code"
`,
  );
  writeShim(
    other,
    "npm",
    `#!/bin/sh
echo WRONG >> "$NPM_LOG"
exit 0
`,
  );
  return { root, home, release, bin, other };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

interface RunResult {
  stdout: string;
  stderr: string;
  nodeLog: string;
  npmLog: string;
}

async function runLauncher(
  fixture: Fixture,
  options: {
    cwd?: string;
    mode?: string;
    npmExit?: string;
    abi?: string;
    sleepSeconds?: string;
    timeoutSeconds?: string;
    plainSleepSeconds?: string;
    nodeBin?: string;
    path?: string;
  } = {},
): Promise<RunResult> {
  const nodeLog = path.join(fixture.bin, "node.log");
  const npmLog = path.join(fixture.bin, "npm.log");
  const childPid = path.join(fixture.bin, "npm-child.pid");
  fs.writeFileSync(path.join(fixture.bin, "node.mode"), options.mode ?? "ok");
  fs.writeFileSync(path.join(fixture.bin, "npm.exit"), options.npmExit ?? "0");
  const { stdout, stderr } = await execFileAsync("sh", [LAUNCHER], {
    cwd: options.cwd ?? fixture.release,
    env: {
      // `other` is first, and its npm is the wrong one. When `npm` sits
      // beside `$MULLION_NODE_BIN`, the rebuild links that npm in front.
      PATH: options.path ?? `${fixture.other}:${fixture.bin}:${process.env.PATH ?? ""}`,
      HOME: fixture.home,
      MULLION_HOME: fixture.home,
      MULLION_NODE_BIN: options.nodeBin ?? path.join(fixture.bin, "node"),
      NODE_LOG: nodeLog,
      NODE_MODE: path.join(fixture.bin, "node.mode"),
      NODE_COUNT: path.join(fixture.bin, "node.count"),
      NPM_LOG: npmLog,
      NPM_EXIT: path.join(fixture.bin, "npm.exit"),
      NPM_CHILD_PID: childPid,
      ...(options.sleepSeconds ? { NPM_SLEEP: options.sleepSeconds } : {}),
      ...(options.plainSleepSeconds ? { NPM_SLEEP_PLAIN: options.plainSleepSeconds } : {}),
      ...(options.timeoutSeconds
        ? { MULLION_NATIVE_REBUILD_TIMEOUT_SECONDS: options.timeoutSeconds }
        : {}),
      FAKE_NODE_ABI: options.abi ?? "127",
    },
  });
  return {
    stdout,
    stderr,
    nodeLog: fs.existsSync(nodeLog) ? fs.readFileSync(nodeLog, "utf8") : "",
    npmLog: fs.existsSync(npmLog) ? fs.readFileSync(npmLog, "utf8") : "",
  };
}

function preflightLines(nodeLog: string): string[] {
  return nodeLog.split("\n").filter((line) => line.includes("--input-type=commonjs"));
}

function rebuildCommands(npmLog: string): string[] {
  return npmLog.split("\n").filter((line) => line.startsWith("rebuild "));
}

function nodeTarget(npmLog: string): string {
  const line = npmLog.split("\n").find((entry) => entry.startsWith("NODE_TARGET="));
  return line ? line.slice("NODE_TARGET=".length) : "";
}

function markerLines(home: string): string[] {
  const file = path.join(home, "native-module-rebuild");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
}

describeWhereShRuns("scripts/run-with-env.sh native-module preflight", () => {
  it("loads the discovered addons in one node process, does not rebuild, and execs the server with the parsed .env", async () => {
    const fixture = makeFixture();
    const { stderr, nodeLog, npmLog } = await runLauncher(fixture);

    const preflight = preflightLines(nodeLog);
    expect(preflight).toHaveLength(1);
    expect(preflight[0]).toContain(" better-sqlite3");
    expect(preflight[0]).toContain(" node-pty");
    expect(preflight[0]).toContain(" @scope/native");
    expect(preflight[0]).toContain(" some-nan-addon");
    // Not a package addon, and not a fixture nested under the package.
    expect(preflight[0]).not.toContain("decoy");
    expect(preflight[0]).not.toContain("node-gyp");
    expect(preflight[0]).not.toContain("fixture");
    // The ABI (`node -p process.versions.modules`) is only asked for when a
    // rebuild is on the table. Match the invocation, not the substring: the
    // discovered package `node-pty` contains `-p`.
    expect(nodeLog).not.toMatch(/^-p /m);
    expect(npmLog).toBe("");
    expect(stderr).not.toMatch(/rebuilding/);
    expect(nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");
    expect(markerLines(fixture.home)).toEqual([]);
  });

  it("rebuilds the discovered packages once on an ABI mismatch, then execs the server", async () => {
    const fixture = makeFixture();
    const { stderr, nodeLog, npmLog } = await runLauncher(fixture, { mode: "abi" });

    // The load is tried, the addons are rebuilt, the load is tried again.
    expect(preflightLines(nodeLog)).toHaveLength(2);
    expect(nodeLog).toMatch(/^-p /m);
    expect(rebuildCommands(npmLog)).toEqual([REBUILD]);
    expect(npmLog).not.toContain("WRONG");
    expect(npmLog).not.toContain("marker missing");
    const pathLine = npmLog.split("\n").find((line) => line.startsWith("PATH="));
    const first = pathLine?.slice("PATH=".length).split(":")[0];
    expect(first).toBeTruthy();
    expect(first).not.toBe(fixture.bin);
    expect(first).not.toBe(fixture.other);
    // The directory is removed when npm returns, so the symlink is recorded
    // from inside npm: it points at the binary the preflight used, and the
    // npm beside that binary is linked in ahead of the decoy.
    expect(nodeTarget(npmLog)).toBe(path.join(fixture.bin, "node"));
    expect(npmLog).toContain("NODE_DIR_HAS_NPM");
    expect(stderr).toContain(
      `mullion: native modules failed to load for this Node; rebuilding: ${REBUILD.slice("rebuild ".length)}`,
    );
    // npm exited 0, but the fake node stays on the ABI error, so the rebuild
    // did not heal the load. That must not stop the server, and the pair
    // stays recorded so KeepAlive does not try again.
    expect(stderr).toContain("mullion: the rebuild did not fix the addons");
    expect(stderr).toContain(`delete ${path.join(fixture.home, "native-module-rebuild")} to retry`);
    expect(stderr).not.toContain("mullion: native module rebuild succeeded");
    expect(nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");
    expect(markerLines(fixture.home)).toEqual([`${fs.realpathSync(fixture.release)}\t127`]);
  });

  it("rebuilds under the app wrapper's mullion-node, whose directory has no node and no npm", async () => {
    const fixture = makeFixture();
    const macOs = path.join(fixture.root, "Mullion Server.app", "Contents", "MacOS");
    fs.mkdirSync(macOs, { recursive: true });
    const wrapper = path.join(macOs, "mullion-node");
    fs.copyFileSync(path.join(fixture.bin, "node"), wrapper);
    fs.chmodSync(wrapper, 0o755);
    const decoy = path.join(fixture.root, "decoy-node");
    fs.mkdirSync(decoy, { recursive: true });
    writeShim(
      decoy,
      "node",
      `#!/bin/sh
echo WRONG-NODE >> "$NODE_LOG"
exit 1
`,
    );
    const { stderr, nodeLog, npmLog } = await runLauncher(fixture, {
      mode: "abi",
      nodeBin: wrapper,
      // A wrong `node` is first. The good npm is the one already on PATH,
      // not a sibling of mullion-node — that directory has neither.
      path: `${decoy}:${fixture.bin}:${process.env.PATH ?? ""}`,
    });

    expect(rebuildCommands(npmLog)).toEqual([REBUILD]);
    expect(npmLog).not.toContain("WRONG");
    expect(nodeLog).not.toContain("WRONG-NODE");
    expect(nodeTarget(npmLog)).toBe(wrapper);
    expect(npmLog).not.toContain("NODE_DIR_HAS_NPM");
    expect(stderr).toContain("rebuilding:");
    expect(stderr).not.toContain("npm would not run under");
    expect(nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");
    const pathLine = npmLog.split("\n").find((line) => line.startsWith("PATH="));
    const first = pathLine?.slice("PATH=".length).split(":")[0] ?? "";
    expect(first).not.toBe(macOs);
    expect(first).not.toBe(decoy);
  });

  it("skips the rebuild when the job's node is a symlink chain past the resolver's cap", async () => {
    const fixture = makeFixture();
    // Twenty hops still exec (the kernel follows them) but canonical_path
    // gives up at 16, which is what makes the guard skip instead of rebuilding
    // for a node it could not prove. Deleting that guard runs npm.
    let link = path.join(fixture.bin, "node");
    for (let hop = 1; hop <= 20; hop++) {
      const next = path.join(fixture.bin, `node.hop${hop}`);
      fs.symlinkSync(link, next);
      link = next;
    }
    const { stderr, nodeLog, npmLog } = await runLauncher(fixture, {
      mode: "abi",
      nodeBin: link,
    });

    expect(preflightLines(nodeLog)).toHaveLength(1);
    expect(npmLog).toBe("");
    expect(stderr).toContain(`mullion: npm would not run under ${link}`);
    expect(stderr).toContain("scripts/macos-app-wrapper.sh build");
    expect(nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");
    expect(markerLines(fixture.home)).toEqual([`${fs.realpathSync(fixture.release)}\t127`]);
  });

  it("forgets the marker when the rebuild makes the addons load, so a later regression retries", async () => {
    const fixture = makeFixture();
    const healed = await runLauncher(fixture, { mode: "abi-once" });
    expect(healed.stderr).toContain("mullion: native module rebuild succeeded");
    expect(healed.nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");
    expect(markerLines(fixture.home)).toEqual([]);

    const again = await runLauncher(fixture, { mode: "abi" });
    expect(rebuildCommands(again.npmLog)).toHaveLength(2);
    expect(markerLines(fixture.home)).toEqual([`${fs.realpathSync(fixture.release)}\t127`]);
  });

  it("execs the server after a failed rebuild, and does not rebuild again for the same release and ABI", async () => {
    const fixture = makeFixture();
    const first = await runLauncher(fixture, { mode: "abi", npmExit: "1" });

    expect(rebuildCommands(first.npmLog)).toEqual([REBUILD]);
    expect(first.stderr).toContain("mullion: the rebuild did not fix the addons");
    expect(first.nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");

    // KeepAlive's next start: same release (including through the `current`
    // symlink the job's WorkingDirectory actually is), same ABI.
    const current = path.join(fixture.root, "current");
    fs.symlinkSync(fixture.release, current);
    const second = await runLauncher(fixture, { mode: "abi", npmExit: "1", cwd: current });
    expect(rebuildCommands(second.npmLog)).toEqual(rebuildCommands(first.npmLog));
    expect(second.stderr).toContain(
      "mullion: native module rebuild already attempted for this release and Node ABI; not retrying",
    );
    expect(second.nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");
    // No second preflight: the rebuild was skipped, so nothing changed.
    // node.log is appended across runs; only this run's lines count.
    expect(preflightLines(second.nodeLog.slice(first.nodeLog.length))).toHaveLength(1);

    // A different ABI, and a different release directory, each get one try.
    const third = await runLauncher(fixture, { mode: "abi", npmExit: "1", abi: "130" });
    expect(rebuildCommands(third.npmLog)).toEqual([REBUILD, REBUILD]);

    const next = path.join(fixture.root, "releases", "1.2.4");
    seedRelease(next);
    const fourth = await runLauncher(fixture, { mode: "abi", npmExit: "1", cwd: next });
    expect(rebuildCommands(fourth.npmLog)).toHaveLength(3);
    expect(markerLines(fixture.home)).toEqual([
      `${fs.realpathSync(fixture.release)}\t127`,
      `${fs.realpathSync(fixture.release)}\t130`,
      `${fs.realpathSync(next)}\t127`,
    ]);
  });

  it("does not rebuild when the preflight fails for a reason other than an ABI mismatch", async () => {
    const fixture = makeFixture();
    const { stderr, nodeLog, npmLog } = await runLauncher(fixture, { mode: "other" });

    expect(preflightLines(nodeLog)).toHaveLength(1);
    expect(npmLog).toBe("");
    expect(stderr).toContain("Cannot find module");
    expect(stderr).not.toMatch(/rebuilding/);
    expect(nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");
    expect(markerLines(fixture.home)).toEqual([]);
  });

  it("records the attempt before npm runs, and a rebuild that ignores SIGTERM is still killed", async () => {
    const fixture = makeFixture();
    const started = Date.now();
    const first = await runLauncher(fixture, {
      mode: "abi",
      sleepSeconds: "30",
      timeoutSeconds: "1",
    });
    const elapsed = Date.now() - started;
    // 1s budget + 2s grace, not the 30s sleep. A marker written only after
    // npm returns never gets here: the shim exits 3 immediately, and the
    // "marker missing" line is how that shows up.
    expect(elapsed).toBeLessThan(12_000);
    expect(first.npmLog).not.toContain("marker missing");
    expect(rebuildCommands(first.npmLog)).toEqual([REBUILD]);
    expect(first.stderr).toContain("mullion: the rebuild did not fix the addons");
    expect(first.nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");
    expect(markerLines(fixture.home)).toEqual([`${fs.realpathSync(fixture.release)}\t127`]);
    const childPid = fs.readFileSync(path.join(fixture.bin, "npm-child.pid"), "utf8").trim();
    expect(() => process.kill(Number(childPid), 0)).toThrow();

    const second = await runLauncher(fixture, {
      mode: "abi",
      sleepSeconds: "30",
      timeoutSeconds: "1",
    });
    expect(rebuildCommands(second.npmLog)).toEqual([REBUILD]);
    expect(second.stderr).toContain("not retrying");
  });

  it("keeps the default timeout when the override is not a positive integer", async () => {
    for (const timeoutSeconds of ["nope", "0"]) {
      const fixture = makeFixture();
      const started = Date.now();
      const result = await runLauncher(fixture, {
        mode: "abi",
        timeoutSeconds,
        plainSleepSeconds: "2",
      });
      const elapsed = Date.now() - started;
      // An unvalidated "nope" or "0" makes the watchdog's numeric test fail
      // and SIGTERM npm at once, so the plain sleep never finishes. The
      // default is 300s, which lets the 2s sleep complete.
      expect(result.npmLog).toContain("slept");
      expect(rebuildCommands(result.npmLog)).toEqual([REBUILD]);
      expect(result.stderr).toContain(
        "MULLION_NATIVE_REBUILD_TIMEOUT_SECONDS is not a positive integer",
      );
      expect(elapsed).toBeGreaterThan(1_500);
      expect(elapsed).toBeLessThan(12_000);
      expect(result.nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");
    }
  });
});

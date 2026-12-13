// scripts/run-with-env.sh — the launchd launcher's native-module preflight
// (issue #4012). A Homebrew node major upgrade leaves better-sqlite3 and
// node-pty compiled for the old ABI; launchd's KeepAlive would restart that
// crash forever. The launcher rebuilds those packages once per release
// directory and Node ABI, and still execs the server when it cannot heal.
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
}

const roots: string[] = [];

function writeAddon(release: string, parts: string[], file: string): void {
  const dir = path.join(release, "node_modules", ...parts);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), "");
}

// The release's node_modules, shaped the way `npm ci` leaves it: two real
// addons, a scoped one, and a `.node` that is NOT under build/Release (the
// preflight must ignore that one — the list is the find, not a hard-coded
// pair of package names).
function seedRelease(release: string): void {
  fs.mkdirSync(release, { recursive: true });
  writeAddon(release, ["better-sqlite3", "build", "Release"], "better_sqlite3.node");
  writeAddon(release, ["node-pty", "build", "Release"], "pty.node");
  writeAddon(release, ["@scope", "native", "build", "Release"], "native.node");
  writeAddon(release, ["decoy", "lib"], "decoy.node");
}

function makeFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-run-with-env-"));
  roots.push(root);
  const home = path.join(root, "home");
  const release = path.join(root, "releases", "1.2.3");
  const bin = path.join(root, "bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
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
  other)
    echo "Error: Cannot find module './missing'" >&2
    exit 1
    ;;
esac
exit 0
`,
  );
  writeShim(
    bin,
    "npm",
    `#!/bin/sh
printf '%s\\n' "$*" >> "$NPM_LOG"
code=$(cat "$NPM_EXIT" 2>/dev/null || echo 0)
exit "$code"
`,
  );
  return { root, home, release, bin };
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
  options: { cwd?: string; mode?: string; npmExit?: string; abi?: string } = {},
): Promise<RunResult> {
  const nodeLog = path.join(fixture.bin, "node.log");
  const npmLog = path.join(fixture.bin, "npm.log");
  fs.writeFileSync(path.join(fixture.bin, "node.mode"), options.mode ?? "ok");
  fs.writeFileSync(path.join(fixture.bin, "npm.exit"), options.npmExit ?? "0");
  const { stdout, stderr } = await execFileAsync("sh", [LAUNCHER], {
    cwd: options.cwd ?? fixture.release,
    env: {
      PATH: `${fixture.bin}:${process.env.PATH ?? ""}`,
      HOME: fixture.home,
      MULLION_HOME: fixture.home,
      MULLION_NODE_BIN: path.join(fixture.bin, "node"),
      NODE_LOG: nodeLog,
      NODE_MODE: path.join(fixture.bin, "node.mode"),
      NPM_LOG: npmLog,
      NPM_EXIT: path.join(fixture.bin, "npm.exit"),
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
    expect(preflight[0]).toContain("better_sqlite3.node");
    expect(preflight[0]).toContain("pty.node");
    expect(preflight[0]).toContain(`${path.sep}@scope${path.sep}native${path.sep}`);
    // Not under build/Release, so it is not an addon the server loads.
    expect(preflight[0]).not.toContain("decoy.node");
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
    expect(npmLog.trim()).toBe("rebuild @scope/native better-sqlite3 node-pty");
    expect(stderr).toContain(
      "mullion: native modules were built for a different Node.js ABI; rebuilding: @scope/native better-sqlite3 node-pty",
    );
    expect(stderr).toContain("mullion: native module rebuild succeeded");
    // The second load still fails in this fixture (the fake node stays on the
    // ABI error). That must not stop the server.
    expect(nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");
    expect(markerLines(fixture.home)).toEqual([`${fs.realpathSync(fixture.release)}\t127`]);
  });

  it("execs the server after a failed rebuild, and does not rebuild again for the same release and ABI", async () => {
    const fixture = makeFixture();
    const first = await runLauncher(fixture, { mode: "abi", npmExit: "1" });

    expect(first.npmLog.trim()).toBe("rebuild @scope/native better-sqlite3 node-pty");
    expect(first.stderr).toContain(
      "mullion: native module rebuild failed; starting the server anyway",
    );
    expect(first.nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");

    // KeepAlive's next start: same release (including through the `current`
    // symlink the job's WorkingDirectory actually is), same ABI.
    const current = path.join(fixture.root, "current");
    fs.symlinkSync(fixture.release, current);
    const second = await runLauncher(fixture, { mode: "abi", npmExit: "1", cwd: current });
    expect(second.npmLog.trim()).toBe(first.npmLog.trim());
    expect(second.stderr).toContain(
      "mullion: native module rebuild already attempted for this release and Node ABI; not retrying",
    );
    expect(second.nodeLog).toContain("EXEC agent=Studio Mac token=a$b`c`d");
    // No second preflight: the rebuild was skipped, so nothing changed.
    // node.log is appended across runs; only this run's lines count.
    expect(preflightLines(second.nodeLog.slice(first.nodeLog.length))).toHaveLength(1);

    // A different ABI, and a different release directory, each get one try.
    const third = await runLauncher(fixture, { mode: "abi", npmExit: "1", abi: "130" });
    expect(third.npmLog.trim().split("\n")).toEqual([
      "rebuild @scope/native better-sqlite3 node-pty",
      "rebuild @scope/native better-sqlite3 node-pty",
    ]);

    const next = path.join(fixture.root, "releases", "1.2.4");
    seedRelease(next);
    const fourth = await runLauncher(fixture, { mode: "abi", npmExit: "1", cwd: next });
    expect(fourth.npmLog.trim().split("\n")).toHaveLength(3);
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
});

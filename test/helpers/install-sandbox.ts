// The deploy/install.sh sandbox shared by test/scripts/install.test.ts and
// its -launchd/-systemd/-windows siblings, as install.test.ts's header
// describes it: $HOME redirected to a fresh temp dir, systemctl/systemd-run/
// npm/npx/curl/dtach/launchctl (and the Windows tools) shimmed on a pinned
// PATH, and runScript() re-running assertSandboxed() before every single
// invocation.
// It is one unit on purpose: INSTALL_SCRIPT is deliberately NOT exported, so
// runScript() is the only way a suite can reach the real script, and every
// call through it proves the shims resolve first.
//
// The suite-scoped state (fakeHome, binDir, baseEnv) is exported as live
// bindings that useInstallSandbox()'s hooks reassign before each test, so a
// suite reads them exactly as it did when they were describe-scoped lets.
import { describe, beforeEach, afterEach, expect } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { placeNodeBinary } from "./node-binary.js";

export const execFileAsync = promisify(execFile);

const INSTALL_SCRIPT = fileURLToPath(new URL("../../deploy/install.sh", import.meta.url));

export const describeOnLinux = process.platform === "linux" ? describe : describe.skip;

export function writeShim(binDir: string, name: string, script: string) {
  const p = path.join(binDir, name);
  fs.writeFileSync(p, script);
  fs.chmodSync(p, 0o755);
}

// Only the commands that could reach the network, run a slow real install,
// or touch the host's real systemd are stubbed — everything else (mkdir,
// tar, sed, grep, ln, mv, chmod, sha256sum) runs for real against real temp
// directories, same shape as self-update.test.ts's own writeShims.
function writeShims(binDir: string) {
  // Serves the one real curl call this suite ever lets through: the GitHub
  // "latest release" lookup. Every test pre-creates releases/<version>, so
  // the actual asset/checksum download branch is never reached — anything
  // else this shim sees is a bug in a test or in the script, so it fails
  // closed instead of silently reaching the real network.
  writeShim(
    binDir,
    "curl",
    `#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
for arg in "$@"; do
  case "$arg" in
    *api.github.com*)
      cat "$DIR/release.json"
      exit 0
      ;;
  esac
done
echo "unexpected curl invocation, refusing: $*" >&2
exit 1
`,
  );
  // npm/npx must never actually run — a suite pre-creates a complete
  // releases/<version> to skip the download-and-build branch, or writes its own
  // fakes to drive it. Exiting 1 (not 0) means an accidental real invocation fails the test
  // loudly instead of silently "succeeding".
  for (const name of ["npm", "npx"]) {
    writeShim(binDir, name, `#!/usr/bin/env bash\necho "unexpected $0 invocation" >&2\nexit 1\n`);
  }
  // Only ever \`command -v\`'d by the prerequisite check — never actually
  // invoked by install.sh itself (systemd-run is invoked at session-spawn
  // time by src/services/pty-manager.ts, not by this script; dtach is
  // invoked by that same runtime path). Real content doesn't matter, but a
  // stock CI runner doesn't have dtach installed at all, so without this
  // shim the prerequisite check fails in CI even though the real dtach
  // binary is never touched either way.
  for (const name of ["dtach", "systemd-run"]) {
    writeShim(binDir, name, "#!/usr/bin/env bash\nexit 0\n");
  }
  // systemctl — the command this repo's own history (issue #1469) got
  // burned by. Every invocation is appended to systemctl.log so tests can
  // assert on the exact sequence without ever touching a real systemd
  // --user manager. is-enabled/is-active report "not found" (exit 1) by
  // default, which keeps the disable-other-unit branch out of every test
  // that isn't specifically exercising it (a dedicated test overwrites this
  // shim to exercise that branch).
  writeShim(
    binDir,
    "systemctl",
    `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/systemctl.log"
case "$*" in
  *is-enabled*|*is-active*)
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
`,
  );
  // launchctl — the macOS counterpart of the systemctl shim above (issue
  // #1718). Every invocation is appended to launchctl.log so the darwin
  // branch's exact sequence can be asserted without ever touching a real
  // launchd.
  //
  // This one models launchd's STATE, not just exit codes, because the
  // installer now asks launchd whether a label is still registered (issue
  // #1924): `launchctl print DOMAIN/LABEL` exits 0 while the label is
  // registered and non-zero ("Could not find service") once it is not, and
  // the installer waits for that transition before bootstrapping the label
  // back. So the shim keeps a set of registered labels:
  //
  //   launchctl.loaded  — the labels launchd currently has registered
  //   launchctl.linger  — "label<TAB>count": a label that was booted out but
  //                        has NOT finished unloading, and how many more
  //                        `print` probes it will still report as registered
  //                        for. That is the real race (issue #1924): bootout
  //                        returns before the unload completes, so a
  //                        bootstrap issued immediately afterwards is refused.
  //
  // `bootstrap` refuses a label that is still registered, exactly as real
  // launchd does ("Bootstrap failed: 5: Input/output error") — which is what
  // makes the race observable here rather than merely described.
  //
  // LAUNCHCTL_TEST_LINGER sets how many probes a booted-out label keeps
  // reporting itself as registered (0 = it disappears at once). The default
  // is 0 — the fast case every other test wants.
  writeShim(
    binDir,
    "launchctl",
    `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/launchctl.log"
LOADED="$DIR/launchctl.loaded"
LINGER="$DIR/launchctl.linger"
# 0 when the label is not registered, 1 when it is.
registered() {
  LABEL="$1"
  if [ -f "$LINGER" ]; then
    COUNT="$(awk -F'\\t' -v l="$LABEL" '$1==l {print $2}' "$LINGER")"
    if [ -n "$COUNT" ] && [ "$COUNT" -gt 0 ]; then return 0; fi
  fi
  if [ -f "$LOADED" ] && grep -qxF "$LABEL" "$LOADED"; then return 0; fi
  return 1
}
case "$1" in
  print)
    LABEL="\${2##*/}"
    if registered "$LABEL"; then
      # A lingering label keeps reporting itself as registered for a while
      # (launchd's unload lagging the bootout's return), so the count ticks
      # down with each probe.
      if [ -f "$LINGER" ]; then
        COUNT="$(awk -F'\\t' -v l="$LABEL" '$1==l {print $2}' "$LINGER")"
        if [ -n "$COUNT" ] && [ "$COUNT" -gt 0 ]; then
          awk -F'\\t' -v l="$LABEL" 'BEGIN { OFS="\\t" } $1==l { print $1, $2-1 } $1!=l { print }' "$LINGER" > "$LINGER.tmp"
          mv "$LINGER.tmp" "$LINGER"
        fi
      fi
      exit 0
    fi
    echo "Bad request." >&2
    echo "Could not find service \\"$LABEL\\" in domain for user gui: 501" >&2
    exit 113
    ;;
  bootout)
    LABEL="\${2##*/}"
    LINGER_COUNT="\${LAUNCHCTL_TEST_LINGER:-0}"
    if [ "$LINGER_COUNT" -gt 0 ]; then
      # REPLACE any earlier entry for this label, so a second bootout of the
      # same label cannot leave two counters behind.
      if [ -f "$LINGER" ]; then
        awk -F'\\t' -v l="$LABEL" 'BEGIN { OFS="\\t" } $1!=l { print }' "$LINGER" > "$LINGER.tmp"
      else
        : > "$LINGER.tmp"
      fi
      printf '%s\\t%s\\n' "$LABEL" "$LINGER_COUNT" >> "$LINGER.tmp"
      mv "$LINGER.tmp" "$LINGER"
    fi
    if [ -f "$LOADED" ]; then
      grep -vxF "$LABEL" "$LOADED" > "$LOADED.tmp" 2>/dev/null || true
      mv "$LOADED.tmp" "$LOADED"
    fi
    exit 0
    ;;
  bootstrap)
    for last in "$@"; do PLIST="$last"; done
    LABEL="\${PLIST##*/}"
    LABEL="\${LABEL%.plist}"
    if registered "$LABEL"; then
      echo "Bootstrap failed: 5: Input/output error" >&2
      exit 5
    fi
    echo "$LABEL" >> "$LOADED"
    exit 0
    ;;
esac
exit 0
`,
  );
  // The Windows branch's tools (issue #2160), shimmed the way systemctl and
  // launchctl are, so its exact sequence is asserted on a Linux runner and a
  // real task is never registered. They are only reached when a test shims
  // `uname` as Git Bash's.
  //
  //   cygpath       identity — the paths are already native here
  //   powershell.exe  logs its arguments and PSModulePath, and keeps a
  //                   registry of tasks (schtasks.registered, "NAME|HOME"
  //                   lines): register-task.ps1's -TaskName adds one,
  //                   -TaskName ... -Remove drops it
  //   schtasks      answers `//Query //TN NAME [//XML]` from that registry
  writeShim(
    binDir,
    "cygpath",
    `#!/usr/bin/env bash\nfor last in "$@"; do P="$last"; done\nprintf '%s\\n' "$P"\n`,
  );
  writeShim(
    binDir,
    "powershell.exe",
    `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/powershell.log"
echo "PSModulePath=\${PSModulePath-unset}" >> "$DIR/powershell.env"
NAME=""; HOME_ARG=""; REMOVE=false
while [ $# -gt 0 ]; do
  case "$1" in
    -TaskName) NAME="$2"; shift ;;
    -MullionHome) HOME_ARG="$2"; shift ;;
    -Remove) REMOVE=true ;;
  esac
  shift
done
# POWERSHELL_TEST_DENY=1: registering is refused, as an account policy can
if [ -n "\${POWERSHELL_TEST_DENY:-}" ] && [ "$REMOVE" != true ]; then
  echo "register-task: Access is denied." >&2
  exit 1
fi
REG="$DIR/schtasks.registered"
if [ -n "$NAME" ]; then
  touch "$REG"
  awk -F'|' -v n="$NAME" '$1 != n' "$REG" > "$REG.tmp"
  mv "$REG.tmp" "$REG"
  if [ "$REMOVE" != true ]; then echo "$NAME|$HOME_ARG" >> "$REG"; fi
fi
exit 0
`,
  );
  writeShim(
    binDir,
    "schtasks",
    `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/schtasks.log"
NAME=""; XML=false
while [ $# -gt 0 ]; do
  case "$1" in
    //TN) NAME="$2"; shift ;;
    //XML) XML=true ;;
  esac
  shift
done
LINE="$(awk -F'|' -v n="$NAME" '$1 == n' "$DIR/schtasks.registered" 2>/dev/null | head -1)"
if [ -z "$LINE" ]; then
  echo "ERROR: The system cannot find the file specified." >&2
  exit 1
fi
if [ "$XML" = true ]; then
  echo "<Task><Actions><Exec><WorkingDirectory>\${LINE#*|}</WorkingDirectory></Exec></Actions></Task>"
else
  echo "TaskName: $NAME"
fi
`,
  );
  // A real file (not a symlink) for the node binary — same reasoning as
  // self-update.test.ts's own writeShims: a symlinked binary can resolve
  // its own sibling paths differently, and this also gives the prereq
  // check's \`command -v node\` a binary that lives inside binDir, which the
  // CHANGEME-substitution assertions below rely on.
  placeNodeBinary(path.join(binDir, "node"));
}

// This suite may itself be running inside a Mullion-hosted session, which
// injects its own MULLION_* vars (MULLION_TRUST_GATEWAY, MULLION_HOME,
// etc.) into every child process's environment. Those must never leak into
// the script under test — otherwise its behavior would depend on whichever
// session happens to run this suite instead of each test's own deliberately
// -set env.
function scrubbedEnv(): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("MULLION_")) continue;
    scrubbed[key] = value;
  }
  return scrubbed;
}

export let fakeHome: string;
export let binDir: string;
let xdgRuntimeDir: string;
export let baseEnv: NodeJS.ProcessEnv;

// Registers the per-test sandbox hooks on the calling describe block.
export function useInstallSandbox(): void {
  beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "install-test-home-"));
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-test-bin-"));
    xdgRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-test-xdg-"));
    writeShims(binDir);
    fs.writeFileSync(
      path.join(binDir, "release.json"),
      JSON.stringify({
        tag_name: "v9.9.9",
        assets: [
          { name: "mullion-9.9.9.tgz", browser_download_url: "file:///unused.tgz" },
          { name: "mullion-9.9.9.tgz.sha256", browser_download_url: "file:///unused.sha256" },
        ],
      }),
    );

    baseEnv = scrubbedEnv();
    // Pinned, not inherited: the sandbox needs only the shim dir (which holds
    // node, npm, dtach, curl, ... ) plus the trusted system dirs. A caller's
    // PATH can put a non-GNU `rm` (a recoverable-delete shim) ahead of
    // /bin/rm and change what the installer's removals actually do.
    baseEnv.PATH = [
      binDir,
      "/usr/local/sbin",
      "/usr/local/bin",
      "/usr/sbin",
      "/usr/bin",
      "/sbin",
      "/bin",
    ].join(":");
    // The actual safety-critical override: install.sh's ~/.config and
    // ~/.local/bin writes are bash tilde-expansions of $HOME.
    baseEnv.HOME = fakeHome;
    // Defense in depth beyond the systemctl shim above: even a leaked real
    // `systemctl --user` invocation can't reach a real user manager without
    // a real bus to talk to.
    baseEnv.XDG_RUNTIME_DIR = xdgRuntimeDir;
    delete baseEnv.DBUS_SESSION_BUS_ADDRESS;
  });

  afterEach(() => {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(xdgRuntimeDir, { recursive: true, force: true });
  });
}

export function freshMullionHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "install-test-mullionhome-"));
}

// The files install.sh's release verification loads (release_problem in
// scripts/portable.sh), as stubs.
export const RELEASE_STUBS: Record<string, string> = {
  "dist/server.js": "",
  "dist/app.js": "",
  "scripts/windows-launcher.mjs": "",
  "node_modules/better-sqlite3/index.js": "module.exports = class { close() {} };\n",
  "node_modules/node-pty/index.js": "",
};

export function writeReleaseStubs(releaseDir: string, stubs = RELEASE_STUBS) {
  for (const [file, content] of Object.entries(stubs)) {
    fs.mkdirSync(path.dirname(path.join(releaseDir, file)), { recursive: true });
    fs.writeFileSync(path.join(releaseDir, file), content);
  }
}

// Pre-creates a complete releases/<version> so install.sh's own "already
// exists, reusing it" branch is taken, which is what lets a test skip the real curl download / sha256sum / tar /
// npm ci / playwright install branch entirely.
export function skipDownload(mullionHome: string, opts: { withCli?: boolean } = {}) {
  const releaseDir = path.join(mullionHome, "releases", "9.9.9");
  writeReleaseStubs(releaseDir);
  if (opts.withCli) {
    fs.mkdirSync(path.join(releaseDir, "dist", "cli"), { recursive: true });
    fs.writeFileSync(path.join(releaseDir, "dist", "cli", "mullion.mjs"), "// fake cli\n");
  }
  return releaseDir;
}

export function readEnvFile(mullionHome: string): string {
  return fs.readFileSync(path.join(mullionHome, ".env"), "utf8");
}

export function readSystemctlLog(): string[] {
  const p = path.join(binDir, "systemctl.log");
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0);
}

// The load-bearing safety check: proves the dangerous commands actually
// resolve into the temp shim dir under the exact env runScript() is about
// to hand the real script, not into /usr/bin or wherever the real system
// binaries live. Also asserted as its own test below, per this issue's
// own "verify this works before trusting any test result" requirement.
export async function assertSandboxed(env: NodeJS.ProcessEnv) {
  const dangerous = ["systemctl", "systemd-run", "curl", "npm", "npx", "dtach", "launchctl"];
  const { stdout } = await execFileAsync(
    "bash",
    ["-c", dangerous.map((cmd) => `command -v ${cmd}`).join("; ")],
    { env },
  );
  const resolved = stdout.trim().split("\n").filter(Boolean);
  expect(resolved).toHaveLength(dangerous.length);
  for (const resolvedPath of resolved) {
    expect(path.dirname(resolvedPath)).toBe(binDir);
  }
  expect(env.HOME).not.toBe(os.homedir());
}

export function runScript(args: string[], opts: { env?: Record<string, string> } = {}) {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...opts.env };
  return assertSandboxed(env).then(() =>
    execFileAsync("bash", [INSTALL_SCRIPT, ...args], { env, timeout: 20_000 }),
  );
}

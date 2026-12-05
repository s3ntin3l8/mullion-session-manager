// deploy/mullion-install.sh is the clone-free entry point: it resolves the
// latest published release, downloads it, verifies its checksum, and then
// runs the deploy/install.sh that is INSIDE that release.
//
// The properties worth guarding in CI are the ones that keep it honest:
//
//   1. it never reaches the network for anything but the release itself, and
//      it verifies the download's checksum BEFORE extracting anything — a
//      tampered asset must abort the run with nothing installed;
//   2. it forwards every argument to the release's own installer verbatim,
//      so the bootstrap and the clone path install identically;
//   3. it leaves nothing behind (its temp dir is removed on every exit).
//
// The installer it hands off to is a fixture, not the real deploy/install.sh:
// this suite is about the bootstrap's contract, and running the real
// installer here would provision a host.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { pinnedPath, TRUSTED_SYSTEM_DIRS as TRUSTED_DIRS } from "../helpers/pinned-path.js";

const execFileAsync = promisify(execFile);

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BOOTSTRAP = path.join(REPO_ROOT, "deploy", "mullion-install.sh");

const VERSION = "9.9.9";
const TAG = `v${VERSION}`;
const TARBALL_NAME = `mullion-${VERSION}.tgz`;
const REPO = "s3ntin3l8/mullion-session-manager";

let tmpDir: string;
let binDir: string;
let fixtureDir: string;
let outDir: string;
let scratchDir: string;
let tarballPath: string;
let checksumPath: string;
let argsFile: string;
let codeFile: string;
let curlLog: string;

/**
 * The curl stub serves the three calls the bootstrap makes and refuses
 * everything else, so a run that reaches for anything unexpected fails loudly
 * instead of touching the network.
 */
const CURL_STUB = `#!/usr/bin/env bash
set -euo pipefail
# Every invocation is recorded, so a test can assert that the bootstrap did
# NOT reach the network at all — a "fails early" claim that is otherwise
# unpinned: the same stderr and exit status would come out of a script that
# had already downloaded the release.
printf '%s\\n' "$*" >>"$MULLION_TEST_CURL_LOG"
out=""
url=""
prev=""
for arg in "$@"; do
  case "$prev" in
    -o) out="$arg" ;;
  esac
  prev="$arg"
  case "$arg" in
    http://* | https://*) url="$arg" ;;
  esac
done
case "$url" in
  */releases/latest)
    printf '%s\\n' "$MULLION_TEST_LATEST_URL"
    ;;
  *.sha256)
    cp "$MULLION_TEST_CHECKSUM" "$out"
    ;;
  *.tgz)
    cp "$MULLION_TEST_TARBALL" "$out"
    ;;
  *)
    echo "unexpected curl invocation, refusing: $*" >&2
    exit 1
    ;;
esac
`;

/**
 * The fixture's stand-in for the release's own deploy/install.sh. It records
 * its arguments and, like the real one, takes the pairing code from the first
 * line of stdin when MULLION_AGENT_PAIRING_CODE_STDIN=1 — recording it, so a
 * test can prove it arrived. The MULLION_TEST_INSTALLER_* knobs make it print
 * (stdout, stderr) and exit as a test needs.
 */
const FAKE_INSTALLER = `#!/usr/bin/env bash
printf '%s\\n' "$@" >"$MULLION_TEST_INSTALLER_ARGS"
if [ "\${MULLION_AGENT_PAIRING_CODE_STDIN:-}" = 1 ]; then
  IFS= read -r code || true
  printf '%s' "$code" >"$MULLION_TEST_INSTALLER_CODE"
fi
if [ -n "\${MULLION_TEST_INSTALLER_STDOUT:-}" ]; then printf '%s\\n' "$MULLION_TEST_INSTALLER_STDOUT"; fi
if [ -n "\${MULLION_TEST_INSTALLER_STDERR:-}" ]; then printf '%s\\n' "$MULLION_TEST_INSTALLER_STDERR" >&2; fi
exit "\${MULLION_TEST_INSTALLER_EXIT:-0}"
`;

function writeChecksum(hex: string) {
  fs.writeFileSync(checksumPath, `${hex}  ${TARBALL_NAME}\n`);
}

/** Portable sha256 — macOS ships `shasum`, not GNU's `sha256sum`. */
function sha256Of(file: string): string {
  const isDarwin = process.platform === "darwin";
  const stdout = execFileSync(
    isDarwin ? "shasum" : "sha256sum",
    isDarwin ? ["-a", "256", file] : [file],
    {
      encoding: "utf8",
    },
  );
  return stdout.split(/\s+/)[0];
}

function runBootstrap(args: string[], env: Record<string, string> = {}, stdin = "") {
  const pending = execFileAsync("sh", [BOOTSTRAP, ...args], {
    timeout: 30_000,
    env: {
      ...process.env,
      PATH: pinnedPath(binDir),
      TMPDIR: scratchDir,
      MULLION_TEST_LATEST_URL: `https://github.com/${REPO}/releases/tag/${TAG}`,
      MULLION_TEST_TARBALL: tarballPath,
      MULLION_TEST_CHECKSUM: checksumPath,
      MULLION_TEST_INSTALLER_ARGS: argsFile,
      MULLION_TEST_INSTALLER_CODE: codeFile,
      MULLION_TEST_CURL_LOG: curlLog,
      ...env,
    },
  });
  // A run that exits before reading stdin (--help, an early argument error)
  // may close the pipe first; the EPIPE that write then raises is expected,
  // not an uncaught error.
  pending.child.stdin?.on("error", () => {});
  pending.child.stdin?.end(stdin);
  return pending;
}

/** Runs a command expected to fail, and hands back what it printed. */
async function failureOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", code: e.code };
  }
  throw new Error("expected the command to fail, but it succeeded");
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-bootstrap-"));
  binDir = path.join(tmpDir, "bin");
  fixtureDir = path.join(tmpDir, "fixture");
  outDir = path.join(tmpDir, "out");
  scratchDir = path.join(tmpDir, "scratch");
  tarballPath = path.join(outDir, TARBALL_NAME);
  checksumPath = path.join(outDir, `${TARBALL_NAME}.sha256`);
  argsFile = path.join(tmpDir, "installer-args.txt");
  codeFile = path.join(tmpDir, "installer-code.txt");
  curlLog = path.join(tmpDir, "curl.log");

  for (const dir of [binDir, fixtureDir, outDir, scratchDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // The fixture release: a payload whose deploy/install.sh records the
  // arguments it was handed.
  fs.mkdirSync(path.join(fixtureDir, "deploy"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "deploy", "install.sh"), FAKE_INSTALLER);
  fs.writeFileSync(path.join(fixtureDir, "scripts", "portable.sh"), "# portable helpers\n");

  execFileSync("tar", ["-czf", tarballPath, "-C", fixtureDir, "."]);
  writeChecksum(sha256Of(tarballPath));

  fs.writeFileSync(path.join(binDir, "curl"), CURL_STUB, { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("deploy/mullion-install.sh", () => {
  it("runs the release's own installer with the arguments forwarded verbatim", async () => {
    const { stdout } = await runBootstrap(["--role", "agent", "/tmp/mullion-home"]);

    expect(fs.existsSync(argsFile)).toBe(true);
    const forwarded = fs
      .readFileSync(argsFile, "utf8")
      .split("\n")
      .filter((l) => l.length > 0);
    expect(forwarded).toEqual(["--role", "agent", "/tmp/mullion-home"]);

    // It reports what it resolved, so an operator can see which release they
    // got and where it is going before the installer starts.
    expect(stdout).toContain(TAG);
    expect(stdout).toContain("/tmp/mullion-home");
  });

  it("propagates the installer's exit status", async () => {
    const failure = await failureOf(
      runBootstrap(["/tmp/mullion-home"], { MULLION_TEST_INSTALLER_EXIT: "3" }),
    );

    expect(failure.code).toBe(3);
    expect(failure.stderr).toContain("exited with status 3");
  });

  it("fails closed on a checksum mismatch, installing nothing", async () => {
    writeChecksum("0".repeat(64));

    const failure = await failureOf(runBootstrap(["/tmp/mullion-home"]));

    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain("checksum verification FAILED");
    // Nothing was extracted, so the installer never ran.
    expect(fs.existsSync(argsFile)).toBe(false);
  });

  it("refuses a release that carries no installer", async () => {
    fs.rmSync(path.join(fixtureDir, "deploy", "install.sh"));
    execFileSync("tar", ["-czf", tarballPath, "-C", fixtureDir, "."]);
    writeChecksum(sha256Of(tarballPath));

    const failure = await failureOf(runBootstrap(["/tmp/mullion-home"]));

    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain("does not contain deploy/install.sh");
    expect(fs.existsSync(argsFile)).toBe(false);
  });

  it("refuses when the latest release cannot be resolved", async () => {
    const failure = await failureOf(
      runBootstrap(["/tmp/mullion-home"], {
        MULLION_TEST_LATEST_URL: "https://github.com/s3ntin3l8/mullion-session-manager/releases",
      }),
    );

    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain("could not resolve the latest release");
    expect(fs.existsSync(argsFile)).toBe(false);
  });

  it("removes its temp directory on every exit path", async () => {
    await runBootstrap(["/tmp/mullion-home"]);
    expect(fs.readdirSync(scratchDir)).toEqual([]);

    // ...and on the failure path too.
    writeChecksum("0".repeat(64));
    await failureOf(runBootstrap(["/tmp/mullion-home"]));
    expect(fs.readdirSync(scratchDir)).toEqual([]);
  });

  it("prints usage for --help and installs nothing", async () => {
    const { stdout } = await runBootstrap(["--help"]);

    expect(stdout).toContain("usage: mullion-install.sh");
    expect(fs.existsSync(argsFile)).toBe(false);
  });

  it("refuses a missing install root before any network call", async () => {
    // `--role` consumes the next argument as its value, so this leaves no
    // install root behind. install.sh would reject it too — but only after
    // this script resolved a release and pulled ~9 MB, so the diagnosis
    // belongs here.
    const failure = await failureOf(runBootstrap(["--role", "/tmp/mullion-home"]));

    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain("no install root given");
    expect(failure.stdout).toContain("usage: mullion-install.sh");
    expect(fs.existsSync(argsFile)).toBe(false);
    // The whole point of the early check: the release was never resolved and
    // the tarball was never fetched. Asserting only the stderr and the exit
    // status would not catch a script that diagnosed it AFTER downloading.
    expect(fs.existsSync(curlLog)).toBe(false);
  });
});

// Issue #3854 — the machine-readable mode the desktop tray drives: the same
// event stream and exit-code table as the Windows bootstrap's -Json, and the
// pairing code taken from stdin, never from an argument.
describe("deploy/mullion-install.sh --json", () => {
  const PAIRING_CODE = "7c".repeat(32); // pragma: allowlist secret

  interface Event {
    step: string;
    status: string;
    detail: string;
    exitCode?: number;
    [key: string]: unknown;
  }

  /** Every stdout line must be one JSON object — nothing else may leak out. */
  function eventsOf(stdout: string): Event[] {
    return stdout
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Event);
  }

  const stepsOf = (events: Event[]) => events.map((e) => `${e.step}:${e.status}`);
  const forwardedArgs = () =>
    fs
      .readFileSync(argsFile, "utf8")
      .split("\n")
      .filter((l) => l.length > 0);

  let root: string;
  beforeEach(() => {
    // The JSON mode checks for Node itself (and reads install.json with it);
    // the pinned PATH does not carry the test's own.
    fs.symlinkSync(process.execPath, path.join(binDir, "node"));
    root = path.join(tmpDir, "home");
    fs.mkdirSync(root);
  });

  async function failedJson(args: string[], env: Record<string, string> = {}, stdin = "") {
    const failure = await failureOf(runBootstrap(["--json", ...args], env, stdin));
    return { ...failure, events: eventsOf(failure.stdout) };
  }

  it("streams the steps and ends with done carrying install.json", async () => {
    fs.writeFileSync(
      path.join(root, "install.json"),
      JSON.stringify({ role: "agent", version: "9.9.9", home: root, taskName: "Mullion-agent" }),
    );

    const { stdout, stderr } = await runBootstrap(["--json", "--role", "agent", root], {
      MULLION_TEST_INSTALLER_STDOUT: "==> installing",
    });
    const events = eventsOf(stdout);

    expect(stderr).toBe("");
    expect(stepsOf(events)).toEqual([
      "platform:start",
      "platform:ok",
      "node:start",
      "node:skip",
      "fetch:start",
      "fetch:log",
      "fetch:ok",
      "install:start",
      "install:log",
      "install:ok",
      "done:ok",
    ]);
    expect(events.find((e) => e.step === "install" && e.status === "log")?.detail).toBe(
      "==> installing",
    );
    expect(events.at(-1)).toMatchObject({
      step: "done",
      status: "ok",
      role: "agent",
      version: "9.9.9",
      home: root,
      taskName: "Mullion-agent",
    });
    // --json is this script's own flag: install.sh would reject it.
    expect(forwardedArgs()).toEqual(["--role", "agent", root]);
  });

  it("reports {role, version, home} read from the install when it wrote no install.json", async () => {
    fs.mkdirSync(path.join(root, "releases", VERSION), { recursive: true });
    fs.symlinkSync(path.join(root, "releases", VERSION), path.join(root, "current"));
    fs.writeFileSync(path.join(root, ".env"), "MULLION_ROLE=agent\nPORT=3000\n");

    const { stdout } = await runBootstrap(["--json", "--role", "agent", root]);
    const done = eventsOf(stdout).at(-1)!;

    expect(done).toMatchObject({
      step: "done",
      status: "ok",
      role: "agent",
      version: VERSION,
      home: fs.realpathSync(root),
    });
  });

  it("keeps every line valid JSON whatever the installer prints", async () => {
    const nasty = 'say "hi" \\ path\twith tab \u001b[32mgreen\u001b[0m\r';
    const { stdout } = await runBootstrap(["--json", root], {
      MULLION_TEST_INSTALLER_STDOUT: nasty,
      MULLION_TEST_INSTALLER_STDERR: "a warning on stderr",
    });
    const logs = eventsOf(stdout)
      .filter((e) => e.step === "install" && e.status === "log")
      .map((e) => e.detail);

    expect(logs).toContain('say "hi" \\ path\twith tab [32mgreen[0m');
    // The installer's stderr is folded into the same stream.
    expect(logs).toContain("a warning on stderr");
  });

  it("hands the pairing code from stdin to install.sh, never in argv or output", async () => {
    const { stdout, stderr } = await runBootstrap(
      ["--json", "--pairing-code-stdin", "--role", "agent", root],
      { MULLION_AGENT_PRIMARY_URL: "https://primary.example" },
      `${PAIRING_CODE}\nignored second line\n`,
    );

    expect(fs.readFileSync(codeFile, "utf8")).toBe(PAIRING_CODE);
    const args = forwardedArgs();
    expect(args).toEqual(["--role", "agent", root]);
    expect(args.join(" ")).not.toContain(PAIRING_CODE);
    expect(stdout + stderr).not.toContain(PAIRING_CODE);
    expect(eventsOf(stdout).at(-1)).toMatchObject({ step: "done", status: "ok" });
  });

  it("also takes --pairing-code-stdin without --json", async () => {
    const { stdout, stderr } = await runBootstrap(
      ["--pairing-code-stdin", "--role=agent", root],
      { MULLION_AGENT_PRIMARY_URL: "https://primary.example" },
      `${PAIRING_CODE}\n`,
    );

    expect(fs.readFileSync(codeFile, "utf8")).toBe(PAIRING_CODE);
    expect(forwardedArgs()).toEqual(["--role=agent", root]);
    expect(stdout + stderr).not.toContain(PAIRING_CODE);
    // The human output is the human one.
    expect(stdout).toContain(`==> Mullion ${VERSION} installed.`);
  });

  it("refuses --pairing-code-stdin for a primary with exit 2, before any download", async () => {
    const res = await failedJson(["--pairing-code-stdin", root]);

    expect(res.code).toBe(2);
    expect(res.events.at(-1)).toMatchObject({ step: "platform", status: "fail", exitCode: 2 });
    expect(fs.existsSync(curlLog)).toBe(false);
  });

  it("reports a pairing failure as exit 6 with the reason", async () => {
    const res = await failedJson(
      ["--pairing-code-stdin", "--role", "agent", root],
      {
        MULLION_AGENT_PRIMARY_URL: "https://primary.example",
        MULLION_TEST_INSTALLER_STDERR: "error: pairing failed: Pairing failed with HTTP 401",
        MULLION_TEST_INSTALLER_EXIT: "6",
      },
      `${PAIRING_CODE}\n`,
    );

    expect(res.code).toBe(6);
    expect(res.events.at(-1)).toEqual({
      step: "install",
      status: "fail",
      detail: "Pairing failed with HTTP 401",
      exitCode: 6,
    });
    expect(res.stdout + res.stderr).not.toContain(PAIRING_CODE);
  });

  it.each([
    ["any other installer failure", "1"],
    // A bare 6 without the pairing line is not a pairing failure (it could
    // be a leaked curl status).
    ["a bare status 6", "6"],
  ])("reports %s as exit 4", async (_label, status) => {
    const res = await failedJson([root], { MULLION_TEST_INSTALLER_EXIT: status });

    expect(res.code).toBe(4);
    expect(res.events.at(-1)).toMatchObject({
      step: "install",
      status: "fail",
      exitCode: 4,
      detail: `the release installer exited with status ${status}`,
    });
  });

  it("reports a checksum mismatch as exit 3, installing nothing", async () => {
    writeChecksum("0".repeat(64));
    const res = await failedJson([root]);

    expect(res.code).toBe(3);
    expect(res.events.at(-1)).toMatchObject({ step: "fetch", status: "fail", exitCode: 3 });
    expect(res.events.at(-1)!.detail).toContain("checksum verification FAILED");
    expect(fs.existsSync(argsFile)).toBe(false);
  });

  it("reports a release that cannot be resolved as exit 3", async () => {
    const res = await failedJson([root], {
      MULLION_TEST_LATEST_URL: "https://github.com/s3ntin3l8/mullion-session-manager/releases",
    });

    expect(res.code).toBe(3);
    expect(res.events.at(-1)).toMatchObject({ step: "fetch", status: "fail", exitCode: 3 });
  });

  it("reports a failed download as exit 3", async () => {
    const res = await failedJson([root], { MULLION_TEST_TARBALL: path.join(tmpDir, "missing") });

    expect(res.code).toBe(3);
    expect(res.events.at(-1)).toMatchObject({ step: "fetch", status: "fail", exitCode: 3 });
    expect(res.events.at(-1)!.detail).toContain("could not download");
  });

  it.each([[["--help", "--json"]], [["--json", "--help"]]])(
    "keeps stdout free of the usage text for %j",
    async (args) => {
      const { stdout, stderr } = await runBootstrap(args);

      expect(stdout).toBe("");
      expect(stderr).toContain("usage: mullion-install.sh");
      expect(fs.existsSync(curlLog)).toBe(false);
    },
  );

  it("reports a missing install root as exit 2, before any network call", async () => {
    const res = await failedJson(["--role", "agent"]);

    expect(res.code).toBe(2);
    expect(res.events.at(-1)).toMatchObject({ step: "platform", status: "fail", exitCode: 2 });
    expect(fs.existsSync(curlLog)).toBe(false);
  });

  it("reports a missing Node as exit 2, before any network call", async () => {
    // A PATH that holds the tools the script needs, and no node.
    const tools = path.join(tmpDir, "tools");
    fs.mkdirSync(tools);
    fs.copyFileSync(path.join(binDir, "curl"), path.join(tools, "curl"));
    fs.chmodSync(path.join(tools, "curl"), 0o755);
    for (const bin of ["sh", "bash", "tar", "sha256sum", "shasum", "uname", "sed", "tr", "cat"]) {
      const found = TRUSTED_DIRS.map((d) => path.join(d, bin)).find((p) => fs.existsSync(p));
      if (found) fs.symlinkSync(found, path.join(tools, bin));
    }

    const res = await failedJson([root], { PATH: tools });

    expect(res.code).toBe(2);
    expect(res.events.at(-1)).toMatchObject({ step: "node", status: "fail", exitCode: 2 });
    expect(fs.existsSync(curlLog)).toBe(false);
  });

  it("ends with an unexpected fail line on an error no step covers", async () => {
    // mktemp -d cannot create its directory: nothing handles that by name.
    const res = await failedJson([root], { TMPDIR: path.join(tmpDir, "does-not-exist") });

    expect(res.code).toBe(1);
    expect(res.events.at(-1)).toMatchObject({ step: "unexpected", status: "fail", exitCode: 1 });
  });
});

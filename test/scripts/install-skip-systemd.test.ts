// Issue #3505 — MULLION_SKIP_SYSTEMD goes through truthy_flag.
//
// The two cases that already existed (`--no-systemd`, `MULLION_SKIP_SYSTEMD=1`)
// stay in install.test.ts. This file is separate because that suite is at its
// line ceiling; growing it fails scripts/check-max-file-lines.mjs.
//
// Same sandbox as that suite: $HOME is a temp dir and systemctl/curl/npm are
// shims, so a run cannot reach a real systemd user manager or the network.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { placeNodeBinary } from "../helpers/node-binary.js";
import { writeReleaseStubs } from "../helpers/install-sandbox.js";

const execFileAsync = promisify(execFile);
const INSTALL_SCRIPT = fileURLToPath(new URL("../../deploy/install.sh", import.meta.url));
const describeOnLinux = process.platform === "linux" ? describe : describe.skip;

function writeShim(binDir: string, name: string, script: string) {
  const p = path.join(binDir, name);
  fs.writeFileSync(p, script);
  fs.chmodSync(p, 0o755);
}

function scrubbedEnv(): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("MULLION_")) continue;
    scrubbed[key] = value;
  }
  return scrubbed;
}

describeOnLinux("MULLION_SKIP_SYSTEMD truthy values (#3505)", () => {
  let fakeHome: string;
  let binDir: string;
  let xdgRuntimeDir: string;
  let baseEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "install-skip-home-"));
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-skip-bin-"));
    xdgRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-skip-xdg-"));
    writeShim(
      binDir,
      "curl",
      `#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
for arg in "$@"; do
  case "$arg" in
    *api.github.com*) cat "$DIR/release.json"; exit 0 ;;
  esac
done
echo "unexpected curl invocation, refusing: $*" >&2
exit 1
`,
    );
    for (const name of ["npm", "npx"]) {
      writeShim(binDir, name, `#!/usr/bin/env bash\necho "unexpected $0 invocation" >&2\nexit 1\n`);
    }
    for (const name of ["dtach", "systemd-run"]) {
      writeShim(binDir, name, "#!/usr/bin/env bash\nexit 0\n");
    }
    writeShim(
      binDir,
      "systemctl",
      `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/systemctl.log"
case "$*" in
  *is-enabled*|*is-active*) exit 1 ;;
  *) exit 0 ;;
esac
`,
    );
    placeNodeBinary(path.join(binDir, "node"));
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
    baseEnv.PATH = [binDir, "/usr/bin", "/bin"].join(":");
    baseEnv.HOME = fakeHome;
    baseEnv.XDG_RUNTIME_DIR = xdgRuntimeDir;
    delete baseEnv.DBUS_SESSION_BUS_ADDRESS;
  });

  afterEach(() => {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(xdgRuntimeDir, { recursive: true, force: true });
  });

  function freshHome(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "install-skip-root-"));
    writeReleaseStubs(path.join(home, "releases", "9.9.9"));
    return home;
  }

  function systemctlLog(): string[] {
    const p = path.join(binDir, "systemctl.log");
    if (!fs.existsSync(p)) return [];
    return fs
      .readFileSync(p, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);
  }

  function unitPath(): string {
    return path.join(fakeHome, ".config", "systemd", "user", "mullion.service");
  }

  async function run(flag: string) {
    return execFileAsync("bash", [INSTALL_SCRIPT, "--role", "primary", freshHome()], {
      env: { ...baseEnv, MULLION_SKIP_SYSTEMD: flag },
      timeout: 20_000,
    });
  }

  it("skips the unit and systemctl when MULLION_SKIP_SYSTEMD=True", async () => {
    const { stdout, stderr } = await run("True");
    expect(stdout).toMatch(/Skipping systemd user unit installation/);
    expect(stderr).not.toMatch(/not a recognised value/);
    expect(systemctlLog()).toEqual([]);
    expect(fs.existsSync(unitPath())).toBe(false);
  });

  it("warns and still installs the unit when MULLION_SKIP_SYSTEMD=maybe", async () => {
    const { stderr } = await run("maybe");
    expect(stderr).toContain("MULLION_SKIP_SYSTEMD='maybe'");
    expect(stderr).toMatch(/not a recognised value/);
    expect(systemctlLog()).toContainEqual("--user enable --now mullion.service");
    expect(fs.existsSync(unitPath())).toBe(true);
  });
});

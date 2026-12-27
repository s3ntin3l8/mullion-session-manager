// Issue #2452 — an Ansible reconverge, a restart-driven rerun and an upgrade
// must leave the enrolled machine identity (SESSIONS_DIR's agent-identity.json)
// and the .env that owns the bootstrap credential alone, and must never put a
// secret in a process argument or an install log.
//
// Same sandbox rules as install.test.ts (issue #1469: an unsandboxed run of
// this script once overwrote a real user unit): $HOME is a temp dir and every
// command that could reach the network, a build or a real systemd manager is
// a shim on PATH, asserted before each run. The harness is deliberately
// minimal and separate so install.test.ts stays under its size ceiling.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { placeNodeBinary } from "../helpers/node-binary.js";
import { writeReleaseStubs } from "../helpers/install-sandbox.js";

const execFileAsync = promisify(execFile);
const INSTALL_SCRIPT = fileURLToPath(new URL("../../deploy/install.sh", import.meta.url));
const describeOnLinux = process.platform === "linux" ? describe : describe.skip;

const LEFTOVER_TOKEN = "fixture-leftover-tok"; // pragma: allowlist secret
const IDENTITY = JSON.stringify({
  hostId: "host-fixture-1",
  machineCredential: "ab".repeat(32), // pragma: allowlist secret
});
// A headless Ansible role: pairing inputs, no host or port. Issue #3577: the
// removed MULLION_AGENT_ENROLLMENT_TOKEN is no longer part of it.
const ansibleEnv = {
  MULLION_AGENT_PROJECTS_ROOTS: "/srv/projects",
  MULLION_AGENT_PRIMARY_URL: "https://primary.example.com",
  MULLION_AGENT_NAME: "agent-1",
};

function writeShim(binDir: string, name: string, script: string) {
  const p = path.join(binDir, name);
  fs.writeFileSync(p, script);
  fs.chmodSync(p, 0o755);
}

describeOnLinux("deploy/install.sh reruns keep the enrolled identity (issue #2452)", () => {
  let fakeHome: string;
  let binDir: string;
  let xdgRuntimeDir: string;
  let baseEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "install-id-home-"));
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-id-bin-"));
    xdgRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-id-xdg-"));
    // Every invocation (arguments only) is logged so a test can prove no secret
    // ever appears in a process argument.
    const log = (name: string) =>
      `#!/usr/bin/env bash\nDIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"\necho "${name} $*" >> "$DIR/commands.log"\n`;
    writeShim(
      binDir,
      "curl",
      `${log("curl")}for a in "$@"; do case "$a" in *api.github.com*) cat "$DIR/release.json"; exit 0;; esac; done\necho "unexpected curl" >&2\nexit 1\n`,
    );
    for (const name of ["npm", "npx"]) {
      writeShim(binDir, name, `${log(name)}echo "unexpected ${name}" >&2\nexit 1\n`);
    }
    for (const name of ["dtach", "systemd-run"]) writeShim(binDir, name, `${log(name)}exit 0\n`);
    // is-enabled/is-active report "not found" so the disable-other-unit branch stays out.
    writeShim(
      binDir,
      "systemctl",
      `${log("systemctl")}case "$*" in *is-enabled*|*is-active*) exit 1;; *) exit 0;; esac\n`,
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

    baseEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!k.startsWith("MULLION_")) baseEnv[k] = v;
    }
    baseEnv.PATH = [
      binDir,
      "/usr/local/sbin",
      "/usr/local/bin",
      "/usr/sbin",
      "/usr/bin",
      "/sbin",
      "/bin",
    ].join(":");
    baseEnv.HOME = fakeHome;
    baseEnv.XDG_RUNTIME_DIR = xdgRuntimeDir;
    delete baseEnv.DBUS_SESSION_BUS_ADDRESS;
  });

  afterEach(() => {
    for (const d of [fakeHome, binDir, xdgRuntimeDir])
      fs.rmSync(d, { recursive: true, force: true });
  });

  async function assertSandboxed(env: NodeJS.ProcessEnv) {
    const dangerous = ["systemctl", "systemd-run", "curl", "npm", "npx", "dtach"];
    const { stdout } = await execFileAsync(
      "bash",
      ["-c", dangerous.map((c) => `command -v ${c}`).join("; ")],
      { env },
    );
    const resolved = stdout.trim().split("\n").filter(Boolean);
    expect(resolved).toHaveLength(dangerous.length);
    for (const p of resolved) expect(path.dirname(p)).toBe(binDir);
    expect(env.HOME).not.toBe(os.homedir());
  }

  async function run(
    mullionHome: string,
    env: Record<string, string> = ansibleEnv,
    stdin: string = "",
    cwd?: string,
    role: "agent" | "primary" = "agent",
  ) {
    const full: NodeJS.ProcessEnv = { ...baseEnv, ...env };
    await assertSandboxed(full);
    const pending = execFileAsync("bash", [INSTALL_SCRIPT, "--role", role, mullionHome], {
      env: full,
      cwd,
      timeout: 20_000,
    });
    pending.child.stdin?.end(stdin);
    return pending;
  }

  // Pre-created releases skip the download-and-build branch (install.test.ts).
  function freshHome(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "install-id-mullionhome-"));
    for (const v of ["9.9.9", "9.9.10"]) writeReleaseStubs(path.join(home, "releases", v));
    return home;
  }
  const identityFile = (home: string) => path.join(home, "data", "sessions", "agent-identity.json");
  const envFile = (home: string) => fs.readFileSync(path.join(home, ".env"), "utf8");

  it("leaves agent-identity.json byte- and mtime-identical across a rerun, an upgrade and a removed variable", async () => {
    const home = freshHome();
    await run(home);

    // The agent enrolls (via a pairing code) after the first install. Pin the
    // mtime in the past so any rewrite, even a byte-identical one, is
    // detectable.
    const file = identityFile(home);
    fs.writeFileSync(file, IDENTITY, { mode: 0o600 });
    const past = new Date("2024-01-01T00:00:00Z");
    fs.utimesSync(file, past, past);
    const envBefore = envFile(home);

    await run(home); // Ansible reconverge
    await run(home, { ...ansibleEnv, MULLION_INSTALL_TAG: "v9.9.10" }); // upgrade
    expect(fs.readlinkSync(path.join(home, "current"))).toMatch(/releases\/9\.9\.10$/);
    // Issue #3577 — an old role variable, now ignored, changes nothing.
    await run(home, { ...ansibleEnv, MULLION_AGENT_ENROLLMENT_TOKEN: LEFTOVER_TOKEN });

    expect(fs.readFileSync(file, "utf8")).toBe(IDENTITY);
    expect(fs.statSync(file).mtimeMs).toBe(past.getTime());
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(envFile(home)).toBe(envBefore);
    expect(envFile(home)).not.toContain(LEFTOVER_TOKEN);
  });

  it("writes no URL, host or port for a headless install, and keeps that on a rerun", async () => {
    const home = freshHome();
    await run(home);
    const env = envFile(home);
    expect(env).not.toMatch(/^(HOST|PORT|MULLION_AGENT_ADVERTISE_URL)=/m);
    fs.writeFileSync(identityFile(home), IDENTITY);
    await run(home);
    expect(fs.readFileSync(identityFile(home), "utf8")).toBe(IDENTITY);
    expect(envFile(home)).toBe(env);
  });

  // Issue #3577 / acceptance criteria — an old Ansible variable must not break
  // a converge, must not become a credential, and must never be echoed.
  it("ignores MULLION_AGENT_ENROLLMENT_TOKEN: exit 0, one notice per run, no token in .env or a log", async () => {
    const home = freshHome();
    const first = await run(home, {
      ...ansibleEnv,
      MULLION_AGENT_ENROLLMENT_TOKEN: LEFTOVER_TOKEN,
    });
    const second = await run(home, {
      ...ansibleEnv,
      MULLION_INSTALL_TAG: "v9.9.10",
      MULLION_AGENT_ENROLLMENT_TOKEN: LEFTOVER_TOKEN,
    });

    // run() rejects on a non-zero exit, so a resolved promise IS exit 0.
    for (const result of [first, second]) {
      expect(result.stderr.match(/are ignored/g) ?? []).toHaveLength(1);
      expect(result.stdout + result.stderr).not.toContain(LEFTOVER_TOKEN);
    }
    const env = envFile(home);
    expect(env).not.toMatch(/^MULLION_ENROLLMENT_TOKEN=/m);
    expect(env).not.toContain(LEFTOVER_TOKEN);
    expect(fs.statSync(path.join(home, ".env")).mode & 0o777).toBe(0o600);
    const commands = fs.readFileSync(path.join(binDir, "commands.log"), "utf8");
    expect(commands).toContain("systemctl"); // the shims really were exercised
    expect(commands).not.toContain(LEFTOVER_TOKEN);
  });

  it("keeps a legacy inbound install's settings on a rerun (advertised URL, host and port)", async () => {
    const home = freshHome();
    const legacy = {
      ...ansibleEnv,
      MULLION_AGENT_ADVERTISE_URL: "https://agent.example.com",
      MULLION_AGENT_HOST: "0.0.0.0",
      MULLION_AGENT_PORT: "4000",
    };
    await run(home, legacy);
    const env = envFile(home);
    expect(env).toMatch(/^MULLION_AGENT_ADVERTISE_URL=https:\/\/agent\.example\.com$/m);
    expect(env).toMatch(/^PORT=4000$/m);
    await run(home, legacy);
    // HOST/PORT are re-applied from the run (documented), never duplicated.
    const again = envFile(home);
    expect(again.match(/^HOST=/gm)).toHaveLength(1);
    expect(again).toMatch(/^HOST=0\.0\.0\.0$/m);
    expect(again).toMatch(/^PORT=4000$/m);
    expect(again).toMatch(/^MULLION_AGENT_ADVERTISE_URL=https:\/\/agent\.example\.com$/m);
    expect(again).not.toMatch(/^MULLION_ENROLLMENT_TOKEN=/m);
  });

  // Issue #2703 — the stdin input contract, and the restart of a running unit.
  it("ignores MULLION_AGENT_ENROLLMENT_TOKEN_STDIN, writes no token, and never exposes the piped value", async () => {
    const home = freshHome();
    const result = await run(
      home,
      { ...ansibleEnv, MULLION_AGENT_ENROLLMENT_TOKEN_STDIN: "1" },
      `${LEFTOVER_TOKEN}\r\nsecond line ignored\n`,
    );
    const env = envFile(home);
    expect(env).not.toMatch(/^MULLION_ENROLLMENT_TOKEN=/m);
    expect(env).not.toContain(LEFTOVER_TOKEN);
    expect(env).not.toContain("second line");
    expect(result.stderr.match(/are ignored/g) ?? []).toHaveLength(1);
    const commands = fs.readFileSync(path.join(binDir, "commands.log"), "utf8");
    expect(commands).not.toContain(LEFTOVER_TOKEN);
    expect(result.stdout + result.stderr).not.toContain(LEFTOVER_TOKEN);
  });

  it("does not consume or reject empty stdin for the removed enrollment-token flag", async () => {
    const home = freshHome();
    // Once an empty first line was an error; now the flag is ignored, so this
    // resolves (exit 0) and still writes the usual .env.
    await run(home, { ...ansibleEnv, MULLION_AGENT_ENROLLMENT_TOKEN_STDIN: "1" }, "\n");
    expect(fs.existsSync(path.join(home, ".env"))).toBe(true);
    expect(envFile(home)).not.toMatch(/^MULLION_ENROLLMENT_TOKEN=/m);
  });

  it("restarts a running unit when it rewrote the .env, and leaves an untouched .env's unit alone", async () => {
    const home = freshHome();
    await run(home);
    // From here on the unit reports active.
    writeShim(
      binDir,
      "systemctl",
      `#!/usr/bin/env bash\nDIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"\necho "systemctl $*" >> "$DIR/commands.log"\ncase "$*" in *"is-enabled mullion.service"*|*"is-active mullion.service"*) exit 1;; *is-enabled*|*is-active*) exit 0;; *) exit 0;; esac\n`,
    );
    const restarts = () =>
      fs
        .readFileSync(path.join(binDir, "commands.log"), "utf8")
        .split("\n")
        .filter((l) => l.includes("restart mullion-agent.service")).length;

    await run(home); // .env kept as is
    expect(restarts()).toBe(0);

    fs.rmSync(path.join(home, ".env"));
    await run(home, {
      ...ansibleEnv,
      MULLION_AGENT_TOKEN: "fixture-restart-tok", // pragma: allowlist secret
    });
    expect(restarts()).toBe(1);
    // Issue #3618 — a fresh agent .env never carries a static agent token.
    expect(envFile(home)).not.toMatch(/MULLION_AGENT_TOKEN/);
  });

  // Issue #3618 — the static agent token is no longer a credential, so a
  // URL-only .env with no usable identity is never "repaired" with one: the
  // host has to be paired.
  it.each([
    { label: "no identity", identity: null },
    { label: "an unusable identity", identity: "{}" },
  ])(
    "never writes a supplied MULLION_AGENT_TOKEN into a URL-only .env with $label",
    async ({ identity }) => {
      const home = freshHome();
      const sessionsDir = path.join(home, "data", "sessions");
      if (identity !== null) {
        fs.mkdirSync(sessionsDir, { recursive: true });
        fs.writeFileSync(identityFile(home), identity);
      }
      const original =
        [
          "MULLION_ROLE=agent",
          `MULLION_HOME=${home}`,
          `SESSIONS_DIR=${sessionsDir}`,
          "MULLION_PRIMARY_URL=https://primary.example.com",
          `MULLION_ENROLLMENT_TOKEN=${LEFTOVER_TOKEN}`,
          "PROJECTS_ROOTS=/srv/projects",
        ].join("\n") + "\n";
      fs.writeFileSync(path.join(home, ".env"), original, { mode: 0o600 });

      await run(home, { ...ansibleEnv, MULLION_AGENT_TOKEN: "fixture-repair-tok" }); // pragma: allowlist secret

      expect(envFile(home)).toBe(original);
    },
  );

  it("warns on a rerun when an existing .env holds only the removed static token", async () => {
    const home = freshHome();
    const original =
      [
        "MULLION_ROLE=agent",
        `MULLION_HOME=${home}`,
        `SESSIONS_DIR=${path.join(home, "data", "sessions")}`,
        "MULLION_AGENT_TOKEN=fixture-legacy-tok", // pragma: allowlist secret
      ].join("\n") + "\n";
    fs.writeFileSync(path.join(home, ".env"), original, { mode: 0o600 });

    const result = await run(home);

    expect(result.stdout).toMatch(/already exists, keeping its existing settings/);
    expect(result.stderr).toMatch(
      /WARNING: this agent has no machine identity — its \.env still holds MULLION_AGENT_TOKEN/,
    );
    expect(envFile(home)).toBe(original);
  });

  it("does not inject a manual token into a .env whose primary URL has a loadable identity", async () => {
    const home = freshHome();
    fs.mkdirSync(path.dirname(identityFile(home)), { recursive: true });
    fs.writeFileSync(identityFile(home), IDENTITY, { mode: 0o600 });
    const original =
      [
        "MULLION_ROLE=agent",
        `MULLION_HOME=${home}`,
        `SESSIONS_DIR=${path.join(home, "data", "sessions")}`,
        "MULLION_PRIMARY_URL=https://primary.example.com",
        "PROJECTS_ROOTS=/srv/projects",
      ].join("\n") + "\n";
    fs.writeFileSync(path.join(home, ".env"), original, { mode: 0o600 });

    await run(home, { ...ansibleEnv, MULLION_AGENT_TOKEN: "fixture-repair-tok" }); // pragma: allowlist secret

    expect(envFile(home)).toBe(original);
  });

  // A truncated or hand-mangled identity is "no identity" to loadAgentIdentity,
  // so the fresh-generation credential warning must fire for it (the paired
  // fixture in install.test.ts proves the opposite, quiet case).
  it("warns about a fresh .env whose agent-identity.json is not loadable", async () => {
    const home = freshHome();
    fs.mkdirSync(path.dirname(identityFile(home)), { recursive: true });
    fs.writeFileSync(identityFile(home), "{}");
    const result = await run(home);
    expect(result.stderr).toMatch(/WARNING: this agent has no machine identity/);
  });

  it("redeems MULLION_AGENT_PAIRING_CODE_STDIN=1 into agent-identity.json with no code or enrollment token in .env or argv", async () => {
    const pairingCode = "ab".repeat(32); // pragma: allowlist secret
    const home = freshHome();
    const pairScript = path.join(home, "releases", "9.9.9", "dist", "agent-pair.js");
    fs.mkdirSync(path.dirname(pairScript), { recursive: true });
    fs.writeFileSync(
      pairScript,
      `const fs = require("fs");
const path = require("path");
const idx = process.argv.indexOf("--sessions-dir");
const sessionsDir = process.argv[idx + 1];
const stdinCode = fs.readFileSync(0, "utf8").trim();
if (process.argv.some((a) => a.includes(stdinCode))) {
  process.stderr.write("code leaked into argv\\n");
  process.exit(2);
}
// Issue #3499 — record the redeem child's OWN environment, so the test can
// prove the pairing code never reached it.
fs.writeFileSync(path.join(__dirname, "child-env.json"), JSON.stringify(process.env));
fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(
  path.join(sessionsDir, "agent-identity.json"),
  JSON.stringify({ hostId: "paired-host-1", machineCredential: "cd".repeat(32) }),
  { mode: 0o600 },
);
`,
    );

    const result = await run(
      home,
      { ...ansibleEnv, MULLION_AGENT_PAIRING_CODE_STDIN: "1" },
      `${pairingCode}\r\nignored second line\n`,
    );

    const env = envFile(home);
    expect(env).toMatch(/^MULLION_PRIMARY_URL=https:\/\/primary\.example\.com$/m);
    expect(env).not.toMatch(/^MULLION_ENROLLMENT_TOKEN=/m);
    expect(env).not.toContain(pairingCode);
    expect(result.stderr).not.toMatch(/WARNING: this agent has no machine identity/);
    expect(result.stdout + result.stderr).not.toContain(pairingCode);
    const commands = fs.readFileSync(path.join(binDir, "commands.log"), "utf8");
    expect(commands).not.toContain(pairingCode);
    // The redeem child's environment holds no trace of the code either: the
    // code travels through the pipe it already uses, never through an export.
    const childEnv = JSON.parse(
      fs.readFileSync(path.join(home, "releases", "9.9.9", "dist", "child-env.json"), "utf8"),
    ) as Record<string, string>;
    expect(childEnv.MULLION_AGENT_PAIRING_CODE).toBeUndefined();
    expect(Object.values(childEnv).some((value) => value.includes(pairingCode))).toBe(false);
    expect(JSON.parse(fs.readFileSync(identityFile(home), "utf8"))).toMatchObject({
      hostId: "paired-host-1",
    });
  });

  // Issue #2194 — a release that ships `mullion-host` pairs through it: the
  // code on stdin, --force (this script already decided) and --no-restart (the
  // service is started further down), never the code in argv.
  it("pairs through mullion-host when the release ships it", async () => {
    const pairingCode = "ab".repeat(32); // pragma: allowlist secret
    const home = freshHome();
    const cli = path.join(home, "releases", "9.9.9", "dist", "cli", "host.mjs");
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(
      cli,
      `import fs from "node:fs";
import path from "node:path";
const stdin = fs.readFileSync(0, "utf8");
fs.writeFileSync(path.join(path.dirname(process.argv[1]), "call.json"), JSON.stringify({ argv: process.argv.slice(2), stdin }));
const sessions = path.join(process.argv[process.argv.indexOf("--home") + 1], "data", "sessions");
fs.mkdirSync(sessions, { recursive: true });
fs.writeFileSync(path.join(sessions, "agent-identity.json"), JSON.stringify({ hostId: "via-cli", machineCredential: "cd".repeat(32) }));
`,
    );
    await run(home, { ...ansibleEnv, MULLION_AGENT_PAIRING_CODE_STDIN: "1" }, `${pairingCode}\n`);
    const call = JSON.parse(fs.readFileSync(path.join(path.dirname(cli), "call.json"), "utf8"));
    expect(call.argv).toEqual([
      "pair",
      "https://primary.example.com",
      "--home",
      fs.realpathSync(home),
      "--force",
      "--no-restart",
      "--name",
      "agent-1",
    ]);
    expect(call.stdin).toBe(`${pairingCode}\n`);
    expect(JSON.parse(fs.readFileSync(identityFile(home), "utf8")).hostId).toBe("via-cli");
    expect(JSON.parse(fs.readFileSync(path.join(home, "install.json"), "utf8"))).toMatchObject({
      role: "agent",
      service: "mullion-agent.service",
    });
  });

  it("refuses an empty stdin pairing code instead of writing a credential-less .env", async () => {
    const home = freshHome();
    await expect(
      run(home, { ...ansibleEnv, MULLION_AGENT_PAIRING_CODE_STDIN: "1" }, "\n"),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("stdin carried no pairing code") });
    expect(fs.existsSync(path.join(home, ".env"))).toBe(false);
  });

  it("writes the paired identity to a pre-created .env's SESSIONS_DIR and restarts an active unit", async () => {
    const pairingCode = "cd".repeat(32); // pragma: allowlist secret
    const home = freshHome();
    const customSessionsDir = path.join(home, "custom-sessions");
    const pairScript = path.join(home, "releases", "9.9.9", "dist", "agent-pair.js");
    fs.mkdirSync(path.dirname(pairScript), { recursive: true });
    fs.writeFileSync(
      pairScript,
      `const fs = require("fs");
const path = require("path");
const idx = process.argv.indexOf("--sessions-dir");
const sessionsDir = process.argv[idx + 1];
fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(
  path.join(sessionsDir, "agent-identity.json"),
  JSON.stringify({ hostId: "paired-custom-1", machineCredential: "ef".repeat(32) }),
  { mode: 0o600 },
);
`,
    );

    fs.writeFileSync(
      path.join(home, ".env"),
      [
        "MULLION_ROLE=agent",
        `MULLION_HOME=${home}`,
        `SESSIONS_DIR=${customSessionsDir}`,
        "MULLION_PRIMARY_URL=https://primary.example.com",
        "PROJECTS_ROOTS=/srv/projects",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    // Report mullion-agent.service as active so the restart condition is exercised.
    writeShim(
      binDir,
      "systemctl",
      `#!/usr/bin/env bash\nDIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"\necho "systemctl $*" >> "$DIR/commands.log"\ncase "$*" in *"is-enabled mullion.service"*|*"is-active mullion.service"*) exit 1;; *is-enabled*|*is-active*) exit 0;; *) exit 0;; esac\n`,
    );

    await run(home, { MULLION_AGENT_PAIRING_CODE_STDIN: "1" }, `${pairingCode}\n`);

    expect(fs.existsSync(identityFile(home))).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(path.join(customSessionsDir, "agent-identity.json"), "utf8")),
    ).toMatchObject({ hostId: "paired-custom-1" });
    const commands = fs.readFileSync(path.join(binDir, "commands.log"), "utf8");
    expect(commands).toContain("systemctl --user restart mullion-agent.service");
  });

  it("resolves a relative SESSIONS_DIR in a pre-created .env against $MULLION_HOME/current, not the installer cwd", async () => {
    const pairingCode = "ef".repeat(32); // pragma: allowlist secret
    const home = freshHome();
    const callerCwd = fs.mkdtempSync(path.join(os.tmpdir(), "install-id-cwd-"));
    try {
      const pairScript = path.join(home, "releases", "9.9.9", "dist", "agent-pair.js");
      fs.mkdirSync(path.dirname(pairScript), { recursive: true });
      fs.writeFileSync(
        pairScript,
        `const fs = require("fs");
const path = require("path");
const idx = process.argv.indexOf("--sessions-dir");
const sessionsDir = path.resolve(process.argv[idx + 1]);
fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(
  path.join(sessionsDir, "agent-identity.json"),
  JSON.stringify({ hostId: "paired-rel-1", machineCredential: "12".repeat(32) }),
  { mode: 0o600 },
);
`,
      );

      fs.writeFileSync(
        path.join(home, ".env"),
        [
          "MULLION_ROLE=agent",
          `MULLION_HOME=${home}`,
          "SESSIONS_DIR=./rel-sessions",
          "MULLION_PRIMARY_URL=https://primary.example.com",
          "PROJECTS_ROOTS=/srv/projects",
        ].join("\n") + "\n",
        { mode: 0o600 },
      );

      const result = await run(
        home,
        { MULLION_AGENT_PAIRING_CODE_STDIN: "1" },
        `${pairingCode}\n`,
        callerCwd,
      );

      expect(result.stderr).toContain("SESSIONS_DIR (./rel-sessions) is relative");
      expect(fs.existsSync(path.join(callerCwd, "rel-sessions", "agent-identity.json"))).toBe(
        false,
      );
      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(home, "current", "rel-sessions", "agent-identity.json"),
            "utf8",
          ),
        ),
      ).toMatchObject({ hostId: "paired-rel-1" });
    } finally {
      fs.rmSync(callerCwd, { recursive: true, force: true });
    }
  });

  it.each([
    { label: "missing", sessionsLine: null },
    { label: "empty (SESSIONS_DIR=)", sessionsLine: "SESSIONS_DIR=" },
    { label: "whitespace-only (SESSIONS_DIR=   )", sessionsLine: "SESSIONS_DIR=   " },
  ])(
    "resolves a $label SESSIONS_DIR in a pre-created .env to \\$MULLION_HOME/current/data/sessions",
    async ({ sessionsLine }) => {
      const pairingCode = "01".repeat(32); // pragma: allowlist secret
      const home = freshHome();
      const callerCwd = fs.mkdtempSync(path.join(os.tmpdir(), "install-id-cwd-"));
      try {
        const pairScript = path.join(home, "releases", "9.9.9", "dist", "agent-pair.js");
        fs.mkdirSync(path.dirname(pairScript), { recursive: true });
        fs.writeFileSync(
          pairScript,
          `const fs = require("fs");
const path = require("path");
const idx = process.argv.indexOf("--sessions-dir");
const sessionsDir = path.resolve(process.argv[idx + 1]);
fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(
  path.join(sessionsDir, "agent-identity.json"),
  JSON.stringify({ hostId: "paired-default-1", machineCredential: "34".repeat(32) }),
  { mode: 0o600 },
);
`,
        );

        const envLines = [
          "MULLION_ROLE=agent",
          `MULLION_HOME=${home}`,
          ...(sessionsLine === null ? [] : [sessionsLine]),
          "MULLION_PRIMARY_URL=https://primary.example.com",
          "PROJECTS_ROOTS=/srv/projects",
        ];
        fs.writeFileSync(path.join(home, ".env"), envLines.join("\n") + "\n", { mode: 0o600 });

        const result = await run(
          home,
          { MULLION_AGENT_PAIRING_CODE_STDIN: "1" },
          `${pairingCode}\n`,
          callerCwd,
        );

        expect(result.stderr).toContain("SESSIONS_DIR (./data/sessions) is relative");
        expect(fs.existsSync(identityFile(home))).toBe(false);
        expect(fs.existsSync(path.join(callerCwd, "data", "sessions", "agent-identity.json"))).toBe(
          false,
        );
        expect(
          JSON.parse(
            fs.readFileSync(
              path.join(home, "current", "data", "sessions", "agent-identity.json"),
              "utf8",
            ),
          ),
        ).toMatchObject({ hostId: "paired-default-1" });
      } finally {
        fs.rmSync(callerCwd, { recursive: true, force: true });
      }
    },
  );

  // Issue #3498 — a rerun of install.sh must not redeem a pairing code for a
  // host that is already paired: the code is one-time, so redeeming it again
  // fails the play (HTTP 401 on a spent code) or replaces the agent's
  // identity with a new host row.
  const PAIR_CODE = "5a".repeat(32); // pragma: allowlist secret
  const PAIRED_IDENTITY = JSON.stringify({
    hostId: "already-paired-host",
    machineCredential: "ef".repeat(32), // pragma: allowlist secret
  });

  // A fake primary: it records every /api/internal/pair request and hands
  // out a machine identity. A code it already handed out is spent and
  // answered with HTTP 401, exactly like the real primary.
  async function startFakePrimary() {
    const pairRequests: string[] = [];
    const spent = new Set<string>();
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        if (req.method !== "POST" || req.url !== "/api/internal/pair") {
          res.writeHead(404).end();
          return;
        }
        const code = String((JSON.parse(body) as { code?: string }).code ?? "");
        pairRequests.push(code);
        if (spent.has(code)) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid pairing code" }));
          return;
        }
        spent.add(code);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ host_id: "paired-host-1", machine_credential: "cd".repeat(32) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return {
      url: `http://127.0.0.1:${port}`,
      pairRequests,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  // A stand-in for the release's dist/agent-pair.js: it redeems the code
  // against the fake primary over HTTP, like the real helper does, and writes
  // the identity the primary returned. The code is read from stdin and never
  // passed as a process argument.
  function writeRedeemHelper(home: string) {
    const helper = path.join(home, "releases", "9.9.9", "dist", "agent-pair.js");
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    fs.writeFileSync(
      helper,
      `const fs = require("fs");
const path = require("path");
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : "";
};
(async () => {
  const primaryUrl = arg("--primary-url").replace(/[/]+$/, "");
  const sessionsDir = path.resolve(arg("--sessions-dir"));
  const code = fs.readFileSync(0, "utf8").split("\\n")[0].trim();
  const res = await fetch(primaryUrl + "/api/internal/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, requestId: "fixture-request-id", hostname: "fixture", platform: "linux" }),
  });
  if (!res.ok) {
    process.stderr.write("pairing failed with HTTP " + res.status + "\\n");
    process.exit(1);
  }
  const json = await res.json();
  fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(sessionsDir, "agent-identity.json"),
    JSON.stringify({ hostId: json.host_id, machineCredential: json.machine_credential }),
    { mode: 0o600 },
  );
  process.stdout.write("Paired host " + json.host_id + "\\n");
})();
`,
    );
  }

  // An install root that is already paired: an .env with an absolute
  // SESSIONS_DIR and a valid agent-identity.json in it.
  function pairedHome(): string {
    const home = freshHome();
    fs.mkdirSync(path.join(home, "data", "sessions"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(home, ".env"),
      [
        "MULLION_ROLE=agent",
        `MULLION_HOME=${home}`,
        `SESSIONS_DIR=${path.join(home, "data", "sessions")}`,
        "MULLION_PRIMARY_URL=https://primary.example.com",
        "PROJECTS_ROOTS=/srv/projects",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );
    fs.writeFileSync(identityFile(home), PAIRED_IDENTITY, { mode: 0o600 });
    return home;
  }

  const pairingRun = (primaryUrl: string, extra: Record<string, string> = {}) => ({
    MULLION_AGENT_PRIMARY_URL: primaryUrl,
    MULLION_AGENT_PAIRING_CODE_STDIN: "1",
    ...extra,
  });

  it("ignores a supplied pairing code when the host is already paired", async () => {
    const home = pairedHome();
    writeRedeemHelper(home);
    const file = identityFile(home);
    // Pin the mtime in the past so any rewrite, even a byte-identical one,
    // is detectable.
    const past = new Date("2024-01-01T00:00:00Z");
    fs.utimesSync(file, past, past);
    // Report mullion-agent.service as active: an ignored code must not
    // restart the unit either.
    writeShim(
      binDir,
      "systemctl",
      `#!/usr/bin/env bash\nDIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"\necho "systemctl $*" >> "$DIR/commands.log"\ncase "$*" in *"is-enabled mullion.service"*|*"is-active mullion.service"*) exit 1;; *is-enabled*|*is-active*) exit 0;; *) exit 0;; esac\n`,
    );

    const primary = await startFakePrimary();
    try {
      const result = await run(home, pairingRun(primary.url), `${PAIR_CODE}\n`);

      // run() rejects on a non-zero exit, so a resolved promise IS exit 0.
      expect(result.stdout).toMatch(/already paired/i);
      expect(result.stdout).toMatch(/ignored/i);
      // The redeem was never attempted.
      expect(primary.pairRequests).toHaveLength(0);
      // The identity is untouched — byte- and mtime-identical.
      expect(fs.readFileSync(file, "utf8")).toBe(PAIRED_IDENTITY);
      expect(fs.statSync(file).mtimeMs).toBe(past.getTime());
      // And the running unit was not restarted because of the code.
      const commands = fs.readFileSync(path.join(binDir, "commands.log"), "utf8");
      expect(commands).not.toContain("restart mullion-agent.service");
    } finally {
      await primary.close();
    }
  });

  // The force flag must honour every spelling a caller may legitimately
  // produce: a hand-written "1", and the boolean spellings an Ansible/Jinja
  // template renders (a YAML `true` reaches a shell as "True", not "true").
  // Before the fix only the exact strings "1" and "true" counted, so every
  // other spelling silently took the skip branch — the "Bring a revoked
  // agent back" recipe looked like it had worked while the agent stayed
  // revoked. The value is also trimmed, so a stray space around it (a
  // templating bug) cannot decide the flag either.
  it.each(["1", "true", "True", "TRUE", "yes", "on", " True ", "on "])(
    "redeems the code anyway with MULLION_AGENT_PAIRING_FORCE=%s and restarts an active unit",
    async (force) => {
      const home = pairedHome();
      writeRedeemHelper(home);
      // Report mullion-agent.service as active so the restart condition is exercised.
      writeShim(
        binDir,
        "systemctl",
        `#!/usr/bin/env bash\nDIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"\necho "systemctl $*" >> "$DIR/commands.log"\ncase "$*" in *"is-enabled mullion.service"*|*"is-active mullion.service"*) exit 1;; *is-enabled*|*is-active*) exit 0;; *) exit 0;; esac\n`,
      );

      const primary = await startFakePrimary();
      try {
        const result = await run(
          home,
          pairingRun(primary.url, { MULLION_AGENT_PAIRING_FORCE: force }),
          `${PAIR_CODE}\n`,
        );

        // run() rejects on a non-zero exit, so a resolved promise IS exit 0.
        expect(result.stdout).toContain("Redeeming pairing code with primary");
        expect(result.stderr).not.toMatch(/MULLION_AGENT_PAIRING_FORCE/);
        expect(primary.pairRequests).toHaveLength(1);
        expect(JSON.parse(fs.readFileSync(identityFile(home), "utf8"))).toMatchObject({
          hostId: "paired-host-1",
        });
        const commands = fs.readFileSync(path.join(binDir, "commands.log"), "utf8");
        expect(commands).toContain("systemctl --user restart mullion-agent.service");
      } finally {
        await primary.close();
      }
    },
  );

  // An unrecognised value must not silently no-op the re-pair: it is
  // treated as off (the safe default — never spend a code by accident), but
  // it says so, because a typo here used to look like a successful re-pair.
  it.each(["maybe", "2", "enabled"])(
    "warns and ignores the code when MULLION_AGENT_PAIRING_FORCE=%s is not a recognised value",
    async (force) => {
      const home = pairedHome();
      writeRedeemHelper(home);
      const file = identityFile(home);
      const past = new Date("2024-01-01T00:00:00Z");
      fs.utimesSync(file, past, past);

      const primary = await startFakePrimary();
      try {
        const result = await run(
          home,
          pairingRun(primary.url, { MULLION_AGENT_PAIRING_FORCE: force }),
          `${PAIR_CODE}\n`,
        );

        // run() rejects on a non-zero exit, so a resolved promise IS exit 0.
        expect(result.stdout).toMatch(/already paired/i);
        expect(result.stderr).toContain(`MULLION_AGENT_PAIRING_FORCE='${force}'`);
        expect(result.stderr).toMatch(/not a recognised value/i);
        // The redeem was never attempted, and the identity is untouched.
        expect(primary.pairRequests).toHaveLength(0);
        expect(fs.readFileSync(file, "utf8")).toBe(PAIRED_IDENTITY);
        expect(fs.statSync(file).mtimeMs).toBe(past.getTime());
      } finally {
        await primary.close();
      }
    },
  );

  // An explicit "off" is recognised, not a typo: a role that templates
  // `mullion_pairing_force: false` reaches the shell as "False", and the
  // operator meant off. It must not warn — a warning here would train
  // operators to ignore the real one.
  it.each(["0", "false", "False", "no", "off"])(
    "treats MULLION_AGENT_PAIRING_FORCE=%s as off without warning",
    async (force) => {
      const home = pairedHome();
      writeRedeemHelper(home);

      const primary = await startFakePrimary();
      try {
        const result = await run(
          home,
          pairingRun(primary.url, { MULLION_AGENT_PAIRING_FORCE: force }),
          `${PAIR_CODE}\n`,
        );

        // run() rejects on a non-zero exit, so a resolved promise IS exit 0.
        expect(result.stdout).toMatch(/already paired/i);
        expect(result.stderr).not.toMatch(/MULLION_AGENT_PAIRING_FORCE/);
        expect(primary.pairRequests).toHaveLength(0);
      } finally {
        await primary.close();
      }
    },
  );

  // The sibling *_STDIN flags had the SAME truthiness gap as the force
  // flag: an exact `= "1"` comparison meant a role that templated a YAML
  // boolean (`mullion_pairing_code_stdin: true`, which reaches the shell as
  // "True") read NOTHING from stdin — the piped code was never redeemed, so
  // the install fell through to the "no machine identity" warning
  // and left an agent that crash-loops.
  it.each(["1", "true", "True", "yes", "on"])(
    "redeems the piped code when MULLION_AGENT_PAIRING_CODE_STDIN=%s",
    async (flag) => {
      const home = freshHome();
      writeRedeemHelper(home);

      const primary = await startFakePrimary();
      try {
        const result = await run(
          home,
          { MULLION_AGENT_PRIMARY_URL: primary.url, MULLION_AGENT_PAIRING_CODE_STDIN: flag },
          `${PAIR_CODE}\n`,
        );

        // run() rejects on a non-zero exit, so a resolved promise IS exit 0.
        expect(result.stdout).toContain("Redeeming pairing code with primary");
        expect(result.stderr).not.toMatch(/MULLION_AGENT_PAIRING_CODE_STDIN/);
        expect(primary.pairRequests).toHaveLength(1);
        expect(JSON.parse(fs.readFileSync(identityFile(home), "utf8"))).toMatchObject({
          hostId: "paired-host-1",
        });
      } finally {
        await primary.close();
      }
    },
  );

  // An unrecognised value is treated as off — but it says so, because the
  // silent version of this bug is an install that looks like it worked and
  // leaves a credential-less agent behind.
  it("warns and reads no code when MULLION_AGENT_PAIRING_CODE_STDIN is not a recognised value", async () => {
    const home = freshHome();
    writeRedeemHelper(home);

    const primary = await startFakePrimary();
    try {
      const result = await run(
        home,
        { MULLION_AGENT_PRIMARY_URL: primary.url, MULLION_AGENT_PAIRING_CODE_STDIN: "maybe" },
        `${PAIR_CODE}\n`,
      );

      // run() rejects on a non-zero exit, so a resolved promise IS exit 0.
      expect(result.stderr).toContain("MULLION_AGENT_PAIRING_CODE_STDIN='maybe'");
      expect(result.stderr).toMatch(/not a recognised value/i);
      expect(primary.pairRequests).toHaveLength(0);
      expect(fs.existsSync(identityFile(home))).toBe(false);
    } finally {
      await primary.close();
    }
  });

  it("ignores MULLION_AGENT_ENROLLMENT_TOKEN_STDIN even as a YAML boolean", async () => {
    const home = freshHome();
    const result = await run(
      home,
      { ...ansibleEnv, MULLION_AGENT_ENROLLMENT_TOKEN_STDIN: "True" },
      `${LEFTOVER_TOKEN}\r\nsecond line ignored\n`,
    );
    expect(envFile(home)).not.toMatch(/^MULLION_ENROLLMENT_TOKEN=/m);
    expect(envFile(home)).not.toContain(LEFTOVER_TOKEN);
    expect(result.stderr.match(/are ignored/g) ?? []).toHaveLength(1);
  });

  // The primary role's own boolean-ish flag had the same gap, and its
  // failure mode is a primary that refuses to boot at all: without a trust
  // gateway (or an auth token pair) src/app.ts's fail-closed check refuses
  // to start the unit.
  //
  // These live here rather than in install.test.ts: that file is exactly at
  // its file-size ceiling (scripts/check-max-file-lines.mjs), so it cannot
  // grow; this one has room.
  it("writes MULLION_TRUST_GATEWAY=true when MULLION_INSTALL_TRUST_GATEWAY is a YAML boolean", async () => {
    const home = freshHome();
    const result = await run(
      home,
      { MULLION_INSTALL_TRUST_GATEWAY: "True" },
      "",
      undefined,
      "primary",
    );
    expect(envFile(home)).toMatch(/^MULLION_TRUST_GATEWAY=true$/m);
    expect(result.stderr).not.toMatch(/MULLION_INSTALL_TRUST_GATEWAY/);
  });

  it("warns and writes no trust gateway when MULLION_INSTALL_TRUST_GATEWAY is not a recognised value", async () => {
    const home = freshHome();
    const result = await run(
      home,
      { MULLION_INSTALL_TRUST_GATEWAY: "maybe" },
      "",
      undefined,
      "primary",
    );
    expect(envFile(home)).not.toMatch(/^MULLION_TRUST_GATEWAY=/m);
    expect(result.stderr).toContain("MULLION_INSTALL_TRUST_GATEWAY='maybe'");
    expect(result.stderr).toMatch(/not a recognised value/i);
  });

  it("redeems a pairing code when the host has no identity yet", async () => {
    const home = freshHome();
    writeRedeemHelper(home);

    const primary = await startFakePrimary();
    try {
      const result = await run(home, pairingRun(primary.url), `${PAIR_CODE}\n`);

      // run() rejects on a non-zero exit, so a resolved promise IS exit 0.
      expect(result.stdout).toContain("Redeeming pairing code with primary");
      expect(primary.pairRequests).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(identityFile(home), "utf8"))).toMatchObject({
        hostId: "paired-host-1",
      });
    } finally {
      await primary.close();
    }
  });

  it("treats a malformed identity file as no identity and redeems the code", async () => {
    const home = pairedHome();
    writeRedeemHelper(home);
    fs.writeFileSync(identityFile(home), "{ this is not the identity json");

    const primary = await startFakePrimary();
    try {
      const result = await run(home, pairingRun(primary.url), `${PAIR_CODE}\n`);

      // run() rejects on a non-zero exit, so a resolved promise IS exit 0.
      expect(result.stdout).toContain("Redeeming pairing code with primary");
      expect(primary.pairRequests).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(identityFile(home), "utf8"))).toMatchObject({
        hostId: "paired-host-1",
      });
    } finally {
      await primary.close();
    }
  });

  it("exits 0 on a second run with the now-spent code and an existing identity", async () => {
    const home = freshHome();
    writeRedeemHelper(home);

    const primary = await startFakePrimary();
    try {
      const first = await run(home, pairingRun(primary.url), `${PAIR_CODE}\n`);
      // run() rejects on a non-zero exit, so a resolved promise IS exit 0.
      expect(first.stdout).toContain("Redeeming pairing code with primary");
      expect(primary.pairRequests).toHaveLength(1);
      const file = identityFile(home);
      const before = fs.readFileSync(file, "utf8");

      // The code is spent now — the fake primary would answer 401 if this
      // rerun tried to redeem it again.
      const second = await run(home, pairingRun(primary.url), `${PAIR_CODE}\n`);

      // run() rejects on a non-zero exit, so a resolved promise IS exit 0.
      expect(second.stdout).toMatch(/already paired/i);
      expect(primary.pairRequests).toHaveLength(1);
      expect(fs.readFileSync(file, "utf8")).toBe(before);
    } finally {
      await primary.close();
    }
  });

  // Issue #3854 — a failed redeem exits 6 behind an "error: pairing failed:"
  // line, so the bootstraps can report it apart from any other failure.
  it("exits 6 with the reason when the primary refuses the code", async () => {
    const home = freshHome();
    writeRedeemHelper(home);

    const primary = await startFakePrimary();
    try {
      await run(home, pairingRun(primary.url), `${PAIR_CODE}\n`);
      // Re-pair on purpose with the now-spent code: the primary answers 401.
      const failure = await run(
        home,
        pairingRun(primary.url, { MULLION_AGENT_PAIRING_FORCE: "1" }),
        `${PAIR_CODE}\n`,
      ).then(
        () => null,
        (err: { code?: number; stdout?: string; stderr?: string }) => err,
      );

      expect(failure?.code).toBe(6);
      expect(failure?.stderr).toContain("error: pairing failed: pairing failed with HTTP 401");
      expect(`${failure?.stdout}${failure?.stderr}`).not.toContain(PAIR_CODE);
    } finally {
      await primary.close();
    }
  });

  // Issue #2194 — with the REAL `mullion-host pair` (its TypeScript source,
  // loaded through tsx) as the release's helper, a refused code and a refused
  // URL each end in exit 6 behind a reason line that is the command's own
  // message — not usage text, and not a "==> " progress line.
  function writeRealHostCli(home: string) {
    const repo = fileURLToPath(new URL("../..", import.meta.url));
    const cli = path.join(home, "releases", "9.9.9", "dist", "cli", "host.mjs");
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(
      cli,
      `const { register } = await import(${JSON.stringify(path.join(repo, "node_modules/tsx/dist/esm/api/index.mjs"))});
register();
const { main } = await import(${JSON.stringify(path.join(repo, "src/host-cli/main.ts"))});
process.exitCode = await main(process.argv.slice(2), { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
`,
    );
  }

  it("exits 6 with mullion-host's own reason when pairing through it fails", async () => {
    const home = freshHome();
    writeRealHostCli(home);
    const primary = await startFakePrimary();
    try {
      const failRun = (url: string, extra: Record<string, string> = {}) =>
        run(home, pairingRun(url, extra), `${PAIR_CODE}\n`).then(
          () => null,
          (err: { code?: number; stdout?: string; stderr?: string }) => err,
        );
      await run(home, pairingRun(primary.url), `${PAIR_CODE}\n`);
      expect(primary.pairRequests).toHaveLength(1);

      // The code is spent now: the primary answers 401.
      const refused = await failRun(primary.url, { MULLION_AGENT_PAIRING_FORCE: "1" });
      expect(refused?.code).toBe(6);
      expect(refused?.stderr).toContain(
        "error: pairing failed: Pairing failed: the pairing code is invalid, expired, or already used (HTTP 401)",
      );
      expect(`${refused?.stdout}${refused?.stderr}`).not.toContain(PAIR_CODE);

      // A query string is refused before anything is sent.
      const badUrl = await failRun(`${primary.url}/?x=1`, { MULLION_AGENT_PAIRING_FORCE: "1" });
      expect(badUrl?.code).toBe(6);
      expect(badUrl?.stderr).toMatch(
        /error: pairing failed: the primary must be an http\(s\) URL .*no credentials, query or fragment$/m,
      );
      expect(badUrl?.stderr).not.toMatch(/Usage: mullion-host/);
      expect(primary.pairRequests).toHaveLength(2);
    } finally {
      await primary.close();
    }
  });

  // The reason is the helper's own message, never a stack frame of a crash.
  it("takes the pairing reason from the last unindented stderr line", async () => {
    const home = freshHome();
    const helper = path.join(home, "releases", "9.9.9", "dist", "agent-pair.js");
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    fs.writeFileSync(
      helper,
      'process.stderr.write("Error: Pairing failed with HTTP 401\\n    at run (redeem.js:1:1)\\n");\nprocess.exit(1);\n',
    );

    const failure = await run(home, pairingRun("http://127.0.0.1:9"), `${PAIR_CODE}\n`).then(
      () => null,
      (err: { code?: number; stderr?: string }) => err,
    );

    expect(failure?.code).toBe(6);
    expect(failure?.stderr).toContain("error: pairing failed: Error: Pairing failed with HTTP 401");
    expect(failure?.stderr).not.toMatch(/error: pairing failed: +at /);
  });
});

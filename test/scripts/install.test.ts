// Issue #1469 — deploy/install.sh had zero automated coverage before this.
// That issue's own history is the reason this suite is paranoid about
// sandboxing: a previous *manual* run of this exact script, verified by
// eyeballing output rather than an automated harness, was run unsandboxed
// against a real shared dev host and overwrote that host's real, running
// ~/.config/systemd/user/mullion.service — a host-global path independent
// of the script's own <mullion-home> argument. Every test below runs with
// $HOME redirected to a fresh temp dir and systemctl/systemd-run/npm/npx/
// curl/dtach stubbed on PATH, so the script can never reach a real
// systemd --user manager or the network. assertSandboxed() — exercised by
// its own dedicated test AND re-run before every single script invocation
// via runScript() — is what actually proves those shims resolve ahead of
// the real system binaries, rather than just assuming the PATH setup
// worked.
//
// Every test pre-creates releases/<version> so the download-and-build
// branch (curl asset download, sha256sum -c, tar, npm ci, playwright
// install) is never reached at all — that branch's *content* isn't this
// suite's concern (it's a real npm ci against a real tarball, which is
// exactly the kind of slow, network-dependent step this harness exists to
// avoid). What's covered here is the "reuses it" branch, the .env
// generation logic for both roles (including the #1458 regression this
// issue's own history references), the existing-.env passthrough, the
// systemd unit's CHANGEME substitution, argument validation, and the
// systemctl invocation sequence.
//
// Linux-only, like test/scripts/self-update.test.ts: GNU `mv -T`, `sed`
// BRE behavior, and the general systemd --user assumptions this script
// makes aren't portable to macOS/BSD.
import { describe, it, expect } from "vitest";
import path from "node:path";
import fs from "node:fs";
import {
  baseEnv,
  binDir,
  describeOnLinux,
  fakeHome,
  freshMullionHome,
  readEnvFile,
  readSystemctlLog,
  runScript,
  skipDownload,
  useInstallSandbox,
  writeShim,
  assertSandboxed,
} from "../helpers/install-sandbox.js";

describeOnLinux("deploy/install.sh", () => {
  useInstallSandbox();

  it("resolves every dangerous command into the shim dir, not the real system binaries", async () => {
    await assertSandboxed(baseEnv);
  });

  describe("argument validation", () => {
    it("--help exits 0, prints usage, and touches nothing", async () => {
      // usage() writes to stderr (see deploy/install.sh's own usage()), not
      // stdout.
      const { stderr } = await runScript(["--help"]);
      expect(stderr).toMatch(/^usage: deploy\/install\.sh/m);
      expect(stderr).toContain("--no-systemd");
      expect(readSystemctlLog()).toEqual([]);
    });

    it("rejects an unknown flag before touching the install root", async () => {
      const unusedHome = path.join(fakeHome, "would-be-mullion-home");
      await expect(runScript(["--bogus", unusedHome])).rejects.toThrow();
      expect(fs.existsSync(unusedHome)).toBe(false);
      expect(readSystemctlLog()).toEqual([]);
    });

    it("rejects an invalid --role before touching the install root", async () => {
      const unusedHome = path.join(fakeHome, "would-be-mullion-home");
      await expect(runScript(["--role=bogus", unusedHome])).rejects.toThrow();
      expect(fs.existsSync(unusedHome)).toBe(false);
      expect(readSystemctlLog()).toEqual([]);
    });

    it("rejects a missing <mullion-home> positional", async () => {
      await expect(runScript(["--role", "primary"])).rejects.toThrow();
      expect(readSystemctlLog()).toEqual([]);
    });
  });

  it("refuses to run when --role conflicts with an existing .env's MULLION_ROLE, before any download", async () => {
    const mullionHome = freshMullionHome();
    const original = "MULLION_ROLE=agent\nFOO=bar\n";
    fs.writeFileSync(path.join(mullionHome, ".env"), original);
    await expect(runScript(["--role", "primary", mullionHome])).rejects.toThrow();
    expect(fs.readFileSync(path.join(mullionHome, ".env"), "utf8")).toBe(original);
    expect(fs.existsSync(path.join(mullionHome, "releases"))).toBe(false);
    expect(readSystemctlLog()).toEqual([]);
  });

  it("leaves an existing .env's content byte-for-byte untouched but tightens its mode to 600", async () => {
    const mullionHome = freshMullionHome();
    skipDownload(mullionHome);
    const envPath = path.join(mullionHome, ".env");
    const original = "MULLION_ROLE=primary\nCUSTOM_KEY=keep-me\n"; // pragma: allowlist secret
    fs.writeFileSync(envPath, original, { mode: 0o644 });

    const { stdout } = await runScript(["--role", "primary", mullionHome]);

    expect(fs.readFileSync(envPath, "utf8")).toBe(original);
    expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
    expect(stdout).toMatch(/already exists, keeping its existing settings/);
  });

  describe("an existing agent .env", () => {
    const run = async (original: string, env: Record<string, string>) => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      fs.writeFileSync(path.join(mullionHome, ".env"), original, { mode: 0o644 });
      await runScript(["--role", "agent", mullionHome], { env });
      return readEnvFile(mullionHome);
    };

    it("takes HOST and PORT from this run, replacing the old lines and keeping the rest", async () => {
      const env = await run("MULLION_ROLE=agent\nHOST=127.0.0.1\nCUSTOM_KEY=keep-me\nPORT=3000\n", {
        MULLION_AGENT_HOST: "192.168.2.174",
        MULLION_AGENT_PORT: "4000",
      });
      expect(env).toMatch(/^HOST=192\.168\.2\.174$/m);
      expect(env).toMatch(/^PORT=4000$/m);
      expect(env.match(/^HOST=/gm)).toHaveLength(1);
      expect(env.match(/^PORT=/gm)).toHaveLength(1);
      expect(env).toMatch(/^CUSTOM_KEY=keep-me$/m);
    });

    // Issue #3618 — the static agent token is gone: a caller's value is never
    // written into an existing .env, and a leftover line is left for the
    // agent's own startup notice.
    it("never writes a static agent token into an existing .env", async () => {
      const original = "MULLION_ROLE=agent\nOTHER=keep\n";
      const env = await run(original, {
        MULLION_AGENT_TOKEN: "fixture-new-tok", // pragma: allowlist secret
      });
      expect(env).toBe(original);
    });

    it("leaves it byte-for-byte alone when this run passes nothing for it", async () => {
      const original = "MULLION_ROLE=agent\nHOST=127.0.0.1\n";
      expect(await run(original, {})).toBe(original);
    });
  });

  describe("primary .env generation", () => {
    it("writes a 32-byte DB_ENCRYPTION_KEY without printing it, and keeps data owner-only", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stdout, stderr } = await runScript(["--role", "primary", mullionHome]);

      const key = /^DB_ENCRYPTION_KEY=([A-Za-z0-9_-]+)$/m.exec(readEnvFile(mullionHome))![1];
      expect(Buffer.from(key, "base64url")).toHaveLength(32);
      expect(stdout + stderr).not.toContain(key);

      const dirs = ["data", "data/sessions"].map((dir) => path.join(mullionHome, dir));
      for (const dir of dirs) {
        expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
        fs.chmodSync(dir, 0o755);
      }
      const written = readEnvFile(mullionHome);
      await runScript(["--role", "primary", mullionHome]);
      for (const dir of dirs) expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(readEnvFile(mullionHome)).toBe(written);
    });

    it("warns when neither trust-gateway nor the auth token pair is set", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stderr } = await runScript(["--role", "primary", mullionHome]);
      const env = readEnvFile(mullionHome);
      expect(env).not.toMatch(/^MULLION_TRUST_GATEWAY=/m);
      expect(env).not.toMatch(/^MULLION_AUTH_TOKEN=/m);
      expect(env).not.toMatch(/^MULLION_SESSION_SECRET=/m);
      expect(stderr).toMatch(/WARNING: this primary has no auth configured/);
      expect(fs.statSync(path.join(mullionHome, ".env")).mode & 0o777).toBe(0o600);
    });

    it("writes MULLION_TRUST_GATEWAY=true when MULLION_INSTALL_TRUST_GATEWAY is set", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stderr } = await runScript(["--role", "primary", mullionHome], {
        env: { MULLION_INSTALL_TRUST_GATEWAY: "true" },
      });
      const env = readEnvFile(mullionHome);
      expect(env).toMatch(/^MULLION_TRUST_GATEWAY=true$/m);
      expect(env).not.toMatch(/^MULLION_AUTH_TOKEN=/m);
      expect(env).not.toMatch(/^MULLION_SESSION_SECRET=/m);
      expect(stderr).not.toMatch(/WARNING/);
      expect(stderr).not.toMatch(/NOTICE/);
    });

    it("writes the token pair when both MULLION_INSTALL_AUTH_TOKEN and MULLION_INSTALL_SESSION_SECRET are set", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stderr } = await runScript(["--role", "primary", mullionHome], {
        env: {
          MULLION_INSTALL_AUTH_TOKEN: "fixture-auth-tok", // pragma: allowlist secret
          MULLION_INSTALL_SESSION_SECRET: "fixture-session-sec", // pragma: allowlist secret
        },
      });
      const env = readEnvFile(mullionHome);
      expect(env).toMatch(/^MULLION_AUTH_TOKEN=fixture-auth-tok$/m);
      expect(env).toMatch(/^MULLION_SESSION_SECRET=fixture-session-sec$/m);
      expect(env).not.toMatch(/^MULLION_TRUST_GATEWAY=/m);
      expect(stderr).not.toMatch(/WARNING/);
    });

    it("prefers trust-gateway and emits a NOTICE when both auth paths are set", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stderr } = await runScript(["--role", "primary", mullionHome], {
        env: {
          MULLION_INSTALL_TRUST_GATEWAY: "true",
          MULLION_INSTALL_AUTH_TOKEN: "fixture-auth-tok", // pragma: allowlist secret
          MULLION_INSTALL_SESSION_SECRET: "fixture-session-sec", // pragma: allowlist secret
        },
      });
      const env = readEnvFile(mullionHome);
      expect(env).toMatch(/^MULLION_TRUST_GATEWAY=true$/m);
      expect(env).not.toMatch(/^MULLION_AUTH_TOKEN=/m);
      expect(env).not.toMatch(/^MULLION_SESSION_SECRET=/m);
      expect(stderr).toMatch(
        /NOTICE: MULLION_INSTALL_AUTH_TOKEN\/MULLION_INSTALL_SESSION_SECRET are set but ignored/,
      );
    });

    // Issue #1458's own regression: AUTH_TOKEN alone (no SESSION_SECRET) is
    // a "half-configured" state that src/app.ts still refuses to boot, so
    // install.sh must treat it exactly like "neither is set" — write
    // neither line, and still warn — rather than writing a lone
    // MULLION_AUTH_TOKEN that silently crash-loops the unit.
    it("writes neither auth line and still warns when the auth token is set without the session secret", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stderr } = await runScript(["--role", "primary", mullionHome], {
        env: { MULLION_INSTALL_AUTH_TOKEN: "fixture-auth-tok-only" }, // pragma: allowlist secret
      });
      const env = readEnvFile(mullionHome);
      expect(env).not.toMatch(/^MULLION_AUTH_TOKEN=/m);
      expect(env).not.toMatch(/^MULLION_SESSION_SECRET=/m);
      expect(stderr).toMatch(/WARNING: this primary has no auth configured/);
    });
  });

  describe("a pinned release (MULLION_INSTALL_TAG)", () => {
    it("installs the named release without looking up the latest one", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      // With no release.json the curl shim fails the GitHub lookup, so a script
      // that still did one would die here.
      fs.rmSync(path.join(binDir, "release.json"));
      const { stdout } = await runScript(["--role", "agent", mullionHome], {
        env: { MULLION_INSTALL_TAG: "v9.9.9" },
      });
      expect(stdout).toContain("Installing the pinned release 9.9.9");
      expect(stdout).not.toContain("Looking up the latest release");
      expect(fs.readlinkSync(path.join(mullionHome, "current"))).toMatch(/releases\/9\.9\.9$/);
    });

    it("downloads the tarball and its checksum from MULLION_INSTALL_BASE_URL", async () => {
      const mullionHome = freshMullionHome();
      // No releases/9.9.9: the download branch runs, and the curl shim refuses
      // any URL but the one the base resolves to.
      const calls = path.join(binDir, "curl.calls");
      writeShim(
        binDir,
        "curl",
        `#!/usr/bin/env bash\necho "$*" >> "${calls}"\necho "stop here" >&2\nexit 1\n`,
      );
      await expect(
        runScript(["--role", "agent", "--no-systemd", mullionHome], {
          env: {
            MULLION_INSTALL_TAG: "v9.9.9",
            MULLION_INSTALL_BASE_URL: "file:///srv/release/",
          },
        }),
      ).rejects.toBeTruthy();
      expect(fs.readFileSync(calls, "utf8")).toContain("file:///srv/release/mullion-9.9.9.tgz");
    });
  });

  describe("agent .env generation", () => {
    it("warns about an empty PROJECTS_ROOTS and no machine identity", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stderr } = await runScript(["--role", "agent", mullionHome]);
      const env = readEnvFile(mullionHome);
      expect(env).toMatch(/^PROJECTS_ROOTS=$/m);
      expect(stderr).toMatch(/WARNING: PROJECTS_ROOTS is empty/);
      expect(stderr).toMatch(/WARNING: this agent has no machine identity/);
    });

    // Issue #3618 — a fresh agent .env has no MULLION_AGENT_TOKEN line, even
    // when the caller still passes one.
    it("writes PROJECTS_ROOTS and no static agent token line", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stderr } = await runScript(["--role", "agent", mullionHome], {
        env: {
          MULLION_AGENT_PROJECTS_ROOTS: "/home/dev/projects",
          MULLION_AGENT_TOKEN: "fixture-agent-tok", // pragma: allowlist secret
        },
      });
      const env = readEnvFile(mullionHome);
      expect(env).toMatch(/^PROJECTS_ROOTS=\/home\/dev\/projects$/m);
      expect(env).not.toMatch(/MULLION_AGENT_TOKEN/);
      expect(env).not.toContain("fixture-agent-tok");
      expect(env).toMatch(/^MULLION_PRIMARY_URL=$/m);
      expect(env).not.toMatch(/^MULLION_ENROLLMENT_TOKEN=/m);
      expect(stderr).toMatch(/WARNING: this agent has no machine identity/);
    });

    it("writes HOST and PORT only when the caller picked them", async () => {
      const picked = freshMullionHome();
      skipDownload(picked);
      await runScript(["--role", "agent", picked], {
        env: {
          MULLION_AGENT_PROJECTS_ROOTS: "/srv/projects",
          MULLION_AGENT_HOST: "192.168.2.174",
          MULLION_AGENT_PORT: "4000",
        },
      });
      const env = readEnvFile(picked);
      expect(env).toMatch(/^HOST=192\.168\.2\.174$/m);
      expect(env).toMatch(/^PORT=4000$/m);

      const defaults = freshMullionHome();
      skipDownload(defaults);
      await runScript(["--role", "agent", defaults], {
        env: { MULLION_AGENT_PROJECTS_ROOTS: "/srv/projects" },
      });
      expect(readEnvFile(defaults)).not.toMatch(/^(HOST|PORT|MULLION_AGENT_ADVERTISE_URL)=/m); // #2572
    });

    it("writes the primary URL, advertise URL and name with no warnings", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      // A paired host: the generated .env's SESSIONS_DIR holds the identity.
      const pairedDir = path.join(mullionHome, "data", "sessions");
      fs.mkdirSync(pairedDir, { recursive: true });
      fs.writeFileSync(
        path.join(pairedDir, "agent-identity.json"),
        JSON.stringify({ hostId: "host-fixture-1", machineCredential: "ab".repeat(32) }), // pragma: allowlist secret
      );
      const { stderr } = await runScript(["--role", "agent", mullionHome], {
        env: {
          MULLION_AGENT_PROJECTS_ROOTS: "/srv/projects",
          MULLION_AGENT_PRIMARY_URL: "https://primary.example.com",
          MULLION_AGENT_ADVERTISE_URL: "https://agent.example.com",
          MULLION_AGENT_NAME: "agent-1",
        },
      });
      const env = readEnvFile(mullionHome);
      expect(env).toMatch(/^MULLION_PRIMARY_URL=https:\/\/primary\.example\.com$/m);
      // Issue #3577 — the removed bootstrap variable is never written.
      expect(env).not.toMatch(/^MULLION_ENROLLMENT_TOKEN=/m);
      expect(env).toMatch(/^MULLION_AGENT_ADVERTISE_URL=https:\/\/agent\.example\.com$/m);
      expect(env).toMatch(/^MULLION_AGENT_NAME=agent-1$/m);
      expect(stderr).not.toMatch(/WARNING/);
    });

    // Mirrors src/app.ts's actual boot condition (hasPrimaryUrl && a stored
    // agent-identity.json) rather than "is anything set at all" —
    // a primary URL with no paired identity is still a fail-closed boot, so the
    // warning must fire.
    it("still warns when only a primary URL is set (no paired identity)", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const { stderr } = await runScript(["--role", "agent", mullionHome], {
        env: {
          MULLION_AGENT_PROJECTS_ROOTS: "/srv/projects",
          MULLION_AGENT_PRIMARY_URL: "https://primary.example.com",
        },
      });
      expect(stderr).toMatch(/WARNING: this agent has no machine identity/);
    });

    it("writes a value containing shell metacharacters literally, without executing it", async () => {
      const mullionHome = freshMullionHome();
      skipDownload(mullionHome);
      const marker = path.join(mullionHome, "pwned");
      const evilName = `$(touch ${marker})`;
      await runScript(["--role", "agent", mullionHome], {
        env: {
          MULLION_AGENT_PROJECTS_ROOTS: "/srv/projects",
          MULLION_AGENT_NAME: evilName,
        },
      });
      expect(fs.existsSync(marker)).toBe(false);
      expect(readEnvFile(mullionHome)).toContain(`MULLION_AGENT_NAME=${evilName}`);
    });
  });
});

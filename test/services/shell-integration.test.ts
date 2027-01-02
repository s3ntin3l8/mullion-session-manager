import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureShellIntegrationFiles,
  applyShellIntegrationEnv,
} from "../../src/services/shell-integration.js";
import { PATH_PREPEND_SNIPPET } from "../../src/services/shell-workers-snippet.js";

const tmpDirs: string[] = [];

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("ensureShellIntegrationFiles", () => {
  it("writes all four zsh startup files under <sessionsDir>/shell-integration/zsh", () => {
    const sessionsDir = mkTmpDir("shell-integration-sessionsdir-");
    const zdotdir = ensureShellIntegrationFiles(sessionsDir);

    expect(zdotdir).toBe(path.join(sessionsDir, "shell-integration", "zsh"));
    for (const file of [".zshenv", ".zprofile", ".zlogin", ".zshrc"]) {
      expect(fs.existsSync(path.join(zdotdir, file))).toBe(true);
    }
  });

  // Windows has no O_NOFOLLOW, and creating a symlink there needs a privilege.
  it.skipIf(process.platform === "win32")("replaces a link planted at a shim's name", () => {
    const sessionsDir = mkTmpDir("shell-integration-link-");
    const file = path.join(ensureShellIntegrationFiles(sessionsDir), ".zlogin");
    const target = path.join(sessionsDir, "target");
    fs.renameSync(file, target);
    fs.symlinkSync(target, file);

    ensureShellIntegrationFiles(sessionsDir);

    expect(fs.lstatSync(file).isFile()).toBe(true);
  });

  it("restores the PATH order after the user's own file, in all four shim files", () => {
    const zdotdir = ensureShellIntegrationFiles(mkTmpDir("shell-integration-prepend-"));
    for (const file of [".zshenv", ".zprofile", ".zlogin", ".zshrc"]) {
      const content = fs.readFileSync(path.join(zdotdir, file), "utf8");
      const source = content.indexOf(`/${file}"\n`);
      expect(source, file).toBeGreaterThan(-1);
      expect(content.indexOf(PATH_PREPEND_SNIPPET), file).toBeGreaterThan(source);
    }
  });

  const hasZsh = (process.env.PATH ?? "")
    .split(":")
    .some((d) => fs.existsSync(path.join(d, "zsh")));
  it.skipIf(process.platform === "win32" || !hasZsh).each([
    [".zlogin", ["-lc"]],
    [".zshrc", ["-i", "-c"]],
  ])("keeps the wrapper ahead of a PATH set in %s", (file, flags) => {
    const home = mkTmpDir("shell-integration-late-file-");
    fs.writeFileSync(path.join(home, file), 'export PATH="/from-profile:$PATH"\n');
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      PATH: process.env.PATH,
      MULLION_PATH_PREPEND: "/wrapper",
    };
    applyShellIntegrationEnv("zsh", env, home);
    const out = execFileSync("zsh", [...flags, 'printf %s "$PATH"'], { env, encoding: "utf8" });
    expect(out).toContain("/wrapper:/from-profile:");
  });

  it.skipIf(process.platform === "win32")("does not add a directory that is already first", () => {
    const run = (PATH: string) =>
      execFileSync(
        "/bin/sh",
        ["-c", PATH_PREPEND_SNIPPET + PATH_PREPEND_SNIPPET + 'printf %s "$PATH"'],
        { env: { PATH, MULLION_PATH_PREPEND: "/wrapper:/mic-bin" }, encoding: "utf8" },
      );
    expect(run("/wrapper:/mic-bin:/usr/bin")).toBe("/wrapper:/mic-bin:/usr/bin");
    expect(run("/usr/bin")).toBe("/wrapper:/mic-bin:/usr/bin");
  });

  it(".zshrc restores ZDOTDIR to the user's real dotfiles dir before sourcing their real .zshrc", () => {
    // Unlike the other three shim files, .zshrc must NOT leave $ZDOTDIR
    // pointed at the shim directory for the rest of the shell's life — a
    // user's real .zshrc (or anything it sources, e.g. "source
    // $ZDOTDIR/plugin.zsh") expects $ZDOTDIR to mean their own dotfiles dir.
    const sessionsDir = mkTmpDir("shell-integration-zshrc-restore-");
    const zdotdir = ensureShellIntegrationFiles(sessionsDir);
    const content = fs.readFileSync(path.join(zdotdir, ".zshrc"), "utf8");

    const restoreLine = 'export ZDOTDIR="$MULLION_USER_ZDOTDIR"';
    const sourceLine = '[ -f "$ZDOTDIR/.zshrc" ] && source "$ZDOTDIR/.zshrc"';
    expect(content).toContain(restoreLine);
    expect(content).toContain(sourceLine);
    // The restore must happen BEFORE the user's real .zshrc is sourced, not
    // after — otherwise their .zshrc would still see the shim directory.
    expect(content.indexOf(restoreLine)).toBeLessThan(content.indexOf(sourceLine));
  });

  it("only appends the OSC 7 hook to .zshrc, not to the other three startup files", () => {
    const sessionsDir = mkTmpDir("shell-integration-hook-scope-");
    const zdotdir = ensureShellIntegrationFiles(sessionsDir);

    expect(fs.readFileSync(path.join(zdotdir, ".zshrc"), "utf8")).toContain("_mullion_osc7_precmd");
    for (const file of [".zshenv", ".zprofile", ".zlogin"]) {
      expect(fs.readFileSync(path.join(zdotdir, file), "utf8")).not.toContain(
        "_mullion_osc7_precmd",
      );
    }
  });

  it("emits an OSC 7 hook using the ST terminator, matching detectCwdChange's grammar", () => {
    const sessionsDir = mkTmpDir("shell-integration-osc7-shape-");
    const zdotdir = ensureShellIntegrationFiles(sessionsDir);

    const zshrc = fs.readFileSync(path.join(zdotdir, ".zshrc"), "utf8");
    expect(zshrc).toContain("\\033]7;file://%s%s\\033\\\\");
  });

  it("is idempotent — overwrites cleanly on a second call rather than duplicating content", () => {
    const sessionsDir = mkTmpDir("shell-integration-idempotent-");
    ensureShellIntegrationFiles(sessionsDir);
    const zdotdir = ensureShellIntegrationFiles(sessionsDir);

    const zshrc = fs.readFileSync(path.join(zdotdir, ".zshrc"), "utf8");
    expect(zshrc.match(/_mullion_osc7_precmd\(\)/g)).toHaveLength(1);
  });
});

describe("applyShellIntegrationEnv", () => {
  it("sets ZDOTDIR to the shim directory and captures HOME as MULLION_USER_ZDOTDIR for zsh", () => {
    const sessionsDir = mkTmpDir("shell-integration-env-zsh-");
    const env: NodeJS.ProcessEnv = { HOME: "/home/user" };

    applyShellIntegrationEnv("/usr/bin/zsh", env, sessionsDir);

    expect(env.MULLION_USER_ZDOTDIR).toBe("/home/user");
    expect(env.ZDOTDIR).toBe(path.join(sessionsDir, "shell-integration", "zsh"));
  });

  it("recognizes a bare shell name, not just an absolute path", () => {
    const sessionsDir = mkTmpDir("shell-integration-env-zsh-bare-");
    const env: NodeJS.ProcessEnv = { HOME: "/home/user" };

    applyShellIntegrationEnv("zsh", env, sessionsDir);

    expect(env.ZDOTDIR).toBe(path.join(sessionsDir, "shell-integration", "zsh"));
  });

  it("preserves the user's own pre-existing ZDOTDIR as MULLION_USER_ZDOTDIR, not just HOME", () => {
    const sessionsDir = mkTmpDir("shell-integration-env-zsh-preexisting-");
    const env: NodeJS.ProcessEnv = { HOME: "/home/user", ZDOTDIR: "/home/user/.config/zsh" };

    applyShellIntegrationEnv("zsh", env, sessionsDir);

    expect(env.MULLION_USER_ZDOTDIR).toBe("/home/user/.config/zsh");
  });

  it("appends the OSC 7 snippet to an existing PROMPT_COMMAND for bash, without clobbering it", () => {
    const sessionsDir = mkTmpDir("shell-integration-env-bash-");
    const env: NodeJS.ProcessEnv = { HOME: "/home/user", PROMPT_COMMAND: "my_existing_hook" };

    applyShellIntegrationEnv("/bin/bash", env, sessionsDir);

    expect(env.PROMPT_COMMAND).toContain("my_existing_hook");
    expect(env.PROMPT_COMMAND).toContain("printf");
    expect(env.PROMPT_COMMAND?.indexOf("my_existing_hook")).toBeLessThan(
      env.PROMPT_COMMAND?.indexOf("printf") ?? -1,
    );
  });

  it("recognises Windows' Git Bash (C:\\...\\bash.exe) as bash (#1728)", () => {
    const sessionsDir = mkTmpDir("shell-integration-env-gitbash-");
    const env: NodeJS.ProcessEnv = { HOME: "C:\\Users\\me" };

    applyShellIntegrationEnv("C:\\Program Files\\Git\\bin\\bash.exe", env, sessionsDir);

    expect(env.PROMPT_COMMAND).toContain("printf");
  });

  it("sets PROMPT_COMMAND from scratch for bash when none was set before", () => {
    const sessionsDir = mkTmpDir("shell-integration-env-bash-fresh-");
    const env: NodeJS.ProcessEnv = { HOME: "/home/user" };

    applyShellIntegrationEnv("bash", env, sessionsDir);

    expect(env.PROMPT_COMMAND).toContain("printf");
  });

  it("does not touch env or write any files for a shell it doesn't instrument", () => {
    const sessionsDir = mkTmpDir("shell-integration-env-unknown-");
    const env: NodeJS.ProcessEnv = { HOME: "/home/user" };

    applyShellIntegrationEnv("/usr/bin/fish", env, sessionsDir);

    expect(env.ZDOTDIR).toBeUndefined();
    expect(env.MULLION_USER_ZDOTDIR).toBeUndefined();
    expect(env.PROMPT_COMMAND).toBeUndefined();
    expect(fs.existsSync(path.join(sessionsDir, "shell-integration"))).toBe(false);
  });

  it("injects MULLION_HOST_CORES and initial worker limits into the environment", () => {
    const sessionsDir = mkTmpDir("shell-integration-env-cores-");
    const env: NodeJS.ProcessEnv = { HOME: "/home/user" };

    applyShellIntegrationEnv("/bin/zsh", env, sessionsDir);

    expect(env.MULLION_HOST_CORES).toBeDefined();
    expect(Number.parseInt(env.MULLION_HOST_CORES!, 10)).toBeGreaterThan(0);
    expect(env.VITEST_MAX_WORKERS).toBeDefined();
    expect(Number.parseInt(env.VITEST_MAX_WORKERS!, 10)).toBeGreaterThan(0);
    expect(env.PYTEST_XDIST_AUTO_NUM_WORKERS).toBeDefined();
    expect(Number.parseInt(env.PYTEST_XDIST_AUTO_NUM_WORKERS!, 10)).toBeGreaterThan(0);
    expect(env.MAKEFLAGS).toContain("-j");
  });

  it("preserves pre-existing worker limits in applyShellIntegrationEnv", () => {
    const sessionsDir = mkTmpDir("shell-integration-env-preset-");
    const env: NodeJS.ProcessEnv = {
      HOME: "/home/user",
      VITEST_MAX_WORKERS: "2",
      PYTEST_XDIST_AUTO_NUM_WORKERS: "3",
      MAKEFLAGS: "-j 4",
    };

    applyShellIntegrationEnv("/bin/zsh", env, sessionsDir);

    expect(env.VITEST_MAX_WORKERS).toBe("2");
    expect(env.PYTEST_XDIST_AUTO_NUM_WORKERS).toBe("3");
    expect(env.MAKEFLAGS).toBe("-j 4");
  });
});

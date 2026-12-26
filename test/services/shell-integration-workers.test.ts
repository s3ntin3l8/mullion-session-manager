import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyShellIntegrationEnv } from "../../src/services/shell-integration.js";
import { findGitBash } from "../../src/services/session-shell.js";

// Issue #4346 — real shells picking up the current number of test workers.

// Absolute paths: one test clears PATH, and a bare name would not be found.
const which = (name: string) => {
  const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim() : null;
};
const BASH = process.platform === "win32" ? findGitBash(process.env) : which("bash");
const ZSH = process.platform === "win32" ? null : which("zsh");

const SHOW =
  'printf "%s|%s|%s|%s" "${VITEST_MAX_WORKERS-}" "${PYTEST_XDIST_AUTO_NUM_WORKERS-}" "${MAKEFLAGS-}" "${MULLION_WORKERS_SET-}"';

let dir: string;
let home: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "shell-workers-"));
  home = path.join(dir, "home");
  fs.mkdirSync(home);
  file = path.join(dir, "7.workers");
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A background session's env, launched with 8 workers. */
function launchEnv(shell: string, preset: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(MULLION_|VITEST_MAX|PYTEST_|MAKEFLAGS$|BASH_ENV$|ZDOTDIR$|SHELLOPTS$)/.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, { HOME: home }, preset);
  applyShellIntegrationEnv(shell, env, dir, { file, number: 8 });
  return env;
}

function run(shell: string, args: string[], env: NodeJS.ProcessEnv) {
  const result = spawnSync(shell, args, { env, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const launched = (n: number, jobs = n) =>
  `${n}|${n}|-j ${jobs} -l ${os.availableParallelism()}|${n}`;

/** The values a command shell sees; `launched` needs the host's real core count. */
function values(stdout: string): string {
  return stdout.replace(/-l \d+/, `-l ${os.availableParallelism()}`);
}

describe.each([
  ["bash", BASH],
  ["zsh", ZSH],
])("test workers in %s", (_name, shell) => {
  it.skipIf(!shell).each([["-c"], ["-lc"]])("%s picks up a changed file", (flag) => {
    const env = launchEnv(shell!);
    expect(values(run(shell!, [flag, SHOW], env).stdout)).toBe(launched(8));

    fs.writeFileSync(file, "3");
    const result = run(shell!, [flag, SHOW], env);

    expect(values(result.stdout)).toBe(launched(3));
    expect(result.stderr).toBe("");
  });

  it.skipIf(!shell)("keeps a value set by hand, also once a later number equals it", () => {
    const env = launchEnv(shell!, { VITEST_MAX_WORKERS: "5", MAKEFLAGS: "-j 2" });
    const nested = `echo 5 > /dev/null; ${SHOW}; printf 3 > "$MULLION_WORKERS_FILE"; ${shell === ZSH ? "zsh" : '"$BASH"'} -c '${SHOW}'`;

    fs.writeFileSync(file, "5");
    const result = run(shell!, ["-c", nested], env);

    expect(result.stdout).toBe("5|5|-j 2|55|3|-j 2|3");
  });

  it.skipIf(!shell)("keeps a caller's value that equals Mullion's number", () => {
    const env = launchEnv(shell!, { VITEST_MAX_WORKERS: "8" });
    fs.writeFileSync(file, "3");

    const [vitest, pytest] = run(shell!, ["-c", SHOW], env).stdout.split("|");

    expect([vitest, pytest]).toEqual(["8", "3"]);
  });

  it.skipIf(!shell)("lets a value in front of a single command win", () => {
    const env = launchEnv(shell!);
    fs.writeFileSync(file, "3");
    const inner = shell === ZSH ? "zsh" : '"$BASH"';

    const result = run(shell!, ["-c", `VITEST_MAX_WORKERS=11 ${inner} -c '${SHOW}'`], env);

    expect(result.stdout.split("|")[0]).toBe("11");
    expect(result.stdout.split("|")[1]).toBe("3");
  });

  it.skipIf(!shell).each([
    ["missing", null],
    ["empty", ""],
    ["a word", "many"],
    ["digits with a suffix", "3x"],
    ["two lines", "3\n4"],
    ["a leading zero", "03"],
    ["shell code", "$(echo 3)"],
  ])("changes and prints nothing for a file that is %s", (_case, content) => {
    const env = launchEnv(shell!);
    if (content !== null) fs.writeFileSync(file, content);

    const result = run(shell!, ["-e", "-u", "-c", SHOW], env);

    expect(result).toEqual({ status: 0, stdout: result.stdout, stderr: "" });
    expect(values(result.stdout)).toBe(launched(8));
  });

  it.skipIf(!shell)("updates with set -e and set -u, without any external program", () => {
    const env = launchEnv(shell!);
    fs.writeFileSync(file, "3");

    const result = run(shell!, ["-e", "-u", "-c", SHOW], { ...env, PATH: "" });

    expect(values(result.stdout)).toBe(launched(3));
    expect(result.stderr).toBe("");
  });
});

describe("the background session's environment", () => {
  it("names the file and the number, and uses the number in -j", () => {
    const env = launchEnv("/bin/bash");
    expect(env).toMatchObject({
      VITEST_MAX_WORKERS: "8",
      PYTEST_XDIST_AUTO_NUM_WORKERS: "8",
      MULLION_WORKERS_SET: "8",
      MULLION_WORKERS_FILE: file.replaceAll(path.sep, "/"),
      MULLION_WORKERS_KEEP: "",
    });
    expect(env.MAKEFLAGS).toMatch(/^-j 8 -l \d+$/);
    expect(env.BASH_ENV).toContain("shell-integration/bash/bash_env");
    expect(env.MULLION_USER_BASH_ENV).toBeUndefined();
  });

  it("an interactive session gets no file and no BASH_ENV", () => {
    const env: NodeJS.ProcessEnv = { HOME: home };
    applyShellIntegrationEnv("/bin/bash", env, dir);
    expect(env.BASH_ENV).toBeUndefined();
    expect(env.MULLION_WORKERS_FILE).toBeUndefined();
    expect(env.MULLION_WORKERS_SET).toBeUndefined();
  });
});

describe("the user's own startup files", () => {
  it.skipIf(!BASH)("still runs BASH_ENV, expanded as bash would, before the update", () => {
    fs.writeFileSync(path.join(home, "mine.sh"), "export MINE=yes SEEN=$VITEST_MAX_WORKERS\n");
    const env = launchEnv(BASH!, { BASH_ENV: "$HOME/mine.sh" });
    fs.writeFileSync(file, "3");

    const show = 'printf "%s %s %s" "$MINE" "$SEEN" "$VITEST_MAX_WORKERS"';
    const result = run(BASH!, ["-c", show], env);

    expect(result).toEqual({ status: 0, stdout: "yes 8 3", stderr: "" });
  });

  it.skipIf(!BASH).each([["~/mine.sh"], ["~/$NAME.sh"], ["~+/mine.sh"]])(
    "expands the ~ in %s",
    (value) => {
      fs.writeFileSync(path.join(home, "mine.sh"), "export MINE=yes\n");
      const env = launchEnv(BASH!, { BASH_ENV: value, NAME: "mine" });

      // `~+` is the working directory.
      const result = spawnSync(BASH!, ["-e", "-u", "-c", 'printf "%s" "$MINE"'], {
        cwd: home,
        env,
        encoding: "utf8",
      });

      expect(result).toMatchObject({ status: 0, stdout: "yes", stderr: "" });
    },
  );

  it.skipIf(!BASH)("reads a bare BASH_ENV name from the working directory, not PATH", () => {
    const onPath = path.join(dir, "bin");
    fs.mkdirSync(onPath);
    fs.writeFileSync(path.join(onPath, "env.sh"), "export MINE=path\n", { mode: 0o755 });
    fs.writeFileSync(path.join(home, "env.sh"), "export MINE=here\n");
    const env = launchEnv(BASH!, { BASH_ENV: "env.sh" });
    env.PATH = `${onPath}${path.delimiter}${env.PATH ?? env.Path}`;

    const result = spawnSync(BASH!, ["-c", 'printf "%s" "$MINE"'], {
      cwd: home,
      env,
      encoding: "utf8",
    });

    expect(result.stdout).toBe("here");
  });

  it.skipIf(!ZSH)("still runs .zshenv, and keeps what it sets", () => {
    fs.writeFileSync(
      path.join(home, ".zshenv"),
      "export MINE=yes SEEN=$VITEST_MAX_WORKERS VITEST_MAX_WORKERS=6\n",
    );
    const env = launchEnv(ZSH!);
    fs.writeFileSync(file, "3");

    const result = run(
      ZSH!,
      [
        "-c",
        'printf "%s %s %s %s" "$MINE" "$SEEN" "$VITEST_MAX_WORKERS" "$PYTEST_XDIST_AUTO_NUM_WORKERS"',
      ],
      env,
    );

    expect(result.stdout).toBe("yes 8 6 3");
  });
});

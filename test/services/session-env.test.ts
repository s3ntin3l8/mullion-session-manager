import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi, afterEach } from "vitest";
import * as shellEnv from "../../src/services/user-shell-env.js";
import { gitEnv } from "../../src/services/git-env.js";
import { schema } from "../../src/plugins/env.js";
import { isReservedSessionEnvKey } from "../../src/services/session-env-keys.js";
import {
  GIT_CONFIG_MAX_ENTRIES,
  GIT_CONFIG_NO_AUTO_GC_ENV,
  buildGitConfigEnv,
  GIT_CONFIG_TASK_PUSH_BLOCK_ENV,
  HOST_DISPLAY_ENV_KEYS,
  SERVER_ENV_KEYS,
  SESSION_ENV_PASSTHROUGH_KEYS,
  buildSessionEnv,
} from "../../src/services/session-env.js";

describe("session-env", () => {
  describe("buildSessionEnv", () => {
    it("asks Git-bash's login profile to inherit the Windows PATH on win32 only", () => {
      // Windows spells the variable `Path`; it must end up under `PATH`.
      const winPath = "C:\\Windows\\System32;C:\\Users\\x\\.local\\bin";
      const win = buildSessionEnv({ Path: winPath }, "win32");
      expect(win.MSYS2_PATH_TYPE).toBe("inherit");
      expect(win.PATH).toContain(winPath);
      expect(win).not.toHaveProperty("Path");
      expect(buildSessionEnv({}, "linux")).not.toHaveProperty("MSYS2_PATH_TYPE");
    });

    it("strips every key in SERVER_ENV_KEYS", () => {
      const base: NodeJS.ProcessEnv = {};
      for (const key of SERVER_ENV_KEYS) base[key] = "leaked";

      const result = buildSessionEnv(base);

      for (const key of SERVER_ENV_KEYS) {
        expect(result).not.toHaveProperty(key);
      }
    });

    it("strips or explicitly allowlists every key in the env schema", () => {
      const stripped = new Set<string>(SERVER_ENV_KEYS);
      const allowed = new Set<string>(SESSION_ENV_PASSTHROUGH_KEYS);
      const unaccounted = Object.keys(schema.properties).filter(
        (k) => !stripped.has(k) && !allowed.has(k),
      );
      // A new schema key that is generic (a name user tools read) belongs in
      // SESSION_ENV_PASSTHROUGH_KEYS; anything else is stripped automatically.
      expect(unaccounted).toEqual([]);
      // The allowlist must not carry stale entries.
      for (const k of allowed) expect(schema.properties).toHaveProperty(k);
    });

    it("strips Mullion-owned schema keys that once leaked into sessions", () => {
      const leaked = [
        "MULLION_WEBHOOK_SECRET",
        "MULLION_TASK_MASTER_ENABLED",
        "MULLION_TASK_TRUSTED_LOGINS",
        "MULLION_TRUST_GATEWAY",
        "MULLION_SERVICE_UNIT",
        "BROWSER_DATA_DIR",
        "DEVICE_ADB_PATH",
        "GITHUB_POLL_INTERVAL_ACTIVE",
        "PREVIEW_AUTH_REQUIRED",
      ];
      const base: NodeJS.ProcessEnv = Object.fromEntries(leaked.map((k) => [k, "leaked"]));
      // Platform pinned: the exact env differs on win32 (tested above).
      expect(buildSessionEnv(base, "linux")).toEqual({
        COLORTERM: "truecolor",
        TERM: "xterm-256color",
        // Issue #1851 — the gc.auto override every session carries.
        ...GIT_CONFIG_NO_AUTO_GC_ENV,
      });
    });

    it("passes HOST and LOG_LEVEL through", () => {
      const result = buildSessionEnv({ HOST: "myhost", LOG_LEVEL: "debug" });
      expect(result.HOST).toBe("myhost");
      expect(result.LOG_LEVEL).toBe("debug");
    });

    it("preserves generic vars a child process may rely on", () => {
      const base: NodeJS.ProcessEnv = {
        PATH: "/usr/bin:/bin",
        HOME: "/home/dev",
        SHELL: "/bin/bash",
        LOG_LEVEL: "debug",
      };

      const result = buildSessionEnv(base, "linux");

      // TERM is not in this list: unlike PATH/HOME/SHELL/LOG_LEVEL it is
      // always overwritten (see the TERM-forcing tests below), same
      // treatment as COLORTERM.
      expect(result).toEqual({
        ...base,
        COLORTERM: "truecolor",
        TERM: "xterm-256color",
        // Issue #1851 — the gc.auto override every session carries.
        ...GIT_CONFIG_NO_AUTO_GC_ENV,
      });
    });

    it("strips host display vars so TUIs fall back to OSC 52 for copy", () => {
      const result = buildSessionEnv({
        PATH: "/usr/bin",
        DISPLAY: ":0",
        WAYLAND_DISPLAY: "wayland-mullion",
        XAUTHORITY: "/home/dev/.Xauthority",
      });
      for (const key of HOST_DISPLAY_ENV_KEYS) expect(result).not.toHaveProperty(key);
      expect(result.PATH).toBe("/usr/bin");
    });

    it("does not reserve display vars, so session.env can opt back in", () => {
      for (const key of HOST_DISPLAY_ENV_KEYS) expect(isReservedSessionEnvKey(key)).toBe(false);
    });

    it("always forces COLORTERM=truecolor, overriding any inherited value (issue #91)", () => {
      const result = buildSessionEnv({ PATH: "/usr/bin", COLORTERM: "" });

      expect(result.COLORTERM).toBe("truecolor");
    });

    // Issue #1851 — an agent CLI's own `git commit` in the user's clone
    // triggers the same background gc that GIT_NO_AUTO_GC stops Mullion's own
    // commands from triggering, and Mullion is what launches the agent. So the
    // override rides in the SESSION's env: env-scoped, so the user's clone
    // config is untouched and it ends with the session.
    it("sets the gc.auto override for the session (issue #1851)", () => {
      const result = buildSessionEnv({});
      expect(result.GIT_CONFIG_COUNT).toBe("1");
      expect(result.GIT_CONFIG_KEY_0).toBe("gc.auto");
      expect(result.GIT_CONFIG_VALUE_0).toBe("0");
    });

    it("does not inherit an ambient gc.auto override (issue #1851)", () => {
      // The scrub removes any ambient GIT_CONFIG_COUNT — git reads only
      // indices 0..COUNT-1, so removing COUNT disables the whole mechanism —
      // and the session's own pair is then set on top.
      const result = buildSessionEnv({
        GIT_CONFIG_COUNT: "3",
        GIT_CONFIG_KEY_0: "core.bare",
        GIT_CONFIG_VALUE_0: "true",
        GIT_CONFIG_KEY_1: "gc.auto",
        GIT_CONFIG_VALUE_1: "1",
      });
      expect(result.GIT_CONFIG_COUNT).toBe("1");
      expect(result.GIT_CONFIG_KEY_0).toBe("gc.auto");
      expect(result.GIT_CONFIG_VALUE_0).toBe("0");
    });

    // #2102 — the task-push block, against real git.
    describe("task-push block (#2102)", () => {
      // The backend's own git view (gitEnv() scrubs GIT_CONFIG*) plus whatever
      // the case adds on top; identity comes from env, never from repo config.
      const IDENTITY = {
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      };
      const run = (cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
        execFileSync("git", args, {
          cwd,
          env: { ...gitEnv(), ...IDENTITY, ...extra },
          stdio: "pipe",
        });
      const setup = () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-push-block-"));
        const remote = path.join(root, "remote.git");
        const work = path.join(root, "work");
        fs.mkdirSync(remote);
        run(remote, ["init", "--bare", "-b", "main"]);
        run(root, ["clone", remote, "work"]);
        fs.writeFileSync(path.join(work, "a.txt"), "a\n");
        run(work, ["add", "-A"]);
        run(work, ["commit", "-m", "x", "--no-verify"]);
        return { root, work };
      };

      it("makes a session's own `git push origin` fail, naming the sentinel", () => {
        const { root, work } = setup();
        let stderr = "";
        try {
          run(work, ["push", "origin", "main"], { ...GIT_CONFIG_TASK_PUSH_BLOCK_ENV });
        } catch (err) {
          stderr = String((err as { stderr?: Buffer }).stderr ?? "");
        }
        expect(stderr).toContain("use-mullion-task-push");
        fs.rmSync(root, { recursive: true, force: true });
      });

      it("does not affect Mullion's own pushes: gitEnv() strips it", () => {
        const { root, work } = setup();
        // The same environment a session has, seen by the backend's own git.
        const prior = {
          c: process.env.GIT_CONFIG_COUNT,
          k: process.env.GIT_CONFIG_KEY_1,
          v: process.env.GIT_CONFIG_VALUE_1,
        };
        Object.assign(process.env, GIT_CONFIG_TASK_PUSH_BLOCK_ENV);
        try {
          expect(() => run(work, ["push", "origin", "main"])).not.toThrow();
        } finally {
          for (const [key, value] of [
            ["GIT_CONFIG_COUNT", prior.c],
            ["GIT_CONFIG_KEY_1", prior.k],
            ["GIT_CONFIG_VALUE_1", prior.v],
          ] as const) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
          fs.rmSync(root, { recursive: true, force: true });
        }
      });

      it("declares its whole git-config list: COUNT equals the number of KEY_n entries", () => {
        const keys = Object.keys(GIT_CONFIG_TASK_PUSH_BLOCK_ENV).filter((k) =>
          /^GIT_CONFIG_KEY_\d+$/.test(k),
        );
        expect(GIT_CONFIG_TASK_PUSH_BLOCK_ENV.GIT_CONFIG_COUNT).toBe(String(keys.length));
        // Index 0 stays the gc.auto override, so a lone application keeps it.
        expect(GIT_CONFIG_TASK_PUSH_BLOCK_ENV.GIT_CONFIG_KEY_0).toBe("gc.auto");
      });

      it("reserves its keys so a session's own env cannot overwrite them", () => {
        expect(isReservedSessionEnvKey("GIT_CONFIG_KEY_1")).toBe(true);
        expect(isReservedSessionEnvKey("GIT_CONFIG_VALUE_1")).toBe(true);
      });
    });

    it("keeps the override when a session's own env is applied on top (issue #1851)", () => {
      // launch-plan.ts applies session.env AFTER buildSessionEnv()'s scrub,
      // so the reserved-key check is what stops a session from turning the
      // protection back off.
      const sessionEnv = buildSessionEnv({});
      expect(isReservedSessionEnvKey("GIT_CONFIG_COUNT")).toBe(true);
      expect(isReservedSessionEnvKey("GIT_CONFIG_KEY_0")).toBe(true);
      expect(isReservedSessionEnvKey("GIT_CONFIG_VALUE_0")).toBe(true);
      expect(sessionEnv.GIT_CONFIG_KEY_0).toBe("gc.auto");
    });

    it("always forces TERM=xterm-256color, including when inherited TERM is absent (issue #305)", () => {
      // The server process itself has no TERM when running as a systemd
      // --user service, and TERM previously passed through unchanged into
      // the session shell — confirmed to break color-capability detection in
      // agy (Antigravity CLI), which falls back to no color when it sees
      // TERM="".
      const result = buildSessionEnv({ PATH: "/usr/bin" });

      expect(result.TERM).toBe("xterm-256color");
    });

    it("overrides an inherited TERM rather than passing it through (issue #305)", () => {
      const result = buildSessionEnv({ PATH: "/usr/bin", TERM: "dumb" });

      expect(result.TERM).toBe("xterm-256color");
    });

    it("strips NODE_ENV even though it's a generic Node convention, not a Mullion key", () => {
      // Inheriting the server's NODE_ENV=production would make npm
      // install/ci inside the session skip devDependencies — breaking the
      // "run a dev checkout from inside a Mullion session" workflow.
      const base: NodeJS.ProcessEnv = { NODE_ENV: "production", PATH: "/usr/bin" };

      const result = buildSessionEnv(base);

      expect(result).not.toHaveProperty("NODE_ENV");
      expect(result.PATH).toBe("/usr/bin");
    });

    it("does not mutate the base object", () => {
      const base: NodeJS.ProcessEnv = { PORT: "3100", PATH: "/usr/bin" };
      const snapshot = { ...base };

      buildSessionEnv(base);

      expect(base).toEqual(snapshot);
    });

    it("defaults to process.env when called with no argument", () => {
      const original = process.env.PORT;
      process.env.PORT = "3100";
      try {
        const result = buildSessionEnv();
        expect(result).not.toHaveProperty("PORT");
        // process.env itself is untouched — only the returned copy is scrubbed.
        expect(process.env.PORT).toBe("3100");
      } finally {
        if (original === undefined) delete process.env.PORT;
        else process.env.PORT = original;
      }
    });

    it("strips MULLION_HOOK_SOCKET/MULLION_HOOK_TOKEN (issue #172) so a nested Mullion re-scrubs them", () => {
      // These two are injected into a session's env deliberately, per-session,
      // by pty-manager.ts AFTER buildSessionEnv() returns — listed in
      // SERVER_ENV_KEYS purely so a *nested* Mullion (a `make dev` run from
      // inside a session that itself has hooks enabled) doesn't inherit the
      // outer session's socket path/token as if it were its own.
      const base: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        MULLION_HOOK_SOCKET: "/data/sessions/hooks.sock",
        MULLION_HOOK_TOKEN: "leaked-token",
      };

      const result = buildSessionEnv(base);

      expect(result).not.toHaveProperty("MULLION_HOOK_SOCKET");
      expect(result).not.toHaveProperty("MULLION_HOOK_TOKEN");
      expect(result.PATH).toBe("/usr/bin");
    });

    it("strips MULLION_OPENCODE_INSTRUCTIONS so a nested Mullion never injects the outer session's guide/briefing files", () => {
      const result = buildSessionEnv({
        PATH: "/usr/bin",
        MULLION_OPENCODE_INSTRUCTIONS: '["/data/sessions/9.opencode-tier0.md"]',
      });
      expect(result).not.toHaveProperty("MULLION_OPENCODE_INSTRUCTIONS");
      expect(result.PATH).toBe("/usr/bin");
    });

    it("strips MULLION_SOCKET_PATH/MULLION_SESSION_ID (Phase 4, #134) so a nested Mullion re-scrubs them", () => {
      // Same reasoning as the hook socket/token above — injected
      // per-session by pty-manager.ts AFTER buildSessionEnv() returns, so a
      // nested Mullion must not inherit the outer session's control socket
      // path or session id as if it were its own.
      const base: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        MULLION_SOCKET_PATH: "/data/sessions/mullion.sock",
        MULLION_SESSION_ID: "42",
      };

      const result = buildSessionEnv(base);

      expect(result).not.toHaveProperty("MULLION_SOCKET_PATH");
      expect(result).not.toHaveProperty("MULLION_SESSION_ID");
      expect(result.PATH).toBe("/usr/bin");
    });

    it("strips MULLION_SSH_AUTH_SOCK so a nested Mullion re-scrubs it", () => {
      // The config key that names the path launch-plan.ts injects as
      // SSH_AUTH_SOCK — must be stripped so a nested Mullion (a `make dev`
      // run from inside a bridge-enabled session) doesn't inherit the outer
      // process's configured path as if it were its own.
      const base: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        MULLION_SSH_AUTH_SOCK: "/data/sessions/ssh-agent.sock",
      };

      const result = buildSessionEnv(base);

      expect(result).not.toHaveProperty("MULLION_SSH_AUTH_SOCK");
      expect(result.PATH).toBe("/usr/bin");
    });

    it("does NOT strip SSH_AUTH_SOCK itself — it's overwritten (or left alone) by launch-plan.ts, not by the scrub", () => {
      // Unlike MULLION_SSH_AUTH_SOCK above, the derived SSH_AUTH_SOCK is
      // deliberately absent from SERVER_ENV_KEYS (see the "Deliberately NOT
      // stripped" comment): a session whose feature is off should still get
      // whatever agent it already had (e.g. a local gpg-agent) passed
      // through untouched.
      const base: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        SSH_AUTH_SOCK: "/run/user/1000/gnupg/S.gpg-agent.ssh",
      };

      const result = buildSessionEnv(base);

      expect(result.SSH_AUTH_SOCK).toBe("/run/user/1000/gnupg/S.gpg-agent.ssh");
    });

    it("strips leaked GIT_* vars from the server process (A7)", () => {
      // git-env.ts's gitEnv() protects every backend git subprocess from a
      // leaked GIT_DIR/GIT_INDEX_FILE (the real incident that motivated
      // git-env.ts existing at all). But a session's shell is spawned via
      // buildSessionEnv(), not gitEnv() — if the *server* process itself was
      // started with one of these leaked, every git command an agent runs
      // inside a session would silently target the wrong repo unless
      // buildSessionEnv() also strips them.
      const base: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        GIT_DIR: "/tmp/decoy.git",
        GIT_WORK_TREE: "/tmp/decoy",
        GIT_INDEX_FILE: "/tmp/decoy.git/index",
        GIT_CEILING_DIRECTORIES: "/tmp",
        GIT_OBJECT_DIRECTORY: "/tmp/decoy.git/objects",
        GIT_COMMON_DIR: "/tmp/decoy.git",
        GIT_PREFIX: "sub/",
        GIT_CONFIG_GLOBAL: "/tmp/decoy.gitconfig",
        GIT_CONFIG_SYSTEM: "/tmp/decoy-system.gitconfig",
      };

      const result = buildSessionEnv(base);

      expect(result).not.toHaveProperty("GIT_DIR");
      expect(result).not.toHaveProperty("GIT_WORK_TREE");
      expect(result).not.toHaveProperty("GIT_INDEX_FILE");
      expect(result).not.toHaveProperty("GIT_CEILING_DIRECTORIES");
      expect(result).not.toHaveProperty("GIT_OBJECT_DIRECTORY");
      expect(result).not.toHaveProperty("GIT_COMMON_DIR");
      expect(result).not.toHaveProperty("GIT_PREFIX");
      expect(result).not.toHaveProperty("GIT_CONFIG_GLOBAL");
      expect(result).not.toHaveProperty("GIT_CONFIG_SYSTEM");
      expect(result.PATH).toBe("/usr/bin");
    });

    it("realistic case: a production-inherited env is fully scrubbed of Mullion config", () => {
      const inherited: NodeJS.ProcessEnv = {
        PATH: "/usr/bin:/bin",
        HOME: "/home/bjoern",
        SHELL: "/bin/bash",
        PORT: "3100",
        DATABASE_URL: "file:/home/bjoern/opt/mullion/data/app.db",
        SESSIONS_DIR: "/home/bjoern/opt/mullion/data/sessions",
        DB_ENCRYPTION_KEY: "super-secret",
        MULLION_HOME: "/home/bjoern/opt/mullion",
      };

      const result = buildSessionEnv(inherited, "linux");

      expect(result).toEqual({
        PATH: "/usr/bin:/bin",
        HOME: "/home/bjoern",
        SHELL: "/bin/bash",
        COLORTERM: "truecolor",
        TERM: "xterm-256color",
        // Issue #1851 — the gc.auto override every session carries.
        ...GIT_CONFIG_NO_AUTO_GC_ENV,
      });
    });
  });
});

describe("buildGitConfigEnv", () => {
  const identity = { name: "Ada", email: "ada@example.com" };

  it("with nothing extra equals the gc.auto override", () => {
    expect(buildGitConfigEnv({})).toEqual(GIT_CONFIG_NO_AUTO_GC_ENV);
  });

  it("with only the push block equals the task push-block env", () => {
    expect(buildGitConfigEnv({ taskPushBlock: true })).toEqual(GIT_CONFIG_TASK_PUSH_BLOCK_ENV);
  });

  it("appends user.name/user.email after the existing entries", () => {
    expect(buildGitConfigEnv({ identity })).toEqual({
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "gc.auto",
      GIT_CONFIG_VALUE_0: "0",
      GIT_CONFIG_KEY_1: "user.name",
      GIT_CONFIG_VALUE_1: "Ada",
      GIT_CONFIG_KEY_2: "user.email",
      GIT_CONFIG_VALUE_2: "ada@example.com",
    });
    const all = buildGitConfigEnv({
      taskPushBlock: true,
      identity,
      disableSigning: true,
      credentialHelper: { mode: "task", command: "!helper" },
    });
    expect(all.GIT_CONFIG_COUNT).toBe(String(GIT_CONFIG_MAX_ENTRIES));
    expect(all.GIT_CONFIG_KEY_1).toBe("remote.origin.pushurl");
    expect(all.GIT_CONFIG_KEY_2).toBe("user.name");
    expect(all.GIT_CONFIG_KEY_3).toBe("user.email");
    expect([all.GIT_CONFIG_KEY_4, all.GIT_CONFIG_VALUE_4]).toEqual(["commit.gpgsign", "false"]);
    expect([all.GIT_CONFIG_KEY_5, all.GIT_CONFIG_VALUE_5]).toEqual(["credential.helper", ""]);
    expect([all.GIT_CONFIG_KEY_6, all.GIT_CONFIG_VALUE_6]).toEqual([
      "credential.helper",
      "!helper",
    ]);
    expect(Object.keys(all)).toHaveLength(1 + 2 * GIT_CONFIG_MAX_ENTRIES);
  });
});

describe("buildSessionEnv recovered SDK variables", () => {
  afterEach(() => vi.restoreAllMocks());
  const recovered = (r: Record<string, string>) => {
    vi.spyOn(shellEnv, "getUserShellRecoverKeys").mockReturnValue(Object.keys(r));
    vi.spyOn(shellEnv, "getUserShellEnv").mockReturnValue(r);
  };

  it("adds recovered keys", () => {
    recovered({ ANDROID_HOME: "/sdk" });
    expect(buildSessionEnv({}).ANDROID_HOME).toBe("/sdk");
  });

  it("never overrides a key the service env already has", () => {
    recovered({ ANDROID_HOME: "/sdk" });
    expect(buildSessionEnv({ ANDROID_HOME: "/svc" }).ANDROID_HOME).toBe("/svc");
  });

  it("adds nothing when nothing was recovered", () => {
    recovered({});
    expect(buildSessionEnv({}).ANDROID_HOME).toBeUndefined();
  });
});

describe("buildSessionEnv inside a background session (#4346)", () => {
  const shim = "/srv/sessions/shell-integration/bash/bash_env";
  const outer = {
    BASH_ENV: shim,
    MULLION_WORKERS_FILE: "/srv/sessions/7.workers",
    MULLION_WORKERS_SET: "8",
    MULLION_WORKERS_KEEP: "",
  };

  it("strips the outer server's worker variables and BASH_ENV", () => {
    const env = buildSessionEnv({ ...outer }, "linux");
    expect(env.BASH_ENV).toBeUndefined();
    expect(env.MULLION_WORKERS_FILE).toBeUndefined();
    expect(env.MULLION_WORKERS_SET).toBeUndefined();
    expect(env.MULLION_WORKERS_KEEP).toBeUndefined();
  });

  it("gives the user their own BASH_ENV back, and leaves any other alone", () => {
    const env = buildSessionEnv({ ...outer, MULLION_USER_BASH_ENV: "/home/u/.env" }, "linux");
    expect(env.BASH_ENV).toBe("/home/u/.env");
    expect(env.MULLION_USER_BASH_ENV).toBeUndefined();
    expect(buildSessionEnv({ BASH_ENV: "/home/u/.env" }, "linux").BASH_ENV).toBe("/home/u/.env");
  });
});

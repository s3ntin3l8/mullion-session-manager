import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as realFs from "node:fs";
import type * as NodeFs from "node:fs";
import os from "node:os";
import path from "node:path";

// Failure injection over the REAL fs: each hook stays null unless a test sets it.
const fail = vi.hoisted(() => ({
  write: null as null | ((file: string) => boolean),
  rename: null as null | ((to: string) => Error | undefined),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    writeFileSync: ((file, data, options) => {
      if (fail.write?.(String(file))) {
        // A disk filling up: some bytes land, then the write fails.
        actual.writeFileSync(file, String(data).slice(0, 3), options);
        throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      }
      actual.writeFileSync(file, data, options);
    }) as typeof actual.writeFileSync,
    renameSync: ((from, to) => {
      const err = fail.rename?.(String(to));
      if (err) throw err;
      actual.renameSync(from, to);
    }) as typeof actual.renameSync,
  };
});

const { writeUserConfig } =
  await import("../../../src/services/hook-adapters/write-user-config.js");
const { agyAdapter } = await import("../../../src/services/hook-adapters/agy.js");
const { codexAdapter } = await import("../../../src/services/hook-adapters/codex.js");
const { writeCodexSkillEnabled } =
  await import("../../../src/services/hook-adapters/codex-skills.js");
const { writeClaudeCodeSkillEnabled } =
  await import("../../../src/services/hook-adapters/claude-code-skills.js");
const { writeOpenCodeSkillEnabled } =
  await import("../../../src/services/hook-adapters/opencode-skills.js");
const { installMcodePlugin, resolveMcodeShimPath } =
  await import("../../../src/services/hook-adapters/mcode.js");

const ENV_KEYS = [
  "HOME",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "MINIMAX_DATA_DIR",
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const posix = process.platform !== "win32";

let home: string;

beforeEach(() => {
  home = realFs.realpathSync(realFs.mkdtempSync(path.join(os.tmpdir(), "mullion-atomic-")));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HOME = home;
});

afterEach(() => {
  fail.write = null;
  fail.rename = null;
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  realFs.rmSync(home, { recursive: true, force: true });
});

const at = (...parts: string[]) => path.join(home, ...parts);
const read = (file: string) => realFs.readFileSync(file, "utf8");
const modeOf = (file: string) => realFs.statSync(file).mode & 0o777;
const leftovers = () =>
  (realFs.readdirSync(home, { recursive: true }) as string[]).filter((f) => f.endsWith(".tmp"));

function seed(file: string, contents: string, mode = 0o640): void {
  realFs.mkdirSync(path.dirname(file), { recursive: true });
  realFs.writeFileSync(file, contents);
  realFs.chmodSync(file, mode);
}

const launchCtx = () => ({
  sessionId: "1",
  sessionsDir: at("sessions"),
  hookSocketPath: at("sessions", "hooks.sock"),
  hookToken: "tok",
  controlSocketPath: at("sessions", "mullion.sock"),
  forwarderPath: "/abs/install/hooks/forwarder.mjs",
  injectAgentGuide: false,
  injectProjectBriefing: false,
  injectMullionBundle: false,
  skipPermissions: true,
  cwd: at("repo"),
  mcpServers: { local: { enabled: true, command: "node" } },
});

const agyLaunch = async () => agyAdapter.prepareLaunch(launchCtx()).managedInstall?.();

interface Target {
  name: string;
  file: () => string;
  before: string;
  run: () => unknown;
  /** Mode after a write to a file seeded 0640. */
  mode?: number;
}

const TARGETS: Target[] = [
  {
    name: "codex hooks.json (launch)",
    file: () => at(".codex", "hooks.json"),
    before: "{}",
    run: async () => codexAdapter.prepareLaunch(launchCtx()).managedInstall?.(),
  },
  {
    name: "agy hooks.json (launch)",
    file: () => at(".gemini", "config", "hooks.json"),
    before: "{}",
    run: agyLaunch,
  },
  {
    name: "agy settings.json (launch)",
    file: () => at(".gemini", "antigravity-cli", "settings.json"),
    before: "{}",
    run: agyLaunch,
  },
  {
    name: "agy mcp_config.json (launch)",
    file: () => at(".gemini", "config", "mcp_config.json"),
    before: "{}",
    run: agyLaunch,
    mode: 0o600,
  },
  {
    name: "managed-server record (launch)",
    file: () => at(".gemini", "config", "mcp_config.json.mullion-managed"),
    before: "{}",
    run: agyLaunch,
  },
  {
    name: "codex config.toml (skill toggle)",
    file: () => at(".codex", "config.toml"),
    before: 'model = "x"\n',
    run: () => writeCodexSkillEnabled("review", false),
  },
  {
    name: "claude settings.json (skill toggle)",
    file: () => at(".claude", "settings.json"),
    before: "{}",
    run: () => writeClaudeCodeSkillEnabled(at("repo"), "review", false),
  },
  {
    name: "opencode.json (skill toggle)",
    file: () => at(".config", "opencode", "opencode.json"),
    before: "{}",
    run: () => writeOpenCodeSkillEnabled("review", false),
  },
];

describe.each(TARGETS)("atomic write of $name", ({ file, before, run, mode = 0o640 }) => {
  it.each(["write", "rename"] as const)(
    "leaves the original and no temporary file when the %s fails",
    async (step) => {
      const target = file();
      seed(target, before);
      if (step === "write") fail.write = (f) => f.startsWith(`${target}.`) && f.endsWith(".tmp");
      else {
        fail.rename = (to) =>
          to === target ? Object.assign(new Error("denied"), { code: "EACCES" }) : undefined;
      }

      await expect((async () => run())()).rejects.toThrow(/no space left|denied/);

      expect(read(target)).toBe(before);
      expect(leftovers()).toEqual([]);
    },
  );

  it.skipIf(!posix)("updates a symlink's target, keeping the link and the mode", async () => {
    const target = file();
    const real = at("dotfiles", path.basename(target));
    seed(real, before);
    realFs.mkdirSync(path.dirname(target), { recursive: true });
    realFs.symlinkSync(real, target);

    await run();

    expect(realFs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(read(real)).not.toBe(before);
    expect(modeOf(real)).toBe(mode);
  });

  it("does not touch the file when there is nothing to change", async () => {
    const target = file();
    seed(target, before);
    await run();
    const first = realFs.statSync(target);
    realFs.utimesSync(target, 1000, 1000);

    await run();

    const second = realFs.statSync(target);
    expect(second.ino).toBe(first.ino);
    expect(second.mtimeMs).toBe(1_000_000);
  });
});

describe("mcode plugin files", () => {
  it("keeps the old shim and no temporary file when the rename fails", () => {
    const shim = resolveMcodeShimPath();
    installMcodePlugin();
    const stale = `${read(shim)}# stale\n`;
    realFs.writeFileSync(shim, stale);
    fail.rename = (to) => (to === shim ? new Error("denied") : undefined);

    expect(() => installMcodePlugin()).toThrow("denied");

    expect(read(shim)).toBe(stale);
    expect(leftovers()).toEqual([]);
  });
});

describe("writeUserConfig", () => {
  it.skipIf(!posix)("follows a relative link whose target does not exist yet", () => {
    realFs.mkdirSync(at("dotfiles"));
    realFs.symlinkSync(path.join("dotfiles", "new.json"), at("link.json"));

    writeUserConfig(at("link.json"), "x");

    expect(realFs.lstatSync(at("link.json")).isSymbolicLink()).toBe(true);
    expect(read(at("dotfiles", "new.json"))).toBe("x");
  });

  it.skipIf(!posix)(
    "applies the mode to a new file, and to an unchanged one only if forced",
    () => {
      writeUserConfig(at("f"), "x", { mode: 0o600 });
      expect(modeOf(at("f"))).toBe(0o600);
      realFs.chmodSync(at("f"), 0o644);

      writeUserConfig(at("f"), "x", { mode: 0o600 });
      expect(modeOf(at("f"))).toBe(0o644);
      writeUserConfig(at("f"), "x", { mode: 0o600, forceMode: true });
      expect(modeOf(at("f"))).toBe(0o600);
    },
  );

  // root passes every access check.
  it.skipIf(!posix || process.getuid?.() === 0)("leaves a read-only file alone", () => {
    seed(at("f"), "old", 0o444);

    expect(() => writeUserConfig(at("f"), "new")).toThrow("EACCES");

    expect(read(at("f"))).toBe("old");
    expect(leftovers()).toEqual([]);
  });

  const busy = () => Object.assign(new Error("busy"), { code: "EBUSY" });

  it("retries a rename that is refused for a moment", () => {
    seed(at("f"), "old");
    let refusals = 2;
    fail.rename = () => (refusals-- > 0 ? busy() : undefined);

    writeUserConfig(at("f"), "new");

    expect(read(at("f"))).toBe("new");
  });

  it("gives up on a rename that stays refused", () => {
    seed(at("f"), "old");
    fail.rename = busy;

    expect(() => writeUserConfig(at("f"), "new")).toThrow("busy");

    expect(read(at("f"))).toBe("old");
    expect(leftovers()).toEqual([]);
  });
});

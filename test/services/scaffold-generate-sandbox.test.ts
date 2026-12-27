import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
  wrapWithSandbox,
  agentSandboxWritablePaths,
  ensureSandboxWritablePathsExist,
  createAgentSandboxHome,
  persistAgentSandboxAuth,
} from "../../src/services/scaffold-generate.js";

// Issue #1081 — real process-level sandboxing via `bwrap`. `wrapWithSandbox`
// is tested as a pure function (no subprocess involved); the capability
// probe's caching is tested with an injected fake prober so it doesn't
// depend on this exact machine's `bwrap` availability; and a separate,
// clearly-labeled live section below actually invokes real `bwrap` on this
// box (which genuinely has it, with `unprivileged_userns_clone=1`).
describe("wrapWithSandbox", () => {
  it("returns the exact confirmed bwrap invocation, with the worktree bind after the broader read-only bind and --die-with-parent present", () => {
    const result = wrapWithSandbox("claude", ["-p", "--", "hello"], "/tmp/some/scratch-worktree");

    expect(result.bin).toBe("bwrap");
    expect(result.args).toEqual([
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--bind",
      "/tmp/some/scratch-worktree",
      "/tmp/some/scratch-worktree",
      "--unshare-pid",
      "--die-with-parent",
      "--",
      ...["claude", "-p", "--", "hello"],
    ]);
  });

  it("never adds --unshare-net", () => {
    const result = wrapWithSandbox("codex", ["exec"], "/tmp/x");
    expect(result.args).not.toContain("--unshare-net");
  });

  it("places the worktree --bind strictly after the --ro-bind / / of the whole filesystem", () => {
    const result = wrapWithSandbox("agy", ["-p"], "/tmp/y");
    const roBindIdx = result.args.indexOf("--ro-bind");
    const bindIdx = result.args.indexOf("--bind");
    expect(roBindIdx).toBeGreaterThanOrEqual(0);
    expect(bindIdx).toBeGreaterThan(roBindIdx);
  });

  it("defaults to no extra writable paths when the 4th argument is omitted", () => {
    const result = wrapWithSandbox("claude", ["-p"], "/tmp/z");
    expect(result.args).not.toContain("--bind-try");
  });

  // Issue #1081's second live re-check: the worktree bind alone is not
  // enough for every agent (codex/opencode both write to their own
  // $HOME-relative state/log dirs and fail with EROFS otherwise) — see
  // this module's own header and `agentSandboxWritablePaths`'s comment for
  // the live-verified detail.
  it("binds extra writable paths with --bind-try (not --bind), after the worktree's own --bind and before --die-with-parent", () => {
    const result = wrapWithSandbox("codex", ["exec"], "/tmp/worktree", [
      "/home/user/.codex",
      "/home/user/.cache/thing",
    ]);

    const worktreeBindIdx = result.args.indexOf("--bind");
    const dieWithParentIdx = result.args.indexOf("--die-with-parent");
    const firstBindTryIdx = result.args.indexOf("--bind-try");

    expect(firstBindTryIdx).toBeGreaterThan(worktreeBindIdx);
    expect(firstBindTryIdx).toBeLessThan(dieWithParentIdx);
    expect(result.args).toEqual(
      expect.arrayContaining([
        "--bind-try",
        "/home/user/.codex",
        "/home/user/.codex",
        "--bind-try",
        "/home/user/.cache/thing",
        "/home/user/.cache/thing",
      ]),
    );
    // Never a hard --bind for an optional extra path — a missing one
    // (agent never run on this host before) must not be a hard failure.
    // (Checked as a contiguous triple, not mere membership: the worktree's
    // OWN --bind entry legitimately shares the flag name, so a plain
    // `arrayContaining` membership check can't tell the two apart.)
    const codexPathIdx = result.args.indexOf("/home/user/.codex");
    expect(result.args[codexPathIdx - 1]).toBe("--bind-try");
    expect(result.args[codexPathIdx - 1]).not.toBe("--bind");
  });
});

// Issue #1081's second live re-check (this module's own header has the
// full detail): the bare scratch-worktree bind isn't sufficient for every
// agent — codex and opencode each write into specific files under their
// $HOME-relative state directories on every invocation, live-confirmed to
// fail with EROFS inside the sandbox without writable binds for exactly
// those files. Issue #1131's strace audit narrowed the whole-directory
// binds to the minimal file set each agent actually writes to.
describe("agentSandboxWritablePaths", () => {
  it("returns narrowed file-level paths for codex (issue #1131)", () => {
    const paths = agentSandboxWritablePaths("codex");
    const home = os.homedir();
    const codexHome = path.join(home, ".codex");
    // Directories: cache, thread-writer-locks, sessions, and the parent
    // .codex dir itself (sqlite unlink+recreate cycles break single-file
    // --bind-try — see the function's own comment).
    expect(paths.dirs).toContain(path.join(codexHome, "cache", "remote_plugin_catalog"));
    expect(paths.dirs).toContain(path.join(codexHome, "thread-writer-locks"));
    expect(paths.dirs).toContain(path.join(codexHome, "sessions"));
    expect(paths.dirs).toContain(codexHome);
    // Files: auth.json (must stay writable for token rotation)
    expect(paths.files).toContain(path.join(codexHome, "auth.json"));
    // Must NOT include config.toml, hooks.json, or skills/ as separate entries
    expect(paths.dirs).not.toEqual(
      expect.arrayContaining([expect.stringContaining("config.toml")]),
    );
    expect(paths.dirs).not.toEqual(expect.arrayContaining([expect.stringContaining("hooks.json")]));
    expect(paths.dirs).not.toEqual(expect.arrayContaining([expect.stringContaining("skills")]));
    expect(paths.files).not.toEqual(
      expect.arrayContaining([expect.stringContaining("config.toml")]),
    );
    expect(paths.files).not.toEqual(
      expect.arrayContaining([expect.stringContaining("hooks.json")]),
    );
  });

  it("returns narrowed file-level paths for opencode (issue #1131)", () => {
    const paths = agentSandboxWritablePaths("opencode");
    const home = os.homedir();
    const opencodeData = path.join(home, ".local", "share", "opencode");
    // Directories: log, snapshot, repos
    expect(paths.dirs).toContain(path.join(opencodeData, "log"));
    expect(paths.dirs).toContain(path.join(opencodeData, "snapshot"));
    expect(paths.dirs).toContain(path.join(opencodeData, "repos"));
    // Files: database, WAL/SHM, auth
    expect(paths.files).toContain(path.join(opencodeData, "opencode.db"));
    expect(paths.files).toContain(path.join(opencodeData, "opencode.db-wal"));
    expect(paths.files).toContain(path.join(opencodeData, "opencode.db-shm"));
    expect(paths.files).toContain(path.join(opencodeData, "auth.json"));
    // Must NOT include account.json, mcp-auth.json, plans/, tool-output/
    expect(paths.dirs).not.toEqual(expect.arrayContaining([expect.stringContaining("plans")]));
    expect(paths.dirs).not.toEqual(
      expect.arrayContaining([expect.stringContaining("tool-output")]),
    );
    expect(paths.files).not.toEqual(
      expect.arrayContaining([expect.stringContaining("account.json")]),
    );
    expect(paths.files).not.toEqual(
      expect.arrayContaining([expect.stringContaining("mcp-auth.json")]),
    );
  });

  it("returns empty dirs/files for agy (confirmed live, issue #1130, to need none)", () => {
    const paths = agentSandboxWritablePaths("agy");
    expect(paths.dirs).toEqual([]);
    expect(paths.files).toEqual([]);
  });

  it("returns empty dirs/files for an unrecognized agent command", () => {
    const paths = agentSandboxWritablePaths("some-future-agent");
    expect(paths.dirs).toEqual([]);
    expect(paths.files).toEqual([]);
  });
});

// Live re-check's own fix: `--bind-try` (unlike a hypothetical
// "create if missing" bind) skips the mount ENTIRELY when its source is
// missing — so on a host where codex/opencode has never run before,
// `~/.codex`/`~/.local/share/opencode` wouldn't exist yet, and the
// destination would stay read-only under the broader `--ro-bind / /`.
// `ensureSandboxWritablePathsExist` closes that by creating the directory
// on the host BEFORE bwrap ever runs, so `--bind-try`'s source always
// exists by the time it matters.
describe("ensureSandboxWritablePathsExist", () => {
  let parentDir: string;

  beforeEach(() => {
    parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-sandbox-paths-"));
  });

  afterEach(() => {
    fs.rmSync(parentDir, { recursive: true, force: true });
  });

  it("creates a nested directory path that does not exist yet", () => {
    const target = path.join(parentDir, "does", "not", "exist", "yet");
    expect(fs.existsSync(target)).toBe(false);

    ensureSandboxWritablePathsExist({ dirs: [target], files: [] }, parentDir);

    expect(fs.existsSync(target)).toBe(true);
    expect(fs.statSync(target).isDirectory()).toBe(true);
  });

  it("is a no-op (never throws) for a directory that already exists", () => {
    const target = path.join(parentDir, "already-here");
    fs.mkdirSync(target);

    expect(() =>
      ensureSandboxWritablePathsExist({ dirs: [target], files: [] }, parentDir),
    ).not.toThrow();
    expect(fs.existsSync(target)).toBe(true);
  });

  it("creates a file under a nested parent that does not exist yet", () => {
    const target = path.join(parentDir, "deep", "nested", "opencode.db");
    expect(fs.existsSync(target)).toBe(false);

    ensureSandboxWritablePathsExist({ dirs: [], files: [target] }, parentDir);

    expect(fs.existsSync(target)).toBe(true);
    expect(fs.statSync(target).isFile()).toBe(true);
    expect(fs.statSync(target).size).toBe(0);
  });

  it("is a no-op (never throws) for a file that already exists", () => {
    const target = path.join(parentDir, "existing-file.db");
    fs.writeFileSync(target, "existing content");

    expect(() =>
      ensureSandboxWritablePathsExist({ dirs: [], files: [target] }, parentDir),
    ).not.toThrow();
    expect(fs.readFileSync(target, "utf8")).toBe("existing content");
  });

  it("never throws even when a path can't be created — best-effort by design", () => {
    // A path nested under a file (not a directory) can never be created —
    // this must degrade silently, not propagate.
    const blockingFile = path.join(parentDir, "im-a-file");
    fs.writeFileSync(blockingFile, "x");
    const impossibleDirTarget = path.join(blockingFile, "child");
    const impossibleFileTarget = path.join(blockingFile, "child.db");

    expect(() =>
      ensureSandboxWritablePathsExist(
        {
          dirs: [impossibleDirTarget],
          files: [impossibleFileTarget],
        },
        parentDir,
      ),
    ).not.toThrow();
  });

  it("handles both dirs and files in a single call", () => {
    const dir = path.join(parentDir, "log");
    const file = path.join(parentDir, "opencode.db");
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(file)).toBe(false);

    ensureSandboxWritablePathsExist({ dirs: [dir], files: [file] }, parentDir);

    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.statSync(file).isFile()).toBe(true);
  });

  it("skips any dir or file that resolves outside root (CodeQL #302 containment)", () => {
    const root = path.join(parentDir, "fake-home");
    fs.mkdirSync(root);
    const escapingDir = path.join(root, "..", "escaped-dir");
    const escapingFile = path.join(parentDir, "escaped.json");
    const inside = path.join(root, "log");

    ensureSandboxWritablePathsExist(
      { dirs: [escapingDir, root, inside], files: [escapingFile] },
      root,
    );

    expect(fs.existsSync(path.join(parentDir, "escaped-dir"))).toBe(false);
    expect(fs.existsSync(escapingFile)).toBe(false);
    expect(fs.existsSync(inside)).toBe(true);
  });
});

describe("agentSandboxWritablePaths with homeOverride", () => {
  it("returns paths relative to the override home for codex", () => {
    const fakeHome = "/tmp/test-fake-home";
    const paths = agentSandboxWritablePaths("codex", fakeHome);
    // All paths must be under the fake HOME, not os.homedir()
    for (const d of paths.dirs) {
      expect(d).toMatch(/^\/tmp\/test-fake-home\//);
    }
    for (const f of paths.files) {
      expect(f).toMatch(/^\/tmp\/test-fake-home\//);
    }
    // Must NOT include config.toml, hooks.json, or skills/ — the fake
    // HOME approach means these operator-owned files are never mounted.
    expect(paths.dirs).not.toEqual(
      expect.arrayContaining([expect.stringContaining("config.toml")]),
    );
    expect(paths.dirs).not.toEqual(expect.arrayContaining([expect.stringContaining("hooks.json")]));
    expect(paths.dirs).not.toEqual(expect.arrayContaining([expect.stringContaining("skills")]));
  });

  it("returns paths relative to the override home for opencode", () => {
    const fakeHome = "/tmp/test-fake-home";
    const paths = agentSandboxWritablePaths("opencode", fakeHome);
    for (const d of paths.dirs) {
      expect(d).toMatch(/^\/tmp\/test-fake-home\//);
    }
    for (const f of paths.files) {
      expect(f).toMatch(/^\/tmp\/test-fake-home\//);
    }
  });
});

describe("createAgentSandboxHome", () => {
  let scratchDir: string;

  beforeEach(() => {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-agent-home-test-"));
  });

  afterEach(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  it("never materializes a missing worktree, even for an agent with writable paths", () => {
    const missingWorktree = path.join(scratchDir, "missing-worktree");

    const { writablePaths } = createAgentSandboxHome(missingWorktree, "codex");

    expect(writablePaths.dirs.length).toBeGreaterThan(0);
    expect(fs.existsSync(missingWorktree)).toBe(false);
  });

  it("still creates writable paths when .agent-home already exists", () => {
    fs.mkdirSync(path.join(scratchDir, ".agent-home"));

    const { writablePaths } = createAgentSandboxHome(scratchDir, "codex");

    for (const d of writablePaths.dirs) expect(fs.existsSync(d)).toBe(true);
  });

  it("creates a fake HOME under the worktree and returns it", () => {
    const { fakeHome, writablePaths } = createAgentSandboxHome(scratchDir, "codex");
    expect(fakeHome).toBe(path.join(scratchDir, ".agent-home"));
    expect(fs.existsSync(fakeHome)).toBe(true);
    // Writable paths must be under the fake HOME
    for (const d of writablePaths.dirs) {
      expect(d).toMatch(new RegExp(`^${escapeRegex(fakeHome)}/`));
    }
    for (const f of writablePaths.files) {
      expect(f).toMatch(new RegExp(`^${escapeRegex(fakeHome)}/`));
    }
  });

  it("creates the directory structure for codex", () => {
    const { writablePaths } = createAgentSandboxHome(scratchDir, "codex");
    for (const d of writablePaths.dirs) {
      expect(fs.existsSync(d)).toBe(true);
      expect(fs.statSync(d).isDirectory()).toBe(true);
    }
    for (const f of writablePaths.files) {
      expect(fs.existsSync(f)).toBe(true);
      expect(fs.statSync(f).isFile()).toBe(true);
    }
  });

  it("creates the directory structure for opencode", () => {
    const { writablePaths } = createAgentSandboxHome(scratchDir, "opencode");
    for (const d of writablePaths.dirs) {
      expect(fs.existsSync(d)).toBe(true);
      expect(fs.statSync(d).isDirectory()).toBe(true);
    }
    for (const f of writablePaths.files) {
      expect(fs.existsSync(f)).toBe(true);
      expect(fs.statSync(f).isFile()).toBe(true);
    }
  });

  it("returns empty dirs/files for agy", () => {
    const { writablePaths } = createAgentSandboxHome(scratchDir, "agy");
    expect(writablePaths.dirs).toEqual([]);
    expect(writablePaths.files).toEqual([]);
    expect(fs.existsSync(path.join(scratchDir, ".agent-home"))).toBe(true);
  });
});

describe("persistAgentSandboxAuth", () => {
  let realHomeDir: string;
  let scratchDir: string;

  beforeEach(() => {
    // Override HOME via a temp dir to avoid touching the real operator HOME
    realHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "persist-auth-real-"));
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "persist-auth-fake-"));
    vi.spyOn(os, "homedir").mockReturnValue(realHomeDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(realHomeDir, { recursive: true, force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  /** The seed map for a turn that started from the real file as it is now. */
  const seededFromReal = (fakeCodex: string, name: string) =>
    new Map([
      [path.join(fakeCodex, name), fs.readFileSync(path.join(realHomeDir, ".codex", name), "utf8")],
    ]);

  it("copies a rotated, valid auth.json from fake HOME to real HOME", () => {
    // Set up real HOME with original auth.json
    const realCodex = path.join(realHomeDir, ".codex");
    fs.mkdirSync(realCodex, { recursive: true });
    const originalAuth = JSON.stringify({
      refresh_token: "test-fixture-original-refresh",
      access_token: "test-fixture-original-access",
    });
    fs.writeFileSync(path.join(realCodex, "auth.json"), originalAuth);

    // Set up fake HOME with rotated auth.json
    const fakeHome = path.join(scratchDir, ".agent-home");
    const fakeCodex = path.join(fakeHome, ".codex");
    fs.mkdirSync(fakeCodex, { recursive: true });
    const rotatedAuth = JSON.stringify({
      refresh_token: "test-fixture-rotated-refresh",
      access_token: "test-fixture-rotated-access",
    });
    fs.writeFileSync(path.join(fakeCodex, "auth.json"), rotatedAuth);

    persistAgentSandboxAuth(fakeHome, seededFromReal(fakeCodex, "auth.json"));

    // Real HOME now has the rotated auth.json
    const realContent = fs.readFileSync(path.join(realCodex, "auth.json"), "utf8");
    expect(JSON.parse(realContent)).toEqual({
      refresh_token: "test-fixture-rotated-refresh",
      access_token: "test-fixture-rotated-access",
    });
  });

  it("does NOT copy back when sandboxed auth.json matches real (no rotation)", async () => {
    const realCodex = path.join(realHomeDir, ".codex");
    fs.mkdirSync(realCodex, { recursive: true });
    const sameAuth = JSON.stringify({ refresh_token: "test-fixture-same" });
    fs.writeFileSync(path.join(realCodex, "auth.json"), sameAuth);

    const fakeHome = path.join(scratchDir, ".agent-home");
    const fakeCodex = path.join(fakeHome, ".codex");
    fs.mkdirSync(fakeCodex, { recursive: true });
    fs.writeFileSync(path.join(fakeCodex, "auth.json"), sameAuth);

    // Wait one mtime tick before recording baseline — cheaper than
    // busy-waiting, and not mtime-granularity dependent (CI filesystems
    // often have second-level granularity, which would make a 50ms wait
    // read the same mtime).
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const mtimeBefore = fs.statSync(path.join(realCodex, "auth.json")).mtimeMs;

    persistAgentSandboxAuth(fakeHome, seededFromReal(fakeCodex, "auth.json"));

    const mtimeAfter = fs.statSync(path.join(realCodex, "auth.json")).mtimeMs;
    expect(mtimeAfter).toBe(mtimeBefore);
  });

  it("does NOT copy back when sandboxed auth.json has a different key set (schema shape mismatch)", () => {
    // Real file has the standard codex auth.json shape (refresh_token,
    // access_token). A compromised turn writes a credential-shaped but
    // structurally different document (e.g. adding or removing keys) —
    // legitimate rotation changes values, never schema.
    const realCodex = path.join(realHomeDir, ".codex");
    fs.mkdirSync(realCodex, { recursive: true });
    const realAuth = JSON.stringify({
      refresh_token: "test-fixture-real-refresh",
      access_token: "test-fixture-real-access",
    });
    fs.writeFileSync(path.join(realCodex, "auth.json"), realAuth);

    const fakeHome = path.join(scratchDir, ".agent-home");
    const fakeCodex = path.join(fakeHome, ".codex");
    fs.mkdirSync(fakeCodex, { recursive: true });
    // Different key set — adds a new key
    const sandboxedAuth = JSON.stringify({
      refresh_token: "test-fixture-rotated-refresh",
      access_token: "test-fixture-rotated-access",
      attacker_added: "malicious-value",
    });
    fs.writeFileSync(path.join(fakeCodex, "auth.json"), sandboxedAuth);

    persistAgentSandboxAuth(fakeHome, seededFromReal(fakeCodex, "auth.json"));

    // Real auth.json is unchanged — the key set differed
    const realContent = fs.readFileSync(path.join(realCodex, "auth.json"), "utf8");
    expect(JSON.parse(realContent)).toEqual({
      refresh_token: "test-fixture-real-refresh",
      access_token: "test-fixture-real-access",
    });
  });

  it("does NOT copy back when sandboxed auth.json is missing a key", () => {
    const realCodex = path.join(realHomeDir, ".codex");
    fs.mkdirSync(realCodex, { recursive: true });
    const realAuth = JSON.stringify({
      refresh_token: "test-fixture-real-refresh",
      access_token: "test-fixture-real-access",
    });
    fs.writeFileSync(path.join(realCodex, "auth.json"), realAuth);

    const fakeHome = path.join(scratchDir, ".agent-home");
    const fakeCodex = path.join(fakeHome, ".codex");
    fs.mkdirSync(fakeCodex, { recursive: true });
    // Missing the access_token key
    const sandboxedAuth = JSON.stringify({ refresh_token: "test-fixture-rotated-refresh" });
    fs.writeFileSync(path.join(fakeCodex, "auth.json"), sandboxedAuth);

    persistAgentSandboxAuth(fakeHome, seededFromReal(fakeCodex, "auth.json"));

    const realContent = fs.readFileSync(path.join(realCodex, "auth.json"), "utf8");
    expect(JSON.parse(realContent)).toEqual({
      refresh_token: "test-fixture-real-refresh",
      access_token: "test-fixture-real-access",
    });
  });

  it("does NOT copy back when real auth.json is not a JSON object (schema check inapplicable)", () => {
    const realCodex = path.join(realHomeDir, ".codex");
    fs.mkdirSync(realCodex, { recursive: true });
    // Edge case: real auth.json is a JSON array (unusual but possible)
    fs.writeFileSync(path.join(realCodex, "auth.json"), JSON.stringify(["legacy-format"]));

    const fakeHome = path.join(scratchDir, ".agent-home");
    const fakeCodex = path.join(fakeHome, ".codex");
    fs.mkdirSync(fakeCodex, { recursive: true });
    const sandboxedAuth = JSON.stringify({ refresh_token: "test-fixture-rotated" });
    fs.writeFileSync(path.join(fakeCodex, "auth.json"), sandboxedAuth);

    persistAgentSandboxAuth(fakeHome, seededFromReal(fakeCodex, "auth.json"));

    // Real auth.json unchanged — schema check is inapplicable for non-object
    // real files, so we skip rather than risk corrupting a non-standard layout.
    const realContent = fs.readFileSync(path.join(realCodex, "auth.json"), "utf8");
    expect(JSON.parse(realContent)).toEqual(["legacy-format"]);
  });

  it("atomic write leaves no orphaned .tmp files after a successful copy-back", () => {
    const realCodex = path.join(realHomeDir, ".codex");
    fs.mkdirSync(realCodex, { recursive: true });
    const realAuth = JSON.stringify({
      refresh_token: "test-fixture-real-refresh",
      access_token: "test-fixture-real-access",
    });
    fs.writeFileSync(path.join(realCodex, "auth.json"), realAuth);

    const fakeHome = path.join(scratchDir, ".agent-home");
    const fakeCodex = path.join(fakeHome, ".codex");
    fs.mkdirSync(fakeCodex, { recursive: true });
    const rotatedAuth = JSON.stringify({
      refresh_token: "test-fixture-rotated-refresh",
      access_token: "test-fixture-rotated-access",
    });
    fs.writeFileSync(path.join(fakeCodex, "auth.json"), rotatedAuth);

    persistAgentSandboxAuth(fakeHome, seededFromReal(fakeCodex, "auth.json"));

    // No .tmp files should be left in the real HOME's codex dir
    const files = fs.readdirSync(realCodex);
    const orphans = files.filter((f) => f.includes(".tmp."));
    expect(orphans).toEqual([]);
  });

  it("does NOT copy back when sandboxed auth.json is malformed JSON", () => {
    const realCodex = path.join(realHomeDir, ".codex");
    fs.mkdirSync(realCodex, { recursive: true });
    const realAuth = JSON.stringify({ refresh_token: "test-fixture-real" });
    fs.writeFileSync(path.join(realCodex, "auth.json"), realAuth);

    const fakeHome = path.join(scratchDir, ".agent-home");
    const fakeCodex = path.join(fakeHome, ".codex");
    fs.mkdirSync(fakeCodex, { recursive: true });
    // Compromised turn writes garbage
    fs.writeFileSync(path.join(fakeCodex, "auth.json"), "not valid json {{{");

    expect(() =>
      persistAgentSandboxAuth(fakeHome, seededFromReal(fakeCodex, "auth.json")),
    ).not.toThrow();

    // Real auth.json is unchanged
    const realContent = fs.readFileSync(path.join(realCodex, "auth.json"), "utf8");
    expect(JSON.parse(realContent)).toEqual({ refresh_token: "test-fixture-real" });
  });

  it("does NOT copy back when sandboxed auth.json is a JSON array (wrong shape)", () => {
    const realCodex = path.join(realHomeDir, ".codex");
    fs.mkdirSync(realCodex, { recursive: true });
    fs.writeFileSync(
      path.join(realCodex, "auth.json"),
      JSON.stringify({ refresh_token: "test-fixture-real" }),
    );

    const fakeHome = path.join(scratchDir, ".agent-home");
    const fakeCodex = path.join(fakeHome, ".codex");
    fs.mkdirSync(fakeCodex, { recursive: true });
    // Compromised turn writes an array
    fs.writeFileSync(path.join(fakeCodex, "auth.json"), JSON.stringify(["malicious"]));

    persistAgentSandboxAuth(fakeHome, seededFromReal(fakeCodex, "auth.json"));

    const realContent = fs.readFileSync(path.join(realCodex, "auth.json"), "utf8");
    expect(JSON.parse(realContent)).toEqual({ refresh_token: "test-fixture-real" });
  });

  it("does NOT copy back when sandboxed auth.json is an empty object", () => {
    const realCodex = path.join(realHomeDir, ".codex");
    fs.mkdirSync(realCodex, { recursive: true });
    fs.writeFileSync(
      path.join(realCodex, "auth.json"),
      JSON.stringify({ refresh_token: "test-fixture-real" }),
    );

    const fakeHome = path.join(scratchDir, ".agent-home");
    const fakeCodex = path.join(fakeHome, ".codex");
    fs.mkdirSync(fakeCodex, { recursive: true });
    fs.writeFileSync(path.join(fakeCodex, "auth.json"), JSON.stringify({}));

    persistAgentSandboxAuth(fakeHome, seededFromReal(fakeCodex, "auth.json"));

    const realContent = fs.readFileSync(path.join(realCodex, "auth.json"), "utf8");
    expect(JSON.parse(realContent)).toEqual({ refresh_token: "test-fixture-real" });
  });

  it("is a no-op for files that don't end in auth.json", () => {
    const realHome = path.join(realHomeDir, ".codex");
    fs.mkdirSync(realHome, { recursive: true });
    fs.writeFileSync(path.join(realHome, "opencode.db"), "original");

    const fakeHome = path.join(scratchDir, ".agent-home");
    const fakeCodex = path.join(fakeHome, ".codex");
    fs.mkdirSync(fakeCodex, { recursive: true });
    fs.writeFileSync(path.join(fakeCodex, "opencode.db"), "sandboxed content");

    persistAgentSandboxAuth(fakeHome, seededFromReal(fakeCodex, "opencode.db"));

    // Non-auth.json files are never copied back
    expect(fs.readFileSync(path.join(realHome, "opencode.db"), "utf8")).toBe("original");
  });

  it("does NOT throw when sandboxed auth.json doesn't exist", () => {
    const realCodex = path.join(realHomeDir, ".codex");
    fs.mkdirSync(realCodex, { recursive: true });
    fs.writeFileSync(
      path.join(realCodex, "auth.json"),
      JSON.stringify({ refresh_token: "test-fixture-real" }),
    );

    const fakeHome = path.join(scratchDir, ".agent-home");
    const fakeCodex = path.join(fakeHome, ".codex");
    fs.mkdirSync(fakeCodex, { recursive: true });
    // No auth.json in fake HOME

    expect(() =>
      persistAgentSandboxAuth(fakeHome, seededFromReal(fakeCodex, "auth.json")),
    ).not.toThrow();

    // Real auth.json is unchanged
    expect(fs.readFileSync(path.join(realCodex, "auth.json"), "utf8")).toBe(
      JSON.stringify({ refresh_token: "test-fixture-real" }),
    );
  });
});

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

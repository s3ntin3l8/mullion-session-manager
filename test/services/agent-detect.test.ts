import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it, expect, vi, onTestFinished } from "vitest";
import type { LoginShellFailure } from "../../src/services/login-shell.js";

// The login shell is faked, so this doesn't depend on which shells or CLIs the
// machine running the suite has. How it spawns, times out and kills is
// login-shell.test.ts's and shell-spawn.test.ts's business.

let available: Record<string, string> = {};
/** Set to make the path probe fail instead of answering. */
let pathFailure: LoginShellFailure | null = null;
/** What each CLI's version probe prints; unset = nothing. */
let versionOutputs: Record<string, string> = {};
let activeVersions = 0;
let peakVersions = 0;

const runPathProbe = vi.fn(async (script: string) => ({
  stdout: pathFailure
    ? null
    : Array.from(
        script.matchAll(/command -v (\w+)/g),
        ([, bin]) => `${bin}=${available[bin] ?? ""}`,
      ).join("\n"),
  failure: pathFailure,
}));
const runVersionProbe = vi.fn(async (script: string) => {
  if (script.endsWith(" --version")) peakVersions = Math.max(peakVersions, ++activeVersions);
  await new Promise((r) => setImmediate(r));
  if (!script.endsWith(" --version")) return signInOutputs[script.split(" ")[0]] ?? null;
  activeVersions--;
  return versionOutputs[script.split(" ")[0]]?.trim() ?? null;
});
/** What each CLI prints about its sign-in state; unset = nothing. */
let signInOutputs: Record<string, string> = {};
vi.mock("../../src/services/login-shell.js", () => ({
  runLoginShellDetailed: (script: string) => runPathProbe(script),
  runLoginShell: (script: string) => runVersionProbe(script),
}));

// The real resolve spawns an interactive shell (user-shell-env.test.ts covers
// it). `resolveUserShellEnvImpl` lets a test hold it open.
let userShellEnvStatus: { interactiveResolve: "ok" | "fallback"; reason: string | null };
let resolveUserShellEnvImpl: () => Promise<void> = () => Promise.resolve();
vi.mock("../../src/services/user-shell-env.js", () => ({
  resolveUserShellEnv: () => resolveUserShellEnvImpl(),
  invalidateUserShellEnv: () => {},
  getUserShellEnvStatus: () => userShellEnvStatus,
}));

// The PATH a session would get, for the Windows script lookup.
let sessionPath = "";
vi.mock("../../src/services/session-env.js", () => ({
  buildSessionEnv: () => ({ PATH: sessionPath }),
}));

// getCodexHookTrust() reads the REAL ~/.codex (unless CODEX_HOME is set) —
// mocked here for the same reason child_process is faked above: detectAgents
// must not depend on whatever Codex hook-trust state happens to exist on the
// machine running the suite. See test/services/hook-adapters/codex-trust.test.ts
// for that function's own dedicated, filesystem-driven tests.
let codexHookTrust: "trusted" | "pending" | "not-installed" = "not-installed";
vi.mock("../../src/services/hook-adapters/codex-trust.js", () => ({
  getCodexHookTrust: () => codexHookTrust,
}));

const { detectAgents, getCachedAgents, clearAgentsCacheForTests, KNOWN_AGENTS, parseAgentPaths } =
  await import("../../src/services/agent-detect.js");

beforeEach(() => {
  available = {};
  pathFailure = null;
  versionOutputs = signInOutputs = {};
  activeVersions = peakVersions = 0;
  userShellEnvStatus = { interactiveResolve: "ok", reason: null };
  resolveUserShellEnvImpl = () => Promise.resolve();
  runPathProbe.mockClear();
  runVersionProbe.mockClear();
  clearAgentsCacheForTests();
});

async function detected(id: string, previous?: Parameters<typeof detectAgents>[0]) {
  return (await detectAgents(previous)).find((r) => r.id === id)!;
}

describe("detectAgents", () => {
  it("parses paths containing equals signs and ignores unrelated output, empty values and missing bins", () => {
    const paths = parseAgentPaths(
      "Welcome\r\nfoo=/bin/foo\r\nzsh=/stale/zsh\r\nbash=/a=b/bash\r\nzsh=\r\n",
    );
    expect([...paths]).toEqual([["bash", "/a=b/bash"]]);
  });

  it("marks probed binaries available/unavailable based on command -v output", async () => {
    available = { bash: "/bin/bash", claude: "/usr/local/bin/claude" };

    const results = await detectAgents();
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));

    expect(byId["shell:bash"]).toEqual({
      id: "shell:bash",
      title: "bash",
      command: "bash",
      kind: "shell",
      available: true,
      path: "/bin/bash",
      // Rich statuses (issue: extend surfaced session statuses) — a shell
      // has no hook adapter at all.
      emits: [],
    });
    expect(byId["agent:claude"].available).toBe(true);
    expect(byId["agent:claude"].path).toBe("/usr/local/bin/claude");

    expect(byId["shell:zsh"].available).toBe(false);
    expect(byId["shell:zsh"].path).toBeNull();
    expect(byId["agent:codex"].available).toBe(false);
    expect(byId["agent:codex"]).not.toHaveProperty("probeError");
  });

  it("reports each agent's hook capability list, empty for binaries with no adapter", async () => {
    const results = await detectAgents();
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));

    // permission_request is no longer reachable for claude-code (issue #264
    // rescope: PermissionRequest now always maps to review_gate instead).
    expect(byId["agent:claude"].emits).toContain("review_gate");
    expect(byId["agent:claude"].emits).toContain("turn_start");
    expect(byId["agent:codex"].emits).toContain("turn_start");
    expect(byId["agent:opencode"].emits).toContain("permission_request");
    expect(byId["agent:agy"].emits).toContain("file_change");
    // No hook adapter at all: always an empty capability list, whether or not
    // the binary is installed.
    expect(byId["agent:pi"].emits).toEqual([]);
    expect(byId["agent:grok"].emits).toContain("turn_start");
  });

  it("asks for every known shell and CLI in one login shell", async () => {
    const results = await detectAgents();
    const kinds = new Set(results.map((r) => r.kind));
    expect(runPathProbe).toHaveBeenCalledTimes(1);
    const script = runPathProbe.mock.calls[0][0];
    for (const bin of ["bash", "zsh", ...KNOWN_AGENTS]) {
      expect(script).toContain(`printf '%s=' ${bin}; command -v ${bin} || printf '\\n'`);
    }
    expect(kinds).toEqual(new Set(["shell", "agent"]));
    expect(results.every((r) => r.available === false)).toBe(true);
  });

  it("attaches Codex's hookTrust status only to the codex agent (issue #259)", async () => {
    codexHookTrust = "pending";
    const byId = Object.fromEntries((await detectAgents()).map((r) => [r.id, r]));

    expect(byId["agent:codex"].hookTrust).toBe("pending");
    expect(byId["agent:claude"].hookTrust).toBeUndefined();
    expect(byId["shell:bash"].hookTrust).toBeUndefined();
  });
});

describe("version detection (issues #1593, #3812)", () => {
  it.each([
    ["opencode", "opencode v2.0.29\n", "2.0.29", false],
    ["opencode", "1.19.0\n", "1.19.0", true],
    ["opencode", "dev build", undefined, false],
    ["codex", "dev build\n", undefined, false],
    // Profile noise around the CLI's own line must not win.
    ["claude", "nvm v0.39.7\ndirenv 2.32.1\n2.1.331 (Claude Code)\n", "2.1.331", false],
    [
      "grok",
      "nvm v0.39.7\ngrok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]\ndirenv 2.32.1\n",
      "2.0.31",
      false,
    ],
    // Nothing printed, which is also what a timed-out probe returns.
    ["claude", undefined, undefined, false],
  ])("reads %s's version from %j", async (bin, output, version, warns) => {
    available = { [bin]: `/usr/local/bin/${bin}` };
    if (output) versionOutputs = { [bin]: output };
    const agent = await detected(`agent:${bin}`);
    expect(agent.available).toBe(true);
    expect(agent.version).toBe(version);
    expect(agent.versionWarning?.includes("2.0.29") ?? false).toBe(warns);
  });

  it("asks each installed CLI for --version, two at a time, through its own parser", async () => {
    available = Object.fromEntries(KNOWN_AGENTS.map((bin) => [bin, `/usr/local/bin/${bin}`]));
    versionOutputs = {
      claude: "2.1.331 (Claude Code)",
      codex: "codex-cli 0.174.0",
      opencode: "opencode v2.4.4",
      agy: "1.5.25",
      pi: "1.6.0",
      mcode: "0.7.6",
      // Two versions on one line; the CLI's own is the first.
      grok: "grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]",
    };
    const results = await detectAgents();
    expect(
      Object.fromEntries(
        results.filter((r) => r.kind === "agent").map((r) => [r.command, r.version]),
      ),
    ).toEqual({
      claude: "2.1.331",
      codex: "0.174.0",
      opencode: "2.4.4",
      agy: "1.5.25",
      pi: "1.6.0",
      mcode: "0.7.6",
      grok: "2.0.31",
    });
    // Never a server start or a session.
    expect(runVersionProbe.mock.calls.map(([script]) => script).sort()).toEqual(
      [
        ...KNOWN_AGENTS.map((bin) => `${bin} --version`),
        "claude auth status 2>&1",
        "codex login status 2>&1",
        "opencode auth list 2>&1",
        "agy login --status 2>&1",
        "grok whoami 2>&1",
      ].sort(),
    );
    expect(peakVersions).toBe(2);
  });

  it.each([
    ["claude", '{\n  "loggedIn": true,\n  "email": "a@b.c"\n}', "signed-in"],
    ["claude", '{ "loggedIn": false }', "signed-out"],
    ["codex", "Not logged in", "signed-out"],
    ["opencode", "anthropic   stored", "signed-in"],
    ["opencode", "No authenticated integrations", "signed-out"],
    ["agy", "Error: not signed in; run 'agy login' to sign in", "signed-out"],
    ["grok", "Logged in as a@b.c", "signed-in"],
    ["grok", "error: unrecognized subcommand 'whoami'", undefined],
  ])("reads %s's sign-in state from %j, never who it is", async (bin, output, signIn) => {
    available = { [bin]: `/usr/bin/${bin}` };
    signInOutputs = { [bin]: output };
    const agent = await detected(`agent:${bin}`);
    expect(agent.signIn).toBe(signIn);
    expect(JSON.stringify(agent)).not.toContain("a@b.c");
  });

  it("never version-probes a shell or a CLI that is not installed", async () => {
    available = { bash: "/bin/bash", zsh: "/usr/bin/zsh" };
    versionOutputs = { bash: "5.1.8", claude: "2.1.331" };
    const results = await detectAgents();
    expect(runVersionProbe).not.toHaveBeenCalled();
    expect(results.filter((r) => r.version !== undefined)).toEqual([]);
  });
});

describe("probe failure vs. not installed", () => {
  it.each(["timeout", "error"] as const)(
    "reports every entry as probeError %s, not as installed",
    async (failure) => {
      pathFailure = failure;
      const results = await detectAgents();
      expect(results).toHaveLength(KNOWN_AGENTS.length + 2);
      for (const result of results) {
        expect(result).toMatchObject({ available: false, path: null, probeError: failure });
      }
    },
  );

  it("keeps a previous available result when the probe fails", async () => {
    available = { codex: "/usr/local/bin/codex" };
    const before = await detectAgents();
    pathFailure = "timeout";
    const codex = await detected("agent:codex", before);
    expect(codex).toMatchObject({ available: true, path: "/usr/local/bin/codex" });
    expect(codex.probeError).toBeUndefined();
  });

  it("keeps a previous probeError entry when the probe fails again", async () => {
    pathFailure = "timeout";
    const prior = await detectAgents();
    pathFailure = "error";
    expect(await detected("agent:codex", prior)).toMatchObject({ probeError: "timeout" });
  });

  it.each([
    ["timeout", "error"],
    // Skipped on purpose: plain "not found" can be trusted.
    ["unsupported-shell", undefined],
  ])("with the interactive-PATH resolve fallen back (%s)", async (reason, probeError) => {
    userShellEnvStatus = { interactiveResolve: "fallback", reason };
    expect((await detected("agent:pi")).probeError).toBe(probeError);
  });
});

describe("a CLI that ships only a Windows script (#4886)", () => {
  /** A temp dir holding these files (a trailing `/` makes a directory). */
  function dirWith(...names: string[]): string {
    const dir = mkdtempSync(join(tmpdir(), "mullion win "));
    for (const name of names) {
      if (name.endsWith("/")) mkdirSync(join(dir, name));
      else writeFileSync(join(dir, name), "");
    }
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }
  const mcode = async (platform: NodeJS.Platform = "win32") =>
    (await detectAgents([], platform)).find((r) => r.id === "agent:mcode")!;

  it("says where the script is, first in PATH order, skipping entries that don't exist", async () => {
    const first = dirWith("mcode.cmd/", "mcode.ps1");
    const second = dirWith("mcode.cmd");
    sessionPath = ["", "relative", join(first, "gone"), `"${first}"`, second].join(";");

    expect(await mcode()).toMatchObject({
      available: false,
      path: null,
      blocked: { path: join(first, "mcode.ps1"), reason: "windows-script" },
    });
  });

  it("prefers .cmd over .bat and .ps1 within one directory, whatever the case", async () => {
    sessionPath = dirWith("mcode.ps1", "mcode.bat", "MCode.CMD");
    expect((await mcode()).blocked?.path).toBe(join(sessionPath, "MCode.CMD"));
  });

  it("is not blocked when command -v finds it, or when there is no script at all", async () => {
    sessionPath = dirWith("mcode.cmd", "mcode");
    available = { mcode: `${sessionPath}/mcode` };
    const found = await mcode();
    expect(found.available).toBe(true);
    expect(found).not.toHaveProperty("blocked");

    available = {};
    sessionPath = dirWith();
    expect(await mcode()).not.toHaveProperty("blocked");
  });

  it("is never looked for on another platform, or when the answer can't be trusted", async () => {
    sessionPath = dirWith("mcode.cmd");
    expect(await mcode("linux")).not.toHaveProperty("blocked");

    userShellEnvStatus = { interactiveResolve: "fallback", reason: "timeout" };
    expect(await mcode()).toMatchObject({ probeError: "error" });
    expect(await mcode()).not.toHaveProperty("blocked");

    userShellEnvStatus = { interactiveResolve: "ok", reason: null };
    pathFailure = "timeout";
    expect(await mcode()).not.toHaveProperty("blocked");
  });
});

describe("getCachedAgents", () => {
  it("settles the interactive-PATH resolve before probing", async () => {
    let release!: () => void;
    resolveUserShellEnvImpl = () => new Promise<void>((r) => (release = r));
    const pending = getCachedAgents();
    await new Promise((r) => setImmediate(r));
    expect(runPathProbe).not.toHaveBeenCalled();
    release();
    await pending;
    expect(runPathProbe).toHaveBeenCalled();
  });

  it("shares one probe between concurrent cold callers, then serves the cache unless forced", async () => {
    await Promise.all([getCachedAgents(), getCachedAgents(), getCachedAgents()]);
    await getCachedAgents();
    expect(runPathProbe).toHaveBeenCalledTimes(1);
    await getCachedAgents(true);
    expect(runPathProbe).toHaveBeenCalledTimes(2);
  });

  it("answers a forced read with a probe started after it was asked, shared by both askers", async () => {
    let release!: () => void;
    resolveUserShellEnvImpl = () => new Promise<void>((r) => (release = r));
    const running = getCachedAgents();
    const forced = [getCachedAgents(true), getCachedAgents(true)];
    resolveUserShellEnvImpl = () => Promise.resolve();
    release();
    const [first, a, b] = await Promise.all([running, ...forced]);
    expect(a).not.toBe(first);
    expect(b).toBe(a);
    expect(runPathProbe).toHaveBeenCalledTimes(2);
  });

  it("serves an expired cache at once and re-probes once in the background", async () => {
    const first = await getCachedAgents();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      const [a, b] = await Promise.all([getCachedAgents(), getCachedAgents()]);
      expect(a).toBe(first);
      expect(b).toBe(first);
      await vi.waitFor(() => expect(runPathProbe).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-probes a failed agent probe after 10 s, every time", async () => {
    pathFailure = "timeout";
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await getCachedAgents();
      for (const probes of [2, 3, 4]) {
        vi.setSystemTime(Date.now() + 9_000);
        await getCachedAgents();
        expect(runPathProbe).toHaveBeenCalledTimes(probes - 1);
        vi.setSystemTime(Date.now() + 2_000);
        await getCachedAgents();
        await vi.waitFor(() => expect(runPathProbe).toHaveBeenCalledTimes(probes));
        // Let the background refresh store its result.
        await new Promise((r) => setImmediate(r));
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the full TTL when only shell entries record a probe failure", async () => {
    available = Object.fromEntries(KNOWN_AGENTS.map((bin) => [bin, `/bin/${bin}`]));
    await getCachedAgents();
    pathFailure = "timeout";
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const refreshed = await getCachedAgents(true);
      expect(refreshed.find((r) => r.id === "shell:zsh")?.probeError).toBe("timeout");
      runPathProbe.mockClear();
      vi.setSystemTime(Date.now() + 59_000);
      expect(await getCachedAgents()).toBe(refreshed);
      expect(runPathProbe).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

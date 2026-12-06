import { beforeEach, describe, it, expect, vi } from "vitest";
import type { Mock } from "vitest";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";

// detectAgents() shells out to `command -v <bin>` once per known binary —
// fake child_process the same way test/helpers/pty-manager-harness.ts fakes
// the systemd-run/dtach bootstrap, so this doesn't depend on which shells/
// agent CLIs happen to be installed on whatever machine runs the suite.

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  exitCode: number | null;
  signalCode: string | null;
  // The spy records the signal `kill` was called with, so it needs the
  // real signature — `ReturnType<typeof vi.fn>` is the untyped `Mock`
  // overload, which is not callable.
  killSpy: Mock<(signal?: string) => void>;
  kill: (signal?: string) => void;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killSpy = vi.fn();
  child.kill = (signal?: string) => {
    child.killSpy(signal);
  };
  return child;
}

// Maps binary name -> resolved path (or undefined = "not found"); the mock
// inspects the invoked `command -v <bin>` string to decide which to reply.
let available: Record<string, string>;

// B7 — bins in this set never emit exit/data/close at all, modeling a login
// shell blocked forever on an unread stderr write; `hungChildren` captures
// the fake child spawned for each so the timeout test below can assert on
// it directly (kill escalation, listener detachment).
let hangBins: Set<string> = new Set();
// Bins whose shell fails to spawn at all ('error' event, no pid).
let errorBins: Set<string> = new Set();
// Bins whose `--version` probe hangs forever (issue #3812), while their
// `command -v` probe still succeeds — the version probe must be bounded too.
let hangVersionBins: Set<string> = new Set();
const hungVersionChildren = new Map<string, FakeChild>();
const hungChildren = new Map<string, FakeChild>();
let lastSpawnOpts: { stdio?: unknown } | undefined;
// What `opencode --version` prints (issue #1593); null = the probe prints nothing.
let opencodeVersionOutput: string | null = null;
// What each other CLI's version probe prints (issue #3812); unset = nothing.
let versionOutputs: Record<string, string | null> = {};

// resolveUserShellEnv() would spawn a real interactive shell through the same
// faked child_process — covered by user-shell-env.test.ts, kept out of here.
// `resolveUserShellEnvImpl` lets a test hold the resolve open to pin the
// resolve-before-probe ordering in refreshAgents().
let userShellEnvStatus: {
  shell: string | null;
  interactiveResolve: "ok" | "fallback";
  reason: string | null;
} = { shell: "/usr/bin/zsh", interactiveResolve: "ok", reason: null };
let resolveUserShellEnvImpl: () => Promise<void> = () => Promise.resolve();
vi.mock("../../src/services/user-shell-env.js", () => ({
  resolveUserShellEnv: () => resolveUserShellEnvImpl(),
  invalidateUserShellEnv: () => {},
  getUserShellEnvStatus: () => userShellEnvStatus,
  getUserShellPath: () => null,
  getUserShellEnv: () => ({}),
  getUserShellRecoverKeys: () => [],
  mergePaths: (base: string | undefined) => base ?? "",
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

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((_shell: string, args: string[], opts?: { stdio?: unknown }) => {
      const child = makeFakeChild();
      lastSpawnOpts = opts;
      const script = args[args.length - 1] ?? "";
      const versionMatch = /^(\S+) --version$/.exec(script);
      if (versionMatch) {
        const bin = versionMatch[1];
        if (hangVersionBins.has(bin)) {
          hungVersionChildren.set(bin, child);
          return child;
        }
        const output = bin === "opencode" ? opencodeVersionOutput : (versionOutputs[bin] ?? null);
        setImmediate(() => {
          if (output) child.stdout.emit("data", Buffer.from(output));
          child.emit("close", 0);
        });
        return child;
      }
      const match = /command -v (\S+)/.exec(script);
      const bin = match?.[1];

      if (bin && hangBins.has(bin)) {
        // B7 — deliberately never emits exit/data/close, modeling a login
        // shell blocked on a write() syscall to an unread stderr pipe.
        hungChildren.set(bin, child);
        return child;
      }

      if (bin && errorBins.has(bin)) {
        setImmediate(() => child.emit("error", new Error("spawn EAGAIN")));
        return child;
      }

      const resolvedPath = bin ? available[bin] : undefined;

      // Deliberately fires 'exit' BEFORE the stdout 'data' chunk and the
      // later 'close' — the exact real-world race a live E2E run against
      // this repo's actual host caught: probe() must resolve off 'close'
      // (guaranteed to fire only once stdio streams are fully drained),
      // not 'exit' (which only guarantees the process itself has ended).
      // Getting this wrong intermittently reported a genuinely-installed
      // CLI as unavailable under concurrent probing load.
      setImmediate(() => {
        child.emit("exit", 0);
        setImmediate(() => {
          if (resolvedPath) child.stdout.emit("data", Buffer.from(`${resolvedPath}\n`));
          child.emit("close", 0);
        });
      });
      return child;
    }),
  };
});

const { detectAgents, getCachedAgents, clearAgentsCacheForTests, KNOWN_AGENTS } =
  await import("../../src/services/agent-detect.js");

beforeEach(() => {
  versionOutputs = {};
});

describe("detectAgents", () => {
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
    // No hook adapter at all for these two — always an empty capability
    // list, regardless of whether the binary is actually installed.
    expect(byId["agent:gemini"].emits).toEqual([]);
    expect(byId["agent:pi"].emits).toEqual([]);
  });

  it("includes both shell and agent kinds across the full known set", async () => {
    available = {};
    const results = await detectAgents();
    const kinds = new Set(results.map((r) => r.kind));
    expect(kinds).toEqual(new Set(["shell", "agent"]));
    expect(results.every((r) => r.available === false)).toBe(true);
  });

  it("attaches Codex's hookTrust status only to the codex agent (issue #259)", async () => {
    available = {};
    codexHookTrust = "pending";
    const results = await detectAgents();
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));

    expect(byId["agent:codex"].hookTrust).toBe("pending");
    expect(byId["agent:claude"].hookTrust).toBeUndefined();
    expect(byId["shell:bash"].hookTrust).toBeUndefined();

    codexHookTrust = "not-installed"; // reset for tests below
  });
});

describe("opencode version detection (issue #1593)", () => {
  async function opencodeAgent() {
    const results = await detectAgents();
    return results.find((r) => r.id === "agent:opencode")!;
  }

  it("records the version and no warning for a supported opencode", async () => {
    available = { opencode: "/usr/local/bin/opencode" };
    opencodeVersionOutput = "opencode v2.0.29\n";
    const agent = await opencodeAgent();
    expect(agent.version).toBe("2.0.29");
    expect(agent.versionWarning).toBeUndefined();
  });

  it("warns for an opencode 1.x install", async () => {
    available = { opencode: "/usr/local/bin/opencode" };
    opencodeVersionOutput = "1.19.0\n";
    const agent = await opencodeAgent();
    expect(agent.version).toBe("1.19.0");
    expect(agent.versionWarning).toContain("2.0.29");
  });

  it("does not warn when the version output is unparseable, and omits version", async () => {
    available = { opencode: "/usr/local/bin/opencode" };
    opencodeVersionOutput = "dev build";
    const agent = await opencodeAgent();
    expect(agent.version).toBeUndefined();
    expect(agent.versionWarning).toBeUndefined();
  });

  it("does not probe the version of an opencode that is not installed", async () => {
    available = {};
    opencodeVersionOutput = "1.0.0";
    const agent = await opencodeAgent();
    expect(agent.available).toBe(false);
    expect(agent.version).toBeUndefined();
  });
});

describe("agent version detection (issue #3812)", () => {
  it("records a version for every known CLI, through its own probe", async () => {
    available = Object.fromEntries(KNOWN_AGENTS.map((bin) => [bin, `/usr/local/bin/${bin}`]));
    opencodeVersionOutput = "opencode v2.4.4\n";
    versionOutputs = {
      claude: "2.1.331 (Claude Code)\n",
      codex: "codex-cli 0.174.0\n",
      gemini: "0.21.0\n",
      agy: "1.5.25\n",
      pi: "1.6.0\n",
      mcode: "0.7.6\n",
    };
    const results = await detectAgents();
    const versions = Object.fromEntries(
      results.filter((r) => r.kind === "agent").map((r) => [r.command, r.version]),
    );
    expect(versions).toEqual({
      claude: "2.1.331",
      codex: "0.174.0",
      opencode: "2.4.4",
      gemini: "0.21.0",
      agy: "1.5.25",
      pi: "1.6.0",
      mcode: "0.7.6",
    });
    // Every version probe is the CLI's own pure `--version` query — never a
    // server start or a session.
    const spawnMock = vi.mocked((await import("node:child_process")).spawn);
    const probes = spawnMock.mock.calls
      .map((call) => String(call[1]?.at(-1)))
      .filter((script) => script.endsWith(" --version"))
      .sort();
    expect(probes).toEqual(KNOWN_AGENTS.map((bin) => `${bin} --version`).sort());
  });

  it("does not version-probe the shell rows", async () => {
    available = { bash: "/bin/bash", zsh: "/usr/bin/zsh" };
    versionOutputs = { bash: "5.1.8\n", zsh: "5.8.0\n" };
    const results = await detectAgents();
    const spawnMock = vi.mocked((await import("node:child_process")).spawn);
    const shellProbes = spawnMock.mock.calls
      .map((call) => String(call[1]?.at(-1)))
      .filter((script) => /^(bash|zsh) --version$/.test(script));
    expect(shellProbes).toEqual([]);
    expect(results.filter((r) => r.kind === "shell").map((r) => r.version)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("takes the last triple, so login-shell profile noise cannot win", async () => {
    available = { claude: "/usr/local/bin/claude" };
    versionOutputs = { claude: "nvm v0.39.7\ndirenv 2.32.1\n2.1.331 (Claude Code)\n" };
    const results = await detectAgents();
    expect(results.find((r) => r.id === "agent:claude")?.version).toBe("2.1.331");
  });

  it("omits an unparseable version (unknown), and never warns about it", async () => {
    available = { codex: "/usr/local/bin/codex" };
    versionOutputs = { codex: "dev build\n" };
    const results = await detectAgents();
    const codex = results.find((r) => r.id === "agent:codex");
    expect(codex?.available).toBe(true);
    expect(codex?.version).toBeUndefined();
    expect(codex?.versionWarning).toBeUndefined();
  });

  it(
    "bounds a hung version probe by the same timeout, without failing detection",
    { timeout: 15_000 },
    async () => {
      available = { claude: "/usr/local/bin/claude" };
      hangVersionBins = new Set(["claude"]);
      hungVersionChildren.clear();
      try {
        // The login-shell timeout is 5 s; the probe must settle on its own.
        const results = await detectAgents();
        const claude = results.find((r) => r.id === "agent:claude");
        expect(claude?.available).toBe(true);
        expect(claude?.version).toBeUndefined();

        const hung = hungVersionChildren.get("claude")!;
        expect(hung).toBeDefined();
        expect(hung.killSpy).toHaveBeenCalledTimes(1);
        expect(hung.killSpy).not.toHaveBeenCalledWith("SIGKILL");
        // Escalates like the path probe if the CLI ignores SIGTERM.
        await new Promise((resolve) => setTimeout(resolve, 2_100));
        expect(hung.killSpy).toHaveBeenLastCalledWith("SIGKILL");
      } finally {
        hangVersionBins = new Set();
        hungVersionChildren.clear();
      }
    },
  );

  it("does not probe the version of a CLI that is not installed", async () => {
    available = {};
    versionOutputs = { claude: "2.1.331" };
    const spawnMock = vi.mocked((await import("node:child_process")).spawn);
    spawnMock.mockClear();
    const results = await detectAgents();
    expect(results.find((r) => r.id === "agent:claude")?.version).toBeUndefined();
    expect(spawnMock.mock.calls.some((c) => String(c[1]?.at(-1)) === "claude --version")).toBe(
      false,
    );
  });
});

describe("probe() timeout (B7)", () => {
  it("spawns with stdio: ['ignore','pipe','ignore'] so stderr is never left as an unread pipe", async () => {
    available = { bash: "/bin/bash" };
    hangBins = new Set();
    await detectAgents();
    expect(lastSpawnOpts?.stdio).toEqual(["ignore", "pipe", "ignore"]);
  });

  it("settles within the timeout instead of hanging forever when a shell blocks on an unread stderr write", async () => {
    available = {};
    hangBins = new Set(["bash"]);
    hungChildren.clear();
    vi.useFakeTimers();
    try {
      const resultPromise = detectAgents();

      // The hung child never emits 'close' on its own — only advancing past
      // PROBE_TIMEOUT_MS should let this resolve at all.
      await vi.advanceTimersByTimeAsync(5_000);
      const results = await resultPromise;

      const bash = results.find((r) => r.id === "shell:bash");
      expect(bash?.available).toBe(false);
      expect(bash?.path).toBeNull();

      const hungChild = hungChildren.get("bash");
      expect(hungChild).toBeDefined();
      expect(hungChild!.killSpy).toHaveBeenCalledTimes(1);
      expect(hungChild!.killSpy).not.toHaveBeenCalledWith("SIGKILL");
      expect(hungChild!.stdout.listenerCount("data")).toBe(0);

      // Escalates to SIGKILL if still "alive" (exitCode/signalCode both
      // null, same as a real process that ignored SIGTERM) after the grace
      // period.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(hungChild!.killSpy).toHaveBeenLastCalledWith("SIGKILL");
    } finally {
      vi.useRealTimers();
      hangBins = new Set();
      hungChildren.clear();
    }
  });
});

describe("probe failure vs. not installed", () => {
  async function detectWithHungBin(bin: string, previous?: Parameters<typeof detectAgents>[0]) {
    hangBins = new Set([bin]);
    vi.useFakeTimers();
    try {
      const p = detectAgents(previous);
      await vi.advanceTimersByTimeAsync(5_000);
      return await p;
    } finally {
      vi.useRealTimers();
      hangBins = new Set();
    }
  }

  it("flags a timed-out probe with probeError, but a clean empty result stays plain not-found", async () => {
    available = { claude: "/usr/local/bin/claude" };
    const results = await detectWithHungBin("codex");
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));
    expect(byId["agent:codex"].available).toBe(false);
    expect(byId["agent:codex"].probeError).toBe("timeout");
    // Probed cleanly, printed nothing: not installed, and no probeError key.
    expect(byId["agent:pi"].available).toBe(false);
    expect("probeError" in byId["agent:pi"]).toBe(false);
  });

  it("keeps a previous available result when the probe times out", async () => {
    available = { codex: "/usr/local/bin/codex" };
    const before = await detectAgents();
    const results = await detectWithHungBin("codex", before);
    const codex = results.find((r) => r.id === "agent:codex");
    expect(codex?.available).toBe(true);
    expect(codex?.path).toBe("/usr/local/bin/codex");
    expect(codex?.probeError).toBeUndefined();
  });

  it("flags a probe whose shell failed to spawn as probeError 'error', with path null and available false", async () => {
    available = { claude: "/usr/local/bin/claude" };
    errorBins = new Set(["codex"]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const results = await detectAgents();
      const codex = results.find((r) => r.id === "agent:codex");
      expect(codex).toMatchObject({ available: false, path: null, probeError: "error" });
      expect(results.find((r) => r.id === "agent:claude")?.available).toBe(true);
    } finally {
      errorBins = new Set();
      vi.restoreAllMocks();
    }
  });

  it("keeps a previous probeError entry when the probe fails again", async () => {
    available = {};
    const prior = await detectWithHungBin("codex");
    expect(prior.find((r) => r.id === "agent:codex")?.probeError).toBe("timeout");
    errorBins = new Set(["codex"]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const results = await detectAgents(prior);
      // Carried over unchanged (still the timeout), not replaced by the new 'error'.
      expect(results.find((r) => r.id === "agent:codex")).toMatchObject({
        available: false,
        probeError: "timeout",
      });
    } finally {
      errorBins = new Set();
      vi.restoreAllMocks();
    }
  });

  it("does not trust 'not found' while the interactive-PATH resolve failed transiently", async () => {
    available = {};
    userShellEnvStatus = {
      shell: "/usr/bin/zsh",
      interactiveResolve: "fallback",
      reason: "timeout",
    };
    try {
      const results = await detectAgents();
      expect(results.find((r) => r.id === "agent:pi")).toMatchObject({
        available: false,
        probeError: "error",
      });
    } finally {
      userShellEnvStatus = { shell: "/usr/bin/zsh", interactiveResolve: "ok", reason: null };
    }
  });

  it("still reports plain not-found when the interactive resolve was skipped on purpose", async () => {
    available = {};
    userShellEnvStatus = {
      shell: "/usr/bin/fish",
      interactiveResolve: "fallback",
      reason: "unsupported-shell",
    };
    try {
      const results = await detectAgents();
      expect("probeError" in results.find((r) => r.id === "agent:pi")!).toBe(false);
    } finally {
      userShellEnvStatus = { shell: "/usr/bin/zsh", interactiveResolve: "ok", reason: null };
    }
  });
});

describe("getCachedAgents", () => {
  it("settles the interactive-PATH resolve before spawning any probe", async () => {
    available = {};
    clearAgentsCacheForTests();
    const spawnMock = vi.mocked((await import("node:child_process")).spawn);
    spawnMock.mockClear();
    let release!: () => void;
    resolveUserShellEnvImpl = () => new Promise<void>((r) => (release = r));
    try {
      const pending = getCachedAgents();
      await new Promise((r) => setImmediate(r));
      expect(spawnMock).not.toHaveBeenCalled();
      release();
      await pending;
      expect(spawnMock).toHaveBeenCalled();
    } finally {
      resolveUserShellEnvImpl = () => Promise.resolve();
    }
  });

  it("only re-probes once the TTL is bypassed via forceRefresh, otherwise reuses the cache", async () => {
    available = {};
    clearAgentsCacheForTests();
    const spawnMock = vi.mocked((await import("node:child_process")).spawn);
    spawnMock.mockClear();

    await getCachedAgents();
    const firstCallCount = spawnMock.mock.calls.length;
    expect(firstCallCount).toBeGreaterThan(0);

    await getCachedAgents();
    expect(spawnMock.mock.calls.length).toBe(firstCallCount);

    await getCachedAgents(true);
    expect(spawnMock.mock.calls.length).toBe(firstCallCount * 2);
  });
  it("serves an expired cache immediately and re-probes once in the background", async () => {
    available = {};
    clearAgentsCacheForTests();
    const spawnMock = vi.mocked((await import("node:child_process")).spawn);

    const first = await getCachedAgents();
    const probeCount = spawnMock.mock.calls.length;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      spawnMock.mockClear();
      const [a, b] = await Promise.all([getCachedAgents(), getCachedAgents()]);
      // Stale data comes back right away; nothing waited on the probes.
      expect(a).toBe(first);
      expect(b).toBe(first);
      await vi.waitFor(() => expect(spawnMock.mock.calls.length).toBe(probeCount));
      // Concurrent expired callers shared a single refresh.
      await new Promise((r) => setTimeout(r, 20));
      expect(spawnMock.mock.calls.length).toBe(probeCount);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-probes a result holding a failed probe after 10 s, not the full 60 s TTL", async () => {
    available = {};
    clearAgentsCacheForTests();
    const spawnMock = vi.mocked((await import("node:child_process")).spawn);
    hangBins = new Set(["codex"]);
    vi.useFakeTimers();
    try {
      const pending = getCachedAgents();
      await vi.advanceTimersByTimeAsync(5_000);
      const first = await pending;
      expect(first.find((r) => r.id === "agent:codex")?.probeError).toBe("timeout");
      hangBins = new Set();
      spawnMock.mockClear();

      // Still inside the failed-probe window: served from cache.
      await vi.advanceTimersByTimeAsync(5_000);
      await getCachedAgents();
      expect(spawnMock).not.toHaveBeenCalled();

      // Past it (but well under 60 s): the next read triggers a re-probe.
      await vi.advanceTimersByTimeAsync(6_000);
      await getCachedAgents();
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    } finally {
      vi.useRealTimers();
      hangBins = new Set();
    }
  });

  it("backs off while the agent probes keep failing: 10 s, then 20 s", async () => {
    available = {};
    clearAgentsCacheForTests();
    const spawnMock = vi.mocked((await import("node:child_process")).spawn);
    hangBins = new Set(["codex"]);
    vi.useFakeTimers();
    try {
      const first = getCachedAgents();
      await vi.advanceTimersByTimeAsync(5_000);
      await first;

      // 10 s later the entry is stale: this read serves it and re-probes.
      await vi.advanceTimersByTimeAsync(10_001);
      spawnMock.mockClear();
      await getCachedAgents();
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(5_000);

      // Second consecutive failed batch: the TTL doubled to 20 s.
      spawnMock.mockClear();
      await vi.advanceTimersByTimeAsync(15_000);
      await getCachedAgents();
      expect(spawnMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(6_000);
      await getCachedAgents();
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    } finally {
      vi.useRealTimers();
      hangBins = new Set();
    }
  });

  it("does not shorten the TTL for a failed shell probe alone", async () => {
    available = {};
    clearAgentsCacheForTests();
    const spawnMock = vi.mocked((await import("node:child_process")).spawn);
    hangBins = new Set(["bash"]);
    vi.useFakeTimers();
    try {
      const first = getCachedAgents();
      await vi.advanceTimersByTimeAsync(5_000);
      await first;
      hangBins = new Set();
      spawnMock.mockClear();
      await vi.advanceTimersByTimeAsync(20_000);
      await getCachedAgents();
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      hangBins = new Set();
    }
  });

  it("shares one probe batch between concurrent cold callers", async () => {
    available = {};
    clearAgentsCacheForTests();
    const spawnMock = vi.mocked((await import("node:child_process")).spawn);
    spawnMock.mockClear();

    await Promise.all([getCachedAgents(), getCachedAgents(), getCachedAgents()]);
    const shared = spawnMock.mock.calls.length;

    clearAgentsCacheForTests();
    spawnMock.mockClear();
    await getCachedAgents();
    expect(shared).toBe(spawnMock.mock.calls.length);
  });
});

import { GIT_CLONE_TIMEOUT_MS } from "../../src/services/git-run.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const requestViaChannelMock = vi.fn(
  async (
    hostId: string,
    _channel: unknown,
    path: string,
    init: RequestInit | undefined,
    timeoutMs: number,
  ) => {
    const url = `http://example.invalid:1234${path}`;
    const signal = init?.signal ?? AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal });
    } catch (err) {
      throw new HostUnreachableError(hostId, err);
    }
    if (res.status >= 500) {
      throw new HostUnreachableError(hostId, new Error(`HTTP ${res.status}`));
    }
    const text = await res.text();
    if (!res.ok) {
      throw new HostRequestError(hostId, res.status, text);
    }
    if (res.status === 204 || text.length === 0) return undefined;
    return JSON.parse(text);
  },
);

vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    requestViaChannel: requestViaChannelMock,
  };
});

const {
  RemoteHostClient,
  HostUnreachableError,
  HostRequestError,
  overrideDefaultRequestTimeoutForTests,
} = await import("../../src/services/remote-host-client.js");

// The destructuring above shadows the class names with plain consts, so the
// INSTANCE types have to be spelled out for the `as` casts below.
type UnreachableError = InstanceType<typeof HostUnreachableError>;
type RequestError = InstanceType<typeof HostRequestError>;

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("RemoteHostClient", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    requestViaChannelMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function client() {
    return new RemoteHostClient({
      hostId: "h1",
      resolveTransport: () => ({
        kind: "channel",
        channel: { carriedOperations: ["channel-requests", "channel-streams"] } as never,
      }),
    });
  }

  it("allows a bounded remote worktree path batch time to finish", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockResolvedValue(
      jsonResponse(200, { generation: "stable", stable: true, relations: ["inside"] }),
    );
    try {
      await client().sessions.compareWorktreePaths("/work/tree", [{ id: "1", cwd: "/work/alias" }]);
      expect(timeout).toHaveBeenCalledWith(30_000);
    } finally {
      timeout.mockRestore();
    }
  });

  describe("setTerminalPalette", () => {
    it("PUTs the palette to the agent", async () => {
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
      const palette = { foreground: "#111111", background: "#f2f2f2", cursor: "#111111" };
      await client().config.setTerminalPalette(palette);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("http://example.invalid:1234/internal/terminal/palette");
      expect(init.method).toBe("PUT");
      expect(JSON.parse(init.body as string)).toEqual(palette);
    });
  });

  describe("files.stat", () => {
    it("posts the path and returns the agent's size and mtime", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { path: "a.ts", size: 5, mtimeMs: 123.5 }));
      const res = await client().files.stat("/work/app", "a.ts");
      expect(res).toEqual({ path: "a.ts", size: 5, mtimeMs: 123.5 });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("http://example.invalid:1234/internal/project-files/stat");
      expect(JSON.parse(init.body as string)).toEqual({ cwd: "/work/app", path: "a.ts" });
    });
    it("surfaces the agent's refusal with its body", async () => {
      fetchMock.mockResolvedValue(jsonResponse(404, { message: "nope", code: "not_found" }));
      const err = (await client()
        .files.stat("/w", "x")
        .catch((e: unknown) => e)) as RequestError;
      expect(err).toBeInstanceOf(HostRequestError);
      expect(JSON.parse(err.body)).toMatchObject({ code: "not_found" });
    });
  });

  describe("overrideDefaultRequestTimeoutForTests (issue #1634)", () => {
    it("widens the default request budget, restores 5s, and nests cleanly", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(async () => jsonResponse(200, []));
      const restores: Array<() => void> = [];
      try {
        await client().config.discover();
        expect(timeoutSpy).toHaveBeenLastCalledWith(5_000);
        restores.push(overrideDefaultRequestTimeoutForTests(15_000));
        restores.push(overrideDefaultRequestTimeoutForTests(20_000));
        await client().config.discover();
        expect(timeoutSpy).toHaveBeenLastCalledWith(20_000);
        restores.pop()!();
        await client().config.discover();
        expect(timeoutSpy).toHaveBeenLastCalledWith(15_000);
        restores.pop()!();
        await client().config.discover();
        expect(timeoutSpy).toHaveBeenLastCalledWith(5_000);
      } finally {
        // Unwind in reverse so a failed assertion can't leak a widened
        // budget into later tests.
        while (restores.length > 0) restores.pop()!();
        timeoutSpy.mockRestore();
      }
    });

    it.each([Number.NaN, 0, -1, Number.POSITIVE_INFINITY, 2 ** 31])(
      "rejects the invalid value %s",
      (ms) => {
        expect(() => overrideDefaultRequestTimeoutForTests(ms)).toThrow(RangeError);
      },
    );
  });

  describe("agent self-update (config.updateStatus / config.applyUpdate)", () => {
    it("resolves this agent's update status via GET /internal/updates/status", async () => {
      const status = { phase: "idle" as const };
      fetchMock.mockResolvedValue(jsonResponse(200, status));
      await expect(client().config.updateStatus()).resolves.toEqual(status);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/updates/status",
        expect.objectContaining({}),
      );
    });

    it("POSTs the version/assetUrl/checksumUrl body to /internal/updates/apply", async () => {
      fetchMock.mockResolvedValue(jsonResponse(202, { phase: "downloading", version: "0.1.5" }));
      const body = {
        version: "0.1.5",
        assetUrl: "https://github.com/x/y/a.tgz",
        checksumUrl: "https://github.com/x/y/a.tgz.sha256",
      };

      await expect(client().config.applyUpdate(body)).resolves.toEqual({
        phase: "downloading",
        version: "0.1.5",
      });

      const [url, init] = fetchMock.mock.calls[0] as [
        string,
        { method: string; body: string; headers: Record<string, string> },
      ];
      expect(url).toBe("http://example.invalid:1234/internal/updates/apply");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body)).toEqual(body);
    });

    it("surfaces a 404 apply response as HostRequestError (old agent build signal)", async () => {
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(
        client().config.applyUpdate({
          version: "0.1.5",
          assetUrl: "https://x",
          checksumUrl: "https://x",
        }),
      ).rejects.toThrow(HostRequestError);
    });
  });

  it("resolves this agent's effective config via /internal/config (issue #247)", async () => {
    const config = {
      role: "agent" as const,
      version: "0.2.20",
      projectsRoots: ["/x"],
      sessionsDir: "/x/sessions",
      crsConfigDir: "/x/.config/crs",
      browserEnabled: false,
      sshAuthSock: null,
    };
    fetchMock.mockResolvedValue(jsonResponse(200, config));
    await expect(client().config.read()).resolves.toEqual(config);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/config",
      expect.objectContaining({}),
    );
  });

  // Issue #1721 / roadmap 8.7 — the agent's own capacity report, and the
  // version-skew distinction that matters most here: a 404 means "this
  // build has no capacity route", NOT "the host is broken" — so it comes
  // back as null rather than as an error the caller might mistake for a
  // health failure.
  describe("config.capacity (issue #1721)", () => {
    const report = {
      platform: "darwin",
      logicalCores: 16,
      loadAverage1m: 2.1,
      memory: { totalBytes: 34359738368, freeBytes: 21474836480 },
      sessions: { tracked: 3, alive: 3 },
      sampledAt: "2026-10-24T10:00:00.000Z",
    };

    it("resolves the agent's capacity report via GET /internal/capacity", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, report));
      await expect(client().config.capacity()).resolves.toEqual(report);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/capacity",
        expect.objectContaining({}),
      );
    });

    it("uses its OWN, shorter timeout — the health ping must not wait on an advisory call", async () => {
      // Capacity is advisory; the health ping next to it decides a verdict.
      // A hung capacity route must not add its own timeout to the sweep.
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      try {
        fetchMock.mockResolvedValue(jsonResponse(200, report));
        await client().config.capacity();
        expect(timeoutSpy).toHaveBeenLastCalledWith(2_000);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it("honours the test override for its budget too", async () => {
      // The knob exists because this host's parallel suite blows real
      // budgets; a test that needs a slow capacity route to answer needs
      // the same escape hatch every other call site has.
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const restore = overrideDefaultRequestTimeoutForTests(15_000);
      try {
        fetchMock.mockResolvedValue(jsonResponse(200, report));
        await client().config.capacity();
        expect(timeoutSpy).toHaveBeenLastCalledWith(15_000);
      } finally {
        restore();
        timeoutSpy.mockRestore();
      }
    });

    it("returns null for a 404 — an agent build that predates the route", async () => {
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(client().config.capacity()).resolves.toBeNull();
    });

    it("still throws for any other 4xx, so the caller can tell it apart", async () => {
      // A 403 is the agent REJECTING the request — a real failure, not an
      // absent route.
      fetchMock.mockResolvedValue(new Response("nope", { status: 403 }));
      await expect(client().config.capacity()).rejects.toThrow(HostRequestError);
    });

    it("still throws for a 5xx, so the caller can tell it apart", async () => {
      fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));
      await expect(client().config.capacity()).rejects.toThrow(HostUnreachableError);
    });
  });

  it("resolves a remote project's github owner/repo via /internal/github-repo (issue #27)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { owner: "o", repo: "r" }));
    await expect(client().resolveGitHubRepo("/x/y")).resolves.toEqual({ owner: "o", repo: "r" });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/github-repo?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  it("resolves null when the agent finds no github.com remote", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, null));
    await expect(client().resolveGitHubRepo("/x/y")).resolves.toBeNull();
  });

  it("resolves a remote project's current branch via /internal/git-branch (issue #96)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, "main"));
    await expect(client().resolveGitBranch("/x/y")).resolves.toBe("main");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branch?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  // Issue #1089 — the client half of the agent-side bundle-disabled query/
  // remove surface (agent-bundle-state.ts's getHostBundleDisabled/
  // removeHostBundle).
  it("resolves this agent's own persisted bundle-disabled flag via /internal/bundle-sync/status", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { disabled: true }));
    await expect(client().config.agentBundleState()).resolves.toEqual({ disabled: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/bundle-sync/status",
      expect.objectContaining({}),
    );
  });

  it("removes bundle content on this agent via POST /internal/bundle-sync/remove, defaulting disabled to true", async () => {
    const result = { removed: 3, legacySwept: 1 };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().config.removeAgentBundle()).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/bundle-sync/remove",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ disabled: true }),
      }),
    );
  });

  it("removeAgentBundle(false) sends disabled: false, to only clear the flag", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { removed: 0, legacySwept: 0 }));
    await client().config.removeAgentBundle(false);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/bundle-sync/remove",
      expect.objectContaining({
        body: JSON.stringify({ disabled: false }),
      }),
    );
  });

  // Issue #431 — the client half of the agent-rules triple.
  it("resolves a remote project's agent-rules targets via /internal/agent-rules", async () => {
    const targets = [{ id: "claude-code:project", exists: false }];
    fetchMock.mockResolvedValue(jsonResponse(200, targets));
    await expect(client().config.agentRules("/x/y")).resolves.toEqual(targets);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/agent-rules?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  it("PUTs new content to /internal/agent-rules/:target and returns the updated target", async () => {
    const updated = { id: "claude-code:project", exists: true, content: "hi" };
    fetchMock.mockResolvedValue(jsonResponse(200, updated));
    await expect(
      client().config.writeAgentRule("/x/y", "claude-code:project", "hi"),
    ).resolves.toEqual(updated);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/agent-rules/claude-code%3Aproject?cwd=%2Fx%2Fy",
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({ "Content-Type": "application/json" }),
        body: JSON.stringify({ content: "hi" }),
      }),
    );
  });

  it("DELETEs /internal/agent-rules/:target and resolves undefined on 204", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(
      client().config.deleteAgentRule("/x/y", "claude-code:project"),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/agent-rules/claude-code%3Aproject?cwd=%2Fx%2Fy",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  // Issue #431, Hermes review on PR #458 — the names-only counterpart.
  it("resolves existing rule filenames via /internal/agent-rules/exists", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, ["CLAUDE.md"]));
    await expect(client().config.existingRuleFileNames("/x/y")).resolves.toEqual(["CLAUDE.md"]);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/agent-rules/exists?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  // Issue #3624 — the config facet's dock, skills and dev-server calls.
  describe("config facet: dock, skills and dev server", () => {
    const BASE = "http://example.invalid:1234";
    function lastCall(): [string, RequestInit] {
      return fetchMock.mock.calls.at(-1) as [string, RequestInit];
    }

    it("reads the launchers, the merged dock and the dock config by cwd", async () => {
      fetchMock.mockImplementation(async () => jsonResponse(200, []));
      await client().config.actions("/a b");
      expect(lastCall()[0]).toBe(`${BASE}/internal/actions?cwd=%2Fa%20b`);
      await client().config.dock("/a b");
      expect(lastCall()[0]).toBe(`${BASE}/internal/dock?cwd=%2Fa%20b`);
      await client().config.dockConfig("/a b");
      expect(lastCall()[0]).toBe(`${BASE}/internal/dock-config?cwd=%2Fa%20b`);
    });

    it("PUTs the dock controls", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { controls: [] }));
      const controls = [{ id: "dev", title: "Dev", command: "npm run dev" }];
      await client().config.writeDockConfig("/p", controls);
      const [url, init] = lastCall();
      expect(url).toBe(`${BASE}/internal/dock-config?cwd=%2Fp`);
      expect(init.method).toBe("PUT");
      expect(JSON.parse(init.body as string)).toEqual({ controls });
    });

    it("reads and toggles skills", async () => {
      fetchMock.mockImplementation(async () => jsonResponse(200, []));
      await client().config.skills("/p");
      expect(lastCall()[0]).toBe(`${BASE}/internal/skills?cwd=%2Fp`);
      await client().config.writeSkillEnabled("/p", "claude-code", "s", false);
      const [url, init] = lastCall();
      expect(url).toBe(`${BASE}/internal/skills?cwd=%2Fp`);
      expect(init.method).toBe("PUT");
      expect(JSON.parse(init.body as string)).toEqual({
        agent: "claude-code",
        name: "s",
        enabled: false,
      });
    });

    it("asks for the dev-server status and a free preview port", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { online: true }));
      await expect(client().config.devServerStatus(5173, "https")).resolves.toEqual({
        online: true,
      });
      expect(lastCall()[0]).toBe(`${BASE}/internal/dev-server-status?port=5173&scheme=https`);

      fetchMock.mockResolvedValueOnce(jsonResponse(200, { port: 40002 }));
      await expect(client().config.allocatePreviewPort(new Set([40001]))).resolves.toBe(40002);
      const [url, init] = lastCall();
      expect(url).toBe(`${BASE}/internal/preview-port`);
      expect(JSON.parse(init.body as string)).toEqual({ taken: [40001] });
    });

    it("routes the dock port probe and the Docker calls through their builders", async () => {
      fetchMock.mockImplementation(async () => jsonResponse(200, { port: null }));
      const body = { cwd: "/p", command: "vite", devServerUrl: null };
      await client().config.dockPortCheck(body);
      expect(lastCall()[0]).toBe(`${BASE}/internal/dock-port-check`);
      expect(JSON.parse(lastCall()[1].body as string)).toEqual(body);
      await client().config.dockerServices("/p");
      expect(lastCall()[0]).toBe(`${BASE}/internal/docker-services?cwd=%2Fp`);
      await client().config.dockerComposeAction(
        "/p",
        { composeProject: "s", service: "web" },
        "stop",
      );
      expect(lastCall()[0]).toBe(`${BASE}/internal/docker-compose-action`);
      await client().config.devServerPort(["1", "2"]);
      expect(lastCall()[0]).toBe(`${BASE}/internal/dev-server-port?sessionIds=1%2C2`);
    });
  });

  it("resolves a remote project's git status via /internal/git-status (issue #76)", async () => {
    const status = {
      branch: "main",
      hash: "abc1234",
      ahead: 0,
      behind: 0,
      files: [],
      isClean: true,
      hasConflicts: false,
    };
    // { isRepo, status } envelope, not a bare GitStatus — see
    // /internal/git-status's own comment on why: it lets the primary tell
    // "not a repo" apart from "repo exists but git status failed
    // transiently" for a remote host too.
    fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, status }));
    await expect(client().resolveGitStatus("/x/y")).resolves.toEqual({ isRepo: true, status });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-status?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  describe("resolveGitStatus problem passthrough (issue #1612)", () => {
    it("passes a valid problem through", async () => {
      const problem = { reason: "bare-repo", message: "bare" };
      fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, status: null, problem }));
      await expect(client().resolveGitStatus("/x")).resolves.toEqual({
        isRepo: true,
        status: null,
        problem,
      });
    });

    it("drops a malformed problem and caps an over-long message", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          isRepo: true,
          status: null,
          problem: { reason: "nope", message: "x" },
        }),
      );
      await expect(client().resolveGitStatus("/x")).resolves.toEqual({
        isRepo: true,
        status: null,
      });

      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          isRepo: true,
          status: null,
          problem: { reason: "failed", message: "y".repeat(1000) },
        }),
      );
      const result = await client().resolveGitStatus("/x");
      expect(result.problem?.message).toHaveLength(300);
    });
  });

  // #484 — opts.fresh appends &fresh=1 and requests the same cache-bypassing
  // read task-promote.ts's dirty-tree gate needs; every other caller omits
  // it and keeps the cached read (unchanged from the test right above).
  it("resolveGitStatus({fresh:true}) appends &fresh=1", async () => {
    const status = {
      branch: "main",
      hash: "abc1234",
      ahead: 0,
      behind: 0,
      files: [],
      isClean: false,
      hasConflicts: false,
    };
    fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, status }));
    await expect(client().resolveGitStatus("/x/y", { fresh: true })).resolves.toEqual({
      isRepo: true,
      status,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-status?cwd=%2Fx%2Fy&fresh=1",
      expect.anything(),
    );
  });

  describe("#484 — task-git proxy methods (host-git.ts's remote branch)", () => {
    it("resolveHostBaseRef hits /internal/git-base-ref and returns { baseRef, sha } verbatim", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { baseRef: "origin/main", sha: "deadbeef" }));
      await expect(client().resolveHostBaseRef("/x/y")).resolves.toEqual({
        baseRef: "origin/main",
        sha: "deadbeef",
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-base-ref?cwd=%2Fx%2Fy",
        expect.anything(),
      );
    });

    it("resolvePushBranch POSTs {cwd, branch, token} to /internal/git-push and returns the PushResult", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
      await expect(
        client().resolvePushBranch("/x/y", "mullion/task-1", "ghp_token"),
      ).resolves.toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-push",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ cwd: "/x/y", branch: "mullion/task-1", token: "ghp_token" }),
        }),
      );
    });

    it("resolveGitClone POSTs {url, name, token} to /internal/git-clone with a request timeout above the agent's clone budget", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(async () =>
        jsonResponse(200, { ok: true, cwd: "/r/w", defaultBranch: "main", reused: false }),
      );
      try {
        await expect(client().resolveGitClone("https://h/o/w.git", "w", "tok")).resolves.toEqual({
          ok: true,
          cwd: "/r/w",
          defaultBranch: "main",
          reused: false,
        });
        expect(fetchMock).toHaveBeenCalledWith(
          "http://example.invalid:1234/internal/git-clone",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ url: "https://h/o/w.git", name: "w", token: "tok" }),
          }),
        );
        expect(timeout).toHaveBeenCalledWith(GIT_CLONE_TIMEOUT_MS + 60_000);
        await client().resolveGitClone("https://h/o/w.git", "w");
        expect(fetchMock).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({
            body: JSON.stringify({ url: "https://h/o/w.git", name: "w" }),
          }),
        );
      } finally {
        timeout.mockRestore();
      }
    });

    it("resolveRunSetup POSTs the recipe to /internal/run-setup with a timeout above the run budget, and resolveSetupLog GETs the log", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(async () =>
        jsonResponse(200, { outcome: "ok", exitCode: 0, logPath: "/s/1.setup.log" }),
      );
      try {
        await expect(client().sessions.runSetup("/r/wt", "npm ci", "1")).resolves.toEqual({
          outcome: "ok",
          exitCode: 0,
          logPath: "/s/1.setup.log",
        });
        expect(fetchMock).toHaveBeenCalledWith(
          "http://example.invalid:1234/internal/run-setup",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ cwd: "/r/wt", recipe: "npm ci", logKey: "1" }),
          }),
        );
        expect(timeout).toHaveBeenLastCalledWith(15 * 60 * 1000 + 60_000);
      } finally {
        timeout.mockRestore();
      }
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "log", truncated: false }));
      await expect(client().sessions.setupLog("a b")).resolves.toEqual({
        content: "log",
        truncated: false,
      });
      expect(fetchMock).toHaveBeenLastCalledWith(
        "http://example.invalid:1234/internal/setup-log?logKey=a%20b",
        expect.anything(),
      );
    });

    it("resolveTaskWorktreeDirs unwraps /internal/git-worktree/task-dirs's { dirs } envelope to a bare string[]", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, { dirs: ["/x/y/.mullion-worktrees/mullion-task-1"] }),
      );
      await expect(client().sessions.taskWorktreeDirs("/x/y")).resolves.toEqual([
        "/x/y/.mullion-worktrees/mullion-task-1",
      ]);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-worktree/task-dirs?cwd=%2Fx%2Fy",
        expect.anything(),
      );
    });

    it("resolveResumeTaskWorktree POSTs {cwd, branchName, fromOrigin} to /internal/git-worktree/resume", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          path: "/x/y/.mullion-worktrees/mullion-task-1",
          branch: "mullion/task-1",
        }),
      );
      await expect(client().sessions.resumeTaskWorktree("/x/y", "mullion/task-1")).resolves.toEqual(
        {
          path: "/x/y/.mullion-worktrees/mullion-task-1",
          branch: "mullion/task-1",
        },
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/git-worktree/resume",
        expect.objectContaining({
          method: "POST",
          // Issue #3194 — `fromOrigin` is always on the wire: `false` for the
          // ordinary resume (the branch is on the host already) and `true`
          // for a retry that was re-placed onto this host. The `true` half
          // lives in remote-host-client-from-origin.test.ts.
          body: JSON.stringify({ cwd: "/x/y", branchName: "mullion/task-1", fromOrigin: false }),
        }),
      );
    });

    it("resolveResumeTaskWorktree resolves null (not an error) for a git-level resume failure", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, null));
      await expect(
        client().sessions.resumeTaskWorktree("/x/y", "mullion/task-1"),
      ).resolves.toBeNull();
    });

    // #760
    it("resolveReadTaskReviewFindings GETs /internal/task-review-findings and unwraps { content }", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "## Round 0\n\nLooks good." }));
      await expect(client().sessions.readTaskReviewFindings(7, 0)).resolves.toBe(
        "## Round 0\n\nLooks good.",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-review-findings?taskId=7&round=0",
        expect.anything(),
      );
    });

    it("resolveReadTaskReviewFindings resolves null (not an error) for a genuinely absent file — a real 200 response", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: null }));
      await expect(client().sessions.readTaskReviewFindings(7, 0)).resolves.toBeNull();
    });

    // #760's own stated safety requirement — the #590 lesson (HostRequestError
    // covers ANY 4xx, not just 404) applies directly here: a peer build too
    // old to have this route returns a genuine 404, which must throw, never
    // resolve to `null` the way a real "file absent" response does above. A
    // caller that collapsed these two would misread "this peer doesn't even
    // have the route" as "the review wrote nothing" and post a false
    // inconclusive comment.
    it("resolveReadTaskReviewFindings throws HostRequestError (not null) on a 404 — a peer build too old to have this route (version skew)", async () => {
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(client().sessions.readTaskReviewFindings(7, 0)).rejects.toThrow(
        HostRequestError,
      );
    });

    it("resolveReadTaskReviewFindings throws HostUnreachableError on a network failure, same as every other call", async () => {
      fetchMock.mockRejectedValue(new TypeError("fetch failed"));
      await expect(client().sessions.readTaskReviewFindings(7, 0)).rejects.toThrow(
        HostUnreachableError,
      );
    });

    it("resolveDeleteTaskReviewFindings DELETEs /internal/task-review-findings with taskId/round", async () => {
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
      await client().sessions.deleteTaskReviewFindings(7, 0);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-review-findings?taskId=7&round=0",
        expect.objectContaining({ method: "DELETE" }),
      );
    });

    // #778 — mirrors resolveReadTaskReviewFindings's own shape/tests exactly.
    it("resolveReadTaskCommitTitle GETs /internal/task-commit-title and unwraps { content }", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "fix: handle the edge case" }));
      await expect(client().sessions.readTaskCommitTitle(7)).resolves.toBe(
        "fix: handle the edge case",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-commit-title?taskId=7",
        expect.anything(),
      );
    });

    it("resolveReadTaskCommitTitle resolves null (not an error) for a genuinely absent file — a real 200 response", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: null }));
      await expect(client().sessions.readTaskCommitTitle(7)).resolves.toBeNull();
    });

    it("resolveReadTaskCommitTitle throws HostRequestError (not null) on a 404 — a peer build too old to have this route (version skew)", async () => {
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(client().sessions.readTaskCommitTitle(7)).rejects.toThrow(HostRequestError);
    });

    it("resolveReadTaskCommitTitle throws HostUnreachableError on a network failure, same as every other call", async () => {
      fetchMock.mockRejectedValue(new TypeError("fetch failed"));
      await expect(client().sessions.readTaskCommitTitle(7)).rejects.toThrow(HostUnreachableError);
    });

    it("resolveReadTaskRereviewRequest GETs /internal/task-rereview-request and unwraps { content }", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: "grew into a refactor" }));
      await expect(client().sessions.readTaskRereviewRequest(7, 1234)).resolves.toBe(
        "grew into a refactor",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/task-rereview-request?taskId=7&key=1234",
        expect.anything(),
      );
    });

    it("resolveReadTaskRereviewRequest resolves null for an absent file, and throws (not null) on a 404 from an old peer", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { content: null }));
      await expect(client().sessions.readTaskRereviewRequest(7, 1234)).resolves.toBeNull();
      fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
      await expect(client().sessions.readTaskRereviewRequest(7, 1234)).rejects.toThrow(
        HostRequestError,
      );
    });

    // These four calls each wrap an agent-side git shell-out well above
    // REQUEST_TIMEOUT_MS's 5s default (git-push.ts 30s, git-refs.ts up to
    // ~50s across its chained calls, git-worktree.ts 15s) — without an
    // override, this client would raise HostUnreachableError while the
    // agent's own git call is still running, e.g. reporting push-failed on
    // a branch that actually landed. See the constants' own comments.
    it("gives each task-git proxy call a longer timeout than an ordinary request", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { ok: true })));

      await client().config.discover();
      const defaultTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().resolvePushBranch("/x", "mullion/task-1", "tok");
      const pushTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().resolveHostBaseRef("/x");
      const baseRefTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().sessions.resumeTaskWorktree("/x", "mullion/task-1");
      const resumeTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().resolveGitStatus("/x", { fresh: true });
      const freshStatusTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      expect(pushTimeout).toBeGreaterThan(defaultTimeout);
      expect(baseRefTimeout).toBeGreaterThan(defaultTimeout);
      expect(resumeTimeout).toBeGreaterThan(defaultTimeout);
      expect(freshStatusTimeout).toBeGreaterThan(defaultTimeout);
      // No fixed ordering asserted between the four — each is sized off its
      // own agent-side budget (git-push.ts/git-refs.ts/git-worktree.ts/
      // git-status.ts's own GIT_TIMEOUT_MS constants), which move
      // independently of each other. Push is now the largest of the four
      // (#722/#725 — its 120s single-op budget was raised so `--no-verify`
      // doesn't also have to cover a slow target-repo pre-push hook), having
      // previously been smaller than base-ref's ~50s chained-calls budget —
      // asserting one specific ordering here just makes this test brittle
      // against either budget changing for an unrelated reason.

      timeoutSpy.mockRestore();
    });

    it("resolveRunGenerationTurn posts the full {cwd, slug, baseRef, agentCommand, prompt, timeoutMs} body and returns the outcome-discriminated result verbatim", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { outcome: "ok", stdout: "generated text" }));

      await expect(
        client().sessions.runGenerationTurn(
          "/x",
          "demo",
          "origin/main",
          "claude",
          "the prompt",
          300_000,
        ),
      ).resolves.toEqual({ outcome: "ok", stdout: "generated text" });

      expect(fetchMock).toHaveBeenCalledWith(
        "http://example.invalid:1234/internal/run-generation-turn",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            cwd: "/x",
            slug: "demo",
            baseRef: "origin/main",
            agentCommand: "claude",
            prompt: "the prompt",
            timeoutMs: 300_000,
          }),
        }),
      );
    });

    // Issue #1101 — scaffold-generate.ts's own DEFAULT_GENERATION_TIMEOUT_MS
    // is 5 minutes (one real, non-interactive agent CLI turn), well above
    // every other timeout constant in this file (GIT_PUSH_REQUEST_TIMEOUT_MS
    // tops out at 140s) — resolveRunGenerationTurn needs its own,
    // independently-sized network timeout that stays comfortably above that
    // 5-minute agent-side budget, not a reuse of a neighboring constant sized
    // for a single git shell-out.
    it("sizes resolveRunGenerationTurn's own timeout well above scaffold-generate.ts's DEFAULT_GENERATION_TIMEOUT_MS", async () => {
      const { DEFAULT_GENERATION_TIMEOUT_MS } =
        await import("../../src/services/scaffold-generate.js");
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse(200, { outcome: "ok", stdout: "done" })),
      );

      await client().sessions.runGenerationTurn("/x", "demo", "HEAD", "claude", "prompt", 300_000);
      const generationTurnTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      // Exact margin, not just "greater than" — a mullion-reviewer pass on
      // PR #1134 noted a bare ">" check would still pass even if a future
      // bump to DEFAULT_GENERATION_TIMEOUT_MS silently ate into the 120s
      // (60s worktree lifecycle + 60s network) margin the constant's own
      // comment documents. This pins that margin exactly.
      expect(generationTurnTimeout).toBe(DEFAULT_GENERATION_TIMEOUT_MS + 120_000);

      timeoutSpy.mockRestore();
    });

    it("a plain (non-fresh) resolveGitStatus call keeps the default timeout, unlike its fresh:true sibling", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse(200, { isRepo: false, status: null })),
      );

      await client().resolveGitStatus("/x");
      const plainTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      timeoutSpy.mockClear();
      await client().resolveGitStatus("/x", { fresh: true });
      const freshTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

      expect(freshTimeout).toBeGreaterThan(plainTimeout);
      timeoutSpy.mockRestore();
    });
  });

  it("resolves a remote project's branches and worktrees via /internal/git-branches (issue #162)", async () => {
    const result = {
      branches: [{ name: "main", isCurrent: true }],
      worktrees: [{ path: "/x/y", branch: "main", isMain: true }],
    };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().resolveGitBranches("/x/y")).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branches?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  // Issue #442 — mirrors the public route's own `?detail=1` opt-in.
  it("appends &detail=1 to /internal/git-branches only when detail is truthy", async () => {
    const emptyResult = { branches: [], worktrees: [], remoteBranches: [] };
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, emptyResult)));
    await client().resolveGitBranches("/x/y", true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branches?cwd=%2Fx%2Fy&detail=1",
      expect.anything(),
    );

    fetchMock.mockClear();
    await client().resolveGitBranches("/x/y", false);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branches?cwd=%2Fx%2Fy",
      expect.anything(),
    );
  });

  it("runs the guarded checkout / create / rebase on the agent (issue #1672)", async () => {
    const result = { ok: false, reason: "dirty-tree" };
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, result)));
    await expect(client().resolveGitCheckout("/x/y", "feature")).resolves.toEqual(result);
    await expect(
      client().resolveGitBranchCreate("/x/y", "topic", "origin/main", true),
    ).resolves.toEqual(result);
    await expect(client().resolveGitRebase("/x/y", "origin/main")).resolves.toEqual(result);
    const calls = fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).body]);
    expect(calls).toEqual([
      [
        "http://example.invalid:1234/internal/git-checkout",
        JSON.stringify({ cwd: "/x/y", branch: "feature" }),
      ],
      [
        "http://example.invalid:1234/internal/git-branch-create",
        JSON.stringify({ cwd: "/x/y", name: "topic", startPoint: "origin/main", checkout: true }),
      ],
      [
        "http://example.invalid:1234/internal/git-rebase",
        JSON.stringify({ cwd: "/x/y", onto: "origin/main" }),
      ],
    ]);
  });

  it("deletes a remote branch via /internal/git-branch-delete (issue #442)", async () => {
    const result = { deleted: true };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().resolveDeleteBranch("/x/y", "feature", true)).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-branch-delete",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ cwd: "/x/y", name: "feature", force: true }),
      }),
    );
  });

  it("removes a remote listed worktree via /internal/git-worktree/remove-listed (issue #442)", async () => {
    const result = { removed: true };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(
      client().resolveRemoveListedWorktree("/x/y", "/x/y/.mullion-worktrees/foo", true),
    ).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/remove-listed",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          cwd: "/x/y",
          worktreePath: "/x/y/.mullion-worktrees/foo",
          force: true,
        }),
      }),
    );
  });

  it("prunes remote worktree metadata via /internal/git-worktree/prune-metadata (issue #442)", async () => {
    const result = { pruned: true };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().resolvePruneWorktreeMetadata("/x/y")).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/prune-metadata",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ cwd: "/x/y" }),
      }),
    );
  });

  it("checks out a remote dock-preview branch via /internal/git-worktree/checkout (issue #345)", async () => {
    const result = { path: "/x/y/.mullion-worktrees/dock-preview-main-abc123", branch: "main" };
    fetchMock.mockResolvedValue(jsonResponse(200, result));
    await expect(client().resolveCheckoutBranchWorktree("/x/y", "main")).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/checkout",
      expect.objectContaining({
        method: "POST",
        // #3620 — always asks for git's reason on a failure.
        body: JSON.stringify({ cwd: "/x/y", branch: "main", reportFailure: true }),
      }),
    );
  });

  it("returns null when a remote checkout fails for a git-level reason (issue #345)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, null));
    await expect(client().resolveCheckoutBranchWorktree("/x/y", "no-such-branch")).resolves.toBe(
      null,
    );
  });

  it("force-removes a remote dock-preview worktree via /internal/git-worktree/force-remove, unwrapping {removed} (issue #345)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { removed: true }));
    await expect(
      client().resolveRemoveWorktree("/x/y/.mullion-worktrees/foo", "/x/y"),
    ).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/force-remove",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          worktreePath: "/x/y/.mullion-worktrees/foo",
          parentCwd: "/x/y",
        }),
      }),
    );
  });

  it("syncs a remote dock-preview worktree via /internal/git-worktree/sync, unwrapping {synced} (issue #345)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { synced: false }));
    await expect(client().resolveSyncWorktree("/x/y/.mullion-worktrees/foo", "main")).resolves.toBe(
      false,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-worktree/sync",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ worktreePath: "/x/y/.mullion-worktrees/foo", branch: "main" }),
      }),
    );
  });

  it("resolves a remote session's diff stats via /internal/git-diff (issue #202)", async () => {
    const stats = { filesChanged: 2, insertions: 5, deletions: 1 };
    // { isRepo, stats } envelope, same "durable vs. transient" reasoning as
    // resolveGitStatus's own { isRepo, status } above.
    fetchMock.mockResolvedValue(jsonResponse(200, { isRepo: true, stats }));
    await expect(client().resolveGitDiffStats("/x/y")).resolves.toEqual({ isRepo: true, stats });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-diff?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  it("asks /internal/git-diff for a fresh read when the workflow-change gate needs one", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        isRepo: true,
        stats: { filesChanged: 0, insertions: 0, deletions: 0, workflowFiles: [] },
      }),
    );
    await client().resolveGitDiffStats("/x/y", "AUTO", { fresh: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-diff?cwd=%2Fx%2Fy&base=AUTO&fresh=1",
      expect.anything(),
    );
  });

  it("resolves a remote session's scrollback via /internal/sessions/:id/scrollback, decoding base64 back to a Buffer (Phase 4, #187)", async () => {
    const original = "hello scrollback";
    fetchMock.mockResolvedValue(
      jsonResponse(200, { b64: Buffer.from(original, "utf8").toString("base64") }),
    );
    const result = await client().sessions.scrollback("42");
    expect(Buffer.isBuffer(result)).toBe(true);
    expect(result.toString("utf8")).toBe(original);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/42/scrollback",
      expect.objectContaining({}),
    );
  });

  it("resolveTranscript asks the agent for one page and returns its result (issue #2268)", async () => {
    const page = { ok: true, entries: [], nextSeq: 1999, more: false };
    fetchMock.mockResolvedValue(jsonResponse(200, page));
    expect(
      await client().sessions.transcript("42", { afterSeq: 5, limit: 20, fullTools: true }),
    ).toEqual(page);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/42/transcript?afterSeq=5&limit=20&tools=1",
      expect.anything(),
    );
  });

  it("resolveRenderedScrollback asks the agent for mode=rendered and returns its text (issue #2112)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { text: "the screen" }));
    expect(await client().sessions.renderedScrollback("42")).toBe("the screen");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/42/scrollback?mode=rendered",
      expect.anything(),
    );
    fetchMock.mockResolvedValue(jsonResponse(200, {}));
    expect(await client().sessions.renderedScrollback("never-spawned")).toBe("");
  });

  it("resolveRenderedScrollback renders the raw bytes itself when an older agent ignores mode=rendered (issue #2112)", async () => {
    // A pre-#2112 agent has no querystring schema: it answers the raw {b64}.
    const raw = "\r\x1b[2K| thinking\r\x1b[2Kfinal answer\r\n";
    fetchMock.mockResolvedValue(
      jsonResponse(200, { b64: Buffer.from(raw, "utf8").toString("base64") }),
    );
    expect(await client().sessions.renderedScrollback("42")).toBe("final answer");
  });

  it("the old-agent fallback drops the leading terminal-mode preamble, so a live alt-screen session keeps its history (issue #2112)", async () => {
    // Exactly what a pre-#2112 agent's getScrollback() sends for a session that is
    // on the alternate screen with mouse tracking and bracketed paste on: the
    // preamble, then the ring (shell output, then the TUI entering the alt screen).
    const preamble = "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h";
    const shell = Array.from({ length: 60 }, (_, i) => `shell line ${i}`).join("\r\n");
    const ring = `${shell}\r\n\x1b[?1049h\x1b[HTUI screen\r\n`;
    fetchMock.mockResolvedValue(
      jsonResponse(200, { b64: Buffer.from(preamble + ring, "utf8").toString("base64") }),
    );
    const text = await client().sessions.renderedScrollback("42");
    expect(text).toContain("shell line 0");
    expect(text).toContain("shell line 59");
    expect(text.endsWith("TUI screen")).toBe(true);
  });

  it("resolves an empty Buffer for a session id the agent has never tracked", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { b64: "" }));
    const result = await client().sessions.scrollback("never-spawned");
    expect(Buffer.isBuffer(result)).toBe(true);
    expect(result.length).toBe(0);
  });

  it("throws HostUnreachableError on a network failure", async () => {
    fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
    const err = await client()
      .config.discover()
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostUnreachableError);
    // An ordinary failure must NOT be reported as a guard block, or the
    // distinction is worthless.
    expect((err as UnreachableError).ssrfBlocked).toBeNull();
  });

  it("throws HostUnreachableError (not HostRequestError) on a 5xx response", async () => {
    fetchMock.mockResolvedValue(new Response("oops", { status: 503 }));
    await expect(client().config.discover()).rejects.toThrow(HostUnreachableError);
  });

  it("throws HostRequestError, carrying the status, on a 4xx response (Hermes review, PR #34)", async () => {
    fetchMock.mockResolvedValue(new Response("cwd not in roots", { status: 400 }));
    const err = await client()
      .config.actions("/x")
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect(err).not.toBeInstanceOf(HostUnreachableError);
    expect((err as RequestError).statusCode).toBe(400);
  });

  it("returns undefined for a 204 response without attempting to parse a body", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(client().sessions.terminate("1")).resolves.toBeUndefined();
  });

  it("posts a review-gate decision to /internal/sessions/:id/review-gate and returns its ok flag (issue #178)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
    await expect(
      client().sessions.reviewGate("1", undefined, "denied", "looks unsafe"),
    ).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/1/review-gate",
      expect.objectContaining({
        method: "POST",
        // gateId omitted entirely (JSON.stringify drops an undefined value)
        // when none is given — same "resolves the oldest pending gate"
        // fallback contract as the primary's own /api/sessions/:id/review-gate
        // route (issue: correlate concurrent permission gates).
        body: JSON.stringify({ decision: "denied", reason: "looks unsafe" }),
      }),
    );
  });

  it("posts an explicit gateId when given (issue: correlate concurrent permission gates)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
    await expect(client().sessions.reviewGate("1", "gate-42", "approved")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/1/review-gate",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ decision: "approved", reason: undefined, gateId: "gate-42" }),
      }),
    );
  });

  it("resolveReviewGate returns false when the agent reports nothing was pending", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: false }));
    await expect(client().sessions.reviewGate("1", undefined, "approved")).resolves.toBe(false);
  });

  it("posts an attention ack to /internal/sessions/:id/attention/ack and returns its ok flag (issue #1472)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));
    await expect(client().sessions.acknowledgeAttention("1")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/1/attention/ack",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("acknowledgeAttention returns false when the agent reports nothing to acknowledge (issue #1472)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: false }));
    await expect(client().sessions.acknowledgeAttention("1")).resolves.toBe(false);
  });

  it("acknowledgeAttention throws HostRequestError on a 404 from an agent that predates this route (version skew, issue #1472)", async () => {
    fetchMock.mockResolvedValue(new Response("Not Found", { status: 404 }));
    const err = await client()
      .sessions.acknowledgeAttention("1")
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as RequestError).statusCode).toBe(404);
  });

  it("posts a prompt to /internal/sessions/:id/prompt and returns the output offset (issue #1951)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { outputOffset: 42 }));
    await expect(client().sessions.prompt("7", { text: "hi", submit: true })).resolves.toEqual({
      outputOffset: 42,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/7/prompt",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ text: "hi", submit: true }),
      }),
    );
  });

  it("resolvePrompt surfaces the agent's 422 refusal body as a HostRequestError (issue #1951)", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ status: 501, error: "no framing" }), { status: 422 }),
    );
    const err = await client()
      .sessions.prompt("7", { text: "hi", submit: true })
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as RequestError).statusCode).toBe(422);
    expect(JSON.parse((err as RequestError).body)).toEqual({
      status: 501,
      error: "no framing",
    });
  });

  it("posts a bounded output wait to /internal/sessions/:id/wait-output (issue #1951)", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { matched: false, timedOut: true, outputOffset: 9 }),
    );
    await expect(
      client().sessions.waitOutput("7", {
        match: "OK",
        regex: false,
        timeoutMs: 1000,
        afterOffset: 3,
      }),
    ).resolves.toEqual({ matched: false, timedOut: true, outputOffset: 9 });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/sessions/7/wait-output",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ match: "OK", regex: false, timeoutMs: 1000, afterOffset: 3 }),
      }),
    );
  });

  it("resolveWaitOutput throws HostRequestError on a 404 from an agent that predates the route (version skew, issue #1951)", async () => {
    fetchMock.mockResolvedValue(new Response("Not Found", { status: 404 }));
    const err = await client()
      .sessions.waitOutput("7", { match: "OK", regex: false, timeoutMs: 1000 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as RequestError).statusCode).toBe(404);
  });

  it("PUTs the roots to /internal/projects-roots and returns the agent's fresh config (issue #1951)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { projectsRoots: ["/a"] }));
    await expect(client().config.setProjectsRoots(["/a"])).resolves.toEqual({
      projectsRoots: ["/a"],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/projects-roots",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ roots: ["/a"] }) }),
    );
  });

  it("config.setProjectsRoots sends null to remove the override, and surfaces a 422 body (issue #1951)", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    await client().config.setProjectsRoots(null);
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ body: JSON.stringify({ roots: null }) }),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 400, error: "nope" }), { status: 422 }),
    );
    const err = await client()
      .config.setProjectsRoots(["/x"])
      .catch((e) => e);
    expect(err).toBeInstanceOf(HostRequestError);
    expect(JSON.parse((err as RequestError).body)).toEqual({ status: 400, error: "nope" });
  });

  it("bypasses fetch entirely for an empty ids array", async () => {
    await expect(client().sessions.liveStatus([], 1000)).resolves.toEqual({});
    await expect(client().sessions.liveness([])).resolves.toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("caches bulkLiveStatus for the same id set within the TTL window", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { "1": null }));
    const c = client();
    await c.sessions.liveStatus(["1"], 1000);
    await c.sessions.liveStatus(["1"], 1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not reuse the cache for a different idleThresholdMs", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { "1": null })));
    const c = client();
    await c.sessions.liveStatus(["1"], 1000);
    await c.sessions.liveStatus(["1"], 2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("dedupes concurrent in-flight bulkLiveStatus calls for the same key (Hermes review, PR #34)", async () => {
    let resolveFetch: (res: Response) => void = () => {};
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const c = client();

    const p1 = c.sessions.liveStatus(["1", "2"], 1000);
    const p2 = c.sessions.liveStatus(["2", "1"], 1000); // same key regardless of id order
    resolveFetch(jsonResponse(200, { "1": null, "2": null }));

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1).toEqual({ "1": null, "2": null });
    expect(r2).toEqual({ "1": null, "2": null });
  });

  describe("bulkLiveStatus against a host that does not answer (#2255)", () => {
    afterEach(() => vi.useRealTimers());

    const refuse = () => Promise.reject(new TypeError("fetch failed"));

    it("fails immediately, without another request, while the host is down", async () => {
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      await expect(c.sessions.liveStatus(["2"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("probes once in the background per cooldown and recovers when the host answers", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      // Cooldown over: the read still fails fast, but one probe goes out. Two
      // reads in the same tick must not fire two probes.
      vi.advanceTimersByTime(10_001);
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { "1": null })));
      const first = c.sessions.liveStatus(["1"], 1000);
      const second = c.sessions.liveStatus(["1"], 1000);
      await expect(first).rejects.toBeInstanceOf(HostUnreachableError);
      await expect(second).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // The probe succeeded, so the next read is served normally.
      await vi.advanceTimersByTimeAsync(0);
      await expect(c.sessions.liveStatus(["1"], 1000)).resolves.toEqual({ "1": null });
    });

    it("stays down, and waits another cooldown, when the probe fails too", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      vi.advanceTimersByTime(10_001);
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("a slow-but-alive host (answers in 3 s) recovers instead of failing every probe", async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      vi.advanceTimersByTime(10_001);
      fetchMock.mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => resolve(jsonResponse(200, { "1": null })), 3_000);
          }),
      );
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      await vi.advanceTimersByTimeAsync(3_000);
      await expect(c.sessions.liveStatus(["1"], 1000)).resolves.toEqual({ "1": null });
    });

    it("a successful fresh read clears the down marker", async () => {
      fetchMock.mockImplementation(refuse);
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostUnreachableError);

      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(200, { "1": null })));
      await c.sessions.liveStatus(["1"], 1000, undefined, { fresh: true });

      await expect(c.sessions.liveStatus(["1"], 1000)).resolves.toEqual({ "1": null });
    });

    it("does not treat a host that answers with an error as down", async () => {
      fetchMock.mockImplementation(() => Promise.resolve(new Response("{}", { status: 429 })));
      const c = client();
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostRequestError);
      await expect(c.sessions.liveStatus(["1"], 1000)).rejects.toBeInstanceOf(HostRequestError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it("bypasses the cache for a fresh bulkLiveStatus, and leaves the cache alone (#1962)", async () => {
    let n = 0;
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { "1": { n: (n += 1) } })),
    );
    const c = client();
    const first = await c.sessions.liveStatus(["1"], 1000);
    // Within the TTL a plain read is served from the cache...
    expect(await c.sessions.liveStatus(["1"], 1000)).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // ...a fresh one always asks the host...
    const fresh = await c.sessions.liveStatus(["1"], 1000, undefined, { fresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fresh).not.toBe(first);
    // ...but does not displace what the dashboard's list poll cached.
    expect(await c.sessions.liveStatus(["1"], 1000)).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not share an in-flight bulkLiveStatus with a fresh one (#1962)", async () => {
    const resolvers: Array<(res: Response) => void> = [];
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const c = client();
    const stale = c.sessions.liveStatus(["1"], 1000);
    const fresh = c.sessions.liveStatus(["1"], 1000, undefined, { fresh: true });
    // The fresh read is its own request: it could otherwise be handed an
    // answer that was already on the wire before the prompt it follows.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolvers[0](jsonResponse(200, { "1": null }));
    resolvers[1](jsonResponse(200, { "1": null }));
    await Promise.all([stale, fresh]);
  });

  it("uploads a raw image body to /internal/uploads with cwd/mime as query params (issue #68)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { path: "/remote/cwd/.mullion-uploads/x.png" }));
    const buffer = Buffer.from("fake png bytes");

    await expect(
      client().sessions.uploadImage("/remote/cwd", buffer, "image/png"),
    ).resolves.toEqual({
      path: "/remote/cwd/.mullion-uploads/x.png",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/uploads?cwd=%2Fremote%2Fcwd&mime=image%2Fpng",
      expect.objectContaining({
        method: "POST",
        body: buffer,
        headers: expect.objectContaining({
          "content-type": "image/png",
        }),
      }),
    );
  });

  it("uploads a generic file to /internal/uploads with cwd/name as query params and an octet-stream body", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { path: "/remote/cwd/.mullion-uploads/u/My_Doc.pdf" }),
    );
    const buffer = Buffer.from("pdf bytes");

    await expect(
      client().sessions.uploadFile("/remote/cwd", buffer, "My Doc.pdf"),
    ).resolves.toEqual({
      path: "/remote/cwd/.mullion-uploads/u/My_Doc.pdf",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/uploads?cwd=%2Fremote%2Fcwd&name=My+Doc.pdf",
      expect.objectContaining({
        method: "POST",
        body: buffer,
        headers: expect.objectContaining({
          "content-type": "application/octet-stream",
        }),
      }),
    );
  });

  it("gives uploadImage a longer timeout than an ordinary request (issue #68 — up to 25 MiB over a WAN link)", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { path: "/x/.mullion-uploads/y.png" })),
    );

    await client().sessions.uploadImage("/x", Buffer.from("a"), "image/png");
    const uploadTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

    timeoutSpy.mockClear();
    await client().config.discover();
    const defaultTimeout = timeoutSpy.mock.calls.at(-1)?.[0] as number;

    expect(uploadTimeout).toBeGreaterThan(defaultTimeout);
    timeoutSpy.mockRestore();
  });

  it("ping returns true for a reachable agent and false on failure, without throwing", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect(await client().ping()).toBe(true);

    fetchMock.mockRejectedValueOnce(new Error("refused"));
    expect(await client().ping()).toBe(false);
  });

  // `git fsck`, which has a 30s budget of its own (git-doctor.ts's
  // GIT_TIMEOUT_MS), so the proxy's default 5s would abandon the request
  // while the agent is still working and report a perfectly healthy host as
  // unreachable. The call carries its own budget for exactly that reason.
  describe("resolveGitHealth (issue #1851)", () => {
    it("asks the agent for the clone's health, with a budget that outlives its fsck", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          gitDir: "/x/.git",
          zeroByteObjects: [],
          otherZeroByteFiles: [],
          fsckErrors: [],
          healthy: true,
          timedOut: false,
        }),
      );
      try {
        const health = await client().resolveGitHealth("/x/y");
        expect(health.healthy).toBe(true);
        expect(health.timedOut).toBe(false);
        expect(fetchMock.mock.calls[0][0]).toBe(
          "http://example.invalid:1234/internal/git-health?cwd=%2Fx%2Fy",
        );
        // Comfortably above the 30s the agent's own fsck may take, and above
        // the 5s default this call would otherwise have inherited.
        expect(timeoutSpy).toHaveBeenLastCalledWith(75_000);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it("surfaces an agent that REJECTED the request as a HostRequestError, not an unreachable host", async () => {
      fetchMock.mockResolvedValue(jsonResponse(404, "no such route"));
      await expect(client().resolveGitHealth("/x/y")).rejects.toBeInstanceOf(HostRequestError);
    });
  });

  // Issue #1896 — the clone REPAIR on the agent that hosts the clone, and
  // the read-only plan of what it would do.
  describe("resolveGitRepair (issue #1896)", () => {
    it("asks the agent for the plan, without confirming anything", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          gitDir: "/x/.git",
          quarantine: ["abc"],
          willFetch: true,
          indexesToRebuild: ["/x/y"],
          indexesToSkip: [],
          actionable: true,
        }),
      );
      try {
        const plan = await client().resolveGitRepair("/x/y");
        expect((plan as { actionable: boolean }).actionable).toBe(true);
        expect(fetchMock.mock.calls[0][0]).toBe("http://example.invalid:1234/internal/git-repair");
        const [, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
        expect(init.method).toBe("POST");
        expect(JSON.parse(init.body)).toEqual({ cwd: "/x/y", confirm: false });
        // The repair does more than the check — quarantine, a fetch, the
        // index rebuild and a second fsck — so it needs a bigger budget than
        // even the check's 75s.
        expect(timeoutSpy).toHaveBeenLastCalledWith(180_000);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it("confirms the repair when asked to", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          gitDir: "/x/.git",
          zeroByteObjects: [],
          otherZeroByteFiles: [],
          fsckErrors: [],
          healthy: true,
          timedOut: false,
          quarantine: "/x/.git/gc-quarantine-1",
          quarantined: ["abc"],
          recovered: [],
          unrecovered: [],
          refsRestored: true,
          indexesRebuilt: ["/x/y"],
          indexesSkipped: [],
          whole: true,
        }),
      );
      const outcome = await client().resolveGitRepair("/x/y", { confirm: true });
      expect((outcome as { whole: boolean }).whole).toBe(true);
      const [, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
      expect(JSON.parse(init.body)).toEqual({ cwd: "/x/y", confirm: true });
    });

    it("surfaces an agent that REJECTED the repair as a HostRequestError", async () => {
      fetchMock.mockResolvedValue(jsonResponse(404, "no such route"));
      await expect(client().resolveGitRepair("/x/y", { confirm: true })).rejects.toBeInstanceOf(
        HostRequestError,
      );
    });
  });
});

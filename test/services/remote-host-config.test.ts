import { describe, it, expect, vi } from "vitest";
import {
  client,
  fetchMock,
  jsonResponse,
  useRemoteHostClientFetch,
} from "../helpers/remote-host-client-harness.js";

// RemoteHostClient's config facet (remote-host-config.ts), reached through the
// client; split out of remote-host-client.test.ts (#3705).
vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestViaChannel: (await import("../helpers/remote-host-channel-mock.js")).requestViaChannelMock,
}));

const { HostUnreachableError, HostRequestError, overrideDefaultRequestTimeoutForTests } =
  await import("../../src/services/remote-host-client.js");

// The destructuring above shadows the class names with plain consts, so the
// INSTANCE types have to be spelled out for the `as` casts below.
type RequestError = InstanceType<typeof HostRequestError>;

describe("RemoteHostClient", () => {
  useRemoteHostClientFetch();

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
    await expect(client().git.githubRepo("/x/y")).resolves.toEqual({ owner: "o", repo: "r" });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/github-repo?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
  });

  it("resolves null when the agent finds no github.com remote", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, null));
    await expect(client().git.githubRepo("/x/y")).resolves.toBeNull();
  });

  it("resolves a remote project's current branch via /internal/git-branch (issue #96)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, "main"));
    await expect(client().git.branch("/x/y")).resolves.toBe("main");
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
    await expect(client().git.status("/x/y")).resolves.toEqual({ isRepo: true, status });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://example.invalid:1234/internal/git-status?cwd=%2Fx%2Fy",
      expect.objectContaining({}),
    );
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
});

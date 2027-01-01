import { describe, it, expect, vi, afterAll, beforeAll, afterEach } from "vitest";
import type * as UpdateChecker from "../../src/services/update-checker.js";
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { seedHostResponse } from "../helpers/hosts.js";

vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("../../src/services/update-checker.js", async (importActual) => ({
  ...(await importActual<typeof UpdateChecker>()),
  resolveReleaseByTag: vi.fn(async () => ({
    assetUrl: "https://example.invalid/asset.tgz",
    checksumUrl: "https://example.invalid/asset.sha256",
  })),
}));

const { buildApp } = await import("../../src/app.js");
const clientModule = await import("../../src/services/remote-host-client.js");
const { hostUpdateTimings } = await import("../../src/services/host-update-run.js");

// A mutation whose connection dropped after the request was sent may have run.
// Each route below used to report that as "Host X is unreachable", which invites
// a blind retry of something that already landed (#2723). They must all say the
// request MAY HAVE BEEN DELIVERED, and say it once.
const MAY = /MAY HAVE BEEN DELIVERED/g;
const mayCount = (message: string) => (message.match(MAY) ?? []).length;

describe("remote mutations that lose the connection mid-request", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let hostId: string;
  let projectId: number;
  const unknown = () => new clientModule.HostOutcomeUnknownError(hostId, new Error("link dropped"));

  beforeAll(async () => {
    app = await buildApp();
    const host = await seedHostResponse(app, {
      name: "unknown-outcome-host",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    hostId = host.json().id;
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "remote-unknown-outcome", cwd: "/x", hostId },
    });
    projectId = project.json().id;
  });

  afterAll(async () => {
    await app?.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // `method` may name a facet's method ("config.writeAgentRule").
  function stubClient(method: string) {
    const [facet, name] = method.includes(".") ? method.split(".") : [undefined, method];
    const stub = { [name]: vi.fn().mockRejectedValue(unknown()) };
    vi.spyOn(clientModule, "getRemoteHostClient").mockReturnValue(
      (facet ? { [facet]: stub } : stub) as never,
    );
  }

  it("git branch delete says so exactly once, through the backend's typed error", async () => {
    stubClient("git.deleteBranch");
    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/git-branch-delete`,
      payload: { name: "feature" },
    });
    expect(res.statusCode).toBe(503);
    expect(mayCount(res.json().message)).toBe(1);
    // The transport detail rides along; the error's own sentence is not repeated.
    expect(res.json().message).toContain("link dropped");
    expect(res.json().message).not.toMatch(/lost the outbound connection/);
  });

  it("git pull says so exactly once", async () => {
    stubClient("git.pull");
    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/git-pull`,
    });
    expect(res.statusCode).toBe(503);
    expect(mayCount(res.json().message)).toBe(1);
  });

  it("git fetch reports an unknown outcome, not 'unreachable'", async () => {
    stubClient("git.fetch");
    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/git-fetch`,
    });
    expect(res.statusCode).toBe(503);
    expect(mayCount(res.json().message)).toBe(1);
    expect(res.json().message).not.toMatch(/is unreachable/);
  });

  it("worktree metadata prune reports an unknown outcome, not 'unreachable'", async () => {
    stubClient("git.pruneWorktreeMetadata");
    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/git-worktree-prune`,
    });
    expect(res.statusCode).toBe(503);
    expect(mayCount(res.json().message)).toBe(1);
  });

  it("writing an agent rule reports an unknown outcome as 502, not 'unreachable'", async () => {
    stubClient("config.writeAgentRule");
    const res = await app.inject({
      method: "PUT",
      url: `/api/projects/${projectId}/agent-rules/claude-code:project`,
      payload: { content: "rule" },
    });
    expect(res.statusCode).toBe(502);
    expect(mayCount(res.json().message)).toBe(1);
  });

  it("deleting an agent rule reports an unknown outcome", async () => {
    stubClient("config.deleteAgentRule");
    const res = await app.inject({
      method: "DELETE",
      url: `/api/projects/${projectId}/agent-rules/claude-code:project`,
    });
    expect(res.statusCode).toBe(502);
    expect(mayCount(res.json().message)).toBe(1);
  });

  it("writing the dock config reports an unknown outcome", async () => {
    stubClient("config.writeDockConfig");
    const res = await app.inject({
      method: "PUT",
      url: `/api/projects/${projectId}/dock/config`,
      payload: { controls: [] },
    });
    expect(res.statusCode).toBe(502);
    expect(mayCount(res.json().message)).toBe(1);
  });

  it("toggling a skill reports an unknown outcome", async () => {
    stubClient("config.writeSkillEnabled");
    const res = await app.inject({
      method: "PUT",
      url: `/api/projects/${projectId}/skills`,
      payload: { agent: "claude-code", name: "some-skill", enabled: true },
    });
    expect(res.statusCode).toBe(502);
    expect(mayCount(res.json().message)).toBe(1);
  });

  it("changing the host's project roots reports an unknown outcome", async () => {
    stubClient("config.setProjectsRoots");
    const res = await app.inject({
      method: "PUT",
      url: `/api/hosts/${hostId}/config/projects-roots`,
      payload: { roots: ["/srv/projects"] },
    });
    expect(res.statusCode).toBe(502);
    expect(mayCount(res.json().message)).toBe(1);
  });

  it("applying an update with an unknown outcome waits for the agent: it may be installing", async () => {
    const read = vi.fn().mockResolvedValue({ version: "0.0.1" });
    vi.spyOn(clientModule, "getRemoteHostClient").mockReturnValue({
      config: {
        read,
        updateStatus: vi.fn().mockResolvedValue({ phase: "idle" }),
        applyUpdate: vi.fn().mockRejectedValue(unknown()),
      },
    } as never);
    const warn = vi.spyOn(app.log, "warn");
    const { restartPollMs } = hostUpdateTimings;
    hostUpdateTimings.restartPollMs = 10;
    const runNow = async () =>
      (await app.inject({ method: "GET", url: "/api/hosts" }))
        .json<{ id: string; update?: { run?: { phase: string } } }[]>()
        .find((host) => host.id === hostId)?.update?.run;

    const res = await app.inject({ method: "POST", url: `/api/hosts/${hostId}/update/apply` });

    expect(res.statusCode).toBe(202);
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ hostId }),
        "host update: the apply request's outcome is unknown",
      ),
    );
    expect(await runNow()).toMatchObject({ phase: "updating", error: null });
    // It installed after all; the run also has to end before the next test.
    read.mockResolvedValue({ version: res.json().version });
    await vi.waitFor(async () => expect((await runNow())?.phase).toBe("done"), 10_000);
    hostUpdateTimings.restartPollMs = restartPollMs;
  });

  it("the update's version pre-check is a read: losing it is plain 'unreachable'", async () => {
    vi.spyOn(clientModule, "getRemoteHostClient").mockReturnValue({
      config: {
        read: vi
          .fn()
          .mockRejectedValue(
            new clientModule.HostUnreachableError(hostId, new Error("ECONNREFUSED")),
          ),
      },
    } as never);
    const res = await app.inject({ method: "POST", url: `/api/hosts/${hostId}/update/apply` });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toMatch(/is unreachable/);
  });

  it("a plain unreachable host still reads 'unreachable', never an unknown outcome", async () => {
    vi.spyOn(clientModule, "getRemoteHostClient").mockReturnValue({
      config: {
        writeAgentRule: vi
          .fn()
          .mockRejectedValue(
            new clientModule.HostUnreachableError(hostId, new Error("ECONNREFUSED")),
          ),
      },
    } as never);
    const res = await app.inject({
      method: "PUT",
      url: `/api/projects/${projectId}/agent-rules/claude-code:project`,
      payload: { content: "rule" },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toMatch(/is unreachable/);
    expect(mayCount(res.json().message)).toBe(0);
  });
});

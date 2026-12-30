import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";
import { eq, ne } from "drizzle-orm";
import { hosts, projects, sessions } from "../../src/db/schema.js";
import { seedHostResponse } from "../helpers/hosts.js";
import { POST } from "../helpers/inject.js";

// Never lets a real systemd-run fire (#1137): node-pty and node:child_process's
// spawn are faked, and every resolveBackend() call is replaced with a fake
// backend that records WHICH host it was asked for.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const { buildApp } = await import("../../src/app.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { createSessionRecord } = await import("../../src/services/session-lifecycle.js");
const { detectedClis } = await import("../helpers/detected-clis.js");
const { HostRequestError } = await import("../../src/services/remote-host-errors.js");

// Issue #1951 — a caller can NAME the host (or platform) a session runs on.
// Unlike automatic placement, a target is a hard requirement: when nothing
// eligible matches it is refused, never silently sent to the project's host.

const LOCAL_CWD = "/tmp/proj";
const REMOTE_CWD = "/Users/dev/proj";
const WT = "/Users/dev/proj/.mullion-worktrees/session-1";

describe("launcher host target: placement:auto and targetHostId (issue #2237)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  // test/setup.ts gives this file its own temporary database.
  beforeAll(async () => {
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    app.db.delete(sessions).run();
    app.db.delete(projects).run();
    app.db.delete(hosts).where(ne(hosts.id, "local")).run();
  });

  function fakeBackend() {
    const asked: string[] = [];
    return {
      asked,
      createWorktree: vi.fn(async () => ({ created: true, path: WT, branch: "mullion/child-x" })),
      removeWorktree: vi.fn().mockResolvedValue(true),
      deleteBranch: vi.fn().mockResolvedValue({ deleted: true }),
      terminate: vi.fn().mockResolvedValue(undefined),
      stashSeed: vi.fn().mockResolvedValue(undefined),
      spawn: vi.fn().mockResolvedValue({}),
      // A dock preview checks out an EXISTING branch, detached.
      checkoutBranchWorktree: vi.fn(async () => ({ path: WT })),
    };
  }

  /**
   * A PINNED project (the default — the point is that a target works
   * regardless of the placement mode) and a Mac agent host that is online,
   * with a capacity reading, and — unless `mapped: false` — mapped for it.
   */
  async function setup(options: { mapped?: boolean; platform?: string } = {}) {
    const project = await POST(app, "/api/projects", {
      allowDuplicate: true,
      createDir: true,
      name: `p-${Math.random()}`,
      cwd: LOCAL_CWD,
    });
    const projectId = project.json().id as number;

    const hostRes = await seedHostResponse(app, {
      name: "mac-agent",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const hostId = hostRes.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(hostId);
    app.hostCapacityTracker?.record(hostId, {
      platform: options.platform ?? "darwin",
      logicalCores: 8,
      loadAverage1m: 0.2,
      memory: { totalBytes: 1000, freeBytes: 500 },
      sessions: { tracked: 0, alive: 0 },
    });
    if (options.mapped !== false) {
      app.db
        .update(projects)
        .set({ hostCwds: JSON.stringify({ [hostId]: REMOTE_CWD }) })
        .where(eq(projects.id, projectId))
        .run();
    }

    const backend = fakeBackend();
    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation(((
      _app: unknown,
      hostIdArg: string,
    ) => {
      backend.asked.push(`host:${hostIdArg}`);
      return backend as unknown as ReturnType<typeof sessionBackendModule.resolveBackend>;
    }) as unknown as typeof sessionBackendModule.resolveBackend);

    return { projectId, hostId, backend };
  }

  it("POST placement:auto applies Auto to one launch and leaves the project's stored mode alone (issue #2237)", async () => {
    const { projectId } = await setup();
    const res = await POST(app, "/api/sessions", { projectId, command: "bash", placement: "auto" });
    expect(res.statusCode).toBe(201);
    expect(res.json().placementReason).not.toMatch(/^pinned to/);
    const [project] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();
    expect(project.placement).toBe("pinned");
  });

  it("POST placement:auto is mutually exclusive with targetHostId/targetPlatform (issue #2237)", async () => {
    const { projectId, hostId } = await setup();
    for (const extra of [{ targetHostId: hostId }, { targetPlatform: "darwin" }]) {
      const res = await POST(app, "/api/sessions", {
        projectId,
        command: "bash",
        placement: "auto",
        ...extra,
      });
      expect(res.statusCode).toBe(400);
    }
    expect(app.db.select().from(sessions).all()).toHaveLength(0);
  });

  it("placement:auto is refused alongside an explicit hostId (issue #2237)", async () => {
    const { projectId, hostId } = await setup();
    const res = await createSessionRecord(app, {
      projectId,
      command: "bash",
      placement: "auto",
      hostId,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("invalid-options");
  });

  // #4885 — the refusal the launcher's "Check again" reads.
  it("names the host the caller named, with a code, and launches once the CLI is there (#4885)", async () => {
    const { projectId, hostId } = await setup();
    app.hostAgentTracker?.recordClis(hostId, detectedClis(["claude"]), Date.UTC(2026, 0, 2, 3, 4));
    const body = { projectId, command: "mcode", targetHostId: hostId };

    const refused = await POST(app, "/api/sessions", body);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "agent_cli_missing", hostId, cli: "mcode" });
    expect(refused.json().message).toBe(
      "no eligible host matches host mac-agent " +
        "(host mac-agent has no mcode CLI, last checked 2026-01-02T03:04:00Z)",
    );

    // A program named by path does not have to be on the host's PATH.
    const byPath = { ...body, command: "/opt/x/mcode" };
    expect((await POST(app, "/api/sessions", byPath)).statusCode).toBe(201);

    app.hostAgentTracker?.recordClis(hostId, detectedClis(["claude", "mcode"]));
    expect((await POST(app, "/api/sessions", body)).statusCode).toBe(201);
  });

  it("says nothing about which host lacks the CLI to a platform target (#4885)", async () => {
    const { projectId, hostId } = await setup();
    app.hostAgentTracker?.recordClis(hostId, detectedClis(["claude"]));
    const res = await POST(app, "/api/sessions", {
      projectId,
      command: "mcode",
      targetPlatform: "darwin",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(
      "no eligible host matches platform darwin (a matching host has no mcode CLI)",
    );
    expect(res.json()).not.toHaveProperty("code");
    expect(res.json()).not.toHaveProperty("hostId");
    expect(res.body).not.toContain(hostId);
    expect(res.body).not.toContain("mac-agent");
  });

  // #2857 — a session placed on a remote host is answered by that agent, so the
  // creating dashboard's palette has to ride the spawn the primary sends it.
  it("forwards the creating dashboard's palette in a remote-placed session's spawn (#2857)", async () => {
    const { projectId, hostId, backend } = await setup();
    const palette = { foreground: "#1d1d1d", background: "#f2f2f2", cursor: "#1d1d1d" };
    const res = await POST(app, "/api/sessions", {
      projectId,
      command: "bash",
      targetHostId: hostId,
      palette,
    });
    expect(res.statusCode).toBe(201);
    expect(backend.spawn).toHaveBeenCalledWith(expect.objectContaining({ palette }));
  });

  it("sends no palette in the spawn when the request carried none (#2857)", async () => {
    const { projectId, hostId, backend } = await setup();
    await POST(app, "/api/sessions", { projectId, command: "bash", targetHostId: hostId });
    // The wire shape (what the agent receives), not whether the key is present.
    const body = JSON.parse(JSON.stringify(backend.spawn.mock.calls[0]![0]));
    expect(body).not.toHaveProperty("palette");
  });

  // #3557 — a Dock start on a Mac agent whose launch failed THERE: the
  // host's own reason reaches the caller (and the row is rolled back), rather
  // than a bare "Failed to spawn session on host".
  it("a launch the target host refuses answers 502 with the host's reason (#3557)", async () => {
    const { projectId, hostId, backend } = await setup();
    backend.spawn.mockRejectedValue(
      new HostRequestError(
        hostId,
        422,
        JSON.stringify({ message: "master bootstrap failed: cwd does not exist: /home/x/proj" }),
      ),
    );
    const res = await POST(app, "/api/sessions", {
      projectId,
      command: "make dev",
      kind: "dock",
      dockControlId: "dev",
      targetHostId: hostId,
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe(
      "mac-agent: master bootstrap failed: cwd does not exist: /home/x/proj",
    );
    expect(app.db.select().from(sessions).all()).toEqual([]);
  });

  // #2212 — the model goes to the agent, which refuses one its host lacks.
  it("sends an opencode model to the agent and passes its refusal to the caller (#2212)", async () => {
    const { projectId, hostId, backend } = await setup();
    const model = "minimax-coding-plan/MiniMax-M2.5";
    const refusal = `this host's opencode does not have the model "${model}"`;
    backend.spawn.mockRejectedValue(
      new HostRequestError(hostId, 422, JSON.stringify({ message: refusal })),
    );
    const res = await POST(app, "/api/sessions", {
      projectId,
      command: "opencode",
      model,
      targetHostId: hostId,
    });
    expect(backend.spawn).toHaveBeenCalledWith(expect.objectContaining({ model }));
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe(`mac-agent: ${refusal}`);
    expect(app.db.select().from(sessions).all()).toEqual([]);
  });

  it("a launch that fails for another reason still names it (#3557)", async () => {
    const { projectId, hostId, backend } = await setup();
    backend.spawn.mockRejectedValue(new Error("dtach is not installed"));
    const res = await POST(app, "/api/sessions", {
      projectId,
      command: "bash",
      targetHostId: hostId,
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe("dtach is not installed");
  });

  it("POST targetHostId for a host with no path for the project is a 409 (issue #2237)", async () => {
    const { projectId, hostId } = await setup({ mapped: false });
    const res = await POST(app, "/api/sessions", {
      projectId,
      command: "bash",
      targetHostId: hostId,
    });
    expect(res.statusCode).toBe(409);
  });

  it("an auto project's explicit own-host targetHostId lands on that host (issue #2237)", async () => {
    const { projectId } = await setup();
    app.db.update(projects).set({ placement: "auto" }).where(eq(projects.id, projectId)).run();
    const res = await POST(app, "/api/sessions", {
      projectId,
      command: "bash",
      targetHostId: "local",
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().hostId).toBe("local");
  });

  it("an absent placement uses project.placement; a pinned project never auto-places (issue #2250)", async () => {
    const { projectId } = await setup();
    const res = await POST(app, "/api/sessions", { projectId, command: "bash" });
    expect(res.statusCode).toBe(201);
    expect(res.json().hostId).toBe("local");
    expect(res.json().placementReason).toMatch(/^pinned to/);

    // The other direction: the same absent placement on an auto project falls
    // through to project.placement, so it is not pinned.
    const other = await setup();
    app.db
      .update(projects)
      .set({ placement: "auto" })
      .where(eq(projects.id, other.projectId))
      .run();
    const auto = await POST(app, "/api/sessions", { projectId: other.projectId, command: "bash" });
    expect(auto.statusCode).toBe(201);
    expect(auto.json().placementReason).not.toMatch(/^pinned to/);
  });
});

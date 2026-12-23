import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";
import { eq, ne } from "drizzle-orm";
import { hosts, projects, sessions } from "../../src/db/schema.js";
import { seedHostResponse } from "../helpers/hosts.js";

// Never lets a real systemd-run fire (#1137).
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { previewPlacement, resolveTargetHost, parsePlacementConstraints } =
  await import("../../src/services/placement.js");
const projectOrigin = await import("../../src/services/project-origin.js");
const { preProvisionTargets } = await import("../../src/services/pre-provision.js");

// Issue #4209 — a project's `hosts` allow-list.

const tmpDb = path.join(os.tmpdir(), `placement-host-list-${process.pid}.db`);
const LOCAL_CWD = "/tmp/host-list-proj";
const REMOTE_CWD = "/remote/host-list-proj";

describe("a project's allowed hosts (issue #4209)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    app.db.delete(sessions).run();
    app.db.delete(projects).run();
    app.db.delete(hosts).where(ne(hosts.id, "local")).run();
  });

  async function addHost(load = 0.2, role?: "burst") {
    const res = await seedHostResponse(app, {
      name: `h-${Math.random()}`,
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const id = res.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(id);
    app.hostCapacityTracker?.record(id, {
      platform: "linux",
      logicalCores: 8,
      loadAverage1m: load,
      memory: { totalBytes: 1000, freeBytes: 500 },
      sessions: { tracked: 0, alive: 0 },
    });
    if (role) app.db.update(hosts).set({ role }).where(eq(hosts.id, id)).run();
    return id;
  }

  function addProject(hostIds: string[], constraints: object, extra: object = {}) {
    const [project] = app.db
      .insert(projects)
      .values({
        name: `list-${Math.random()}`,
        cwd: LOCAL_CWD,
        hostId: "local",
        placement: "auto",
        hostCwds: JSON.stringify(Object.fromEntries(hostIds.map((id) => [id, REMOTE_CWD]))),
        placementConstraints: JSON.stringify(constraints),
        ...extra,
      })
      .returning()
      .all();
    return project;
  }

  const inputsOf = (project: ReturnType<typeof addProject>) => ({
    hostId: project.hostId,
    placement: project.placement,
    cwd: project.cwd,
    hostCwds: project.hostCwds,
    placementConstraints: project.placementConstraints,
  });
  // Unattended: the local host gets no interactive preference, load decides.
  const preview = (project: ReturnType<typeof addProject>) =>
    previewPlacement(app, { project: inputsOf(project), unattended: true });

  it("never uses an unlisted host, however idle it is", async () => {
    const a = await addHost(3);
    const b = await addHost(2);
    const c = await addHost(0);
    const decision = preview(addProject([a, b, c], { hosts: [a, b] }));

    expect(decision.hostId).toBe(b);
    expect(decision.excluded).toContainEqual({
      hostId: c,
      reason: "project does not allow this host",
    });
  });

  it("takes a listed burst host without allowBurst, and no unlisted one", async () => {
    const burst = await addHost(0, "burst");
    expect(preview(addProject([burst], { hosts: [burst] })).hostId).toBe(burst);

    const open = preview(addProject([burst], {}));
    expect(open.excluded).toContainEqual({
      hostId: burst,
      reason: "burst host (only an explicit target uses it)",
    });
  });

  it("still applies the platform flag to a listed host", async () => {
    const a = await addHost(0);
    const decision = preview(addProject([a], { hosts: [a], platform: ["win32"] }));

    expect(decision.refusal?.transient).toBe(false);
    expect(decision.refusal?.detail).toContain("no host reports a matching platform");
  });

  it("refuses, naming no host, when no listed host is eligible", async () => {
    const a = await addHost(0);
    app.db.update(hosts).set({ drained: true }).where(eq(hosts.id, a)).run();
    const decision = preview(addProject([a], { hosts: [a] }));

    expect(decision.refusal).toMatchObject({ transient: true });
    expect(decision.refusal?.detail).toContain("project allows only chosen hosts");
    expect(decision.refusal?.detail).toContain("parked/drained");
    expect(decision.refusal?.detail).not.toContain(a);
  });

  it("does not widen the list when a listed host was removed", async () => {
    const other = await addHost(0);
    const decision = preview(addProject([other], { hosts: ["gone"] }));

    expect(decision.refusal).toMatchObject({ transient: false });
    expect(decision.refusal?.detail).toContain("none of the chosen hosts is registered");
    expect(parsePlacementConstraints('{"hosts":["gone","gone",1,""]}').hosts).toEqual(["gone"]);
  });

  it("checks an explicit target against the list, and lets a directive override it", async () => {
    const a = await addHost();
    const b = await addHost();
    const project = addProject([a, b], { hosts: [a] });
    const base = { project: inputsOf(project), unattended: false };

    const byHost = resolveTargetHost(app, {
      ...base,
      target: { hostId: b },
      checkProjectFlags: true,
    });
    expect(byHost).toMatchObject({ ok: false, transient: false });
    if (!byHost.ok) expect(byHost.detail).toContain("project allows only chosen hosts");

    // A platform target picks among the listed hosts only.
    const byPlatform = resolveTargetHost(app, {
      ...base,
      target: { platform: "linux" },
      checkProjectFlags: true,
    });
    expect(byPlatform).toMatchObject({ ok: true, decision: { hostId: a } });

    // Task Master's `Host:` directive does not set checkProjectFlags.
    expect(resolveTargetHost(app, { ...base, target: { hostId: b } })).toMatchObject({ ok: true });
  });

  it("keeps the list for a directive that names no host or platform", async () => {
    const a = await addHost(3);
    const b = await addHost(0);
    const project = addProject([a, b], { hosts: [a] });

    const result = resolveTargetHost(app, {
      project: inputsOf(project),
      unattended: true,
      target: { capabilities: ["xcode"] },
    });

    expect(result).toMatchObject({ ok: true, decision: { hostId: a } });
  });

  it("pre-provisions listed hosts only, burst ones included", async () => {
    const listed = await addHost();
    const burst = await addHost(0, "burst");
    const unlisted = await addHost();
    const project = addProject(
      [],
      { hosts: [listed, burst] },
      { preProvision: JSON.stringify("all") },
    );
    vi.spyOn(projectOrigin, "cachedProjectOrigin").mockReturnValue(
      "git@github.com:example/repo.git",
    );
    vi.spyOn(projectOrigin, "hostProjectsRoots").mockReturnValue(["/roots"]);

    const targets = preProvisionTargets(app, project);

    expect(targets.sort()).toEqual([listed, burst].sort());
    expect(targets).not.toContain(unlisted);
  });

  describe("through the API", () => {
    const patch = (id: number, hostIds: string[] | null) =>
      app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: {
          placementConstraints:
            hostIds === null ? null : { platform: [], allowBurst: false, hosts: hostIds },
        },
      });

    it("saves (dropping duplicates), clears, and refuses an unknown id", async () => {
      const a = await addHost();
      const project = addProject([a], {});

      const saved = await patch(project.id, [a, "local", a]);
      expect(saved.statusCode).toBe(200);
      expect(saved.json().placementConstraints.hosts).toEqual([a, "local"]);

      const unknown = await patch(project.id, [a, "nope"]);
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json().message).toContain("unknown host: nope");

      expect((await patch(project.id, [])).json().placementConstraints.hosts).toEqual([]);
      await patch(project.id, [a]);
      expect((await patch(project.id, null)).json().placementConstraints.hosts).toEqual([]);

      const tooMany = await patch(
        project.id,
        Array.from({ length: 65 }, () => a),
      );
      expect(tooMany.statusCode).toBe(400);
    });

    it("keeps accepting a stored id whose host was removed", async () => {
      const project = addProject([], { hosts: ["gone"] });

      const saved = await patch(project.id, ["gone", "local"]);

      expect(saved.statusCode).toBe(200);
      expect(saved.json().placementConstraints.hosts).toEqual(["gone", "local"]);
    });

    it("refuses an unknown id on create", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          name: "new",
          cwd: os.tmpdir(),
          placementConstraints: { platform: [], allowBurst: false, hosts: ["nope"] },
        },
      });
      expect(res.statusCode).toBe(400);
    });

    it("gives the reason in the placement preview", async () => {
      const a = await addHost();
      const project = addProject([a], { hosts: [a] });

      const res = await app.inject({
        method: "GET",
        url: `/api/projects/${project.id}/placement-preview?placement=auto`,
      });

      expect(res.json().excluded).toContainEqual({
        hostId: "local",
        reason: "project does not allow this host",
      });
    });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { hosts, projects, sessions } from "../../src/db/schema.js";
import { LOCAL_HOST_ID } from "../../src/shared/constants.js";
import { sampleSystemStats } from "../../src/services/system-stats.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("../../src/services/system-stats.js", () => ({
  sampleSystemStats: vi.fn(),
}));

const STATS = "/api/system-stats";
const WITH_MEMORY = `${STATS}?sessionMemory=1`;

function stats(severity: "normal" | "warning" | "critical") {
  vi.mocked(sampleSystemStats).mockResolvedValue({
    sampledAt: new Date().toISOString(),
    cpu: { logicalCores: 4, loadAverage1m: 1 },
    memory: { totalBytes: 100, freeBytes: 4, availableBytes: 8, severity },
    filesystems: [],
  });
}

afterEach(() => vi.restoreAllMocks());

describe("GET /api/system-stats session memory", () => {
  it("ranks up to five measured local sessions using the effective session host", async () => {
    stats("warning");
    const app = await buildTestApp();
    app.db.insert(hosts).values({ id: "remote-memory", name: "Remote" }).run();
    const [{ id: local }, { id: remote }] = app.db
      .insert(projects)
      .values([
        { name: "Local project", cwd: "/tmp/local-memory" },
        { name: "Remote project", cwd: "/tmp/remote-memory", hostId: "remote-memory" },
      ])
      .returning({ id: projects.id })
      .all();
    const base = { projectId: local, command: "bash", cwd: "/tmp" };
    const rows = app.db
      .insert(sessions)
      .values([
        ...Array.from({ length: 6 }, (_, index) => ({ ...base, name: `shell ${index}` })),
        { ...base, projectId: remote, hostId: LOCAL_HOST_ID },
        { ...base, hostId: "remote-memory" },
        { ...base, projectId: remote },
        { ...base, status: "killed" },
      ])
      .returning({ id: sessions.id })
      .all();
    const localIds = rows.slice(0, 7).map(({ id }) => String(id));
    const placed = rows[6].id;
    const sample = vi
      .spyOn(app.pty, "sampleSessionMemory")
      .mockResolvedValue(new Map(localIds.slice(1).map((id, index) => [id, 100 + index])));

    expect((await app.inject(STATS)).json().memory.topSessions).toBeUndefined();
    expect(sample).not.toHaveBeenCalled();

    const response = await app.inject(WITH_MEMORY);
    expect(response.statusCode).toBe(200);
    expect(sample).toHaveBeenCalledExactlyOnceWith(localIds);
    expect(response.json().memory.topSessions).toEqual([
      { id: placed, name: `Session ${placed}`, projectName: "Remote project", bytes: 105 },
      ...[5, 4, 3, 2].map((index) => ({
        id: rows[index].id,
        name: `shell ${index}`,
        projectName: "Local project",
        bytes: 99 + index,
      })),
    ]);

    stats("normal");
    expect(
      (await app.inject(`${WITH_MEMORY}&refresh=1`)).json().memory.topSessions,
    ).toBeUndefined();
    expect(sample).toHaveBeenCalledTimes(1);
  });

  it("preserves a critical warning if session memory cannot be read", async () => {
    stats("critical");
    const app = await buildTestApp();
    vi.spyOn(app.pty, "sampleSessionMemory").mockRejectedValue(new Error("sampling unavailable"));
    expect((await app.inject(WITH_MEMORY)).json().memory).toMatchObject({
      severity: "critical",
      topSessions: [],
    });
  });
});

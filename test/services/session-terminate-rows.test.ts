// Issue #4432 — deleting a project or a host terminates each session on its own host.
import { describe, it, expect, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../../src/app.js";
import { projects, sessions } from "../../src/db/schema.js";
import * as remote from "../../src/services/remote-host-client.js";
import { terminateSessionRows } from "../../src/services/session-terminate-rows.js";
import { seedHost } from "../helpers/hosts.js";

type App = Awaited<ReturnType<typeof buildApp>>;

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** An app with two remote hosts; every terminate is stubbed. */
async function setup() {
  const app = await buildApp();
  apps.push(app);
  const a = (await seedHost(app, { name: "a", token: "t" })).id;
  const b = (await seedHost(app, { name: "b", token: "t" })).id;
  const local = vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
  // Stubbed at the lookup: each plugin scope caches its own client.
  const onA = vi.fn(async (_id: string) => {});
  const onB = vi.fn(async (_id: string) => {});
  const real = remote.getRemoteHostClient;
  vi.spyOn(remote, "getRemoteHostClient").mockImplementation((instance, hostId) => {
    const client = real(instance, hostId);
    vi.spyOn(client.sessions, "terminate").mockImplementation(hostId === a ? onA : onB);
    return client;
  });
  return { app, a, b, local, onA, onB };
}

function project(app: App, hostId: string): number {
  return app.db
    .insert(projects)
    .values({ name: `p-${hostId}`, cwd: `/tmp/p-${hostId}`, hostId })
    .returning()
    .get().id;
}

function session(
  app: App,
  projectId: number,
  extra: Partial<typeof sessions.$inferInsert> = {},
): string {
  const values = { projectId, command: "true", ...extra };
  return String(app.db.insert(sessions).values(values).returning().get().id);
}

const del = (app: App, url: string) => app.inject({ method: "DELETE", url });

describe("terminate on delete", () => {
  it("project delete reaches a session placed on another host, live or owed only", async () => {
    const { app, b, local, onB } = await setup();
    const projectId = project(app, "local");
    const owed = session(app, projectId, {
      hostId: b,
      status: "killed",
      stopPendingSince: new Date(),
    });
    const active = session(app, projectId, { hostId: b });
    session(app, projectId, { hostId: b, status: "killed" });
    session(app, projectId, { status: "exited" });

    expect((await del(app, `/api/projects/${projectId}`)).statusCode).toBe(204);
    expect(onB.mock.calls).toEqual([[active], [owed]]);
    expect(local).not.toHaveBeenCalled();
  });

  it("cascade host delete reaches its projects' sessions and those placed on it", async () => {
    const { app, a, local, onA } = await setup();
    const onPrimary = session(app, project(app, a), { hostId: "local" });
    const placed = session(app, project(app, "local"), { hostId: a });

    expect((await del(app, `/api/hosts/${a}?cascade=true`)).statusCode).toBe(204);
    expect(local.mock.calls).toEqual([[onPrimary]]);
    expect(onA.mock.calls).toEqual([[placed]]);
    const row = app.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, Number(placed)))
      .get();
    expect(row?.status).toBe("killed");
  });

  it("an unreachable host blocks neither delete", async () => {
    const { app, a, b, onA, onB } = await setup();
    onA.mockRejectedValue(new Error("unreachable"));
    const projectId = project(app, "local");
    session(app, projectId, { hostId: a });
    const onOther = session(app, projectId, { hostId: b });

    expect((await del(app, `/api/projects/${projectId}`)).statusCode).toBe(204);
    expect(onB.mock.calls).toEqual([[onOther]]);

    session(app, project(app, a));
    expect((await del(app, `/api/hosts/${a}?cascade=true`)).statusCode).toBe(204);
    expect(onA).toHaveBeenCalledTimes(2);
  });

  it("starts no further terminate on a host once its time is up", async () => {
    const { app, a, onA } = await setup();
    const projectId = project(app, a);
    for (let i = 0; i < 5; i++) session(app, projectId);
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    onA.mockImplementation(async () => {
      now += 100_000;
    });

    await terminateSessionRows(app, app.db.select().from(sessions).all());
    expect(onA).toHaveBeenCalledTimes(1);
  });
});

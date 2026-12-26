import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import { projects, sessions } from "../../src/db/schema.js";

// Issue #4487 — a kill whose host could not stop the session is retried until
// it does. Every host is a fake backend: nothing real is ever terminated.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { retryOwedStops, clearStopOwed, whileStopping } =
  await import("../../src/services/session-stop-owed.js");
const { holdHost, releaseHost } = await import("../../src/services/host-holds.js");

const tmpDb = path.join(os.tmpdir(), `session-stop-owed-${process.pid}.db`);
const MINUTE = 60_000;

type App = Awaited<ReturnType<typeof buildApp>>;
type Row = typeof sessions.$inferInsert;

/** One fake host: what it answers, and what it was asked. */
function fakeHost() {
  const host = {
    state: "alive" as "alive" | "dead" | "unknown" | "offline",
    failTerminate: false,
    liveness: vi.fn(async (ids: string[]) => {
      if (host.state === "offline") throw new Error("offline");
      return Object.fromEntries(ids.map((id) => [id, host.state]));
    }),
    terminate: vi.fn(async (_id: string) => {
      if (host.failTerminate) throw new Error("could not stop session");
    }),
  };
  return host;
}

describe("owed session stops", () => {
  let app: App | undefined;
  let projectId: number;
  let remote: ReturnType<typeof fakeHost>;
  let local: ReturnType<typeof fakeHost>;
  let now: number;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(async () => {
    app = await buildApp();
    app.db.delete(sessions).run();
    app.db.delete(projects).run();
    projectId = app.db.insert(projects).values({ name: "p", cwd: "/tmp" }).returning().get().id;
    remote = fakeHost();
    local = fakeHost();
    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation(
      (_app, hostId) =>
        (hostId === "h1" ? remote : local) as unknown as ReturnType<
          typeof sessionBackendModule.resolveBackend
        >,
    );
    now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(async () => {
    await app?.close();
    vi.restoreAllMocks();
  });

  function insert(values: Partial<Row> = {}): number {
    return app!.db
      .insert(sessions)
      .values({ projectId, command: "bash", hostId: "h1", ...values })
      .returning()
      .get().id;
  }
  const row = (id: number) => app!.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
  const kill = (id: number) => app!.inject({ method: "DELETE", url: `/api/sessions/${id}` });
  /** A killed row whose stop is owed. */
  const owed = (values: Partial<Row> = {}) =>
    insert({ status: "killed", stopPendingSince: new Date(now), ...values });

  it("keeps the stop owed when terminate fails, and delivers it on the next pass", async () => {
    remote.failTerminate = true;
    const id = insert();
    await kill(id);
    expect(row(id).status).toBe("killed");
    expect(row(id).stopPendingSince).not.toBeNull();

    remote.failTerminate = false;
    remote.terminate.mockClear();
    await retryOwedStops(app!);
    expect(remote.terminate).toHaveBeenCalledExactlyOnceWith(String(id));
    expect(local.terminate).not.toHaveBeenCalled();
    expect(row(id).stopPendingSince).toBeNull();
  });

  it("owes nothing after a terminate that succeeds", async () => {
    const id = insert();
    await kill(id);
    expect(row(id).status).toBe("killed");
    expect(row(id).stopPendingSince).toBeNull();
  });

  it("clears the marker for a dead session without terminating", async () => {
    const id = owed();
    remote.state = "dead";
    await retryOwedStops(app!);
    expect(row(id).stopPendingSince).toBeNull();
    expect(remote.terminate).not.toHaveBeenCalled();
  });

  it.each(["unknown", "offline"] as const)("keeps the marker while the host is %s", async (s) => {
    const id = owed();
    remote.state = s;
    await retryOwedStops(app!);
    expect(row(id).stopPendingSince).not.toBeNull();
    expect(remote.terminate).not.toHaveBeenCalled();
  });

  it("spaces the attempts, doubling from a minute, and never gives up", async () => {
    owed();
    remote.failTerminate = true;
    const attempts = async (afterMs: number) => {
      now += afterMs;
      await retryOwedStops(app!);
      return remote.terminate.mock.calls.length;
    };
    expect(await attempts(0)).toBe(1);
    expect(await attempts(MINUTE - 1)).toBe(1);
    expect(await attempts(1)).toBe(2);
    expect(await attempts(MINUTE)).toBe(2);
    expect(await attempts(MINUTE)).toBe(3);
    for (let i = 0; i < 10; i += 1) await attempts(30 * MINUTE);
    expect(remote.terminate).toHaveBeenCalledTimes(13);
  });

  it("stops a session whose marker was set before a restart", async () => {
    remote.failTerminate = true;
    const id = insert();
    await kill(id);
    // Too old for the leftover search, so only the stored marker can find it.
    const before = new Date(now - 20 * 24 * 60 * MINUTE);
    app!.db
      .update(sessions)
      .set({ createdAt: before, lastAttachedAt: before })
      .where(eq(sessions.id, id))
      .run();
    await app!.close();
    app = await buildApp();
    remote.failTerminate = false;
    remote.terminate.mockClear();
    await retryOwedStops(app);
    expect(remote.terminate).toHaveBeenCalledExactlyOnceWith(String(id));
    expect(row(id).stopPendingSince).toBeNull();
  });

  it("finds and stops a leftover killed without a marker, searching once", async () => {
    const id = insert({ status: "killed" });
    const old = insert({ status: "killed", createdAt: new Date(now - 20 * 24 * 60 * MINUTE) });
    await retryOwedStops(app!);
    expect(remote.terminate).toHaveBeenCalledExactlyOnceWith(String(id));
    expect(remote.liveness.mock.calls.flatMap(([ids]) => ids)).not.toContain(String(old));
    remote.liveness.mockClear();
    now += 60 * MINUTE;
    await retryOwedStops(app!);
    expect(remote.liveness).not.toHaveBeenCalled();
  });

  it("searches again, later, when the host did not answer definitively", async () => {
    insert({ status: "killed" });
    remote.state = "offline";
    await retryOwedStops(app!);
    await retryOwedStops(app!);
    expect(remote.liveness).toHaveBeenCalledTimes(1);
    remote.state = "unknown";
    now += MINUTE;
    await retryOwedStops(app!);
    expect(remote.terminate).not.toHaveBeenCalled();
    remote.state = "alive";
    now += 2 * MINUTE;
    await retryOwedStops(app!);
    expect(remote.terminate).toHaveBeenCalledTimes(1);
  });

  it("does not ask again about a row the search already heard is dead", async () => {
    const dead = insert({ status: "killed" });
    const unknown = insert({ status: "killed" });
    remote.liveness.mockImplementationOnce(async () => ({
      [dead]: "dead" as const,
      [unknown]: "unknown" as const,
    }));
    await retryOwedStops(app!);
    remote.liveness.mockClear();
    remote.state = "dead";
    now += MINUTE;
    await retryOwedStops(app!);
    expect(remote.liveness).toHaveBeenCalledExactlyOnceWith([String(unknown)]);
  });

  it("searches in batches", async () => {
    for (let i = 0; i < 150; i += 1) insert({ status: "killed" });
    remote.state = "dead";
    await retryOwedStops(app!);
    expect(remote.liveness.mock.calls.map(([ids]) => ids.length)).toEqual([100, 50]);
  });

  it("never terminates an active or exited row", async () => {
    insert({ status: "active", stopPendingSince: new Date(now) });
    insert({ status: "exited", stopPendingSince: new Date(now) });
    await retryOwedStops(app!);
    expect(remote.liveness).not.toHaveBeenCalled();
    expect(remote.terminate).not.toHaveBeenCalled();
  });

  it("re-reads the row right before terminating", async () => {
    const id = owed();
    remote.liveness.mockImplementationOnce(async (ids) => {
      app!.db.update(sessions).set({ status: "active" }).where(eq(sessions.id, id)).run();
      return Object.fromEntries(ids.map((i) => [i, "alive"]));
    });
    await retryOwedStops(app!);
    expect(remote.terminate).not.toHaveBeenCalled();
  });

  it("leaves a session alone while another caller is terminating it", async () => {
    const id = owed();
    await whileStopping(app!, id, () => retryOwedStops(app!));
    expect(remote.liveness).not.toHaveBeenCalled();
  });

  it("runs at most three terminates at once on a host", async () => {
    for (let i = 0; i < 8; i += 1) owed();
    let running = 0;
    let most = 0;
    remote.terminate.mockImplementation(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
    });
    await retryOwedStops(app!);
    expect(remote.terminate).toHaveBeenCalledTimes(8);
    expect(most).toBe(3);
  });

  it("skips a host that is held for an update", async () => {
    owed();
    holdHost("h1", "worker");
    try {
      await retryOwedStops(app!);
    } finally {
      releaseHost("h1");
    }
    expect(remote.liveness).not.toHaveBeenCalled();
  });

  it("reports, per host, sessions still running after ten minutes", async () => {
    const id = owed({ hostId: "local" });
    local.failTerminate = true;
    await retryOwedStops(app!);
    const count = async () => {
      const res = await app!.inject({ method: "GET", url: "/api/hosts" });
      return res.json().find((h: { id: string }) => h.id === "local").stillRunningSessions;
    };
    expect(await count()).toBe(0);
    now += 10 * MINUTE;
    expect(await count()).toBe(1);
    // An unreachable host keeps what it last said.
    local.state = "offline";
    await retryOwedStops(app!);
    expect(await count()).toBe(1);
    clearStopOwed(app!, id);
    expect(await count()).toBe(0);
  });
});

import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";

vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");
const { PtyManager } = await import("../../src/services/pty-manager.js");
const { stateFilePath } = await import("../../src/services/session-state-file.js");
const { resetHostBootIdForTest } = await import("../../src/services/host-boot-id.js");
const { projects, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

type App = Awaited<ReturnType<typeof buildApp>>;

const FIVE_MINUTES_AGO = new Date(Date.now() - 5 * 60_000);

/** A state file last written before the reboot, old enough to be swept. */
function writeOldState(app: App, id: number) {
  const file = stateFilePath(app.pty.sessionsDir, String(id));
  fs.writeFileSync(
    file,
    JSON.stringify({
      v: 1,
      state: { hostBootId: "boot-before", agentSessionId: `conversation-${id}` },
    }),
  );
  fs.utimesSync(file, FIVE_MINUTES_AGO, FIVE_MINUTES_AGO);
  return file;
}

function insertSession(app: App, projectId: number, status: "active" | "exited" | "killed") {
  return app.db
    .insert(sessions)
    .values({ projectId, command: "bash", status, createdAt: FIVE_MINUTES_AGO })
    .returning()
    .get().id;
}

describe("orphaned session file sweep", () => {
  let openApp: App | undefined;

  afterEach(async () => {
    await openApp?.close();
    openApp = undefined;
    vi.restoreAllMocks();
    resetHostBootIdForTest();
  });

  // What a host looks like right after a reboot: rows and state files left
  // behind, every scope dead, nothing tracked in memory.
  async function bootAfterReboot() {
    const before = await buildApp();
    openApp = before;
    const project = before.db.insert(projects).values({ name: "p", cwd: "/tmp" }).returning().get();
    const ids = {
      active: insertSession(before, project.id, "active"),
      exited: insertSession(before, project.id, "exited"),
      killed: insertSession(before, project.id, "killed"),
      missing: 999_999,
    };
    await before.close();
    openApp = undefined;

    const files = {
      active: writeOldState(before, ids.active),
      exited: writeOldState(before, ids.exited),
      killed: writeOldState(before, ids.killed),
      missing: writeOldState(before, ids.missing),
    };

    resetHostBootIdForTest("boot-now");
    vi.spyOn(PtyManager.prototype, "isMasterAliveStateBatch").mockImplementation(async (batch) =>
      Object.fromEntries(batch.map((id) => [id, "dead" as const])),
    );
    const sweep = vi.spyOn(PtyManager.prototype, "sweepOrphanedTmpDirs");
    const app = await buildApp();
    openApp = app;
    await app.ready();
    expect(sweep).toHaveBeenCalledTimes(1);
    await sweep.mock.results[0].value;

    const row = () => app.db.select().from(sessions).where(eq(sessions.id, ids.active)).get();
    return { app, ids, files, sweep, row };
  }

  it("keeps an active row's state through the boot sweep until the reconciler has read it", async () => {
    const { app, ids, files, sweep, row } = await bootAfterReboot();
    expect(fs.existsSync(files.active)).toBe(true);

    // The first reconcile tick runs the reconciler and the periodic sweep
    // together.
    app.reconfigureReconciler(1);
    await vi.waitFor(() => expect(row()?.status).toBe("exited"), { timeout: 10_000 });
    // The outcome alone does not pin the tick's sweep, which usually loses the
    // race to the reconciler: check what that first tick passed it.
    expect(sweep.mock.calls[1]?.[1]).toContain(String(ids.active));

    expect(row()?.interruptedAt).toBeInstanceOf(Date);
    expect(row()?.restoreAgentSessionId).toBe(`conversation-${ids.active}`);
    await vi.waitFor(() => expect(fs.existsSync(files.active)).toBe(false));
  });

  it("still sweeps the files of exited, killed and missing rows", async () => {
    const { files } = await bootAfterReboot();

    expect(fs.existsSync(files.exited)).toBe(false);
    expect(fs.existsSync(files.killed)).toBe(false);
    expect(fs.existsSync(files.missing)).toBe(false);
  });

  it("skips the pass when the active ids cannot be read", async () => {
    const { app, files, sweep } = await bootAfterReboot();
    const leftover = writeOldState(app, 888_888);
    sweep.mockClear();
    const error = vi.spyOn(app.log, "error");
    vi.spyOn(app.db, "select").mockImplementation(() => {
      throw new Error("database is locked");
    });

    app.reconfigureReconciler(1);
    await vi.waitFor(
      () =>
        expect(error).toHaveBeenCalledWith(expect.anything(), "orphaned session tmp sweep failed"),
      { timeout: 10_000 },
    );

    expect(sweep).not.toHaveBeenCalled();
    expect(fs.existsSync(leftover)).toBe(true);
    expect(fs.existsSync(files.active)).toBe(true);
  });
});

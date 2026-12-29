import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { buildTestApp } from "../helpers/app.js";
import { waitUntil } from "../helpers/wait-until.js";
import { previews } from "../../src/db/schema.js";
import { findEligibleDevServerSessions } from "../../src/plugins/pty.js";

// The positive path for GET /api/projects' detectedDevServerPort field
// (issue #28 phase 7) — test/routes/projects.test.ts's own
// "detectedDevServerPort" describe block only covers the null outcomes
// (untracked, remote-hosted, wrong kind/status), since those don't need a
// real PtyManager session at all. Proving the non-null case needs an
// actual dock session with buffered PTY output, which needs the same
// node-pty/child_process mocking test/helpers/internal-routes.ts uses — kept
// in its own file (Hermes review, PR #49) rather than pulling that heavier
// mock setup into every other, unrelated test in projects.test.ts.
const fakePtyChildren: FakePty[] = [];

class FakePty {
  dataListeners: Array<(data: string) => void> = [];
  onData(cb: (data: string) => void) {
    this.dataListeners.push(cb);
    return { dispose: () => {} };
  }
  onExit() {
    return { dispose: () => {} };
  }
  write() {}
  resize() {}
  kill() {}
  emitData(chunk: string) {
    for (const cb of this.dataListeners) cb(chunk);
  }
}

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => {
    const child = new FakePty();
    fakePtyChildren.push(child);
    return child;
  }),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    // bootstrapMaster's systemd-run and the reconciler's systemctl probes
    // both only need to resolve — this suite never asserts on liveness.
    spawn: vi.fn((file: string) => {
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      if (file === "systemctl") {
        ee.stdout = new EventEmitter();
        setImmediate(() => {
          ee.emit("exit", 0);
          setImmediate(() => ee.stdout?.emit("data", Buffer.from("active\n")));
        });
        return ee;
      }
      setImmediate(() => ee.emit("exit", 0));
      return ee;
    }),
  };
});

const tmpDb = path.join(os.tmpdir(), `projects-dev-server-detect-test-${process.pid}.db`);

describe("GET /api/projects — detectedDevServerPort, positive path (issue #28 phase 7)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(async () => {
    const { closeDb } = await import("../../src/db/client.js");
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  it("detects a normal dock dev server, never a branch preview's (#4840)", async () => {
    const app = await buildTestApp();

    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "with-dock", cwd: "/tmp/with-dock" },
    });
    const projectId = created.json().id as number;

    async function startDock(port: number) {
      const before = fakePtyChildren.length;
      const spawned = await app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { projectId, command: "npm run dev", kind: "dock" },
      });
      expect(spawned.statusCode).toBe(201);
      await waitUntil(() => fakePtyChildren.length > before);
      fakePtyChildren.at(-1)!.emitData(`  ➜  Local:   http://localhost:${port}/\n`);
      return spawned.json().id as number;
    }
    // The preview first, so it would win if it counted.
    const previewSession = await startDock(40663);
    app.db
      .insert(previews)
      .values({
        slug: "branch-preview",
        kind: "project",
        projectId,
        branch: "feat/a",
        sessionId: previewSession,
        upstreamPort: 40663,
      })
      .run();
    const devSession = await startDock(5173);

    const listed = await app.inject({ method: "GET", url: "/api/projects" });
    const project = listed.json().find((p: { id: number }) => p.id === projectId);
    expect(project.detectedDevServerPort).toBe("5173");
    // The sweep behind the dev_server_detected notification.
    expect(app.pty.sweepDevServerDetection(findEligibleDevServerSessions(app))).toEqual([
      { sessionId: String(devSession), port: "5173" },
    ]);
  });
});

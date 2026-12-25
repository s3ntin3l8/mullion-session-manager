// A child session launches with the background (Task Master worker) CPU and IO
// limits, on the public route and again when it is relaunched from its row.
import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter, once } from "node:events";
import os from "node:os";
import { WebSocket } from "ws";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
} from "../helpers/internal-routes.js";

const ptyHarness = createInternalPtyHarness();
const childProcessHarness = createInternalChildProcessHarness();
vi.mock("node-pty", () => ptyHarness.mockModule());
vi.mock("node:child_process", async (importOriginal) =>
  childProcessHarness.mockModule(await importOriginal()),
);

const { buildApp } = await import("../../src/app.js");
const { sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const { spawn } = await import("node:child_process");
const { computeBackgroundPool, computeTaskMasterCpuQuota, getAvailableHostCores } =
  await import("../../src/services/host-resources.js");
const { deriveInstanceId } = await import("../../src/services/session-process.js");

const workerQuota = `CPUQuota=${computeTaskMasterCpuQuota(getAvailableHostCores())}%`;
let app: Awaited<ReturnType<typeof buildApp>>;

/** The properties of the last scope launched for session `id`. */
function scopeArgs(id: number): string {
  const run = vi
    .mocked(spawn)
    .mock.calls.findLast(
      ([file, args]) =>
        file === "systemd-run" && (args as string[]).some((a) => a.endsWith(`-${id}`)),
    );
  expect(run, `systemd-run for session ${id}`).toBeDefined();
  return (run![1] as string[]).join(" ");
}

function expectLimits(parent: number, child: number) {
  expect(scopeArgs(parent)).toMatch(/CPUWeight=100 .*IOWeight=100/);
  expect(scopeArgs(parent)).not.toContain("CPUQuota=");
  expect(scopeArgs(child)).toMatch(/CPUWeight=25 .*IOWeight=25/);
  // The shared slice limits the child, so it has no quota of its own.
  expect(scopeArgs(child)).toContain("--slice=");
  expect(scopeArgs(child)).not.toContain("CPUQuota=");
}

async function createSession(payload: Record<string, unknown>): Promise<number> {
  const res = await app.inject({
    method: "POST",
    url: "/api/sessions",
    payload: { command: "bash", ...payload },
  });
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

/** A top-level session and its child, each sending a `background` to be ignored. */
async function createFamily() {
  app = await buildApp();
  const project = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
  });
  const base = { projectId: project.json().id };
  const parent = await createSession({ ...base, background: true });
  const child = await createSession({ ...base, parentSessionId: parent, background: false });
  return { parent, child };
}

// Booting real apps is past the default timeout on a loaded host.
describe("background priority for child sessions", { timeout: 60_000 }, () => {
  afterEach(() => app.close());

  it("keeps the limits when a child is relaunched by a terminal attach", async () => {
    const { parent, child } = await createFamily();
    // A restarted server tracks neither; the fake dtach socket probes dead, so
    // attaching launches the program again from the row.
    await app.close();
    vi.mocked(spawn).mockClear();
    app = await buildApp();
    const address = await app.listen({ port: 0, host: "127.0.0.1" });

    for (const id of [parent, child]) {
      const ws = new WebSocket(`${address.replace("http", "ws")}/ws/terminal?sessionId=${id}`);
      await once(ws, "open"); // rejects on a socket error instead of hanging
      await vi.waitFor(() => scopeArgs(id));
      ws.close();
    }
    expectLimits(parent, child);
  });

  it("constrains only the child, and keeps that through a restore", async () => {
    const { parent, child } = await createFamily();
    expectLimits(parent, child);
    const interrupted = { status: "exited" as const, interruptedAt: new Date() };
    app.db.update(sessions).set(interrupted).where(eq(sessions.id, child)).run();

    const res = await app.inject({ method: "POST", url: `/api/sessions/${child}/restore` });
    expect(res.statusCode).toBe(201);
    expectLimits(parent, res.json().id);
  });
});

/** The argv of every `systemctl … set-property` so far. */
function setPropertyCalls(): string[][] {
  return vi
    .mocked(spawn)
    .mock.calls.filter(([file, args]) => file === "systemctl" && args?.[1] === "set-property")
    .map(([, args]) => args as string[]);
}

const slicePattern = /--slice=app-mullionbg[0-9a-f]{8}\.slice /;

describe("the shared background pool", { timeout: 60_000 }, () => {
  afterEach(async () => {
    await app.close();
    vi.mocked(spawn).mockClear();
  });

  it("limits the slice at boot, with memory in bytes", async () => {
    vi.mocked(spawn).mockClear();
    app = await buildApp();
    await app.ready();

    const limits = computeBackgroundPool({
      totalCores: getAvailableHostCores(),
      totalMemoryBytes: os.totalmem(),
    });
    const slice = `app-mullionbg${deriveInstanceId(app.pty.sessionsDir)}.slice`;
    expect(setPropertyCalls()).toEqual([
      [
        "--user",
        "set-property",
        "--runtime",
        slice,
        `CPUQuota=${limits.cpuQuotaPercent}%`,
        `MemoryHigh=${limits.memoryHighBytes}`,
        "CPUWeight=50",
        "IOWeight=50",
      ],
    ]);
  });

  it("puts child and task sessions in the slice, and no manual session", async () => {
    const { parent, child } = await createFamily();
    await app.pty.getOrCreate({
      id: "9001",
      cwd: "/tmp",
      command: "bash",
      cols: 80,
      rows: 24,
      taskId: 7,
    });
    await vi.waitFor(() => scopeArgs(9001));

    expect(scopeArgs(parent)).not.toContain("--slice=");
    expect(scopeArgs(child)).toMatch(slicePattern);
    expect(scopeArgs(9001)).toMatch(slicePattern);
  });

  it("still launches, outside the slice, when the limits cannot be applied", async () => {
    const harnessSpawn = vi.mocked(spawn).getMockImplementation()!;
    vi.mocked(spawn).mockImplementation(((file: string, args: string[], options: never) => {
      if (file === "systemctl" && args[1] === "set-property") {
        const child = new EventEmitter();
        setImmediate(() => child.emit("exit", 1));
        return child;
      }
      return harnessSpawn(file, args, options);
    }) as typeof spawn);
    try {
      const { child } = await createFamily();
      expect(scopeArgs(child)).not.toContain("--slice=");
      expect(scopeArgs(child)).toContain(workerQuota);
    } finally {
      vi.mocked(spawn).mockImplementation(harnessSpawn);
    }
  });
});

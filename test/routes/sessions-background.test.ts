// A child session launches with the background (Task Master worker) CPU and IO
// limits, on the public route and again when it is restored.
import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import os from "node:os";
import type * as SessionHandoff from "../../src/services/session-handoff.js";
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
// A handoff needs a source transcript; the fake agent never writes one.
vi.mock("../../src/services/session-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionHandoff>()),
  readHandoffTranscript: async () => ({ ok: true, entries: [], truncatedFromRead: false }),
}));

const { buildApp } = await import("../../src/app.js");
const { createGitRepo } = await import("../helpers/git-fixture-repo.js");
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
async function createFamily(cwd = "/tmp", command = "bash") {
  app = await buildApp();
  const project = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, createDir: true, name: "p", cwd },
  });
  const base = { projectId: project.json().id };
  const parent = await createSession({ ...base, background: true });
  const childBody = { ...base, command, parentSessionId: parent, background: false };
  const child = await createSession(childBody);
  return { parent, child };
}

async function post(url: string, payload?: object): Promise<number> {
  const res = await app.inject({ method: "POST", url, payload });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id;
}

/** Restore after a host reboot: a launch that reads only the row. */
function restore(id: number): Promise<number> {
  const interrupted = { status: "exited" as const, interruptedAt: new Date() };
  app.db.update(sessions).set(interrupted).where(eq(sessions.id, id)).run();
  return post(`/api/sessions/${id}/restore`);
}

const rowOf = (id: number) => app.db.select().from(sessions).where(eq(sessions.id, id)).get()!;

const replacements = [
  { name: "restored", replace: restore },
  {
    name: "promoted",
    replace: (id: number) =>
      post(`/api/sessions/${id}/promote`, { baseRef: "main", branchName: "feature/bg" }),
  },
  {
    name: "handed-off",
    replace: (id: number) =>
      post(`/api/sessions/${id}/handoff`, { command: "bash", mode: "continue" }),
  },
];

// Booting real apps is past the default timeout on a loaded host.
describe("background priority for child sessions", { timeout: 60_000 }, () => {
  afterEach(() => app.close());

  it.each(replacements)(
    "keeps the limits on a $name child's replacement, and on its replacements",
    async ({ name, replace }) => {
      const cwd = name === "promoted" ? createGitRepo() : "/tmp";
      const { parent, child } = await createFamily(cwd, name === "handed-off" ? "claude" : "bash");
      expectLimits(parent, child);

      const first = await replace(child);
      expectLimits(parent, first);
      expect(rowOf(first).parentSessionId).toBeNull();
      await app.inject({ method: "DELETE", url: `/api/sessions/${parent}?cascade=kill` });
      expect(rowOf(parent).status).toBe("killed");
      expect(rowOf(first).status).toBe("active");

      const second = await restore(first);
      expectLimits(parent, second);
      expectLimits(parent, await restore(second));
    },
  );

  it("leaves a session a human started unlimited through a restore", async () => {
    const { parent } = await createFamily();
    expect(scopeArgs(await restore(parent))).not.toContain("--slice=");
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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as ChildProcess from "node:child_process";
import type * as SessionProcess from "../../src/services/session-process.js";
import type * as SystemctlRunner from "../../src/services/systemctl-runner.js";

const listOwnedScopes = vi.fn();
const runSystemctl = vi.fn();
let psOutput: string | Error = "";

vi.mock("../../src/services/session-process.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionProcess>()),
  listOwnedScopes,
  stopScope: vi.fn(async () => {}),
}));
vi.mock("../../src/services/systemctl-runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SystemctlRunner>()),
  runSystemctl,
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcess>()),
  execFile: vi.fn((_file, _args, _options, callback) =>
    psOutput instanceof Error ? callback(psOutput, "") : callback(null, psOutput),
  ),
}));

vi.mock("../../src/services/scope/spawn.js", () => ({
  spawnScopeProcess: vi.fn(async () => {}),
}));

const { SystemdScopeBackend, setSystemdMajorVersionForTests } =
  await import("../../src/services/scope/systemd.js");
const { DetachedScopeBackend } = await import("../../src/services/scope/detached.js");
const { parseCpuTime } = await import("../../src/services/scope/detached-cpu.js");

describe("systemd sampleCpu", () => {
  let root: string;
  const group = (id: string) => `/bg.slice/unit-${id}.scope`;
  function write(id: string, file: string, contents: string) {
    fs.mkdirSync(path.join(root, group(id)), { recursive: true });
    fs.writeFileSync(path.join(root, group(id), file), contents);
  }
  const backend = () =>
    new SystemdScopeBackend({ sessionsDir: "/s", instanceId: "abc", cgroupRoot: root });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cgroup-"));
    listOwnedScopes.mockReset().mockResolvedValue({
      owned: new Map(["1", "2"].map((id) => [id, `unit-${id}.scope`])),
    });
    runSystemctl.mockReset().mockImplementation(async (args: string[]) => ({
      code: 0,
      errored: false,
      timedOut: false,
      stdout: args
        .slice(args.indexOf("--") + 1)
        .map((unit) => `Id=${unit}\nControlGroup=/bg.slice/${unit}\n`)
        .join("\n"),
    }));
    write("1", "cpu.stat", "usage_usec 1500\nuser_usec 1000\n");
    write("1", "memory.current", "8192\n");
    write("2", "cpu.stat", "nonsense\n");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reads usage_usec and leaves out what it cannot read", async () => {
    const scopes = backend();
    await expect(scopes.sampleCpu(["1", "2", "3"])).resolves.toEqual(new Map([["1", 1500]]));
  });

  it("starts no process once the paths are known", async () => {
    const scopes = backend();
    await scopes.sampleCpu(["1", "2"]);
    write("1", "cpu.stat", "usage_usec 2500\n");
    await expect(scopes.sampleCpu(["1", "2"])).resolves.toEqual(new Map([["1", 2500]]));
    await expect(scopes.sampleMemory(["1"])).resolves.toEqual(new Map([["1", 8192]]));
    expect(listOwnedScopes).toHaveBeenCalledTimes(1);
    expect(runSystemctl).toHaveBeenCalledTimes(1);
  });

  it("does not ask again straight away about an id it could not resolve", async () => {
    const scopes = backend();
    await scopes.sampleCpu(["3"]);
    await scopes.sampleCpu(["3"]);
    expect(listOwnedScopes).toHaveBeenCalledTimes(1);
  });

  it("resolves again after the cgroup is gone, and after stop()", async () => {
    const scopes = backend();
    await scopes.sampleCpu(["1"]);
    fs.rmSync(path.join(root, group("1")), { recursive: true });
    await expect(scopes.sampleCpu(["1"])).resolves.toEqual(new Map());
    write("1", "cpu.stat", "usage_usec 10\n");
    await expect(scopes.sampleCpu(["1"])).resolves.toEqual(new Map([["1", 10]]));
    expect(listOwnedScopes).toHaveBeenCalledTimes(2);

    await scopes.stop("1");
    await scopes.sampleCpu(["1"]);
    expect(listOwnedScopes).toHaveBeenCalledTimes(3);
  });

  it("does not read a new scope through the old one's path after start()", async () => {
    setSystemdMajorVersionForTests(null);
    const scopes = backend();
    await scopes.sampleCpu(["1"]);

    // The old cgroup is left readable, so only forgetting the path avoids it.
    runSystemctl.mockResolvedValue({
      code: 0,
      errored: false,
      timedOut: false,
      stdout: "Id=unit-1.scope\nControlGroup=/bg.slice/unit-new.scope\n",
    });
    write("new", "cpu.stat", "usage_usec 7\n");
    await scopes.start({
      id: "1",
      argv: ["true"],
      cwd: root,
      env: {},
      timeoutMs: 1_000,
      label: "test",
    });

    await expect(scopes.sampleCpu(["1"])).resolves.toEqual(new Map([["1", 7]]));
    setSystemdMajorVersionForTests(undefined);
  });
});

describe("detached sampleCpu", () => {
  const backend = () => new DetachedScopeBackend({ sessionsDir: "/s" });
  const table = (rows: Array<[number, number, string, string]>) =>
    rows.map(([pid, ppid, time, command]) => `${pid} ${ppid} ${pid} ${time} ${command}`).join("\n");
  const master: [number, number, string, string] = [10, 1, "0:01.00", "dtach -n /s/1.sock sh"];

  it.each([
    ["0:01.50", 1_500_000],
    ["123:45.00", 7_425_000_000],
    ["1-02:03:04", 93_784_000_000],
    ["?", null],
  ])("parses the CPU time %s", (value, usec) => {
    expect(parseCpuTime(value)).toBe(usec);
  });

  it("sums each tree and never goes backwards when a process exits", async () => {
    const scopes = backend();
    psOutput = table([master, [11, 10, "0:02.00", "node"], [99, 1, "9:00.00", "other"]]);
    await expect(scopes.sampleCpu(["1", "2"])).resolves.toEqual(new Map([["1", 3_000_000]]));

    psOutput = table([master, [12, 10, "0:00.50", "node"]]);
    await expect(scopes.sampleCpu(["1"])).resolves.toEqual(new Map([["1", 3_500_000]]));
  });

  it("reports nothing when ps fails or there is nothing to read", async () => {
    psOutput = new Error("no ps");
    await expect(backend().sampleCpu(["1"])).resolves.toEqual(new Map());
    await expect(backend().sampleCpu([])).resolves.toEqual(new Map());
  });
});

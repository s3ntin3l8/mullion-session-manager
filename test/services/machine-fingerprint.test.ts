import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "node:crypto";

const fsMock = vi.hoisted(() => ({ readFileSync: vi.fn() }));
const execMock = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:fs", () => ({ default: fsMock, ...fsMock }));
vi.mock("node:child_process", () => ({ execFile: execMock.execFile }));

// The setup files import src/ modules that can pull machine-fingerprint.js in
// before this file's mocks apply, so load a fresh copy under the mocks.
let getMachineFingerprint: (platform?: NodeJS.Platform) => Promise<string | undefined>;

const expected = (id: string) =>
  crypto
    .createHash("sha256")
    .update("mullion-host:" + id)
    .digest("hex");

function execReturns(stdout: string) {
  // promisify(execFile) resolves with the callback's second argument.
  execMock.execFile.mockImplementation((...args: unknown[]) => {
    const cb = args[args.length - 1] as (e: Error | null, r: unknown) => void;
    cb(null, { stdout, stderr: "" });
  });
}
function execFails() {
  execMock.execFile.mockImplementation((...args: unknown[]) => {
    (args[args.length - 1] as (e: Error) => void)(new Error("boom"));
  });
}

describe("getMachineFingerprint (issue #3181)", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ getMachineFingerprint } = await import("../../src/services/machine-fingerprint.js"));
    fsMock.readFileSync.mockReset();
    execMock.execFile.mockReset();
  });

  it("hashes /etc/machine-id on linux, never returning the raw id", async () => {
    fsMock.readFileSync.mockReturnValue("abc123\n");
    const fp = await getMachineFingerprint("linux");
    expect(fp).toBe(expected("abc123"));
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(fp).not.toContain("abc123");
  });

  it("falls back to the dbus machine-id when /etc/machine-id is unreadable", async () => {
    fsMock.readFileSync.mockImplementation((file: string) => {
      if (file === "/etc/machine-id") throw new Error("ENOENT");
      return "dbus-id";
    });
    expect(await getMachineFingerprint("linux")).toBe(expected("dbus-id"));
  });

  it("is undefined on linux when neither file is readable or both are empty", async () => {
    fsMock.readFileSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    expect(await getMachineFingerprint("linux")).toBeUndefined();
    fsMock.readFileSync.mockReturnValue("  \n");
    expect(await getMachineFingerprint("linux")).toBeUndefined();
  });

  it("reads MachineGuid from the registry on win32", async () => {
    execReturns(
      "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    11111111-2222\r\n",
    );
    expect(await getMachineFingerprint("win32")).toBe(expected("11111111-2222"));
    expect(execMock.execFile.mock.calls[0][0]).toBe("reg");
  });

  it("reads IOPlatformUUID from ioreg on darwin", async () => {
    execReturns('    | "IOPlatformUUID" = "AAAA-BBBB"\n');
    expect(await getMachineFingerprint("darwin")).toBe(expected("AAAA-BBBB"));
    expect(execMock.execFile.mock.calls[0][0]).toBe("ioreg");
  });

  it("is undefined when the probe fails or its output has no id", async () => {
    execFails();
    expect(await getMachineFingerprint("win32")).toBeUndefined();
    expect(await getMachineFingerprint("darwin")).toBeUndefined();
    execReturns("nothing useful");
    expect(await getMachineFingerprint("win32")).toBeUndefined();
    expect(await getMachineFingerprint("darwin")).toBeUndefined();
  });

  it("is undefined on an unsupported platform", async () => {
    expect(await getMachineFingerprint("freebsd")).toBeUndefined();
  });
});

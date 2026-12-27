import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cscCandidates, ensureWindowsGhLauncher } from "../../src/services/windows-gh-launcher.js";

// The build decision, with a fake compiler. The launcher itself is run from
// real Windows shells in windows-gh-launcher-shells.test.ts.

let root: string | null = null;

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = null;
  vi.restoreAllMocks();
});

function hooks() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-launcher-"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(root, "windows"));
  fs.writeFileSync(path.join(root, "windows", "gh-launcher.cs"), "// source");
  return { bin, exe: path.join(bin, "gh.exe"), cmd: path.join(bin, "gh.cmd") };
}

const succeed = (_source: string, out: string) => fs.writeFileSync(out, "exe");
const fail = () => {
  throw new Error("no compiler");
};

describe("ensureWindowsGhLauncher", () => {
  it("builds gh.exe once, and again when the source is newer", () => {
    const { bin, exe } = hooks();
    const compile = vi.fn(succeed);
    ensureWindowsGhLauncher(bin, compile);
    ensureWindowsGhLauncher(bin, compile);
    expect(compile).toHaveBeenCalledTimes(1);
    fs.utimesSync(exe, new Date(0), new Date(0));
    ensureWindowsGhLauncher(bin, compile);
    expect(compile).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(bin)).toEqual(["gh.exe"]);
  });

  it("leaves a gh.cmd that fails when it cannot build, and removes it later", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { bin, exe, cmd } = hooks();
    ensureWindowsGhLauncher(bin, fail);
    expect(fs.readFileSync(cmd, "utf8")).toContain("exit /b 1");
    expect(fs.existsSync(exe)).toBe(false);
    ensureWindowsGhLauncher(bin, succeed);
    expect(fs.existsSync(cmd)).toBe(false);
  });

  it("keeps an older gh.exe when the rebuild fails", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { bin, exe, cmd } = hooks();
    fs.writeFileSync(exe, "old");
    fs.utimesSync(exe, new Date(0), new Date(0));
    ensureWindowsGhLauncher(bin, fail);
    expect(fs.readFileSync(exe, "utf8")).toBe("old");
    expect(fs.existsSync(cmd)).toBe(false);
  });

  it("looks for the compiler under the Windows directory", () => {
    const found = cscCandidates({ SystemRoot: "W" });
    expect(found).toHaveLength(3);
    expect(found[0]).toBe(path.join("W", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"));
  });
});

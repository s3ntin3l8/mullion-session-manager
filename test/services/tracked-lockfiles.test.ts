import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitEnv } from "../../src/services/git-env.js";
import {
  acceptLockfileRelPath,
  collectTrackedLockfilePaths,
  listTrackedLockfiles,
} from "../../src/services/tracked-lockfiles.js";

const NAMES = ["package-lock.json", "pnpm-lock.yaml"] as const;
const allowed = new Set<string>(NAMES);

describe("tracked lockfiles (#3594)", () => {
  it("rejects a path that escapes the checkout or is not a lockfile", () => {
    expect(acceptLockfileRelPath("frontend/package-lock.json", allowed)).toBe(
      "frontend/package-lock.json",
    );
    expect(acceptLockfileRelPath("../package-lock.json", allowed)).toBeNull();
    expect(acceptLockfileRelPath("frontend/../../package-lock.json", allowed)).toBeNull();
    expect(acceptLockfileRelPath("/etc/package-lock.json", allowed)).toBeNull();
    expect(acceptLockfileRelPath("frontend/readme.md", allowed)).toBeNull();
    expect(acceptLockfileRelPath("frontend\\package-lock.json", allowed)).toBeNull();
  });

  it("caps the list and drops a record the byte cut split in half", () => {
    const raw = Buffer.from("z/package-lock.json\0a/package-lock.json\0b/pnpm-lock.yaml\0");
    const capped = collectTrackedLockfilePaths(raw, NAMES, { maxCount: 2, byteCapped: false });
    expect(capped).toEqual({
      paths: ["a/package-lock.json", "b/pnpm-lock.yaml"],
      truncated: true,
    });
    // Cut in the middle of the second record: only the first complete one remains.
    const cut = collectTrackedLockfilePaths(raw.subarray(0, 24), NAMES, {
      maxCount: 10,
      byteCapped: true,
    });
    expect(cut).toEqual({ paths: ["z/package-lock.json"], truncated: true });
  });

  it("lists a tracked nested lockfile and ignores an untracked one", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "lockfiles-"));
    try {
      mkdirSync(path.join(cwd, "frontend"));
      writeFileSync(path.join(cwd, "package-lock.json"), "{}\n");
      writeFileSync(path.join(cwd, "frontend", "package-lock.json"), "{}\n");
      writeFileSync(path.join(cwd, "frontend", "pnpm-lock.yaml"), "nope\n");
      execFileSync("git", ["init", "-b", "main"], { cwd, env: gitEnv() });
      execFileSync("git", ["add", "package-lock.json", "frontend/package-lock.json"], {
        cwd,
        env: gitEnv(),
      });
      const listed = await listTrackedLockfiles(cwd, NAMES);
      expect(listed).toEqual({
        ok: true,
        paths: ["frontend/package-lock.json", "package-lock.json"],
        truncated: false,
      });
      const tiny = await listTrackedLockfiles(cwd, NAMES, { maxBytes: 8 });
      expect(tiny.ok).toBe(true);
      if (tiny.ok) expect(tiny.truncated).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("is no list when the directory is not a git repo", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "lockfiles-norepo-"));
    try {
      writeFileSync(path.join(cwd, "package-lock.json"), "{}\n");
      expect(await listTrackedLockfiles(cwd, NAMES)).toEqual({ ok: false });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

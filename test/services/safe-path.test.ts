import { describe, it, expect } from "vitest";
import path from "node:path";
import {
  PathEscapeError,
  __testing,
  isSafeAbsolutePath,
  resolveSymlinkTargetWithin,
  resolveWithin,
} from "../../src/services/safe-path.js";

// mullion-reviewer review, PR #1102 — resolveWithin/resolveSymlinkTargetWithin
// had no dedicated test file of their own, only indirect coverage through
// host-files.test.ts's and project-setup.test.ts's call sites. Both are now
// the shared gate for two wire-reachable handlers (routes/internal.ts's
// /internal/read-files and /internal/write-files), so they get direct
// coverage here too.

describe("resolveWithin", () => {
  const root = "/tmp/mullion-safe-path-root";

  it("resolves a plain relative path inside root", () => {
    expect(resolveWithin(root, "a/b.txt")).toBe(path.join(root, "a", "b.txt"));
  });

  it("resolves root itself", () => {
    expect(resolveWithin(root, ".")).toBe(path.resolve(root));
  });

  it("throws PathEscapeError for a relative traversal outside root", () => {
    expect(() => resolveWithin(root, "../outside")).toThrow(PathEscapeError);
  });

  it("throws PathEscapeError for an absolute path outside root", () => {
    expect(() => resolveWithin(root, "/etc/passwd")).toThrow(PathEscapeError);
  });
});

describe("resolveSymlinkTargetWithin", () => {
  const root = "/tmp/mullion-safe-path-root";

  it("resolves a relative target against the symlink's own directory", () => {
    // Symlink at root/a/b/link, target "../../c" -> root/a/b -> root/c
    const resolved = resolveSymlinkTargetWithin(root, "a/b/link", "../../c");
    expect(resolved).toBe(path.join(root, "c"));
  });

  it("throws PathEscapeError for a relative target that escapes root", () => {
    expect(() => resolveSymlinkTargetWithin(root, "a/b/link", "../../../../etc/passwd")).toThrow(
      PathEscapeError,
    );
  });

  it("throws PathEscapeError for an ABSOLUTE target, never silently mangling it into an in-bounds one", () => {
    // The bug this function exists to fix: path.join("a/b", "/etc/passwd")
    // silently produces "a/b/etc/passwd" (strips the leading slash), which
    // would pass containment while symlinkSync itself still receives the
    // real, unmangled "/etc/passwd". path.resolve correctly resets on an
    // absolute second argument instead, so this must throw.
    expect(() => resolveSymlinkTargetWithin(root, "a/b/link", "/etc/passwd")).toThrow(
      PathEscapeError,
    );
  });

  it("allows an absolute target that happens to already be inside root", () => {
    const resolved = resolveSymlinkTargetWithin(root, "a/b/link", path.join(root, "c"));
    expect(resolved).toBe(path.join(root, "c"));
  });
});

// Issue #3691 — the absolute-path guard was written out nine times, byte for
// byte, across the git services and the dock config; it now lives here once.
//
// Issue #3724 — the extraction was behaviour-preserving, and the behaviour it
// preserved had a ".." clause that could not fire: `normalize` resolves every
// ".." against the root before the scan runs, and POSIX cannot escape the
// root, so an absolute path never had a ".." segment left to find. The shared
// guard now scans the RAW path, so the clause fires and
// "/tmp/../etc/passwd" is rejected — which is what the guard's name, its
// callers' comments and its error messages have always said.
describe("isSafeAbsolutePath", () => {
  it("accepts an absolute path", () => {
    expect(isSafeAbsolutePath("/tmp/project")).toBe(true);
  });

  it("accepts the filesystem root", () => {
    expect(isSafeAbsolutePath("/")).toBe(true);
  });

  it("rejects a relative path", () => {
    expect(isSafeAbsolutePath("relative/path")).toBe(false);
  });

  it("rejects an empty path", () => {
    expect(isSafeAbsolutePath("")).toBe(false);
  });

  it("rejects a relative path with a '..' segment", () => {
    expect(isSafeAbsolutePath("../escape")).toBe(false);
  });

  // Issue #3724 — the scan used to read `path.normalize(p)`, which resolves
  // every ".." against the root before the scan runs, so an absolute path
  // never had a ".." segment left to find and the clause was unreachable:
  // "/tmp/../etc/passwd" was accepted while the guard's name, every caller's
  // comment and the error message it produces all promised it was rejected.
  // The scan now reads the raw path.
  it("rejects an absolute path whose '..' segments normalize away", () => {
    expect(isSafeAbsolutePath("/tmp/../etc/passwd")).toBe(false);
    expect(isSafeAbsolutePath("/a/../../b")).toBe(false);
    expect(isSafeAbsolutePath("/..")).toBe(false);
    expect(isSafeAbsolutePath("/tmp/..")).toBe(false);
  });

  it("accepts an absolute path whose '..' is not a segment of its own", () => {
    // "..hidden" is a file name, not a traversal segment.
    expect(isSafeAbsolutePath("/tmp/..hidden/x")).toBe(true);
    // A "." segment is not a traversal either.
    expect(isSafeAbsolutePath("/tmp/./x")).toBe(true);
  });

  // The Windows arm of the separator split is only reachable on win32, and
  // this file does not run there — so it is pinned here, against
  // `path.win32`, where the guard's behaviour for a Windows path is the
  // thing that matters: a path may spell its separators either way, and
  // "C:/tmp/../etc" carries a ".." exactly as "C:\tmp\..\etc" does.
  it("rejects a Windows path with a '..' segment, on any host", () => {
    expect(__testing.isSafeAbsolutePathWith("C:\\tmp\\..\\etc", path.win32)).toBe(false);
    expect(__testing.isSafeAbsolutePathWith("C:/tmp/../etc", path.win32)).toBe(false);
  });

  it("accepts a Windows path without a '..' segment, on any host", () => {
    expect(__testing.isSafeAbsolutePathWith("C:\\tmp\\project", path.win32)).toBe(true);
    expect(__testing.isSafeAbsolutePathWith("C:/tmp/project", path.win32)).toBe(true);
  });
});

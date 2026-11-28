import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  copyWorktreeInclude,
  copyWorktreeIncludeAsync,
  readWorktreeInclude,
  resolveWorktreeIncludeEntry,
} from "../../src/hooks/worktree-include.mjs";

// The one `.worktreeinclude` implementation the hook, `make wt` and the
// backend share. Plain directories stand in for the checkouts: the module
// does no git of its own.

let tmp: string;
let root: string;
let dest: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wt-include-")));
  root = path.join(tmp, "main");
  dest = path.join(tmp, "main", ".wt", "feature");
  fs.mkdirSync(dest, { recursive: true });
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function list(...lines: string[]) {
  fs.writeFileSync(path.join(root, ".worktreeinclude"), `${lines.join("\n")}\n`);
}

// Both variants must behave the same, so every rule runs against each.
const variants = [
  ["sync", (r: string, d: string) => Promise.resolve(copyWorktreeInclude(r, d))],
  ["async", (r: string, d: string) => copyWorktreeIncludeAsync(r, d)],
] as const;

describe("readWorktreeInclude", () => {
  it("drops comments and blank lines, trims, and handles CRLF", () => {
    fs.writeFileSync(
      path.join(root, ".worktreeinclude"),
      "# heading\r\n\r\n  .env  \r\n   # indented comment\r\nconfig/local.json\r\n",
    );
    expect(readWorktreeInclude(root)).toEqual([".env", "config/local.json"]);
  });

  it("is empty when there is no .worktreeinclude", () => {
    expect(readWorktreeInclude(root)).toEqual([]);
  });
});

describe.each(variants)("copyWorktreeInclude (%s)", (_name, copy) => {
  it("copies listed files and directories, keeping the file mode", async () => {
    fs.writeFileSync(path.join(root, ".env"), "SECRET=1");
    fs.chmodSync(path.join(root, ".env"), 0o600);
    fs.mkdirSync(path.join(root, "config", "nested"), { recursive: true });
    fs.writeFileSync(path.join(root, "config", "nested", "a.json"), "{}");
    list("# secrets", ".env", "", "config");

    expect(await copy(root, dest)).toEqual([".env", "config"]);
    expect(fs.readFileSync(path.join(dest, ".env"), "utf8")).toBe("SECRET=1");
    expect(fs.statSync(path.join(dest, ".env")).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(dest, "config", "nested", "a.json"), "utf8")).toBe("{}");
  });

  it("is a no-op without a .worktreeinclude", async () => {
    fs.writeFileSync(path.join(root, ".env"), "SECRET=1");
    expect(await copy(root, dest)).toEqual([]);
    expect(fs.existsSync(path.join(dest, ".env"))).toBe(false);
  });

  it("skips a missing entry and copies the rest", async () => {
    fs.writeFileSync(path.join(root, ".env"), "SECRET=1");
    list("missing.txt", ".env");
    expect(await copy(root, dest)).toEqual([".env"]);
  });

  it("never overwrites what the destination already has", async () => {
    fs.writeFileSync(path.join(root, ".env"), "FROM_MAIN=1");
    fs.writeFileSync(path.join(dest, ".env"), "MINE=1");
    list(".env");
    expect(await copy(root, dest)).toEqual([]);
    expect(fs.readFileSync(path.join(dest, ".env"), "utf8")).toBe("MINE=1");
  });

  it("drops a path that escapes the root, lexically or absolutely", async () => {
    fs.writeFileSync(path.join(tmp, "outside.txt"), "x");
    list("../outside.txt", path.join(tmp, "outside.txt"), ".");
    expect(await copy(root, dest)).toEqual([]);
    expect(fs.existsSync(path.join(dest, "outside.txt"))).toBe(false);
  });

  it("skips a symlink, and symlinks inside a listed directory", async () => {
    fs.writeFileSync(path.join(tmp, "outside.txt"), "secret");
    fs.symlinkSync(path.join(tmp, "outside.txt"), path.join(root, "link.txt"));
    fs.mkdirSync(path.join(root, "dir"));
    fs.writeFileSync(path.join(root, "dir", "real.txt"), "ok");
    fs.symlinkSync(path.join(tmp, "outside.txt"), path.join(root, "dir", "link.txt"));
    list("link.txt", "dir");

    expect(await copy(root, dest)).toEqual(["dir"]);
    expect(fs.existsSync(path.join(dest, "link.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(dest, "dir", "real.txt"), "utf8")).toBe("ok");
    expect(fs.existsSync(path.join(dest, "dir", "link.txt"))).toBe(false);
  });

  it("does not follow a symlinked directory out of the source root", async () => {
    const elsewhere = path.join(tmp, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, "secret.txt"), "x");
    fs.symlinkSync(elsewhere, path.join(root, "linkdir"));
    list("linkdir/secret.txt");
    expect(await copy(root, dest)).toEqual([]);
    expect(fs.existsSync(path.join(dest, "linkdir"))).toBe(false);
  });

  it("does not write through a symlinked directory in the destination", async () => {
    const elsewhere = path.join(tmp, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.join(root, "conf"));
    fs.writeFileSync(path.join(root, "conf", "local.json"), "{}");
    // A tracked symlink in the new worktree, pointing out of it.
    fs.symlinkSync(elsewhere, path.join(dest, "conf"));
    list("conf/local.json");
    expect(await copy(root, dest)).toEqual([]);
    expect(fs.existsSync(path.join(elsewhere, "local.json"))).toBe(false);
  });
});

describe("resolveWorktreeIncludeEntry", () => {
  it("names both ends for an entry it would copy", () => {
    fs.writeFileSync(path.join(root, ".env"), "x");
    expect(resolveWorktreeIncludeEntry(root, dest, ".env")).toEqual({
      from: path.join(root, ".env"),
      to: path.join(dest, ".env"),
      rel: ".env",
    });
  });

  it("refuses when the destination itself is missing", () => {
    fs.writeFileSync(path.join(root, ".env"), "x");
    expect(resolveWorktreeIncludeEntry(root, path.join(tmp, "nope"), ".env")).toBeNull();
  });
});

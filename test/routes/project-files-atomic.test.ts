// Both user-file writers replace their target atomically (#4456): a failed
// write leaves the old content, and mode, hard links and symlinks survive.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as NodeFs from "node:fs";
import { closeDb } from "../../src/db/client.js";

const faults = vi.hoisted(() => ({
  /** Fail a descriptor write of content holding this marker, halfway through. */
  marker: "WRITE-FAILS",
  /** Report this file as another user's, and refuse to hand ownership over. */
  foreignIno: 0,
  /** Refuse to create a temp file, as a read-only directory does. */
  noTemp: false,
  /** Runs after the temp file is flushed, before it takes the target's name. */
  afterFlush: undefined as (() => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof NodeFs>();
  const mocked = {
    ...real,
    writeFileSync: (file: unknown, data: unknown, options?: unknown) => {
      if (typeof file === "number" && String(data).includes(faults.marker)) {
        real.writeSync(file, String(data).slice(0, 3));
        throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
      }
      return real.writeFileSync(file as number, data as string, options as undefined);
    },
    openSync: (file: string, flags: number, mode?: number) => {
      if (faults.noTemp && path.basename(file).startsWith(".mullion-part-")) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return real.openSync(file, flags, mode);
    },
    fstatSync: (fd: number) => {
      const st = real.fstatSync(fd);
      if (st.ino === faults.foreignIno) st.uid += 1;
      return st;
    },
    fchownSync: (fd: number, uid: number, gid: number) => {
      if (faults.foreignIno) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return real.fchownSync(fd, uid, gid);
    },
    fsyncSync: (fd: number) => {
      real.fsyncSync(fd);
      faults.afterFlush?.();
    },
  };
  return { ...mocked, default: mocked };
});

const tmpDb = path.join(os.tmpdir(), `project-files-atomic-test-${process.pid}.db`);
process.env.DATABASE_URL = `file:${tmpDb}`;

const { buildApp } = await import("../../src/app.js");

describe("atomic project file and dock config writes", () => {
  let cwd: string;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
  });

  beforeEach(async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-atomic-write-"));
    app = await buildApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "atomic", cwd },
    });
    projectId = created.json().id as number;
  });

  afterEach(async () => {
    faults.foreignIno = 0;
    faults.noTemp = false;
    faults.afterFlush = undefined;
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  const at = (rel: string) => path.join(cwd, rel);
  const read = (rel: string) => fs.readFileSync(at(rel), "utf8");
  const leftovers = (rel = "") =>
    fs.readdirSync(at(rel)).filter((name) => name.startsWith(".mullion-part-"));
  const put = (rel: string, content: string, extra: object = {}) =>
    app.inject({
      method: "PUT",
      url: `/api/projects/${projectId}/file`,
      payload: { path: rel, content, ...extra },
    });
  const putDock = (id: string) =>
    app.inject({
      method: "PUT",
      url: `/api/projects/${projectId}/dock/config`,
      payload: { controls: [{ id, title: id, command: "echo" }] },
    });
  const file = (rel: string, content: string, mode = 0o600) => {
    fs.writeFileSync(at(rel), content);
    fs.chmodSync(at(rel), mode);
  };

  it("leaves the original and no temp file when the write fails", async () => {
    file(".env", "A=1\n");
    expect((await put(".env", faults.marker)).statusCode).toBe(500);
    expect((await put("new.txt", faults.marker, { create: true })).statusCode).toBe(500);
    expect(read(".env")).toBe("A=1\n");
    expect(fs.existsSync(at("new.txt"))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("leaves dock.json and no temp file when its write fails", async () => {
    expect((await putDock("old")).statusCode).toBe(200);
    const before = read(".crs/dock.json");
    expect((await putDock(faults.marker)).statusCode).toBe(500);
    expect(read(".crs/dock.json")).toBe(before);
    expect(leftovers(".crs")).toEqual([]);
  });

  it("replaces the file, keeping its mode and returning an mtime the next save accepts", async () => {
    file(".env", "A=1\n", 0o640);
    const ino = fs.statSync(at(".env")).ino;
    const first = await put(".env", "A=2\n");
    expect(first.statusCode).toBe(200);
    expect(fs.statSync(at(".env")).mode & 0o7777).toBe(0o640);
    expect(fs.statSync(at(".env")).ino).not.toBe(ino);
    const next = await put(".env", "A=3\n", { expectedMtimeMs: first.json().mtimeMs });
    expect(next.statusCode).toBe(200);

    expect((await putDock("a")).statusCode).toBe(200);
    fs.chmodSync(at(".crs/dock.json"), 0o600);
    expect((await putDock("b")).statusCode).toBe(200);
    expect(fs.statSync(at(".crs/dock.json")).mode & 0o7777).toBe(0o600);
  });

  it("writes in place when the file has a second hard link", async () => {
    file("a.txt", "old");
    fs.linkSync(at("a.txt"), at("b.txt"));
    expect((await put("a.txt", "new")).statusCode).toBe(200);
    expect(read("b.txt")).toBe("new");
    expect(fs.statSync(at("a.txt")).nlink).toBe(2);
  });

  it("writes in place when the owner can't be kept, or no temp file can be made", async () => {
    file("a.txt", "old");
    const ino = fs.statSync(at("a.txt")).ino;
    faults.foreignIno = ino;
    expect((await put("a.txt", "theirs")).statusCode).toBe(200);
    faults.foreignIno = 0;
    faults.noTemp = true;
    expect((await put("a.txt", "locked dir")).statusCode).toBe(200);
    expect(read("a.txt")).toBe("locked dir");
    expect(fs.statSync(at("a.txt")).ino).toBe(ino);
    expect((await put("b.txt", "x", { create: true })).statusCode).toBe(503);
    expect(leftovers()).toEqual([]);
  });

  it("does not rename over an edit made while the temp file was written", async () => {
    file("a.txt", "loaded");
    const { mtimeMs } = fs.statSync(at("a.txt"));
    faults.afterFlush = () => {
      fs.writeFileSync(at("a.txt"), "agent's edit");
      fs.utimesSync(at("a.txt"), new Date(), new Date(mtimeMs + 5000));
    };
    const res = await put("a.txt", "mine", { expectedMtimeMs: mtimeMs });
    expect(res.statusCode).toBe(409);
    expect(read("a.txt")).toBe("agent's edit");
    expect(leftovers()).toEqual([]);
  });

  it("does not replace a dock.json edited or created while the temp file was written", async () => {
    const put = (expectedMtimeMs: number | null) =>
      app.inject({
        method: "PUT",
        url: `/api/projects/${projectId}/dock/config`,
        payload: { controls: [], expectedMtimeMs },
      });
    const agentWrites = (mtimeMs: number) => () => {
      fs.writeFileSync(at(".crs/dock.json"), "agent's edit");
      fs.utimesSync(at(".crs/dock.json"), new Date(), new Date(mtimeMs));
    };
    faults.afterFlush = agentWrites(1000);
    expect((await put(null)).statusCode).toBe(409);
    expect(read(".crs/dock.json")).toBe("agent's edit");

    faults.afterFlush = agentWrites(9000);
    expect((await put(fs.statSync(at(".crs/dock.json")).mtimeMs)).statusCode).toBe(409);
    expect(read(".crs/dock.json")).toBe("agent's edit");
    expect(leftovers(".crs")).toEqual([]);
  });

  it("follows a link inside the project and refuses one that leaves it", async () => {
    file(".env.local", "A=1\n");
    fs.symlinkSync(".env.local", at(".env"));
    expect((await put(".env", "A=2\n")).statusCode).toBe(200);
    expect(fs.lstatSync(at(".env")).isSymbolicLink()).toBe(true);
    expect(read(".env.local")).toBe("A=2\n");

    const outside = `${cwd}-outside`;
    fs.writeFileSync(outside, "keep");
    try {
      fs.symlinkSync(outside, at("out"));
      expect((await put("out", "no")).statusCode).toBe(400);
      fs.mkdirSync(at(".crs"));
      fs.symlinkSync(outside, at(".crs/dock.json"));
      expect((await putDock("a")).statusCode).toBe(400);
      expect(fs.lstatSync(at(".crs/dock.json")).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outside, "utf8")).toBe("keep");
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });
});

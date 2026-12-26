import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  sessionWorkersPath,
  writeSessionWorkersFile,
} from "../../src/services/session-workers-file.js";
import {
  cleanupSessionFiles,
  sweepOrphanedSessionTmpDirs,
} from "../../src/services/session-files-cleanup.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-workers-"));
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("writeSessionWorkersFile", () => {
  it("writes the number alone, and only when it changed", () => {
    const file = sessionWorkersPath(dir, "7");
    writeSessionWorkersFile(dir, "7", 8);
    expect(fs.readFileSync(file, "utf8")).toBe("8");

    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(file, past, past);
    writeSessionWorkersFile(dir, "7", 8);
    expect(fs.statSync(file).mtimeMs).toBeLessThan(Date.now() - 30_000);

    writeSessionWorkersFile(dir, "7", 3);
    expect(fs.readFileSync(file, "utf8")).toBe("3");
    expect(fs.readdirSync(dir)).toEqual(["7.workers"]);
  });

  it.skipIf(process.platform === "win32")("follows no link planted at either name", () => {
    // The read's target holds the number being written: a read that followed the
    // link would see "unchanged" and leave the link in place.
    const read = path.join(dir, "read-victim");
    fs.writeFileSync(read, "3");
    fs.symlinkSync(read, sessionWorkersPath(dir, "7"));
    const written = path.join(dir, "write-victim");
    fs.writeFileSync(written, "8");
    fs.symlinkSync(written, path.join(dir, "7.workers.new"));

    writeSessionWorkersFile(dir, "7", 3);

    expect(fs.readFileSync(written, "utf8")).toBe("8");
    expect(fs.lstatSync(sessionWorkersPath(dir, "7")).isFile()).toBe(true);
  });

  it("is removed with the session's files, a left-over temporary file too", async () => {
    writeSessionWorkersFile(dir, "7", 8);
    fs.writeFileSync(path.join(dir, "7.workers.new"), "8");

    await cleanupSessionFiles(dir, "7");

    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe("the orphan sweep", () => {
  it("removes a dead session's workers files", async () => {
    writeSessionWorkersFile(dir, "7", 8);
    fs.writeFileSync(path.join(dir, "7.workers.new"), "8");
    // Aged: a just-written file's mtime can be a fraction later than `Date.now()`.
    const past = new Date(Date.now() - 60_000);
    for (const name of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, name), past, past);

    const swept = await sweepOrphanedSessionTmpDirs(dir, (ids) => new Set(ids), new Set(), 0);

    expect(swept).toBe(1);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

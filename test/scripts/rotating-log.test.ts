import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOG_MAX_BYTES, RotatingLog } from "../../scripts/rotating-log.mjs";

const tmpDirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-rotlog-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("RotatingLog", () => {
  it("appends, and carries on from a file that already has content", () => {
    const file = path.join(tmpDir(), "logs", "mullion.log");
    const first = new RotatingLog(file, 1000);
    first.write("one\n");
    first.close();
    const second = new RotatingLog(file, 1000);
    second.write("two\n");
    second.close();
    expect(fs.readFileSync(file, "utf8")).toBe("one\ntwo\n");
  });

  it("rotates to <file>.1 when a write would pass the limit, keeping one generation", () => {
    const file = path.join(tmpDir(), "mullion.log");
    const log = new RotatingLog(file, 10);
    log.write("aaaaaaaa\n"); // 9 bytes
    log.write("bbbbbbbb\n"); // would be 18 > 10 → rotate first
    log.write("cccccccc\n"); // rotates again, replacing .1
    log.close();
    expect(fs.readFileSync(`${file}.1`, "utf8")).toBe("bbbbbbbb\n");
    expect(fs.readFileSync(file, "utf8")).toBe("cccccccc\n");
  });

  it("never rotates an empty file for one oversized write", () => {
    const file = path.join(tmpDir(), "mullion.log");
    const log = new RotatingLog(file, 4);
    log.write("a line longer than the limit\n");
    log.close();
    expect(fs.existsSync(`${file}.1`)).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("a line longer than the limit\n");
  });

  it("never throws: a log that cannot be written loses the line, not the supervisor", () => {
    const file = path.join(tmpDir(), "mullion.log");
    const log = new RotatingLog(file, 1000);
    log.write("before\n");
    log.close();
    // fd closed under it: the old code threw EBADF here, inside a stream handler.
    expect(() => log.write("after close\n")).not.toThrow();
    // ...and a later write recovers by reopening.
    log.write("recovered\n");
    log.close();
    expect(fs.readFileSync(file, "utf8")).toContain("recovered");
  });

  it("keeps appending, and does not rotate on every write, when the old generation cannot be replaced", () => {
    const file = path.join(tmpDir(), "mullion.log");
    // A non-empty directory at <file>.1 makes the rename fail.
    fs.mkdirSync(`${file}.1`);
    fs.writeFileSync(path.join(`${file}.1`, "occupied"), "x");
    const log = new RotatingLog(file, 25);
    const lines = ["aaaaaaaa\n", "bbbbbbbb\n", "cccccccc\n", "dddddddd\n", "eeeeeeee\n"];
    for (const line of lines) log.write(line);
    log.close();
    // Nothing lost, nothing thrown, and the occupant is untouched.
    expect(fs.readFileSync(file, "utf8")).toBe(lines.join(""));
    expect(fs.readFileSync(path.join(`${file}.1`, "occupied"), "utf8")).toBe("x");
  });

  it("rotates an oversized file left by an earlier run on its first write, keeping it as .1", () => {
    const file = path.join(tmpDir(), "mullion.log");
    fs.writeFileSync(file, "x".repeat(50));
    const log = new RotatingLog(file, 20);
    log.write("fresh\n");
    log.close();
    expect(fs.readFileSync(`${file}.1`, "utf8")).toBe("x".repeat(50));
    expect(fs.readFileSync(file, "utf8")).toBe("fresh\n");
  });

  it("drops lines instead of throwing when the log directory is unwritable", () => {
    const dir = tmpDir();
    const file = path.join(dir, "mullion.log");
    const log = new RotatingLog(file, 1000);
    log.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, "a file where the directory was");
    expect(() => log.write("lost\n")).not.toThrow();
  });

  it("defaults to a 10 MiB limit", () => {
    expect(LOG_MAX_BYTES).toBe(10 * 1024 * 1024);
  });
});

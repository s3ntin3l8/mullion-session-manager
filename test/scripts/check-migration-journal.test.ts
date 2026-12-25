// Issue #4526 — the journal check in `npm run lint`.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkMigrationJournal } from "../../scripts/check-migration-journal.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/check-migration-journal.mjs", import.meta.url));
const REAL = fileURLToPath(new URL("../../drizzle", import.meta.url));

describe("check-migration-journal.mjs", () => {
  let dir: string;

  const write = (name: string, data = "") => fs.writeFileSync(path.join(dir, name), data);
  const run = (target = dir) => spawnSync(process.execPath, [SCRIPT, target], { encoding: "utf8" });

  function journal(...entries: [idx: number, tag: string, when: number][]): void {
    write(
      "meta/_journal.json",
      JSON.stringify({ entries: entries.map(([idx, tag, when]) => ({ idx, tag, when })) }),
    );
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "migration-journal-test-"));
    fs.mkdirSync(path.join(dir, "meta"));
    for (const n of ["0000", "0001"]) write(`meta/${n}_snapshot.json`);
    write("0000_a.sql");
    write("0001_b.sql");
    journal([0, "0000_a", 1], [1, "0001_b", 2]);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("passes a consistent directory and this repository's drizzle/", () => {
    expect(run().status).toBe(0);
    expect(run(REAL).stderr).toBe("");
    expect(run(REAL).status).toBe(0);
  });

  it("fails on a duplicate number", () => {
    write("0001_c.sql");
    journal([0, "0000_a", 1], [1, "0001_b", 2], [2, "0001_c", 3]);
    expect(run().stderr).toContain("number 0001 is used twice");
  });

  it("fails on a missing snapshot", () => {
    fs.rmSync(path.join(dir, "meta/0001_snapshot.json"));
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no snapshot meta/0001_snapshot.json");
  });

  it("fails on a when that goes backwards and on a gap in idx", () => {
    journal([0, "0000_a", 5], [2, "0001_b", 4]);
    const { stderr } = run();
    expect(stderr).toContain("when 4 is not later than");
    expect(stderr).toContain("idx 2 does not follow 0");
  });

  it("fails on files and entries without a partner", () => {
    write("0002_orphan.sql");
    write("meta/0003_snapshot.json");
    journal([0, "0000_a", 1], [1, "0001_b", 2], [2, "0004_gone", 3]);
    const { stderr } = run();
    expect(stderr).toContain("0002_orphan.sql: not in the journal");
    expect(stderr).toContain("meta/0003_snapshot.json: no journal entry");
    expect(stderr).toContain("0004_gone: no SQL file");
  });

  it("fails on a journal it cannot read", () => {
    write("meta/_journal.json", "<<<<<<< HEAD\n");
    expect(run().stderr).toContain("cannot be read");
  });

  // In this process, unlike the runs above, so coverage sees the checker.
  it("reports each broken rule to a caller that imports it", () => {
    expect(checkMigrationJournal(dir)).toEqual([]);

    journal([0, "0000_a", 1], [1, "0001_b", 2], [2, "0001_b", 3], [5, "0004_gone", 3]);
    expect(checkMigrationJournal(dir)).toEqual(
      expect.arrayContaining([
        "0004_gone: idx 5 does not follow 2",
        "0004_gone: when 3 is not later than 0001_b's 3",
        "0001_b: listed twice in the journal",
        "0004_gone: no SQL file",
        "0004_gone: no snapshot meta/0004_snapshot.json",
      ]),
    );

    write("meta/_journal.json", "<<<<<<< HEAD\n");
    expect(checkMigrationJournal(dir)).toEqual([expect.stringContaining("cannot be read")]);
  });
});

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import Database from "better-sqlite3";
import { ensureDb, getDb, closeDb } from "../../src/db/client.js";

const INIT = [
  "CREATE TABLE parent (id integer PRIMARY KEY, name text)",
  `CREATE TABLE kid (id integer PRIMARY KEY,
     parent_id integer REFERENCES parent(id) ON DELETE cascade)`,
  `CREATE TABLE loose (id integer PRIMARY KEY,
     parent_id integer REFERENCES parent(id) ON DELETE set null)`,
];
// The shape drizzle-kit generates for a constraint change on a parent.
const REBUILD = [
  "PRAGMA foreign_keys=OFF",
  "CREATE TABLE __new_parent (id integer PRIMARY KEY, name text NOT NULL)",
  "INSERT INTO __new_parent SELECT id, name FROM parent",
  "DROP TABLE parent",
  "ALTER TABLE __new_parent RENAME TO parent",
  "PRAGMA foreign_keys=ON",
];

describe("ensureDb() migrating an existing database", () => {
  let dir: string;
  let file: string;
  let folder: string;
  let migrations: string[][];
  const log = { info: vi.fn(), warn: vi.fn() };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "migrate-safely-"));
    file = path.join(dir, "app.db");
    folder = path.join(dir, "drizzle");
    fs.mkdirSync(path.join(folder, "meta"), { recursive: true });
    migrations = [];
    log.info.mockClear();
    log.warn.mockClear();
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Adds a migration and restarts, the way an update does. */
  function start(statements?: string[]) {
    if (statements) migrations.push(statements);
    const entries = migrations.map((sql, idx) => {
      fs.writeFileSync(path.join(folder, `m${idx}.sql`), sql.join(";--> statement-breakpoint\n"));
      return { idx, tag: `m${idx}`, when: 1000 + idx, breakpoints: true };
    });
    fs.writeFileSync(path.join(folder, "meta", "_journal.json"), JSON.stringify({ entries }));
    closeDb();
    return ensureDb(`file:${file}`, { log, migrationsFolder: folder }).$client;
  }

  const copies = () =>
    fs
      .readdirSync(dir)
      .filter((n) => n.includes(".pre-migrate-"))
      .sort();

  function seed() {
    start(INIT).exec(
      "INSERT INTO parent VALUES (1, 'p'); INSERT INTO kid VALUES (1, 1), (2, 1);" +
        "INSERT INTO loose VALUES (1, 1);",
    );
  }

  it("keeps every child row and reference through a table rebuild, with foreign keys back on", () => {
    seed();
    const sqlite = start(REBUILD);

    expect(sqlite.prepare("SELECT parent_id FROM kid").all()).toEqual([
      { parent_id: 1 },
      { parent_id: 1 },
    ]);
    expect(sqlite.prepare("SELECT parent_id FROM loose").all()).toEqual([{ parent_id: 1 }]);
    expect(sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("turns foreign keys back on when a migration fails", () => {
    seed();
    expect(() => start(["INSERT INTO nowhere VALUES (1)"])).toThrow();
    // The same connection getDb() hands to everyone else.
    expect(getDb().$client.pragma("foreign_keys", { simple: true })).toBe(1);
  });

  it("reports only the violations a migration added", () => {
    seed();
    start().exec("PRAGMA foreign_keys = OFF; INSERT INTO kid VALUES (8, 98)");

    start(["CREATE TABLE unrelated (id integer)"]);
    expect(log.warn).not.toHaveBeenCalled();

    start(["INSERT INTO loose VALUES (9, 99)"]);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      "Migration left 1 new foreign key violation(s): loose -> parent",
    );
  });

  it("copies a database with data once per pending migration and keeps three copies", () => {
    seed();
    expect(copies()).toEqual([]); // it was new and empty

    fs.writeFileSync(`${file}.pre-migrate-mine.bak`, "not ours");
    start(["ALTER TABLE parent ADD extra text"]);
    start(); // nothing pending
    const [first, ...others] = copies().filter((n) => !n.endsWith("-mine.bak"));
    expect(others).toEqual([]);
    expect(first).toMatch(/^app\.db\.pre-migrate-\d{8}T\d{9}Z-m0\.bak$/);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(dir, first)).mode & 0o777).toBe(0o600);
    }

    // The old schema, with the data.
    const copy = new Database(path.join(dir, first), { readonly: true });
    try {
      expect(copy.prepare("SELECT * FROM parent").all()).toEqual([{ id: 1, name: "p" }]);
    } finally {
      copy.close();
    }

    for (const n of [1, 2, 3]) start([`CREATE TABLE later_${n} (id integer)`]);
    expect(copies()).toHaveLength(4); // three of ours and the foreign file
    expect(copies()).not.toContain(first);
    expect(copies()).toContain("app.db.pre-migrate-mine.bak");
  });

  it("does not migrate when the copy cannot be written", () => {
    seed();
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("ENOSPC: no space left on device");
    });

    expect(() => start(["CREATE TABLE blocked (id integer)"])).toThrow(
      /Not migrating.*app\.db\.pre-migrate-.*ENOSPC/,
    );
    expect(copies()).toEqual([]);
    const sqlite = new Database(file, { readonly: true });
    try {
      expect(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'blocked'").get()).toBe(
        undefined,
      );
    } finally {
      sqlite.close();
    }
  });

  it("makes no copy of an in-memory database", () => {
    migrations.push(INIT);
    start();
    closeDb();
    expect(() => ensureDb("file::memory:", { log, migrationsFolder: folder })).not.toThrow();
    expect(log.info).not.toHaveBeenCalled();
  });
});

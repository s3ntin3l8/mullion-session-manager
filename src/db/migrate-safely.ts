import type Database from "better-sqlite3";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import fs from "node:fs";
import path from "node:path";

/** Pre-migration copies kept next to the database. */
const KEPT_COPIES = 3;

export interface MigrationLog {
  info(message: string): void;
  warn(message: string): void;
}

interface JournalEntry {
  tag: string;
  when: number;
}

interface Violation {
  table: string;
  parent: string;
}

/**
 * Runs the pending migrations without losing rows, after copying the database.
 *
 * Foreign keys must be off here, on the connection: drizzle runs all migrations
 * in one transaction, where SQLite ignores the `PRAGMA foreign_keys=OFF` of a
 * generated table rebuild, so its `DROP TABLE` would fire `ON DELETE CASCADE`.
 */
export function migrateSafely<T extends Record<string, unknown>>(
  db: BetterSQLite3Database<T>,
  sqlite: Database.Database,
  migrationsFolder: string,
  log: MigrationLog,
): void {
  const journal = JSON.parse(
    fs.readFileSync(path.join(migrationsFolder, "meta", "_journal.json"), "utf8"),
  ) as { entries: JournalEntry[] };
  const applied = lastApplied(sqlite);
  // The same comparison drizzle's migrator makes to pick what to run.
  const pending = journal.entries.some((e) => applied === null || e.when > applied);

  if (pending && !sqlite.memory && hasData(sqlite)) {
    const lastTag = journal.entries.find((e) => e.when === applied)?.tag ?? "unknown";
    log.info(`Copied the database to ${copyDatabase(sqlite, lastTag)} before migrating`);
    pruneCopies(sqlite.name, log);
  }

  const before = pending ? checkForeignKeys(sqlite, log) : [];
  sqlite.pragma("foreign_keys = OFF");
  try {
    migrate(db, { migrationsFolder });
  } finally {
    sqlite.pragma("foreign_keys = ON");
  }
  if (pending) reportNewViolations(before, checkForeignKeys(sqlite, log), log);
}

/** `created_at` of the newest applied migration, or null when none ran. */
function lastApplied(sqlite: Database.Database): number | null {
  const table = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get();
  if (!table) return null;
  const row = sqlite.prepare("SELECT MAX(created_at) AS at FROM __drizzle_migrations").get() as {
    at: number | string | null;
  };
  return row.at === null ? null : Number(row.at);
}

function hasData(sqlite: Database.Database): boolean {
  const tables = sqlite
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name <> '__drizzle_migrations'`,
    )
    .all() as { name: string }[];
  return tables.some(
    ({ name }) =>
      sqlite.prepare(`SELECT 1 FROM "${name.replaceAll('"', '""')}" LIMIT 1`).get() !== undefined,
  );
}

/**
 * Writes a consistent snapshot (WAL frames included) next to the database and
 * returns its path. It is written under a `.partial` name first, so that an
 * interrupted copy is never taken for a usable one. Throws if it can't be
 * written: migrating without a copy would leave no way back.
 */
function copyDatabase(sqlite: Database.Database, lastTag: string): string {
  const time = new Date().toISOString().replace(/[-:.]/g, "");
  const target = path.resolve(`${sqlite.name}.pre-migrate-${time}-${lastTag}.bak`);
  const partial = `${target}.partial`;
  try {
    // VACUUM INTO accepts an empty file, so the copy (it holds credentials) is
    // never readable by others, not even while it is being written. The same
    // descriptor syncs it, so the path is not opened a second time.
    const fd = fs.openSync(partial, "wx", 0o600);
    try {
      sqlite.prepare("VACUUM INTO ?").run(partial);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(partial, target);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw new Error(
      `Not migrating the database: could not write a copy of it to ${target}: ${(err as Error).message}`,
      { cause: err },
    );
  }
  return target;
}

/** Deletes all but the newest copies, and what an interrupted copy left. */
function pruneCopies(dbPath: string, log: MigrationLog): void {
  const dir = path.dirname(path.resolve(dbPath));
  const prefix = `${path.basename(dbPath)}.pre-migrate-`;
  const suffix = /^\d{8}T\d{9}Z-\w+\.bak(\.partial)?$/;
  try {
    const names = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(prefix) && suffix.test(n.slice(prefix.length)))
      .sort();
    const partials = names.filter((n) => n.endsWith(".partial"));
    const copies = names.filter((n) => !n.endsWith(".partial"));
    for (const name of [...partials, ...copies.slice(0, -KEPT_COPIES)]) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  } catch (err) {
    log.warn(`Could not delete old database copies in ${dir}: ${(err as Error).message}`);
  }
}

/** Never throws: the check only reports, so it must not stop the start. */
function checkForeignKeys(sqlite: Database.Database, log: MigrationLog): Violation[] {
  try {
    return sqlite.pragma("foreign_key_check") as Violation[];
  } catch (err) {
    log.warn(`Could not check the database's foreign keys: ${(err as Error).message}`);
    return [];
  }
}

/** Compares counts per table and parent: a rebuild may renumber rowids. */
function reportNewViolations(before: Violation[], after: Violation[], log: MigrationLog): void {
  const counts = new Map<string, number>();
  const add = (rows: Violation[], step: number) => {
    for (const { table, parent } of rows) {
      const key = `${table} -> ${parent}`;
      counts.set(key, (counts.get(key) ?? 0) + step);
    }
  };
  add(after, 1);
  add(before, -1);
  for (const [key, count] of counts) {
    if (count > 0) log.warn(`Migration left ${count} new foreign key violation(s): ${key}`);
  }
}

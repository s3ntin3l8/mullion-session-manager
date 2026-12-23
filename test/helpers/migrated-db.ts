// For a suite whose tests each need a fresh database: every buildApp() on an
// empty file runs all migrations. Migrate once per test file into memory and
// write that image out instead, so each test still starts from its own empty,
// migrated database.
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

let image: Buffer | undefined;

export function seedMigratedDb(dbPath: string): void {
  if (!image) {
    const db = new Database(":memory:");
    migrate(drizzle(db), { migrationsFolder: path.resolve("drizzle") });
    image = db.serialize();
    db.close();
  }
  // Callers pass predictable names under the shared temp dir: create the file
  // owner-only, and never write through something already sitting at that path.
  // The sidecars go too: SQLite would replay a leftover WAL onto the new image.
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
  fs.writeFileSync(dbPath, image, { flag: "wx", mode: 0o600 });
}

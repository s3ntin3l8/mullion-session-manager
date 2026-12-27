import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

// Issue #4690 — the migration that drops the coverage re-upload columns,
// `external_review_*` and `assignee` from `tasks` must keep every row and the
// rows that point at a task. Foreign keys stay ON here, so a table rebuild that
// fired a cascade or set-null on `sessions` or `task_parts` would show.
const FOLDER = path.resolve("drizzle");
const DROPS_ASSIGNEE = /ALTER TABLE `tasks` DROP COLUMN `assignee`/;
const DROPPED = [
  "coverage_reupload_head_sha",
  "coverage_reupload_count",
  "coverage_reupload_at",
  "external_review_requested_at",
  "external_review_note",
  "assignee",
];

interface Journal {
  entries: { idx: number; tag: string }[];
}

describe("tasks unused column drop (#4690)", () => {
  const paths: string[] = [];
  afterEach(() => {
    for (const p of paths.splice(0)) fs.rmSync(p, { recursive: true, force: true });
  });

  it("keeps the task, its session and its parts", () => {
    const journal = JSON.parse(
      fs.readFileSync(path.join(FOLDER, "meta", "_journal.json"), "utf8"),
    ) as Journal;
    const target = journal.entries.find((e) =>
      DROPS_ASSIGNEE.test(fs.readFileSync(path.join(FOLDER, `${e.tag}.sql`), "utf8")),
    );
    expect(target, "no migration drops tasks.assignee").toBeDefined();

    // A migrations folder that stops just before it.
    const before = fs.mkdtempSync(path.join(os.tmpdir(), "mig-before-"));
    paths.push(before);
    fs.mkdirSync(path.join(before, "meta"));
    const earlier = journal.entries.filter((x) => x.idx < target!.idx);
    for (const e of earlier) {
      fs.copyFileSync(path.join(FOLDER, `${e.tag}.sql`), path.join(before, `${e.tag}.sql`));
    }
    fs.writeFileSync(
      path.join(before, "meta", "_journal.json"),
      JSON.stringify({ ...journal, entries: earlier }),
    );

    const sqlite = new Database(":memory:");
    try {
      sqlite.pragma("foreign_keys = ON");
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: before });

      const now = Math.floor(Date.now() / 1000);
      sqlite
        .prepare("INSERT INTO projects (id, name, cwd, created_at) VALUES (1, 'p', '/srv/p', ?)")
        .run(now);
      sqlite
        .prepare(
          `INSERT INTO tasks (id, project_id, title, status, created_at, updated_at)
           VALUES (7, 1, 'kept', 'reviewing', ?, ?)`,
        )
        .run(now, now);
      sqlite
        .prepare(
          `INSERT INTO sessions (id, project_id, command, created_at, task_id)
           VALUES (3, 1, 'claude', ?, 7)`,
        )
        .run(now);
      sqlite.prepare("INSERT INTO task_parts (task_id, key, title) VALUES (7, 'k', 'part')").run();

      migrate(db, { migrationsFolder: FOLDER });

      const columns = (
        sqlite.prepare("SELECT name FROM pragma_table_info('tasks')").all() as { name: string }[]
      ).map((c) => c.name);
      for (const dropped of DROPPED) expect(columns).not.toContain(dropped);
      expect(sqlite.prepare("SELECT id, title, status FROM tasks").all()).toEqual([
        { id: 7, title: "kept", status: "reviewing" },
      ]);
      expect(sqlite.prepare("SELECT id, task_id FROM sessions").all()).toEqual([
        { id: 3, task_id: 7 },
      ]);
      expect(sqlite.prepare("SELECT task_id, title FROM task_parts").all()).toEqual([
        { task_id: 7, title: "part" },
      ]);
    } finally {
      sqlite.close();
    }
  });
});

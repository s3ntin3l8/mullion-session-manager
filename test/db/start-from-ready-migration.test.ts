import { describe, it, expect } from "vitest";
import path from "node:path";
import fs from "node:fs";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { migrationsBefore } from "../helpers/migrations.js";

// drizzle/0214 moves queued rows from `claimed` to `ready` with the start mark,
// and adds the trigger that drops a stale mark. 0215 moves any written since.
const FOLDER = path.resolve("drizzle");

describe("start from Ready migration (0214)", () => {
  it("moves queued rows to Ready and keeps the mark only where it means something", () => {
    const sqlite = new Database(":memory:");
    try {
      const db = drizzle(sqlite);
      const before = migrationsBefore("0214_start_from_ready");
      migrate(db, { migrationsFolder: before });
      fs.rmSync(before, { recursive: true, force: true });
      sqlite
        .prepare("INSERT INTO projects (id, name, cwd, created_at) VALUES (1, 'p', '/srv/p', 0)")
        .run();
      const insert = sqlite.prepare(
        `INSERT INTO tasks (id, project_id, title, status, created_at, updated_at, queued_at,
           session_id, blocked_by, branch_name, resume_queued)
         VALUES (?, 1, 't', ?, 0, 0, ?, ?, ?, ?, ?)`,
      );
      sqlite
        .prepare(
          "INSERT INTO sessions (id, project_id, command, created_at) VALUES (9, 1, 'claude', 0)",
        )
        .run();
      insert.run(1, "claimed", 5, null, null, null, 0);
      insert.run(2, "claimed", 6, null, "[{}]", null, 0);
      insert.run(3, "claimed", null, null, null, "mullion/task-3", 1);
      insert.run(4, "ready", 7, null, null, null, 0);
      insert.run(5, "claimed", 8, 9, null, null, 0);

      migrate(db, { migrationsFolder: FOLDER });

      const rows = () =>
        sqlite
          .prepare(
            `SELECT id, status, queued_at AS mark, branch_name AS branch, resume_queued AS resume
             FROM tasks ORDER BY id`,
          )
          .all() as { id: number; status: string; mark: number | null }[];
      expect(rows()).toEqual([
        { id: 1, status: "ready", mark: 5, branch: null, resume: 0 },
        { id: 2, status: "ready", mark: 6, branch: null, resume: 0 },
        { id: 3, status: "ready", mark: expect.any(Number), branch: "mullion/task-3", resume: 1 },
        { id: 4, status: "ready", mark: null, branch: null, resume: 0 },
        { id: 5, status: "in_progress", mark: 8, branch: null, resume: 0 },
      ]);

      // A start given back (no session yet) keeps the mark; a worker's task
      // moved back to Ready loses it.
      sqlite.exec("UPDATE tasks SET status = 'in_progress' WHERE id = 1");
      sqlite.exec("UPDATE tasks SET status = 'ready' WHERE id IN (1, 5)");
      expect(rows()[0].mark).toBe(5);
      expect(rows()[4].mark).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("moves a row an older build left `claimed`, keeping its start mark (0215)", () => {
    const sqlite = new Database(":memory:");
    try {
      const db = drizzle(sqlite);
      const before = migrationsBefore("0215_drop_claimed_status");
      migrate(db, { migrationsFolder: before });
      fs.rmSync(before, { recursive: true, force: true });
      sqlite.exec(
        `INSERT INTO projects (id, name, cwd, created_at) VALUES (1, 'p', '/srv/p', 0);
         INSERT INTO sessions (id, project_id, command, created_at) VALUES (9, 1, 'claude', 0);
         INSERT INTO tasks (id, project_id, title, status, created_at, updated_at, queued_at, session_id)
         VALUES (1, 1, 't', 'claimed', 0, 0, 5, NULL), (2, 1, 't', 'claimed', 0, 0, NULL, NULL),
                (3, 1, 't', 'claimed', 0, 0, 8, 9);`,
      );

      migrate(db, { migrationsFolder: FOLDER });

      expect(
        sqlite.prepare("SELECT status, queued_at AS mark FROM tasks ORDER BY id").all(),
      ).toEqual([
        { status: "ready", mark: 6 },
        { status: "ready", mark: expect.any(Number) },
        { status: "in_progress", mark: 8 },
      ]);
    } finally {
      sqlite.close();
    }
  });
});

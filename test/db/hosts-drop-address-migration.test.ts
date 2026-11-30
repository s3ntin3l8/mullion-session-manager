import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";

// Issue #3619 — the migration that drops `hosts.base_url`, `hosts.auth_token_enc`
// and `hosts.session_secret_enc` must keep every row (rows are never deleted,
// #3478) and every identity, approval and pairing column. This builds a
// database at the migration BEFORE it, inserts the three legacy row shapes,
// then applies the rest — the upgrade an installed Mullion takes — and reads
// the result back through GET /api/hosts.
const FOLDER = path.resolve("drizzle");
const DROPS_BASE_URL = /ALTER TABLE `hosts` DROP COLUMN `base_url`/;
const DROPPED = ["base_url", "auth_token_enc", "session_secret_enc"];

interface Journal {
  entries: { idx: number; tag: string }[];
}

describe("hosts address/token column drop (#3619)", () => {
  const paths: string[] = [];
  afterEach(() => {
    closeDb();
    delete process.env.DATABASE_URL;
    for (const p of paths.splice(0)) fs.rmSync(p, { recursive: true, force: true });
  });

  it("keeps every row and its identity, and reports needsRepair for rows with no identity", async () => {
    const journal = JSON.parse(
      fs.readFileSync(path.join(FOLDER, "meta", "_journal.json"), "utf8"),
    ) as Journal;
    const target = journal.entries.find((e) =>
      DROPS_BASE_URL.test(fs.readFileSync(path.join(FOLDER, `${e.tag}.sql`), "utf8")),
    );
    expect(target, "no migration drops hosts.base_url").toBeDefined();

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

    const file = path.join(os.tmpdir(), `hosts-drop-address-migration-${process.pid}.db`);
    paths.push(file);
    fs.rmSync(file, { force: true });
    const sqlite = new Database(file);
    const now = Math.floor(Date.now() / 1000);
    const future = now + 30 * 86_400;
    try {
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: before });

      const insert = sqlite.prepare(
        `INSERT INTO hosts (id, name, base_url, auth_token_enc, session_id_enc,
           session_secret_enc, session_expires_at, origin, machine_credential_enc,
           machine_credential_expires_at, machine_credential_revoked_at, approved_at,
           channel_first_connected_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // (a) everything: a credential, a token, a base URL and a session.
      insert.run(
        "host-a",
        "full",
        "http://10.0.0.1:4000",
        "token-a",
        "session-a",
        "secret-a",
        future,
        "enrolled",
        "credential-a",
        future,
        null,
        now,
        now,
        now,
      );
      // (b) only a per-host token (an old manual-token row).
      insert.run(
        "host-b",
        "token-only",
        null,
        "token-b",
        null,
        null,
        null,
        "manual",
        null,
        null,
        null,
        now,
        null,
        now,
      );
      // (c) only a base URL (an old legacy-agent row).
      insert.run(
        "host-c",
        "address-only",
        "http://10.0.0.3:4000",
        null,
        null,
        null,
        null,
        "enrolled",
        null,
        null,
        null,
        now,
        null,
        now,
      );
      // (d) a revoked identity: no credential, but a revocation stamp.
      insert.run(
        "host-d",
        "revoked",
        "http://10.0.0.4:4000",
        null,
        null,
        null,
        null,
        "enrolled",
        null,
        null,
        now,
        now,
        null,
        now,
      );
      // A project on host (a), so a rebuild that cascaded would be caught too.
      sqlite
        .prepare("INSERT INTO projects (name, cwd, host_id, created_at) VALUES (?, ?, ?, ?)")
        .run("p", "/srv/p", "host-a", now);

      migrate(db, { migrationsFolder: FOLDER });

      const columns = (
        sqlite.prepare("SELECT name FROM pragma_table_info('hosts')").all() as { name: string }[]
      ).map((c) => c.name);
      for (const dropped of DROPPED) expect(columns).not.toContain(dropped);
      expect(columns).toEqual(
        expect.arrayContaining([
          "session_id_enc",
          "session_expires_at",
          "machine_credential_enc",
          "machine_credential_expires_at",
          "machine_credential_revoked_at",
          "approved_at",
          "channel_first_connected_at",
        ]),
      );

      const rows = sqlite
        .prepare(
          `SELECT id, name, origin, session_id_enc, machine_credential_enc,
             machine_credential_expires_at, machine_credential_revoked_at, approved_at
           FROM hosts WHERE id LIKE 'host-%' ORDER BY id`,
        )
        .all();
      expect(rows).toEqual([
        {
          id: "host-a",
          name: "full",
          origin: "enrolled",
          session_id_enc: "session-a",
          machine_credential_enc: "credential-a",
          machine_credential_expires_at: future,
          machine_credential_revoked_at: null,
          approved_at: now,
        },
        {
          id: "host-b",
          name: "token-only",
          origin: "manual",
          session_id_enc: null,
          machine_credential_enc: null,
          machine_credential_expires_at: null,
          machine_credential_revoked_at: null,
          approved_at: now,
        },
        {
          id: "host-c",
          name: "address-only",
          origin: "enrolled",
          session_id_enc: null,
          machine_credential_enc: null,
          machine_credential_expires_at: null,
          machine_credential_revoked_at: null,
          approved_at: now,
        },
        {
          id: "host-d",
          name: "revoked",
          origin: "enrolled",
          session_id_enc: null,
          machine_credential_enc: null,
          machine_credential_expires_at: null,
          machine_credential_revoked_at: now,
          approved_at: now,
        },
      ]);
      expect(sqlite.prepare("SELECT host_id FROM projects WHERE name = 'p'").get()).toEqual({
        host_id: "host-a",
      });
    } finally {
      sqlite.close();
    }

    // The same database, read back through the API.
    process.env.DATABASE_URL = `file:${file}`;
    const app = await buildApp();
    try {
      const res = await app.inject({ method: "GET", url: "/api/hosts" });
      expect(res.statusCode).toBe(200);
      const list = res.json() as Record<string, unknown>[];
      const byId = (id: string) => list.find((h) => h.id === id)!;
      expect(byId("host-a").needsRepair).toBe(false);
      expect(byId("host-b").needsRepair).toBe(true);
      expect(byId("host-c").needsRepair).toBe(true);
      expect(byId("host-d").needsRepair).toBe(false);
      expect(byId("host-d").machineIdentityRevoked).toBe(true);
      expect(byId("local").needsRepair).toBe(false);
      for (const host of list) {
        expect(host).not.toHaveProperty("baseUrl");
        expect(host).not.toHaveProperty("deprecatedKind");
        expect(host).not.toHaveProperty("legacyAgent");
      }
    } finally {
      await app.close();
    }
  });
});

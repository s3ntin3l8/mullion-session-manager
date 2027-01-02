import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { migrationsBefore } from "../helpers/migrations.js";

// drizzle/0226 moves `projects.host_cwds` and `host_cwds_meta` to
// `project_checkouts` (#4983). The old columns are free text, so every shape
// below must let Mullion start, and no host may appear that was not in a map.
const file = path.join(os.tmpdir(), `project-checkouts-migration-${process.pid}.db`);
const none = { auto: [], declined: [], managed: [] };

// name, host_cwds, host_cwds_meta, the folders and the notes after it
const CASES: [string, string | null, string | null, object, object][] = [
  ["nothing", null, null, {}, none],
  ["empty", "{}", "{}", {}, none],
  [
    "all kinds",
    '{"a":"/a","b":"D:\\\\b","c":"/c"}',
    '{"auto":["a"],"managed":["b"],"declined":["d"]}',
    { a: "/a", b: "D:\\b", c: "/c" },
    { auto: ["a"], managed: ["b"], declined: ["d"] },
  ],
  ["broken map", '{"a":"/a"', '{"declined":["b"]}', {}, { ...none, declined: ["b"] }],
  ["broken notes", '{"a":"/a"}', "not json", { a: "/a" }, none],
  ["empty strings", "", "", {}, none],
  ["a list", '["a","/a"]', '["a"]', {}, none],
  ["a string", '"a"', "42", {}, none],
  ["null documents", "null", "null", {}, none],
  [
    "wrong types",
    '{"a":1,"b":null,"c":{"a":"/x"},"d":"/d"}',
    '{"auto":"d","declined":[1,null,["a"],{"a":"b"}],"managed":{"d":"d"}}',
    { d: "/d" },
    none,
  ],
  ["blank paths", '{"a":"","b":"  \\t\\n"}', null, {}, none],
  [
    "unknown hosts",
    '{"gone":"/g","__proto__":"/p","a":"/a"}',
    '{"auto":["gone"],"declined":["gone2"]}',
    { a: "/a" },
    none,
  ],
  [
    "own host",
    '{"local":"/other","a":"/a"}',
    '{"declined":["local"],"auto":["local"]}',
    { a: "/a" },
    none,
  ],
  [
    "a repeated key",
    '{"a":"/first","a":"/last"}',
    '{"auto":["a","a"]}',
    { a: "/last" },
    { ...none, auto: ["a"] },
  ],
  [
    "contradictions",
    '{"a":"/a"}',
    '{"auto":["a","b"],"managed":["a"],"declined":["a","c","c"],"other":["d"]}',
    { a: "/a" },
    { auto: [], managed: ["a"], declined: ["c"] },
  ],
];

describe("project_checkouts migration (0225)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    fs.rmSync(file, { force: true });
    const before = migrationsBefore("0226_short_betty_brant");
    const sqlite = new Database(file);
    migrate(drizzle(sqlite), { migrationsFolder: before });
    fs.rmSync(before, { recursive: true, force: true });
    for (const id of ["a", "b", "c", "d"]) {
      sqlite.prepare("INSERT INTO hosts (id, name, created_at) VALUES (?, ?, 0)").run(id, id);
    }
    const insert = sqlite.prepare(
      `INSERT INTO projects (name, cwd, created_at, host_cwds, host_cwds_meta, pre_provision)
       VALUES (?, ?, 0, ?, ?, '"all"')`,
    );
    for (const [name, map, meta] of CASES) insert.run(name, `/srv/${name}`, map, meta);
    sqlite.close();

    // The upgrade an installed Mullion takes: its own start migrates.
    process.env.DATABASE_URL = `file:${file}`;
    app = await buildApp();
  });
  afterAll(async () => {
    await app?.close();
    closeDb();
    fs.rmSync(file, { force: true });
    delete process.env.DATABASE_URL;
  });

  it.each(CASES)("%s", async (name, _map, _meta, hostCwds, hostCwdsMeta) => {
    const list = (await app.inject({ url: "/api/projects" })).json() as { name: string }[];
    const project = list.find((p) => p.name === name) as Record<string, unknown>;
    expect(project.cwd).toBe(`/srv/${name}`);
    expect(project.hostCwds).toEqual(hostCwds);
    expect(project.hostCwdsMeta).toEqual(hostCwdsMeta);
  });
});

// Issue #4526 — `npm run db:rebase`, driven against temporary git repositories
// whose migrations come from the real drizzle-kit.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generateSQLiteDrizzleJson, generateSQLiteMigration } from "drizzle-kit/api";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { checkMigrationJournal } from "../../scripts/check-migration-journal.mjs";
import { gitEnv } from "../../src/services/git-env.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = path.join(REPO, "scripts/rebase-migrations.mjs");

type Column = [table: string, column: string];
type Snapshot = Awaited<ReturnType<typeof generateSQLiteDrizzleJson>>;
interface Entry {
  idx: number;
  when: number;
  tag: string;
}

describe("rebase-migrations.mjs", () => {
  let root: string;

  const file = (name: string) => path.join(root, name);
  const read = (name: string) => fs.readFileSync(file(name), "utf8");
  const write = (name: string, data: string) => fs.writeFileSync(file(name), data);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe", env: gitEnv() });
  const journal = (): Entry[] => JSON.parse(read("drizzle/meta/_journal.json")).entries;
  const run = () => spawnSync(process.execPath, [SCRIPT, "main"], { cwd: root, encoding: "utf8" });

  // One table per name, each with an `id` and the listed columns.
  function tablesOf(columns: Column[]): [table: string, columns: string[]][] {
    const tables = new Map<string, string[]>([["base", []]]);
    for (const [table, column] of columns) {
      tables.set(table, [...(tables.get(table) ?? []), column]);
    }
    return [...tables];
  }

  function writeSchema(columns: Column[]): void {
    const tables = tablesOf(columns).map(([table, cols]) => {
      const fields = ['id: integer("id").primaryKey()', ...cols.map((c) => `${c}: text("${c}")`)];
      return `export const ${table} = sqliteTable("${table}", { ${fields.join(", ")} });`;
    });
    const header = 'import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";';
    write("src/db/schema.ts", [header, ...tables].join("\n"));
  }

  async function snapshotOf(columns: Column[], prevId: string): Promise<Snapshot> {
    const imports = Object.fromEntries(
      tablesOf(columns).map(([table, cols]) => [
        table,
        sqliteTable(table, {
          id: integer("id").primaryKey(),
          ...Object.fromEntries(cols.map((c) => [c, text(c)])),
        }),
      ]),
    );
    return generateSQLiteDrizzleJson(imports, prevId);
  }

  // What `drizzle-kit generate` would add for this schema, as one commit.
  async function migrate(tag: string, columns: Column[], when: number): Promise<string> {
    const entries = journal();
    const prevNumber = entries.at(-1)!.tag.slice(0, 4);
    const prev = JSON.parse(read(`drizzle/meta/${prevNumber}_snapshot.json`));
    const next = await snapshotOf(columns, prev.id);
    const sql = `-- ${tag}, edited by hand\r\n${(await generateSQLiteMigration(prev, next)).join("\n")}\n`;
    write(`drizzle/${tag}.sql`, sql);
    write(`drizzle/meta/${tag.slice(0, 4)}_snapshot.json`, JSON.stringify(next, null, 2));
    entries.push({ ...entries.at(-1)!, idx: entries.length, when, tag });
    write("drizzle/meta/_journal.json", JSON.stringify({ version: "7", entries }, null, 2));
    writeSchema(columns);
    git("add", "-A");
    git("commit", "-qm", tag);
    return sql;
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-migrations-test-"));
    fs.mkdirSync(file("drizzle/meta"), { recursive: true });
    fs.mkdirSync(file("src/db"), { recursive: true });
    fs.symlinkSync(path.join(REPO, "node_modules"), file("node_modules"), "dir");
    write(".gitignore", "node_modules\n");
    write("package.json", '{ "type": "module" }');
    writeSchema([]);
    const first = await snapshotOf([], "00000000-0000-0000-0000-000000000000");
    write("drizzle/0000_init.sql", "CREATE TABLE `base` (`id` integer PRIMARY KEY);\n");
    write("drizzle/meta/0000_snapshot.json", JSON.stringify(first, null, 2));
    write(
      "drizzle/meta/_journal.json",
      JSON.stringify({
        version: "7",
        entries: [{ idx: 0, version: "6", when: 1000, tag: "0000_init", breakpoints: true }],
      }),
    );
    git("init", "-q", "-b", "main");
    git("config", "core.autocrlf", "false");
    git("add", "-A");
    git("commit", "-qm", "init");
    git("checkout", "-qb", "feature");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  // The base gains its own 0001 after the branch forked.
  async function advanceBase(columns: Column[] = [["base", "from_main"]]): Promise<void> {
    git("checkout", "-q", "main");
    await migrate("0001_main_one", columns, 9_000_000_000_000);
    git("checkout", "-q", "feature");
  }

  // Rebases onto main until it stops, then resolves the schema the way a
  // worker would.
  function stopRebase(resolved: Column[]): void {
    expect(spawnSync("git", ["rebase", "main"], { cwd: root, env: gitEnv() }).status).not.toBe(0);
    writeSchema(resolved);
    git("add", "src/db/schema.ts");
  }

  async function expectResolved(columns: Column[]): Promise<void> {
    expect(checkMigrationJournal(file("drizzle"))).toEqual([]);
    const newest = journal().at(-1)!.tag.slice(0, 4);
    const snapshot = JSON.parse(read(`drizzle/meta/${newest}_snapshot.json`));
    expect(await generateSQLiteMigration(snapshot, await snapshotOf(columns, snapshot.id))).toEqual(
      [],
    );
    expect(git("ls-files", "--unmerged")).toBe("");
    expect(git("diff", "--name-only")).toBe("");
  }

  it("renumbers the branch's migration after the base's, in a stopped rebase", async () => {
    const sql = await migrate("0001_feature", [["base", "from_feature"]], 2000);
    await advanceBase();
    const both: Column[] = [
      ["base", "from_main"],
      ["base", "from_feature"],
    ];
    stopRebase(both);

    const result = run();

    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("0001_feature -> 0002_feature");
    expect(read("drizzle/0002_feature.sql")).toBe(sql);
    expect(fs.existsSync(file("drizzle/0001_feature.sql"))).toBe(false);
    expect(journal().map((e) => e.tag)).toEqual(["0000_init", "0001_main_one", "0002_feature"]);
    expect(journal()[2].when).toBeGreaterThan(journal()[1].when);
    await expectResolved(both);

    // Running it again changes nothing.
    const before = read("drizzle/meta/_journal.json");
    expect(run().stdout).toContain("already numbered");
    expect(read("drizzle/meta/_journal.json")).toBe(before);
  });

  it("keeps the order of two migrations of the branch, one stop at a time", async () => {
    await migrate("0001_zebra", [["base", "one"]], 2000);
    await migrate(
      "0002_apple",
      [
        ["base", "one"],
        ["base", "two"],
      ],
      3000,
    );
    await advanceBase();

    stopRebase([
      ["base", "from_main"],
      ["base", "one"],
    ]);
    expect(run().stderr).toBe("");
    spawnSync("git", ["-c", "core.editor=true", "rebase", "--continue"], {
      cwd: root,
      env: gitEnv(),
    });
    const all: Column[] = [
      ["base", "from_main"],
      ["base", "one"],
      ["base", "two"],
    ];
    writeSchema(all);
    git("add", "src/db/schema.ts");
    expect(run().stderr).toBe("");

    expect(journal().map((e) => e.tag)).toEqual([
      "0000_init",
      "0001_main_one",
      "0002_zebra",
      "0003_apple",
    ]);
    expect(journal()[3].when).toBeGreaterThan(journal()[2].when);
    await expectResolved(all);
    // The intermediate snapshot has the first migration's change and not the second's.
    const middle = JSON.parse(read("drizzle/meta/0002_snapshot.json"));
    expect(Object.keys(middle.tables.base.columns)).toEqual(["id", "from_main", "one"]);
  });

  it("repairs a duplicate number left by a rebase that did not stop", async () => {
    await migrate("0001_feature", [["mine", "a"]], 2000);
    await advanceBase([["theirs", "b"]]);
    git("rebase", "-q", "-X", "theirs", "main");
    const both: Column[] = [
      ["theirs", "b"],
      ["mine", "a"],
    ];
    writeSchema(both);
    git("commit", "-qam", "resolve schema");
    expect(checkMigrationJournal(file("drizzle"))).not.toEqual([]);

    expect(run().stderr).toBe("");

    expect(journal().map((e) => e.tag)).toEqual(["0000_init", "0001_main_one", "0002_feature"]);
    await expectResolved(both);
  });

  it("leaves a branch without its own migration unchanged", async () => {
    await advanceBase();
    git("rebase", "-q", "main");

    const result = run();

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("nothing to do");
    expect(git("status", "--porcelain")).toBe("");
  });

  // Porcelain status plus every file under drizzle/.
  const tree = () => [
    git("status", "--porcelain"),
    ...(fs.readdirSync(file("drizzle"), { recursive: true }) as string[])
      .sort()
      .map((name) => path.join("drizzle", name))
      .filter((name) => fs.statSync(file(name)).isFile())
      .map((name) => `${name}\n${read(name)}`),
  ];

  function expectRefusal(reason: string): void {
    const before = tree();
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(tree()).toEqual(before);
  }

  it("changes nothing while the schema has conflict markers", async () => {
    await migrate("0001_feature", [["base", "from_feature"]], 2000);
    await advanceBase();
    expect(spawnSync("git", ["rebase", "main"], { cwd: root, env: gitEnv() }).status).not.toBe(0);

    expectRefusal("conflict markers");
  });

  it("refuses a schema that lost the base's change", async () => {
    await migrate("0001_feature", [["base", "from_feature"]], 2000);
    await advanceBase();
    stopRebase([["base", "from_feature"]]);

    expectRefusal("tables.base.columns.from_main");
  });

  it("refuses a table rebuild that would drop a column the base added", async () => {
    await migrate("0001_feature", [["base", "from_feature"]], 2000);
    write(
      "drizzle/0001_feature.sql",
      "CREATE TABLE `__new_base` (`id` integer, `from_feature`);\n",
    );
    git("commit", "-qa", "--amend", "--no-edit");
    await advanceBase();
    stopRebase([
      ["base", "from_main"],
      ["base", "from_feature"],
    ]);

    expectRefusal("without from_main");
  });
});

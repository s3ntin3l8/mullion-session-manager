#!/usr/bin/env node
// Issue #4526 — `npm run db:rebase [base-ref]`: renumber this branch's
// migrations past the base's (default origin/main). Run it in a rebase that
// stopped on drizzle/meta/, or on a rebased branch whose numbers collide.
//
// The branch's own migrations are the drizzle/*.sql files the base does not
// have. Their SQL is never regenerated, only renamed. drizzle/meta/ is taken
// from the base, and each own migration gets a journal entry with a `when`
// later than the base's newest (drizzle's migrator skips anything older than
// what a database already applied) and a snapshot: what the migration changed
// when it was generated, applied on top of the one before it. The newest
// snapshot comes from src/db/schema.ts.
//
// Everything is worked out before anything is written, so a failure leaves the
// working tree as it was.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { generateSQLiteDrizzleJson } from "drizzle-kit/api";
import { tsImport } from "tsx/esm/api";
import { checkMigrationJournal, migrationNumber } from "./check-migration-journal.mjs";
import { GIT_NO_AUTO_GC, gitEnv } from "./git-env.mjs";

const SCHEMA = "src/db/schema.ts";
const JOURNAL = "drizzle/meta/_journal.json";
const snapshotPath = (number) => `drizzle/meta/${number}_snapshot.json`;

class Refusal extends Error {}

let root = process.cwd();

function git(...args) {
  return execFileSync("git", [...GIT_NO_AUTO_GC, ...args], {
    cwd: root,
    env: gitEnv(),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function tryGit(...args) {
  try {
    return git(...args);
  } catch {
    return null;
  }
}

function showJson(rev, file) {
  const text = tryGit("show", `${rev}:${file}`);
  return text === null ? null : JSON.parse(text);
}

const listFiles = (output) => output.split("\0").filter(Boolean);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(path.join(root, file), "utf8"));
  } catch {
    return null;
  }
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

// Applies the difference between `before` and `after` to `target`, key by key.
function applyChange(target, before, after) {
  if (isDeepStrictEqual(before, after)) return target;
  if (!isObject(target) || !isObject(before) || !isObject(after)) return after;
  const result = {};
  for (const key of new Set([...Object.keys(target), ...Object.keys(after)])) {
    const value = applyChange(target[key], before[key], after[key]);
    if (value !== undefined) result[key] = value;
  }
  return result;
}

const schemaParts = ({ tables, views, enums }) => ({ tables, views, enums });

function differences(a, b, at = "") {
  if (isDeepStrictEqual(a, b)) return [];
  if (!isObject(a) || !isObject(b)) return [at];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) =>
    differences(a[key], b[key], at ? `${at}.${key}` : key),
  );
}

// The snapshot a migration was generated with, and the one before it, from the
// oldest commit that added its SQL file (the original, not a rebased copy).
function originalSnapshots(tag) {
  const revs = ["HEAD", "REBASE_HEAD", "ORIG_HEAD"].filter(
    (rev) => tryGit("rev-parse", "--verify", "--quiet", rev) !== null,
  );
  const file = `drizzle/${tag}.sql`;
  const commit = git("log", "--format=%H", "--diff-filter=A", "--no-renames", ...revs, "--", file)
    .split("\n")
    .filter(Boolean)
    .at(-1);
  const read = (name) => (commit ? showJson(commit, name) : readJson(name));
  const number = migrationNumber(tag);
  const previousNumber = String(Number(number) - 1).padStart(number.length, "0");
  const after = read(snapshotPath(number));
  const before = read(snapshotPath(previousNumber));
  if (!after || !before || after.prevId !== before.id) {
    throw new Refusal(
      `cannot find the snapshot ${tag} was generated with. Commit the migration and its ` +
        "snapshot before rebasing.",
    );
  }
  const journal = commit ? showJson(commit, JOURNAL) : readJson(JOURNAL);
  const breakpoints = journal?.entries.find((e) => e.tag === tag)?.breakpoints ?? true;
  return { before, after, breakpoints };
}

// A SQLite table rebuild lists every column it keeps. One written before the
// base added a column would silently drop it.
function assertRebuildsKeepColumns(tag, sql, snapshot) {
  for (const [statement, table] of sql.matchAll(/CREATE TABLE `__new_(\w+)` \([\s\S]*?;/g)) {
    const columns = Object.keys(snapshot.tables[table]?.columns ?? {});
    const missing = columns.filter((column) => !statement.includes(`\`${column}\``));
    if (missing.length > 0) {
      throw new Refusal(
        `${tag}.sql rebuilds table ${table} without ${missing.join(", ")}, which the base added. ` +
          "Add the column to the rebuild by hand, then run this again.",
      );
    }
  }
}

async function loadSchema(prevId) {
  const file = path.join(root, SCHEMA);
  if (/^(<{7}|>{7})( |$)/m.test(readFileSync(file, "utf8"))) {
    throw new Refusal(`${SCHEMA} still has conflict markers. Resolve them first.`);
  }
  try {
    const url = pathToFileURL(file).href;
    const derived = await generateSQLiteDrizzleJson(await tsImport(url, url), prevId);
    // As it reads back from disk, without the `undefined` properties.
    return JSON.parse(JSON.stringify(derived));
  } catch (err) {
    throw new Refusal(`cannot load ${SCHEMA}: ${err.message}`);
  }
}

async function main(base) {
  root = git("rev-parse", "--show-toplevel").trim();
  if (tryGit("rev-parse", "--verify", "--quiet", `${base}^{commit}`) === null) {
    throw new Refusal(`unknown base ref ${base}.`);
  }

  const baseFiles = listFiles(git("ls-tree", "-r", "-z", "--name-only", base, "--", "drizzle"));
  const baseSql = new Set(baseFiles.filter((f) => /^drizzle\/[^/]+\.sql$/.test(f)));
  const workSql = readdirSync(path.join(root, "drizzle"))
    .filter((f) => f.endsWith(".sql"))
    .map((f) => `drizzle/${f}`);
  const own = workSql.filter((f) => !baseSql.has(f)).map((f) => path.basename(f, ".sql"));
  if (own.length === 0) {
    console.log(`No migration of this branch's own (compared with ${base}); nothing to do.`);
    return;
  }
  if (tryGit("merge-base", "--is-ancestor", base, "HEAD") === null) {
    throw new Refusal(`HEAD does not contain ${base}. Rebase onto it first.`);
  }

  // Order: as already committed on this branch, then by number.
  const headTags = (showJson("HEAD", JOURNAL)?.entries ?? []).map((e) => e.tag);
  const position = (tag) => (headTags.includes(tag) ? headTags.indexOf(tag) : headTags.length);
  own.sort(
    (a, b) =>
      position(a) - position(b) ||
      Number(migrationNumber(a)) - Number(migrationNumber(b)) ||
      a.localeCompare(b),
  );

  const journal = showJson(base, JOURNAL);
  const newest = journal.entries.at(-1);
  const baseNumber = Math.max(
    ...[...baseSql].map((f) => Number(migrationNumber(path.basename(f)))),
  );
  const renames = own.map((tag, i) => {
    const number = String(baseNumber + 1 + i).padStart(4, "0");
    return { from: tag, to: tag.replace(/^\d+/, number), number };
  });

  let previous = showJson(base, snapshotPath(migrationNumber(newest.tag)));
  const derived = await loadSchema(previous.id);

  const current = readJson(JOURNAL);
  if (
    renames.every(({ from, to }) => from === to) &&
    isDeepStrictEqual(current?.entries.slice(0, journal.entries.length), journal.entries) &&
    isDeepStrictEqual(
      current.entries.slice(journal.entries.length).map((e) => e.tag),
      own,
    ) &&
    checkMigrationJournal(path.join(root, "drizzle")).length === 0 &&
    git("ls-files", "--unmerged", "--", "drizzle") === "" &&
    isDeepStrictEqual(
      schemaParts(readJson(snapshotPath(renames.at(-1).number)) ?? {}),
      schemaParts(derived),
    )
  ) {
    console.log("This branch's migrations are already numbered after the base's; nothing to do.");
    return;
  }

  const writes = [];
  let when = Math.max(Date.now(), newest.when + 1);
  for (const [i, { from, to, number }] of renames.entries()) {
    const { before, after, breakpoints } = originalSnapshots(from);
    const sql = readFileSync(path.join(root, `drizzle/${from}.sql`));
    const expected = applyChange(previous, before, after);
    assertRebuildsKeepColumns(from, sql.toString(), expected);

    const last = i === renames.length - 1;
    if (last) {
      const paths = differences(schemaParts(expected), schemaParts(derived));
      if (paths.length > 0) {
        throw new Refusal(
          `${SCHEMA} does not match the base's migrations plus this branch's: ` +
            `${paths.slice(0, 10).join(", ")}. Check that the conflict resolution kept both ` +
            "sides and that every schema change has a migration.",
        );
      }
    }
    const source = last ? derived : expected;
    const snapshot = {
      version: source.version,
      dialect: source.dialect,
      id: last ? derived.id : randomUUID(),
      prevId: previous.id,
      tables: source.tables,
      views: source.views,
      enums: source.enums,
      _meta: { schemas: {}, tables: {}, columns: {} },
      internal: source.internal,
    };
    previous = snapshot;
    journal.entries.push({
      idx: journal.entries.at(-1).idx + 1,
      version: newest.version,
      when: when++,
      tag: to,
      breakpoints,
    });
    writes.push({ from, to, number, sql, snapshot });
  }

  const tracked = new Set(listFiles(git("ls-files", "-z", "--", "drizzle")));
  const baseMeta = baseFiles
    .filter((f) => f.startsWith("drizzle/meta/"))
    .map((f) => [f, git("show", `${base}:${f}`)]);

  rmSync(path.join(root, "drizzle/meta"), { recursive: true, force: true });
  mkdirSync(path.join(root, "drizzle/meta"), { recursive: true });
  const write = (file, data) => writeFileSync(path.join(root, file), data);
  for (const [file, data] of baseMeta) write(file, data);
  for (const { from } of writes) rmSync(path.join(root, `drizzle/${from}.sql`));
  for (const { to, number, sql, snapshot } of writes) {
    write(`drizzle/${to}.sql`, sql);
    write(snapshotPath(number), JSON.stringify(snapshot, null, 2));
  }
  write(JOURNAL, JSON.stringify(journal, null, 2));

  const changedSql = writes
    .flatMap(({ from, to }) => [`drizzle/${from}.sql`, `drizzle/${to}.sql`])
    .filter((f) => tracked.has(f) || existsSync(path.join(root, f)));
  git("add", "-A", "--", "drizzle/meta", ...new Set(changedSql));

  for (const { from, to } of writes) {
    console.log(from === to ? `${to}: journal and snapshot rewritten` : `${from} -> ${to}`);
  }
  console.log("Staged. In a stopped rebase, resolve any other conflict and continue it.");
}

try {
  await main(process.argv[2] ?? "origin/main");
} catch (err) {
  if (!(err instanceof Refusal)) throw err;
  console.error(`db:rebase changed nothing: ${err.message}`);
  process.exit(1);
}

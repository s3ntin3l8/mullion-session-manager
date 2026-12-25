#!/usr/bin/env node
// Issue #4526 — the drizzle journal is edited by hand whenever two branches
// take the same migration number, and a mistake there is silent: drizzle's
// SQLite migrator runs only the migrations whose `when` is later than the
// newest one a database already applied, so an entry whose `when` goes
// backwards is skipped on every existing database.
//
// Checks the drizzle directory given as the first argument (this repository's
// by default): `idx` is consecutive, `when` increases, no number is used
// twice, and journal entries, SQL files and snapshots match one to one.
// `npm run db:rebase` (rebase-migrations.mjs) repairs a branch that fails.
//
// Every entry in this repository passes, so there are no known exceptions.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function migrationNumber(name) {
  return /^(\d+)_/.exec(name)?.[1];
}

export function checkMigrationJournal(dir) {
  const metaDir = path.join(dir, "meta");
  let entries;
  try {
    ({ entries } = JSON.parse(readFileSync(path.join(metaDir, "_journal.json"), "utf8")));
  } catch (err) {
    return [`meta/_journal.json cannot be read: ${err.message}`];
  }

  const errors = [];
  const sqlTags = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .map((f) => f.slice(0, -".sql".length));
  const snapshots = new Set(
    existsSync(metaDir) ? readdirSync(metaDir).filter((f) => f.endsWith("_snapshot.json")) : [],
  );

  const tags = new Set();
  const numbers = new Map();
  const expectedSnapshots = new Set();
  let previous;
  for (const entry of entries) {
    const { idx, tag, when } = entry;
    if (previous && idx !== previous.idx + 1) {
      errors.push(`${tag}: idx ${idx} does not follow ${previous.idx}`);
    }
    if (previous && !(when > previous.when)) {
      errors.push(`${tag}: when ${when} is not later than ${previous.tag}'s ${previous.when}`);
    }
    previous = entry;

    if (tags.has(tag)) errors.push(`${tag}: listed twice in the journal`);
    tags.add(tag);
    if (!sqlTags.includes(tag)) errors.push(`${tag}: no SQL file`);

    const number = migrationNumber(tag);
    const snapshot = `${number}_snapshot.json`;
    expectedSnapshots.add(snapshot);
    if (!snapshots.has(snapshot)) errors.push(`${tag}: no snapshot meta/${snapshot}`);
  }

  for (const tag of sqlTags) {
    const number = migrationNumber(tag);
    if (numbers.has(number)) {
      errors.push(`number ${number} is used twice: ${numbers.get(number)} and ${tag}`);
    }
    numbers.set(number, tag);
    if (!tags.has(tag)) errors.push(`${tag}.sql: not in the journal`);
  }
  for (const snapshot of snapshots) {
    if (!expectedSnapshots.has(snapshot)) errors.push(`meta/${snapshot}: no journal entry`);
  }
  return errors;
}

function main() {
  const dir = path.resolve(
    process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "drizzle"),
  );
  const errors = checkMigrationJournal(dir);
  if (errors.length > 0) {
    console.error(`The migration journal in ${dir} is broken:`);
    for (const error of errors) console.error(`  ${error}`);
    console.error(
      "\nAfter a rebase, run `npm run db:rebase` instead of editing the journal by hand.",
    );
    process.exit(1);
  }
  console.log("OK — the migration journal matches its SQL files and snapshots.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

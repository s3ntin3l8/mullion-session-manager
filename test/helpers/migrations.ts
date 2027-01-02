import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A copy of `drizzle/` that stops just before `tag`; the caller removes it. */
export function migrationsBefore(tag: string): string {
  const before = fs.mkdtempSync(path.join(os.tmpdir(), "mig-before-"));
  fs.cpSync(path.resolve("drizzle"), before, { recursive: true });
  const file = path.join(before, "meta", "_journal.json");
  const journal = JSON.parse(fs.readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex((e) => e.tag === tag);
  if (at <= 0) throw new Error(`no migration ${tag}`);
  fs.writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }));
  return before;
}

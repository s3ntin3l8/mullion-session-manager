import fs from "node:fs";
import path from "node:path";
import { gitReadOnlyEnv } from "./git-env.js";
import { runGitResult, type GitResult } from "./git-run.js";

// A fast-forward that was cut off while git wrote files leaves HEAD and the
// index on the old commit and part of the files on the new one (#4549). This
// module records the target before the merge and later tells that half-written
// state apart from a user's own changes. Its answers decide whether a
// `reset --hard` may run, so anything it cannot read counts as "not that".

/** Per-worktree: a pull in one linked worktree does not touch another's record. */
export const PULL_TARGET_REF = "refs/worktree/mullion/pull-target";
/** One read of the check; generous, the host is often busy when a pull was cut off. */
export const PULL_CHECK_TIMEOUT_MS = 60_000;

const GITLINK_MODE = "160000";
const ZERO_OID = /^0+$/;

function git(cwd: string, args: string[], input?: string): Promise<GitResult> {
  return runGitResult({
    cwd,
    args,
    timeoutMs: PULL_CHECK_TIMEOUT_MS,
    env: gitReadOnlyEnv(),
    ...(input === undefined ? {} : { input }),
  });
}

export function recordPullTarget(cwd: string, commit: string): Promise<GitResult> {
  return git(cwd, ["update-ref", PULL_TARGET_REF, commit]);
}

/** Succeeds when there is no record. */
export async function clearPullTarget(cwd: string): Promise<void> {
  await git(cwd, ["update-ref", "-d", PULL_TARGET_REF]);
}

/**
 * Removes the `index.lock` a Windows tree kill left behind: git gets no chance
 * to. Call it only when that git has ended at its limit and left a cut-off
 * state: HEAD had not moved, so it was still writing files and the lock is its
 * own. Left there, finishing is refused. Elsewhere git removes its lock on
 * SIGTERM, so one found afterwards may be another process's.
 */
export async function removeKilledGitLock(top: string): Promise<void> {
  if (process.platform !== "win32") return;
  const res = await git(top, ["rev-parse", "--git-path", "index.lock"]);
  if (res.code !== 0) return;
  fs.rmSync(path.resolve(top, res.stdout.replace(/\r?\n$/, "")), { force: true });
}

/** One path that differs between HEAD and the recorded target. */
interface RangeEntry {
  path: string;
  oldMode: string;
  newMode: string;
  oids: string[];
}

export interface InterruptedPull {
  /** The worktree's top directory; every path here is relative to it. */
  top: string;
  target: string;
  range: RangeEntry[];
  /** A path as the filesystem compares it (lower-cased on `core.ignorecase`). */
  key: (file: string) => string;
}

/**
 * The cut-off pull this checkout is in, or null. It is one only when the
 * recorded target exists, HEAD is behind it, nothing is staged and every
 * changed or untracked path is one the pull itself writes.
 */
export async function inspectInterruptedPull(cwd: string): Promise<InterruptedPull | null> {
  const topRes = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (topRes.code !== 0) return null;
  const top = topRes.stdout.replace(/\r?\n$/, "");

  const targetRes = await git(top, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${PULL_TARGET_REF}^{commit}`,
  ]);
  if (targetRes.code !== 0) return null;
  const target = targetRes.stdout.trim();
  if ((await git(top, ["merge-base", "--is-ancestor", "HEAD", target])).code !== 0) return null;

  const diffRes = await git(top, [
    "diff",
    "--raw",
    "-z",
    "--no-renames",
    "--no-abbrev",
    "--no-relative",
    "--ignore-submodules=none",
    "HEAD",
    target,
  ]);
  if (diffRes.code !== 0) return null;
  // ":<oldMode> <newMode> <oldOid> <newOid> <status>\0<path>\0"
  const fields = diffRes.stdout.split("\0");
  const range: RangeEntry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldOid, newOid] = fields[i].slice(1).split(" ");
    range.push({
      path: fields[i + 1],
      oldMode,
      newMode,
      oids: [oldOid, newOid].filter((oid) => !ZERO_OID.test(oid)),
    });
  }
  if (range.length === 0) return null;

  const ignoreCase = await git(top, ["config", "--type=bool", "core.ignorecase"]);
  const key =
    ignoreCase.stdout.trim() === "true"
      ? (file: string) => file.toLowerCase()
      : (file: string) => file;

  const statusRes = await git(top, [
    "status",
    "--porcelain=v2",
    "-z",
    "--untracked-files=all",
    "--no-renames",
    "--ignore-submodules=none",
  ]);
  if (statusRes.code !== 0) return null;
  const inRange = new Set(range.map((e) => key(e.path)));
  let changed = 0;
  for (const record of statusRes.stdout.split("\0")) {
    if (record === "") continue;
    let file: string;
    if (record.startsWith("? ")) {
      file = record.slice(2);
    } else if (record.startsWith("1 ")) {
      // "1 XY sub mH mI mW hH hI path": X is the index, and an intent-to-add
      // shows as ".A".
      if (record[2] !== "." || record[3] === "A") return null;
      file = record.split(" ").slice(8).join(" ");
    } else {
      return null; // a rename or an unmerged path: something is staged
    }
    if (!inRange.has(key(file))) return null;
    changed++;
  }
  return changed === 0 ? null : { top, target, range, key };
}

/** lstat, or null when nothing is there (also below a path that is a file). */
function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

function filesUnder(top: string, dir: string): string[] {
  return fs.readdirSync(path.join(top, dir), { withFileTypes: true }).flatMap((entry) => {
    const child = `${dir}/${entry.name}`;
    return entry.isDirectory() ? filesUnder(top, child) : [child];
  });
}

/** git's own hash of each file, or null when it could not be taken. */
async function hashFiles(
  top: string,
  files: string[],
  extra: string[],
): Promise<Map<string, string> | null> {
  const hashes = new Map<string, string>();
  // `--stdin-paths` reads one path a line and unquotes a leading `"`.
  const plain = files.filter((f) => !/^"|[\r\n]/.test(f));
  if (plain.length > 0) {
    const res = await git(top, ["hash-object", ...extra, "--stdin-paths"], `${plain.join("\n")}\n`);
    const oids = res.stdout.split("\n").filter((line) => line !== "");
    if (res.code !== 0 || oids.length !== plain.length) return null;
    plain.forEach((file, i) => hashes.set(file, oids[i]));
  }
  for (const file of files) {
    if (hashes.has(file)) continue;
    const res = await git(top, ["hash-object", ...extra, "--", file]);
    if (res.code !== 0) return null;
    hashes.set(file, res.stdout.trim());
  }
  return hashes;
}

/**
 * The files a `reset --hard` to the target would overwrite or delete although
 * their content is neither the old nor the new version: a half-written file, an
 * edit made since, or a file git ignores that is in the way. Sorted. Null when
 * that could not be established. Every path the pull writes is read, not only
 * what `git status` shows, which hides ignored and assume-unchanged files.
 */
export async function listUnexpectedFiles(pull: InterruptedPull): Promise<string[] | null> {
  const { top, range, key } = pull;
  const known = new Map<string, Set<string>>();
  for (const entry of range) {
    const oids = known.get(key(entry.path)) ?? new Set<string>();
    entry.oids.forEach((oid) => oids.add(oid));
    known.set(key(entry.path), oids);
  }
  const matches = (file: string, oid: string | undefined) =>
    oid !== undefined && (known.get(key(file))?.has(oid) ?? false);

  const unexpected = new Set<string>();
  const regular: string[] = [];
  try {
    for (const entry of range) {
      // A file or link standing where the pull needs a directory is replaced.
      const parts = entry.path.split("/");
      let blocked = false;
      for (let i = 1; i < parts.length && !blocked; i++) {
        const parent = parts.slice(0, i).join("/");
        const stat = lstatOrNull(path.join(top, parent));
        if (stat && !stat.isDirectory()) {
          blocked = true;
          if (!known.has(key(parent))) unexpected.add(parent);
        }
      }
      if (blocked) continue;

      const full = path.join(top, entry.path);
      const stat = lstatOrNull(full);
      // Missing: writing it again loses nothing.
      if (!stat) continue;
      if (stat.isFile()) {
        regular.push(entry.path);
      } else if (stat.isSymbolicLink()) {
        const res = await git(
          top,
          ["hash-object", "--no-filters", "--stdin"],
          fs.readlinkSync(full),
        );
        if (res.code !== 0) return null;
        if (!matches(entry.path, res.stdout.trim())) unexpected.add(entry.path);
      } else if (stat.isDirectory()) {
        // A submodule's own directory is left alone by the reset.
        const submodule =
          entry.newMode === GITLINK_MODE ||
          (ZERO_OID.test(entry.newMode) && entry.oldMode === GITLINK_MODE);
        if (submodule) continue;
        for (const file of filesUnder(top, entry.path)) {
          if (!known.has(key(file))) unexpected.add(file);
        }
      } else {
        unexpected.add(entry.path);
      }
    }
  } catch {
    return null;
  }

  // With the checkout filters applied (line endings), then byte for byte.
  const filtered = await hashFiles(top, regular, []);
  if (!filtered) return null;
  const differing = regular.filter((file) => !matches(file, filtered.get(file)));
  const raw = await hashFiles(top, differing, ["--no-filters"]);
  if (!raw) return null;
  for (const file of differing) {
    if (!matches(file, raw.get(file))) unexpected.add(file);
  }
  return [...unexpected].sort();
}

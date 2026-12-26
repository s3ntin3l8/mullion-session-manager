import fs from "node:fs";
import path from "node:path";
import { gitEnv, gitReadOnlyEnv } from "./git-env.js";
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
const SYMLINK_MODE = "120000";
const EXECUTABLE_MODE = "100755";
const ZERO_OID = /^0+$/;

/** A read. A write takes `gitEnv()` instead: see gitReadOnlyEnv(). */
function git(
  cwd: string,
  args: string[],
  input?: string,
  env: NodeJS.ProcessEnv = gitReadOnlyEnv(),
): Promise<GitResult> {
  return runGitResult({
    cwd,
    args,
    timeoutMs: PULL_CHECK_TIMEOUT_MS,
    env,
    ...(input === undefined ? {} : { input }),
  });
}

export function recordPullTarget(cwd: string, commit: string): Promise<GitResult> {
  return git(cwd, ["update-ref", PULL_TARGET_REF, commit], undefined, gitEnv());
}

/** Succeeds when there is no record. */
export async function clearPullTarget(cwd: string): Promise<void> {
  await git(cwd, ["update-ref", "-d", PULL_TARGET_REF], undefined, gitEnv());
}

/**
 * Removes the `index.lock` a Windows tree kill left behind: git gets no chance
 * to. Call it only when that git has ended at its limit and HEAD had not moved:
 * it was still writing files (or had written none yet), so the lock is its own.
 * Left there, every later pull is refused. Elsewhere git removes its lock on
 * SIGTERM, so one found afterwards may be another process's.
 */
export async function removeKilledGitLock(cwd: string): Promise<void> {
  if (process.platform !== "win32") return;
  // --absolute-git-dir is this worktree's own git directory, where its index is.
  const res = await git(cwd, ["rev-parse", "--absolute-git-dir"]);
  if (res.code !== 0) return;
  const gitDir = path.resolve(res.stdout.replace(/\r?\n$/, ""));
  const lock = path.resolve(gitDir, "index.lock");
  // Inline: the shape CodeQL's js/path-injection recognizes as a guard.
  if (!lock.startsWith(gitDir + path.sep)) return;
  fs.rmSync(lock, { force: true });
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
 * changed or untracked path is one the pull itself writes, including the
 * changes `git status` hides behind assume-unchanged.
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

  const key = (await configFlag(top, "core.ignorecase", false))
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
  if (changed === 0 || (await hasHiddenEdit(top, inRange, key))) return null;
  return { top, target, range, key };
}

/**
 * Whether a file outside the pull's range that is marked assume-unchanged
 * differs from HEAD in content, type or executable bit. `status` does not show
 * it, but `reset --hard` overwrites it. Also true when that could not be
 * established. Only for a checkout with nothing staged, so that an index entry
 * is HEAD's.
 */
async function hasHiddenEdit(
  top: string,
  inRange: Set<string>,
  key: (file: string) => string,
): Promise<boolean> {
  const res = await git(top, ["ls-files", "-v", "-s", "-z"]);
  if (res.code !== 0) return true;
  // With these off, git does not take a mode or a link type from the disk.
  const fileMode = await configFlag(top, "core.filemode", true);
  const symlinks = await configFlag(top, "core.symlinks", true);
  const known = new Map<string, Set<string>>();
  const regular: string[] = [];
  try {
    // "<tag> <mode> <oid> <stage>\t<path>\0"
    for (const record of res.stdout.split("\0")) {
      // A lower-case tag is assume-unchanged. "s" is also skip-worktree, which
      // the reset leaves alone.
      const tag = record[0];
      if (!tag || tag === "s" || tag === tag.toUpperCase()) continue;
      const tab = record.indexOf("\t");
      const file = record.slice(tab + 1);
      const [, mode, oid] = record.slice(0, tab).split(" ");
      if (inRange.has(key(file)) || mode === GITLINK_MODE) continue;
      known.set(key(file), new Set([oid]));
      // A file or link in place of a parent directory is replaced too.
      const parts = file.split("/");
      for (let i = 1; i < parts.length; i++) {
        if (!lstatOrNull(path.join(top, ...parts.slice(0, i)))?.isDirectory()) return true;
      }
      const full = path.join(top, file);
      const stat = lstatOrNull(full);
      const link = mode === SYMLINK_MODE;
      if (stat?.isFile()) {
        if (link && symlinks) return true;
        const executable = (stat.mode & 0o100) !== 0;
        if (!link && fileMode && executable !== (mode === EXECUTABLE_MODE)) return true;
        regular.push(file);
      } else if (!link || !stat?.isSymbolicLink() || (await hashLink(top, full)) !== oid) {
        return true;
      }
    }
  } catch {
    return true;
  }
  return (await differingFiles(top, regular, known, key))?.length !== 0;
}

/** A boolean git config value, or `unset` when it has none. */
async function configFlag(top: string, name: string, unset: boolean): Promise<boolean> {
  const value = (await git(top, ["config", "--type=bool", name])).stdout.trim();
  return value === "" ? unset : value === "true";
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

/** git's hash of a symlink: of the path it points to. Null on failure. */
async function hashLink(top: string, full: string): Promise<string | null> {
  const res = await git(top, ["hash-object", "--no-filters", "--stdin"], fs.readlinkSync(full));
  return res.code === 0 ? res.stdout.trim() : null;
}

/** The regular files whose content is none of their known versions, compared
 * with the checkout filters applied (line endings), then byte for byte. Null
 * when a file could not be hashed. */
async function differingFiles(
  top: string,
  files: string[],
  known: Map<string, Set<string>>,
  key: (file: string) => string,
): Promise<string[] | null> {
  const unmatched = (hashes: Map<string, string>, list: string[]) =>
    list.filter((file) => !known.get(key(file))?.has(hashes.get(file) ?? ""));
  const filtered = await hashFiles(top, files, []);
  if (!filtered) return null;
  const differing = unmatched(filtered, files);
  const raw = await hashFiles(top, differing, ["--no-filters"]);
  return raw ? unmatched(raw, differing) : null;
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
        const oid = await hashLink(top, full);
        if (oid === null) return null;
        if (!known.get(key(entry.path))?.has(oid)) unexpected.add(entry.path);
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

  const differing = await differingFiles(top, regular, known, key);
  if (!differing) return null;
  differing.forEach((file) => unexpected.add(file));
  return [...unexpected].sort();
}

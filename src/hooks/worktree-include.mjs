// `.worktreeinclude`: the gitignored files (a `.env`, local config) a fresh
// worktree of this repo needs before it can run, copied in from the main
// checkout when the worktree is cut. One implementation for every place a
// worktree is made:
//
//   - src/hooks/worktree-hook.mjs   Claude Code's WorktreeCreate hook
//   - scripts/worktree-include.mjs  `make wt`
//   - src/services/worktree-include.ts  Mullion's session worktrees and Dock
//                                       branch previews (git-worktree.ts)
//
// Plain ESM with no imports beyond node: the hook is copied into dist/hooks
// verbatim and run by the agent CLI, so it can import a sibling .mjs but not
// TypeScript (same reason as codex-rollout.mjs; the types live in
// worktree-include.d.mts). No git here either: every caller already knows
// the main checkout's root and passes it in.
//
// The rules, the same for every caller:
//   - one path per line, relative to the repo root; blank lines and lines
//     starting with `#` are ignored; a missing `.worktreeinclude` is a no-op;
//   - a path that escapes the root on either side (`..`, an absolute path, or
//     a symlinked directory on the way) is dropped;
//   - symlinks are never copied, at the top or anywhere inside a directory
//     (a link would copy, or later expose, whatever it points at);
//   - nothing that already exists in the destination is overwritten — a
//     re-used worktree keeps its own copy;
//   - a missing or unreadable entry is skipped, not an error: a worktree
//     without it still works.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export const WORKTREE_INCLUDE_FILE = ".worktreeinclude";

/** The entries `.worktreeinclude` in `root` lists (comments and blank lines
 * dropped), or `[]` when there is no such file. */
export function readWorktreeInclude(root) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, WORKTREE_INCLUDE_FILE), "utf8");
  } catch {
    return [];
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function within(base, candidate) {
  return candidate.startsWith(base + path.sep);
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** The closest ancestor of `p` (itself included) that exists, resolved. */
function realExistingAncestor(p) {
  for (let dir = p; ; dir = path.dirname(dir)) {
    const real = realpathOrNull(dir);
    if (real !== null) return real;
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * Where entry `rel` copies from and to, or `null` when it must be skipped:
 * it escapes `root` or `dest` (lexically, or through a symlinked directory),
 * the source is a symlink or missing, or the target already exists.
 */
export function resolveWorktreeIncludeEntry(root, dest, rel) {
  const from = path.resolve(root, rel);
  const to = path.resolve(dest, rel);
  if (!within(path.resolve(root), from) || !within(path.resolve(dest), to)) return null;
  let stat;
  try {
    stat = fs.lstatSync(from);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) return null;
  // A symlinked directory on the way to the source could reach outside it.
  const realRoot = realpathOrNull(root);
  const realFrom = realpathOrNull(from);
  if (realRoot === null || realFrom === null || !within(realRoot, realFrom)) return null;
  // Never overwrite: a destination that exists at all (even as a dangling
  // link) is left alone.
  try {
    fs.lstatSync(to);
    return null;
  } catch {
    // Absent: fine to create.
  }
  // A tracked symlinked directory in the new worktree must not carry the
  // copy outside it.
  const realDest = realpathOrNull(dest);
  const anchor = realExistingAncestor(path.dirname(to));
  if (realDest === null || anchor === null) return null;
  if (anchor !== realDest && !within(realDest, anchor)) return null;
  return { from, to, rel };
}

function skipSymlinks(src) {
  try {
    return !fs.lstatSync(src).isSymbolicLink();
  } catch {
    return false;
  }
}

const CP_OPTIONS = {
  recursive: true,
  dereference: false,
  force: false,
  errorOnExist: false,
  preserveTimestamps: true,
  filter: skipSymlinks,
};

/** Copies what `root`'s `.worktreeinclude` lists into `dest`. Returns the
 * entries it copied. Never throws. */
export function copyWorktreeInclude(root, dest) {
  const copied = [];
  for (const rel of readWorktreeInclude(root)) {
    const entry = resolveWorktreeIncludeEntry(root, dest, rel);
    if (entry === null) continue;
    try {
      fs.mkdirSync(path.dirname(entry.to), { recursive: true });
      fs.cpSync(entry.from, entry.to, CP_OPTIONS);
      copied.push(rel);
    } catch {
      // Unreadable entry: a worktree without it still works.
    }
  }
  return copied;
}

/** `copyWorktreeInclude` without blocking the event loop on the copy itself
 * (a listed directory can be large), for the backend. Never rejects. */
export async function copyWorktreeIncludeAsync(root, dest) {
  const copied = [];
  for (const rel of readWorktreeInclude(root)) {
    const entry = resolveWorktreeIncludeEntry(root, dest, rel);
    if (entry === null) continue;
    try {
      await fsp.mkdir(path.dirname(entry.to), { recursive: true });
      await fsp.cp(entry.from, entry.to, {
        ...CP_OPTIONS,
        filter: (src) => skipSymlinks(src),
      });
      copied.push(rel);
    } catch {
      // Unreadable entry: a worktree without it still works.
    }
  }
  return copied;
}

import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

// Issue #895 — extracted from routes/project-setup.ts so the SAME
// containment guard project-setup.ts's own local scaffold writes have
// always used can also gate routes/internal.ts's new /internal/read-files
// and /internal/write-files handlers (the agent-side implementation of a
// remote host's own local write/read, which must apply the identical
// "never escape the worktree root" rule project-setup.ts's own resolveWithin
// doc comment already argued for). No behavior change for any existing
// caller — see that file's own `__testing.resolveWithin` re-export, which
// keeps test/routes/project-setup.test.ts's import path working unchanged.

export class PathEscapeError extends Error {
  constructor(root: string, relPath: string) {
    super(`Refusing to resolve "${relPath}" outside of "${root}"`);
    this.name = "PathEscapeError";
  }
}

/**
 * Whether `p` is an absolute path with no ".." segment — the guard the git
 * services and the dock config apply to a caller-supplied cwd before they
 * act on it.
 *
 * Issue #3691 — this was written out NINE times, byte for byte, in
 * `git-log.ts`, `git-refs.ts`, `git-worktree.ts`, `git-init.ts`,
 * `git-fetch.ts`, `git-branch-delete.ts`, `git-ignore.ts`,
 * `opencode-session-transfer.ts` and `dock-config.ts`. A path guard is not
 * something to keep nine copies of: a fix to it has to land nine times, and
 * one copy drifting is a hole in the rest.
 *
 * Issue #3724 — the segment scan now reads the RAW path instead of the
 * normalized one. The old scan was UNREACHABLE: `path.normalize` resolves
 * every ".." against the root before the scan runs, and POSIX cannot escape
 * the root, so an absolute path never had a ".." segment left to find
 * (`normalize("/tmp/../etc")` is `"/etc"`). The guard therefore behaved as
 * `path.isAbsolute(p)` alone — while its name, every caller's comment
 * ("the absolute-path + no-'..'-segment guard") and the error message it
 * produces ("cwd must be an absolute path with no '..' segments") all
 * promised the second half as well.
 *
 * Scanning the raw path makes the promise true: "/tmp/../etc/passwd" is
 * rejected now, where it used to be accepted. That is STRICTLY stricter,
 * never looser, and nothing this codebase constructs breaks — every path it
 * builds goes through `path.join` or `path.resolve`, and both of those
 * normalize the ".." away before the guard ever sees it. The paths that can
 * still carry a ".." are caller-supplied cwds, and refusing those is what
 * the error message says would happen; the call sites that report it say so
 * ("cwd must be an absolute path with no '..' segments" in git-fetch.ts and
 * git-init.ts), and the ones that do not report anything fall through to
 * "not a repo".
 *
 * @param p the path to check
 */
export function isSafeAbsolutePath(p: string): boolean {
  return isSafeAbsolutePathWith(p, path);
}

/**
 * The guard, with the path implementation as a parameter — a seam, so a test
 * on any host can prove what the guard does with a Windows path, which
 * nothing else could: the Windows arm of the separator split is otherwise
 * only reachable on win32, and this module's tests do not run there.
 *
 * It is deliberately NOT part of the exported guard's signature. A second
 * parameter on a security guard is a parameter a future caller could pass a
 * permissive object to; here the only way in is `__testing`, which is named
 * for what it is.
 *
 * @param p the path to check
 * @param pathApi the path implementation to check against
 */
function isSafeAbsolutePathWith(
  p: string,
  pathApi: Pick<typeof path, "isAbsolute" | "sep">,
): boolean {
  if (!pathApi.isAbsolute(p)) return false;
  return !pathSegments(p, pathApi.sep).includes("..");
}

/**
 * A path's segments, split on the platform's separator — and on "/" as well
 * where that is not the separator, because a Windows path may spell its
 * separators either way.
 *
 * The split is on the RAW path, which is the whole point: `path.normalize`
 * folds every ".." away before a scan could ever see it (see above).
 *
 * @param p the path to split
 * @param sep the platform's path separator
 * @returns the path's segments
 */
function pathSegments(p: string, sep: string): string[] {
  return p.split(sep === "\\" ? /[\\/]/ : sep);
}

// Exposes the guard's path-implementation seam so a test can prove what the
// guard does with a WINDOWS path on any host — same "GitHub Advanced
// Security" test-exposure precedent as project-setup.ts's own
// `__testing.resolveWithin` and dock-config.ts's `__testing =
// { resolveDockConfigPath }`.
export const __testing = { isSafeAbsolutePathWith };

/** Joins `root` and `relPath`, then verifies the result is still inside
 * `root` before returning it — CodeQL (js/path-injection), PR #896: every
 * caller of this function validates its own inputs upstream (project-
 * setup.ts's slug-derived scaffold paths; internal.ts's own ScaffoldEntry
 * paths, which travel over the wire from the primary but still get the
 * same treatment as defense in depth) — so this is defense-in-depth rather
 * than the only guard, but a manual containment check right at the join,
 * not just an earlier regex check several frames away, is the shape CodeQL
 * (and a future reader) can actually verify by looking at THIS line alone.
 * Throws PathEscapeError rather than silently truncating or refusing. */
export function resolveWithin(root: string, relPath: string): string {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, relPath);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    throw new PathEscapeError(resolvedRoot, relPath);
  }
  return target;
}

/** Resolves a symlink's `target` (interpreted, as the OS does, relative to
 * the symlink's OWN directory — not `root`) and verifies the result still
 * lands inside `root` — mullion-reviewer review, PR #1102: the naive
 * `resolveWithin(root, path.join(path.dirname(symlinkRelPath), target))`
 * this replaces is unsound for an ABSOLUTE `target`. `path.join`, unlike
 * `path.resolve`, does not reset on an absolute second argument —
 * `path.join("a", "/etc/passwd")` silently produces `"a/etc/passwd"` — so
 * the pre-join approach validated a mangled, always-safe-looking relative
 * string while `symlinkSync` itself would still receive and honor the real,
 * unmangled absolute `target` verbatim. This function instead resolves
 * `target` with `path.resolve` (which correctly discards the base and
 * anchors at `target` itself when `target` is absolute), so an absolute
 * escape attempt is checked as what it actually is and rejected the same
 * way a relative `../` escape already is. `symlinkRelPath` itself is
 * assumed already validated (e.g. via `resolveWithin`) — this function only
 * checks where the link POINTS, not where it LIVES. */
export function resolveSymlinkTargetWithin(
  root: string,
  symlinkRelPath: string,
  target: string,
): string {
  const resolvedRoot = path.resolve(root);
  const symlinkDir = path.dirname(path.resolve(resolvedRoot, symlinkRelPath));
  const resolvedTarget = path.resolve(symlinkDir, target);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new PathEscapeError(resolvedRoot, target);
  }
  return resolvedTarget;
}

/**
 * A symlink-tolerant realpath: resolves every symlink in the deepest
 * EXISTING prefix of `absPath`, then appends whatever tail doesn't exist yet
 * unchanged (a nonexistent path component can't itself be a symlink, so
 * there's nothing left to resolve once the walk hits one). Node's own
 * fs.realpathSync throws ENOENT the instant any component is missing, which
 * doesn't work for resolveWithinRoots below — a project cwd or one of its
 * `.crs/`-relative sinks is frequently a path that doesn't exist yet (a
 * fresh project with no `.crs/dock.json` written, a PROJECTS_ROOTS entry
 * that hasn't been created on this particular agent host). Mirrors the tail
 * behavior of Python's `os.path.realpath(strict=False)`, applied one
 * component at a time so each step's containment check sees the FULLY
 * resolved parent, not a lexical guess (issue #604).
 *
 * Only ENOENT is treated as "doesn't exist yet, fall back to lexical" —
 * every other errno (EACCES, ELOOP on a symlink cycle, ENOTDIR, ...)
 * propagates instead (Hermes review, PR #612). The original catch-all here
 * would have silently reused the lexical fallback for those too, which is
 * wrong in a different way than the ENOENT case: those errors mean "this
 * component's real target is unknown or unreachable," not "there's nothing
 * here yet" — treating them the same could pass containment on a value that
 * was never actually verified, only guessed at. The caller
 * (resolveWithinRoots) turns any such throw into a clean 400 rather than
 * this silently returning something that happens to pass, or an uncaught
 * exception surfacing as a 500 at the sink.
 */
export function realpathExistingPrefix(absPath: string): string {
  const root = path.parse(absPath).root;
  const segments = absPath.slice(root.length).split(path.sep).filter(Boolean);
  let real = root;
  for (let i = 0; i < segments.length; i++) {
    const candidate = path.join(real, segments[i]);
    try {
      real = realpathSync(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      // candidate doesn't exist — every remaining segment is a path we'd be
      // creating, not one that could already be a pre-planted symlink, so
      // append the rest lexically and stop walking.
      return path.join(real, ...segments.slice(i));
    }
  }
  return real;
}

/** More links than any real layout chains; past it the path is a cycle. */
const MAX_LINK_HOPS = 40;

/** `dir` with exactly one trailing separator, for a prefix comparison. */
function asPrefix(dir: string): string {
  return dir.endsWith(path.sep) ? dir : dir + path.sep;
}

/** The target of the link at `candidate`, or `undefined` when there is no link
 * to follow there: a real entry, nothing at all, or a component this user
 * can't traverse (and so can't write through either). `candidate` must be
 * inside `realRoot`: nothing outside the repository is probed, and the check
 * sits right at the filesystem call for CodeQL (js/path-injection). */
function linkTargetAt(
  realRoot: string,
  candidate: string,
  refusal: PathEscapeError,
): string | undefined {
  if (!candidate.startsWith(asPrefix(realRoot))) throw refusal;
  try {
    return lstatSync(candidate).isSymbolicLink() ? readlinkSync(candidate) : undefined;
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return undefined;
    throw err;
  }
}

/**
 * Where reading or writing `relPath` under `root` would really land, as a path
 * relative to `root`'s own real path — throwing PathEscapeError when that is
 * outside it (issue #4420). `resolveWithin` is lexical only; a repository can
 * commit a symlink at the leaf or any ancestor that leads anywhere.
 *
 * Not `realpathExistingPrefix` for the whole path: realpath reports ENOENT for
 * a DANGLING link, which would pass as a plain missing file, yet writing
 * through it creates the file it points at. So each link is read and followed
 * here, whether or not its target exists. Windows collapses ".." in a link
 * target textually before following anything; other systems apply it to the
 * directory actually reached.
 *
 * A path that steps outside the root (other than up through the root's own
 * ancestors) is refused there, even if a further link would lead back in.
 */
export function resolveLinksWithin(root: string, relPath: string): string {
  const resolvedRoot = path.resolve(root);
  const realRoot = realpathExistingPrefix(resolvedRoot);
  const pending = path.relative(resolvedRoot, resolveWithin(root, relPath)).split(path.sep);
  return walkWithin(resolvedRoot, realRoot, realRoot, pending, relPath);
}

/**
 * The check for a symlink about to be created: where it is created, and where
 * it will lead, both with the links on disk followed. The OS reads a relative
 * `target` from the directory the link really lands in, which is not the one
 * `linkRelPath` spells when a parent is itself a link.
 */
export function assertNewSymlinkWithin(root: string, linkRelPath: string, target: string): void {
  const resolvedRoot = path.resolve(root);
  const realRoot = realpathExistingPrefix(resolvedRoot);
  const linkDir = resolveLinksWithin(root, path.dirname(linkRelPath));
  resolveSymlinkTargetWithin(root, path.join(linkDir, path.basename(linkRelPath)), target);
  const pending: string[] = [];
  const roots = { resolvedRoot, realRoot };
  const start = followLink(roots, path.join(realRoot, linkDir), target, pending);
  walkWithin(resolvedRoot, realRoot, start, pending, target);
}

/** Queues the segments of `link`, found in the directory `dir`, ahead of
 * `pending`; returns the directory to walk them from. An absolute link spelled
 * through `cwd` as the caller wrote it is read as one through the real root. */
function followLink(
  { resolvedRoot, realRoot }: { resolvedRoot: string; realRoot: string },
  dir: string,
  link: string,
  pending: string[],
): string {
  let next = process.platform === "win32" ? path.resolve(dir, link) : link;
  if (!path.isAbsolute(next)) {
    pending.unshift(...next.split(path.sep));
    return dir;
  }
  if (next === resolvedRoot || next.startsWith(asPrefix(resolvedRoot))) {
    next = realRoot + next.slice(resolvedRoot.length);
  }
  const { root } = path.parse(next);
  pending.unshift(...next.slice(root.length).split(path.sep));
  return root;
}

/** Walks `pending` from the real directory `start`, following every link, and
 * returns where it ends relative to `realRoot`; `requested` names the path in
 * the refusal. */
function walkWithin(
  resolvedRoot: string,
  realRoot: string,
  start: string,
  pending: string[],
  requested: string,
): string {
  let real = start;
  let hops = 0;
  while (pending.length > 0) {
    const segment = pending.shift()!;
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      real = path.dirname(real);
      continue;
    }
    const candidate = path.join(real, segment);
    // The root and its ancestors are real directories already (realRoot is a
    // realpath): there is no link there to read.
    if (candidate === realRoot || realRoot.startsWith(asPrefix(candidate))) {
      real = candidate;
      continue;
    }
    const link = linkTargetAt(realRoot, candidate, new PathEscapeError(resolvedRoot, requested));
    if (link === undefined) {
      real = candidate;
      continue;
    }
    if (++hops > MAX_LINK_HOPS) throw new PathEscapeError(resolvedRoot, requested);
    real = followLink({ resolvedRoot, realRoot }, real, link, pending);
  }
  const inside = path.relative(realRoot, real);
  if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
    throw new PathEscapeError(resolvedRoot, requested);
  }
  return inside;
}

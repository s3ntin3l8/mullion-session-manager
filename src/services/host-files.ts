// Issue #895 — the primitive PR-6 (scaffold Mullion integration as a PR,
// routes/project-setup.ts) needs and host-git.ts's own header says doesn't
// exist yet: "no existing primitive reads or writes arbitrary file content
// on a remote host." Split into its own sibling file rather than added to
// host-git.ts directly — host-git.ts's existing exports are all narrow git
// plumbing (status/base-ref/push/repo-ref); reading/writing arbitrary
// scaffold content is a distinct concern that happens to need the exact
// same `(app, hostId, cwd, ...)` -> `HostGitResult<T>` dispatch shape, so it
// reuses host-git.ts's own `viaRemote` rather than duplicating it.
import type { FastifyInstance } from "fastify";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { GIT_NO_AUTO_GC, gitEnv } from "./git-env.js";
import { recordPreviewTree } from "./git-setup-worktree.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { viaRemote, type HostGitResult } from "./host-git.js";
import {
  assertNewSymlinkWithin,
  PathEscapeError,
  resolveLinksWithin,
  resolveWithin,
} from "./safe-path.js";
import type { ScaffoldEntry } from "./mullion-scaffold.js";

export type HostFileMap = Record<string, string | undefined>;

/** Ensures `dirPath` is a real directory before a plain file write into it —
 * moved verbatim from routes/project-setup.ts (Hermes review, PR #896 round
 * 2): a same-slug re-preview that switches OFF `symlinkAgentsSkills` leaves
 * a stale symlink at exactly this path (from an earlier symlink-mode
 * preview); `mkdirSync(dirPath, {recursive:true})` on a path that already
 * exists as a symlink throws (ENOENT), so the plain-file write below never
 * even got a chance to run. Removing a stale symlink first mirrors the
 * reverse fix `writeEntriesLocally`'s own symlink branch already applies. */
function ensureRealDir(dirPath: string): void {
  try {
    if (lstatSync(dirPath).isSymbolicLink()) {
      rmSync(dirPath, { recursive: true, force: true });
    }
  } catch {
    // ENOENT — nothing there yet, mkdirSync below creates it fresh.
  }
  mkdirSync(dirPath, { recursive: true });
}

/** Reads `relPaths`' current content directly off `cwd`'s own local
 * filesystem — moved verbatim from routes/project-setup.ts's
 * readExistingFiles (unchanged behavior for the LOCAL_HOST_ID caller), and
 * reused as-is by routes/internal.ts's `/internal/read-files` handler for
 * the REMOTE case (that route runs on the agent's own process, so "local
 * filesystem" there means the agent's, which is exactly what this function
 * always reads regardless of which host's route called it).
 *
 * A path absent from the returned record (or mapped to `undefined`) means
 * "doesn't exist yet" — mullion-scaffold.ts's computeScaffold already
 * treats a missing key that way, so neither host's caller needs to special-
 * case the difference between "never read" and "read but absent".
 *
 * Throws PathEscapeError for a path that a symlink leads out of `cwd`. */
export function readFilesLocally(cwd: string, relPaths: string[]): HostFileMap {
  // Object.create(null) — CodeQL (js/remote-property-injection), same
  // reasoning as project-setup.ts's own readExistingFiles: relPath is used
  // as an object key below, and a null-prototype record means even a
  // `__proto__`/`constructor`-shaped key (already rejected upstream by
  // isValidScaffoldSlug/resolveWithin, but defense in depth regardless)
  // lands as an ordinary own property.
  const files: HostFileMap = Object.create(null);
  for (const relPath of relPaths) {
    const resolved = resolveWithin(cwd, relPath);
    resolveLinksWithin(cwd, relPath);
    try {
      files[relPath] = readFileSync(resolved, "utf8");
    } catch (err) {
      // A directory (or a symlink to one) can't be read as text, but the
      // caller still needs to know it EXISTS so a re-scaffold doesn't
      // clobber it — see mullion-scaffold.ts's own doc comment. Empty
      // string is a safe existence-only sentinel: computeScaffold never
      // actually reads this path's text content, only checks `!== undefined`.
      if ((err as NodeJS.ErrnoException).code === "EISDIR") {
        files[relPath] = "";
      }
      // Otherwise absent/unreadable — left out of the record entirely,
      // same "missing key = doesn't exist yet" convention as the rest of
      // this codebase's soft-failure reads.
    }
  }
  return files;
}

/** Where each of `relPaths` really lands under `cwd`, links followed, whether
 * or not it exists yet. Two paths with one value are one file. */
export function realPathsLocally(cwd: string, relPaths: string[]): Record<string, string> {
  // fromEntries, not keyed assignment: relPath is request input (CodeQL
  // js/remote-property-injection).
  return Object.fromEntries(relPaths.map((p) => [p, resolveLinksWithin(cwd, p)]));
}

/**
 * `symlinkSync`, with Windows' refusal turned into something actionable.
 *
 * Windows only lets a process create a symlink with Developer Mode on (or as
 * an administrator) and otherwise fails with a bare EPERM (issue #1728). A
 * stand-in would be worse than the error: these links are staged and
 * committed, so a junction or a copied file would land in the repository as
 * something other than the symlink (mode 120000) every other platform sees.
 * So the write fails — but saying what to do about it.
 */
export function createSymlink(
  target: string,
  linkPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  try {
    symlinkSync(target, linkPath);
  } catch (err) {
    if (platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
      throw new Error(
        `cannot create the symlink ${linkPath}: Windows only allows symlinks with ` +
          "Developer Mode on (Settings > System > For developers) or as an administrator — " +
          "enable it on this host and retry",
        { cause: err },
      );
    }
    throw err;
  }
}

/**
 * Whether an existing link's `actual` target is the `wanted` one. On Windows
 * Node writes a relative target with backslashes (`../a` is stored as
 * `..\a`), so the two are compared with separators normalised there —
 * otherwise every apply would delete and recreate a link that was already
 * right. Exact comparison everywhere else.
 */
export function sameSymlinkTarget(
  actual: string,
  wanted: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return actual === wanted;
  return actual.replace(/\//g, "\\") === wanted.replace(/\//g, "\\");
}

/** A scaffold target the project's gitignore rules match (issue #2473). */
export interface IgnoredPath {
  path: string;
  /** `source:line:pattern`, as `git check-ignore -v` prints it. */
  rule: string;
}

export interface WriteEntriesResult {
  /** Paths force-added despite a gitignore match; empty unless `stage`. */
  ignored: IgnoredPath[];
}

/** Refuses an entry whose write would land outside `cwd`, or on `cwd` itself:
 * a "symlink" entry there would delete the whole checkout. A "file" entry is
 * written through every link on its path. A "symlink" entry replaces whatever
 * is at its leaf, so its parent directories are followed, and then its target
 * from the directory they really lead to. */
function assertEntryStaysInside(cwd: string, entry: ScaffoldEntry): void {
  if (resolveWithin(cwd, entry.path) === path.resolve(cwd)) {
    throw new PathEscapeError(cwd, entry.path);
  }
  // `entry.target` itself is never rewritten, only checked.
  if (entry.kind === "symlink") assertNewSymlinkWithin(cwd, entry.path, entry.target);
  else resolveLinksWithin(cwd, entry.path);
}

/** Writes `entries` (files and/or symlinks) directly onto `cwd`'s own local
 * filesystem, then stages every change in `cwd` via `git add -A` when
 * `stage` is set — moved verbatim from routes/project-setup.ts's
 * writeScaffoldEntries (unchanged behavior for the LOCAL_HOST_ID caller),
 * and reused as-is by routes/internal.ts's `/internal/write-files` handler
 * for the REMOTE case, for the identical reason readFilesLocally above is.
 *
 * Handles BOTH ScaffoldEntry variants identically on either host: a
 * `kind: "symlink"` entry creates a real symlink via `createSymlink` (on
 * Windows that needs Developer Mode or an administrator, and fails saying
 * so — see that function), skipped when an identical link is already
 * there (`sameSymlinkTarget`) — once a
 * write request reaches whichever host actually owns `cwd`, creating a
 * symlink there is exactly as safe and straightforward as writing a plain
 * file (same containment check, same host-local filesystem call), so there
 * is no reason to reject or no-op it for a remote host the way issue #895's
 * own scope note flagged as a possible outcome. The symlink's `target` is
 * written VERBATIM, never resolved or rewritten — computeScaffold
 * deliberately emits a relative target (mullion-scaffold.ts) so the link
 * still resolves correctly regardless of which host or checkout root it
 * lands in; normalizing it here would break that.
 *
 * `entry.target` is still CONTAINMENT-CHECKED before being written, even
 * though it's never resolved or rewritten — this endpoint is reachable over
 * the wire (routes/internal.ts's `/internal/write-files`, for a remote
 * host), unlike this function's pre-#895 form, which only ever received
 * entries computeScaffold itself produced. `resolveWithin` alone (on
 * `entry.path`) only proves the symlink's own LOCATION stays inside `cwd`;
 * it says nothing about where the symlink POINTS. A `target` that resolves
 * outside `cwd` (relative to the symlink's own directory, since that's how
 * a relative symlink target is interpreted when followed) is rejected the
 * same way an escaping `entry.path` already is — same PathEscapeError,
 * same "guard the sink, not just the caller" posture as skill-name.ts's own
 * header comment documents for this class of finding.
 *
 * Both checks are lexical, so assertEntryStaysInside also resolves the links
 * already on disk: every entry before the first write (a refused request
 * changes nothing), then each again right before its own write, since an
 * earlier entry may itself have created a link.
 *
 * With `stage`, what was written is also recorded as the preview's own, so a
 * later preview can tell it from hand edits (git-setup-worktree.ts). */
export function writeEntriesLocally(
  cwd: string,
  entries: ScaffoldEntry[],
  opts?: { stage?: boolean },
): WriteEntriesResult {
  for (const entry of entries) assertEntryStaysInside(cwd, entry);
  let result: WriteEntriesResult;
  try {
    result = writeAndStage(cwd, entries, opts);
  } catch (err) {
    if (opts?.stage) {
      try {
        recordPreviewTree(cwd);
      } catch {
        // The failed write keeps its own error.
      }
    }
    throw err;
  }
  if (opts?.stage) recordPreviewTree(cwd);
  return result;
}

function writeAndStage(
  cwd: string,
  entries: ScaffoldEntry[],
  opts?: { stage?: boolean },
): WriteEntriesResult {
  for (const entry of entries) {
    assertEntryStaysInside(cwd, entry);
    const targetPath = resolveWithin(cwd, entry.path);
    if (entry.kind === "symlink") {
      mkdirSync(path.dirname(targetPath), { recursive: true });
      // Hermes review, PR #896 round 1 — only skip the create when what's
      // already there is a symlink pointing at the EXACT target we'd
      // create anyway (content-compare-then-skip); anything else (a
      // directory, a stale symlink to a different target, a plain file) is
      // removed and replaced. See project-setup.ts's original comment
      // (pre-#895) for the full same-slug re-preview scenario this guards.
      let alreadyCorrect = false;
      try {
        alreadyCorrect = sameSymlinkTarget(readlinkSync(targetPath), entry.target);
      } catch {
        // Not a symlink (ENOENT: nothing there yet; EINVAL: a real file/
        // directory sits there instead) — fall through to remove+create.
      }
      if (!alreadyCorrect) {
        rmSync(targetPath, { recursive: true, force: true });
        createSymlink(entry.target, targetPath);
      }
    } else {
      // Never `cwd` itself, which may rightly be reached through a link.
      const parent = path.dirname(targetPath);
      if (parent !== path.resolve(cwd)) ensureRealDir(parent);
      writeFileSync(targetPath, entry.contents);
    }
  }
  const ignored: IgnoredPath[] = [];
  if (opts?.stage) {
    // `git diff HEAD` never shows an untracked file, staged or not — every
    // scaffold entry is brand new (or a mirror the target repo never had
    // before), so without staging them first a subsequent diff would
    // silently return null for every single one. `git add -A` here is
    // purely to make an upcoming diff/preview complete; commitWipChanges
    // (apply) does its own equivalent staging pass regardless of what's
    // already staged — see that function's own doc comment.
    execFileSync("git", [...GIT_NO_AUTO_GC, "-C", cwd, "add", "-A"], {
      stdio: "pipe",
      env: gitEnv(),
    });
    // Issue #2473 — `git add -A` silently skips a path the project's
    // `.gitignore` matches, so a scaffold target under an ignored directory
    // (`.claude/`) would be written but never reach the commit, leaving the
    // AGENTS.md pointer dangling. Report each such path with the rule that
    // ignores it and force-add it: the index is what apply commits
    // (`commitWipChanges` keeps staged paths), so the default is "commit
    // them", and the caller's "leave them out" choice is to not write them.
    const found = findIgnoredPaths(cwd, entries);
    ignored.push(...found.map(({ path, rule }) => ({ path, rule })));
    if (found.length > 0) {
      execFileSync(
        "git",
        [
          ...GIT_NO_AUTO_GC,
          "-C",
          cwd,
          "add",
          "-f",
          "--",
          ...found.map((i) => `:(literal)${i.gitPath}`),
        ],
        { stdio: "pipe", env: gitEnv() },
      );
    }
  }
  return { ignored };
}

/** Scaffold target paths `cwd`'s gitignore rules match, with the matching
 * rule as `source:line:pattern` (`git check-ignore -v`). A path git already
 * tracks is never reported — it is committed regardless of the rule.
 *
 * git rejects a path "beyond a symbolic link" (an in-repository linked
 * directory, `.claude/skills -> ../.agents/skills`), so it is asked about
 * `gitPath`, the same file under its real parent directory. */
function findIgnoredPaths(
  cwd: string,
  entries: ScaffoldEntry[],
): Array<IgnoredPath & { gitPath: string }> {
  if (entries.length === 0) return [];
  // gitPath -> the entries' own paths, which are what gets reported. Two
  // entries share one gitPath when a linked directory joins them.
  const entryPaths = new Map<string, string[]>();
  for (const e of entries) {
    const parent = resolveLinksWithin(cwd, path.dirname(e.path));
    // Forward slashes on Windows too: git echoes the path back as it got it.
    const gitPath = path.join(parent, path.basename(e.path)).split(path.sep).join("/");
    entryPaths.set(gitPath, [...(entryPaths.get(gitPath) ?? []), e.path]);
  }
  let out: string;
  try {
    // --stdin so -z (NUL-separated, unquoted) applies to the input paths too.
    out = execFileSync(
      "git",
      [...GIT_NO_AUTO_GC, "-C", cwd, "check-ignore", "-v", "-z", "--stdin"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: gitEnv(),
        encoding: "utf8",
        input: [...entryPaths.keys()].map((p) => `${p}\0`).join(""),
      },
    );
  } catch (err) {
    // Exit 1 = "no path is ignored" — the common case, not a failure.
    if ((err as { status?: number }).status === 1) return [];
    throw err;
  }
  const fields = out.split("\0");
  const result: Array<IgnoredPath & { gitPath: string }> = [];
  // -z -v output: <source> NUL <linenum> NUL <pattern> NUL <pathname> NUL
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const [source, line, pattern, pathname] = [
      fields[i],
      fields[i + 1],
      fields[i + 2],
      fields[i + 3],
    ];
    // A negated pattern ("!keep") reports a match that does NOT ignore.
    if (pattern.startsWith("!")) continue;
    for (const entryPath of entryPaths.get(pathname) ?? [pathname]) {
      result.push({ path: entryPath, gitPath: pathname, rule: `${source}:${line}:${pattern}` });
    }
  }
  return result;
}

/**
 * `relPaths`' current content, read from `cwd` on whichever host owns it —
 * `readFilesLocally` directly for `LOCAL_HOST_ID`, `/internal/read-files`
 * (via `RemoteHostClient.files.readFiles`) otherwise. See `viaRemote` (host-
 * git.ts) for the shared HostGitResult error-mapping this dispatch reuses.
 */
export async function readHostFiles(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  relPaths: string[],
  // A remote read's own budget, for a caller whose files may be large (the
  // lockfiles a dock start fingerprints, #3588); the client default otherwise.
  opts: { timeoutMs?: number } = {},
): Promise<HostGitResult<HostFileMap>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: readFilesLocally(cwd, relPaths) };
  }
  return viaRemote(
    app,
    hostId,
    (client) =>
      opts.timeoutMs === undefined
        ? client.files.readFiles(cwd, relPaths)
        : client.files.readFiles(cwd, relPaths, opts.timeoutMs),
    "project-files",
  );
}

/** `readHostFiles` plus `realPathsLocally` for the same paths, in one call to
 * whichever host owns `cwd`. An older agent build reports no real paths, which
 * leaves every path its own file. */
export async function readHostFilesWithRealPaths(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  relPaths: string[],
): Promise<HostGitResult<{ files: HostFileMap; realPaths: Record<string, string> }>> {
  if (hostId === LOCAL_HOST_ID) {
    const files = readFilesLocally(cwd, relPaths);
    return { ok: true, value: { files, realPaths: realPathsLocally(cwd, relPaths) } };
  }
  return viaRemote(
    app,
    hostId,
    (client) => client.files.readFilesWithRealPaths(cwd, relPaths),
    "project-files",
  );
}

/**
 * Writes `entries` into `cwd` on whichever host owns it, optionally staging
 * every change afterward (`opts.stage`, `git add -A`) — `writeEntriesLocally`
 * directly for `LOCAL_HOST_ID`, `/internal/write-files` (via
 * `RemoteHostClient.files.writeFiles`) otherwise. `stage` is a named, explicit
 * opt-in rather than baked unconditionally into every write (independent
 * review before this shipped): a primitive called "write files" that also
 * silently mutated the git index with no signal at the call site would be
 * a surprising side effect for any FUTURE caller that doesn't want it, even
 * though every CURRENT caller (routes/project-setup.ts's finishPreview) does.
 */
export async function writeHostFiles(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  entries: ScaffoldEntry[],
  opts?: { stage?: boolean },
): Promise<HostGitResult<WriteEntriesResult>> {
  if (hostId === LOCAL_HOST_ID) {
    return { ok: true, value: writeEntriesLocally(cwd, entries, opts) };
  }
  return viaRemote(
    app,
    hostId,
    async (client) => {
      const res = await client.files.writeFiles(cwd, entries, opts?.stage);
      // An older agent build replies `{ok: true}` with no list.
      return { ignored: (res?.ignored as IgnoredPath[] | undefined) ?? [] };
    },
    "project-files",
  );
}

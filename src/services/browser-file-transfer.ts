// Moving files in and out of a session's browser: the `upload` action's path
// checks and the `download` action's `save` copy (spec: browser file transfer).
//
// Both run on the host that runs the browser, which is the session's own host
// (the browser target is resolved per session), so they deal in host-local
// PATHS and never move bytes across a socket: the control socket's NDJSON line
// cap is 2 MiB, and a 100 MiB upload has no business on it.
//
// Upload is the security-relevant half. A page the agent is testing can talk
// the agent into "uploading" anything, so a file is only accepted when its
// REAL path (symlinks and `..` resolved) lies under a directory that belongs
// to the session: the browser target's checkout, the session's launch cwd,
// the session's temp dir, or the saved-downloads dir below. Never the shell's
// live cwd (`liveCwd`, which comes from OSC 7 in terminal output and so can be
// spoofed), and never a path the caller names as a root.

import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { sessionFallbackTmpPath, sessionTmpDirPath } from "./session-files-cleanup.js";
import { sanitizeDownloadFilename } from "./browser-manager.js";
import type { BrowserTarget, DownloadEntry } from "./browser-manager.js";
import { UPLOAD_MAX_FILE_BYTES, UPLOAD_MAX_FILES } from "../cli/browser-protocol.mjs";

/** The directory under the session's temp dir that `save` copies into. */
export const SAVED_DOWNLOADS_DIRNAME = "mullion-downloads";
/** The directory under the session's temp dir that `upload` stages into. */
export const STAGED_UPLOADS_DIRNAME = "mullion-uploads";

/** The directories a session may upload from, and where its saved downloads go. */
export interface SessionFileScope {
  sessionId: string;
  hostId: string;
  /** Real paths of the allowed upload roots (missing ones dropped). */
  roots: string[];
  /** The same roots as given, before symlinks are resolved: a path the agent
   * names must lie under one of these before it is resolved at all. */
  lexicalRoots: string[];
  downloadsDir: string;
  /** Where `upload` stages its verified copies (never itself a root). */
  uploadsDir: string;
}

/** Thrown for a refused upload/save; the message is meant for the agent. */
export class BrowserFileError extends Error {}

function unbindHint(sessionId: string | number): string {
  return (
    `Unbind this session's browser to re-bind it to its current host and checkout: run \`mullion browser unbind\`, ` +
    `use "Re-bind" in the browser pane, or DELETE /api/sessions/${sessionId}/browser. ` +
    `(A download without save — save: false — still works.)`
  );
}

/** The refusal when the browser does not run where the session does: its
 * files are not on this host, so neither uploading nor saving can work. */
export function staleBindingMessage(sessionId: string | number): string {
  return `This session's browser does not run on the session's own host, so files cannot move between them. ${unbindHint(sessionId)}`;
}

/** The refusal when the session is not live on this host at all. */
function noLiveSessionMessage(sessionId: string): string {
  return (
    `Session ${sessionId} is not running on this host (it has exited, or its browser is bound to another host), ` +
    `so its files cannot be reached. If it is still running: ${unbindHint(sessionId)}`
  );
}

/** A directory this process may treat as the session's own: a real
 * directory (not a symlink to one, which could point anywhere) owned by this
 * user. Anything else at the path is not used as an upload root or a place
 * to save into. */
function isOwnRealDir(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    const uid = process.getuid?.();
    return st.isDirectory() && !st.isSymbolicLink() && (uid === undefined || st.uid === uid);
  } catch {
    return false;
  }
}

/** Creates (0700) or reuses the saved-downloads dir, refusing one that is not
 * this user's own real directory. Its parent must already exist when it is
 * the session's temp dir; the os.tmpdir() fallback's parent always does. */
async function ensureOwnDir(dir: string): Promise<void> {
  try {
    await fs.promises.mkdir(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  if (!isOwnRealDir(dir)) {
    throw new BrowserFileError(
      `refusing to save into ${dir}: it is not a directory this user owns (a symlink, or another user's)`,
    );
  }
}

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * The file scope of a session whose browser runs on THIS host. Requires the
 * session to be live here (its launch cwd and temp dir are this host's): no
 * live session means the browser target and the session have come apart
 * (a stale binding), and the files the agent means are somewhere else.
 */
export function resolveSessionFileScope(
  app: FastifyInstance,
  sessionId: number | string | undefined,
  target: BrowserTarget,
  /** False when `target.checkoutRoot` came from a caller this host cannot
   * vouch for (see internal-browser.ts): it is then not an upload root. */
  checkoutRootTrusted = true,
): SessionFileScope {
  const id = sessionId === undefined ? undefined : String(sessionId);
  const session = id === undefined ? undefined : app.pty.get(id);
  // An internal caller bug, not something the agent can act on.
  if (id === undefined) throw new BrowserFileError("browser file action without a session id");
  if (!session) throw new BrowserFileError(noLiveSessionMessage(id));
  const tmpDir = sessionTmpDirPath(app.config.SESSIONS_DIR, id);
  const hasTmp = isOwnRealDir(tmpDir);
  // A session that predates its own temp dir (or failed to create one) still
  // gets a per-session place to save into. Only the fallback is its own root:
  // the regular one is already under the temp dir, and either is a root only
  // while it is this user's real directory (a symlink there could name `/`).
  const sessionsDir = app.config.SESSIONS_DIR;
  const downloadsDir = hasTmp
    ? path.join(tmpDir, SAVED_DOWNLOADS_DIRNAME)
    : sessionFallbackTmpPath(sessionsDir, id, "downloads");
  const uploadsDir = hasTmp
    ? path.join(tmpDir, STAGED_UPLOADS_DIRNAME)
    : sessionFallbackTmpPath(sessionsDir, id, "uploads");
  const fallbackRoot = !hasTmp && isOwnRealDir(downloadsDir) ? downloadsDir : null;
  const checkoutRoot = checkoutRootTrusted ? target.checkoutRoot : null;
  const given = [checkoutRoot, session.cwd, hasTmp ? tmpDir : null, fallbackRoot].filter(
    (r): r is string => typeof r === "string" && r.length > 0,
  );
  const roots = given.map(realpathOrNull).filter((r): r is string => r !== null);
  const lexicalRoots = [...given.map((r) => path.resolve(r)), ...roots];
  return {
    sessionId: id,
    hostId: target.hostId,
    roots: [...new Set(roots)],
    lexicalRoots: [...new Set(lexicalRoots)],
    downloadsDir,
    uploadsDir,
  };
}

function isUnder(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** `root` with exactly one trailing separator, for a `startsWith` check. */
function withSep(root: string): string {
  return root.endsWith(path.sep) ? root : root + path.sep;
}

// Every path an agent names goes through two checks before the filesystem
// sees it: `isUnder` picks the root, then the caller repeats the containment
// INLINE, as `abs.startsWith(root + sep)` on the very normalised absolute
// value the next fs call uses. The second is redundant for the logic, but it
// is the guard CodeQL's js/path-injection query recognises as a sanitizer
// (it does not see through `isUnder` or `Array.some`); same reasoning as
// project-files.ts's resolveInProject.
function containingRoot(roots: string[], abs: string): string {
  return roots.find((root) => isUnder(root, abs)) ?? "";
}

/** Total bytes of regular files under `dir` (symlinks are not followed). */
async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirBytes(p);
    else if (e.isFile()) total += (await fs.promises.lstat(p).catch(() => null))?.size ?? 0;
  }
  return total;
}

/** How many bytes of saved downloads and staged uploads one session may hold
 * (both live in its temp dir, on the volume that also holds the database). */
export const SESSION_BROWSER_FILES_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;

/** Bytes the session's saved downloads and staged uploads already hold. */
async function budgetUsed(scope: Pick<SessionFileScope, "downloadsDir" | "uploadsDir">) {
  return (await dirBytes(scope.downloadsDir)) + (await dirBytes(scope.uploadsDir));
}

function overBudget(scope: Pick<SessionFileScope, "downloadsDir" | "uploadsDir">, used: number) {
  return new BrowserFileError(
    `this session's saved downloads and staged uploads would exceed ` +
      `${SESSION_BROWSER_FILES_BUDGET_BYTES} bytes (${used} already used); ` +
      `delete files from ${scope.downloadsDir} or ${scope.uploadsDir} first`,
  );
}

/**
 * Checks every file an `upload` names and returns their real paths, in order:
 * at least one and at most UPLOAD_MAX_FILES, each an existing regular file of
 * at most UPLOAD_MAX_FILE_BYTES whose real path lies under one of the scope's
 * roots. A relative path is resolved against the session's launch cwd.
 */
export async function validateUploadFiles(
  files: unknown,
  scope: SessionFileScope,
  baseDir: string,
): Promise<string[]> {
  if (!Array.isArray(files) || files.length === 0) {
    throw new BrowserFileError("upload requires 'files': a non-empty array of file paths");
  }
  if (files.length > UPLOAD_MAX_FILES) {
    throw new BrowserFileError(
      `upload takes at most ${UPLOAD_MAX_FILES} files per call (got ${files.length})`,
    );
  }
  const resolved: string[] = [];
  for (const file of files) {
    if (typeof file !== "string" || file.length === 0) {
      throw new BrowserFileError("upload 'files' entries must be non-empty strings");
    }
    const outside = new BrowserFileError(
      `upload: ${file} is outside this session's directories — copy it into your worktree or $TMPDIR first. ` +
        `Allowed: ${scope.roots.join(", ")}`,
    );
    // Lexically first: a path outside every root never reaches the filesystem.
    const candidate = path.resolve(baseDir, file);
    const lexicalRoot = containingRoot(scope.lexicalRoots, candidate);
    if (!lexicalRoot || !candidate.startsWith(withSep(lexicalRoot))) throw outside;
    let resolvedPath: string;
    try {
      resolvedPath = await fs.promises.realpath(candidate);
    } catch {
      throw new BrowserFileError(`upload: no such file: ${file}`);
    }
    // Then on the real path: a symlink or `..` inside a root that leads out.
    const real = path.resolve(resolvedPath);
    const realRoot = containingRoot(scope.roots, real);
    if (!realRoot || !real.startsWith(withSep(realRoot))) throw outside;
    const stat = await fs.promises.stat(real);
    if (!stat.isFile()) throw new BrowserFileError(`upload: not a regular file: ${file}`);
    if (stat.size > UPLOAD_MAX_FILE_BYTES) {
      throw new BrowserFileError(
        `upload: ${file} is ${stat.size} bytes; the limit is ${UPLOAD_MAX_FILE_BYTES} bytes per file`,
      );
    }
    resolved.push(real);
  }
  return resolved;
}

/**
 * Copies validated upload files into a private per-call dir and returns the
 * copies, which are what the browser is given. Closes the window between
 * validateUploadFiles' check and the browser reading the file (up to the file
 * chooser's 15s): each file is opened without following a final symlink, and
 * the opened file must still be the very file (device and inode) its current
 * real path names, inside a root. A path swapped meanwhile, for a symlink or
 * through a swapped parent directory, is refused, and the bytes copied are
 * the opened file's own. The copies stay for the session's lifetime (the page
 * may read them lazily, at form submit) and go with its temp dir.
 */
export async function stageUploadFiles(
  reals: string[],
  scope: SessionFileScope,
): Promise<string[]> {
  await ensureOwnDir(scope.uploadsDir);
  const used = await budgetUsed(scope);
  let adding = 0;
  const callDir = await fs.promises.mkdtemp(path.join(scope.uploadsDir, "u-"));
  const staged: string[] = [];
  for (const [i, given] of reals.entries()) {
    const changed = new BrowserFileError(
      `upload: ${given} changed while it was being checked; not uploaded`,
    );
    const real = path.resolve(given);
    const root = containingRoot(scope.roots, real);
    if (!root || !real.startsWith(withSep(root))) throw changed;
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    } catch {
      throw changed;
    }
    try {
      const opened = await handle.stat();
      const nowReal = await fs.promises.realpath(real).catch(() => null);
      const now = nowReal === null ? "" : path.resolve(nowReal);
      const nowRoot = containingRoot(scope.roots, now);
      if (!now || !nowRoot || !now.startsWith(withSep(nowRoot))) throw changed;
      const nowStat = await fs.promises.stat(now).catch(() => null);
      if (
        !nowStat ||
        nowStat.dev !== opened.dev ||
        nowStat.ino !== opened.ino ||
        !opened.isFile() ||
        opened.size > UPLOAD_MAX_FILE_BYTES
      ) {
        throw changed;
      }
      adding += opened.size;
      if (used + adding > SESSION_BROWSER_FILES_BUDGET_BYTES) throw overBudget(scope, used);
      const dir = path.join(callDir, String(i));
      await fs.promises.mkdir(dir, { mode: 0o700 });
      const dest = path.join(dir, path.basename(real));
      const out = fs.createWriteStream(dest, { flags: "wx", mode: 0o600 });
      if (opened.size === 0) {
        out.end();
        await new Promise((resolve, reject) => out.on("close", resolve).on("error", reject));
      } else {
        const input = handle.createReadStream({ start: 0, end: opened.size - 1, autoClose: false });
        await pipeline(input, out);
      }
      staged.push(dest);
    } finally {
      await handle.close();
    }
  }
  return staged;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
}

/** A saved copy: its path, and its sha256, so a client can tell whether a
 * file it finds at that path is this copy (and not one on another host). */
export interface SavedCopy {
  savedPath: string;
  savedSha256: string;
}

// Where an entry was already saved, per destination dir, so asking for the
// same download twice (without `clear`) returns the same copy instead of
// piling up `-1`, `-2`. Per dir because the buffer belongs to the browser
// target, which several sessions (each with its own dir) can share.
const savedCopies = new WeakMap<DownloadEntry, Map<string, SavedCopy>>();

/**
 * Copies a download into the session's saved-downloads dir under its
 * sanitised name, suffixing `-1`, `-2`, ... on a clash. The copy is exclusive
 * (COPYFILE_EXCL), so an existing file or symlink of that name is never
 * overwritten or followed. Returns the saved path and its sha256.
 */
export async function saveDownloadCopy(
  entry: DownloadEntry,
  downloadsDir: string,
  /** When given, the copy is refused if it would take the session past its
   * browser-files budget (SESSION_BROWSER_FILES_BUDGET_BYTES). */
  budgetScope?: Pick<SessionFileScope, "downloadsDir" | "uploadsDir">,
): Promise<SavedCopy> {
  const copies = savedCopies.get(entry) ?? new Map<string, SavedCopy>();
  savedCopies.set(entry, copies);
  const previous = copies.get(downloadsDir);
  if (previous && fs.existsSync(previous.savedPath)) return previous;
  if (budgetScope) {
    const used = await budgetUsed(budgetScope);
    if (used + entry.size > SESSION_BROWSER_FILES_BUDGET_BYTES) throw overBudget(budgetScope, used);
  }
  await ensureOwnDir(downloadsDir);
  const sanitized = sanitizeDownloadFilename(entry.filename);
  const name = sanitized === "." ? "download" : sanitized;
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let n = 0; ; n++) {
    const dest = path.join(downloadsDir, n === 0 ? name : `${stem}-${n}${ext}`);
    try {
      await fs.promises.copyFile(entry.path, dest, fs.constants.COPYFILE_EXCL);
      const copy = { savedPath: dest, savedSha256: await sha256File(dest) };
      copies.set(downloadsDir, copy);
      return copy;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n >= 9999) throw err;
    }
  }
}

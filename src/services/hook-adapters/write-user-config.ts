/**
 * Atomic writer for configuration files that belong to the user and are shared
 * by every session on the host. A plain `writeFileSync` empties the file first,
 * so a full disk or a killed process destroys it, and a CLI starting at the
 * same moment reads it half-written.
 */
import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export interface WriteUserConfigOptions {
  /** Mode of a new file. An existing file keeps its own unless `forceMode`. */
  mode?: number;
  /** Apply `mode` to an existing file too. */
  forceMode?: boolean;
}

/** Windows refuses a rename over a file another process holds open. */
const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_MS = 50;

/** The file a write to `filePath` should replace: the end of its symlink chain,
 * which may not exist yet. Renaming over the link itself would turn a dotfile
 * manager's link into a regular file. */
function resolveTarget(filePath: string): string {
  let current = filePath;
  for (let hops = 0; hops < 40; hops++) {
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat?.isSymbolicLink()) return current;
    current = path.resolve(realpathSync(path.dirname(current)), readlinkSync(current));
  }
  throw new Error(`too many symbolic links: ${filePath}`);
}

export function renameWithRetry(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (attempt >= RENAME_ATTEMPTS || (code !== "EPERM" && code !== "EBUSY")) throw err;
      // Synchronous on purpose: callers must finish before the CLI reads the file.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_MS);
    }
  }
}

/** Mode and content of one open file, so both describe the same file. Undefined
 * when there is none. */
function readExisting(target: string): { mode: number; contents: string } | undefined {
  let fd: number;
  try {
    fd = openSync(target, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return { mode: fstatSync(fd).mode & 0o7777, contents: readFileSync(fd, "utf8") };
  } finally {
    closeSync(fd);
  }
}

/**
 * Replaces `filePath` with `contents` through a temporary file and a rename, or
 * does nothing when the contents already match. Throws on failure, leaving the
 * original as it was.
 */
export function writeUserConfig(
  filePath: string,
  contents: string,
  { mode, forceMode = false }: WriteUserConfigOptions = {},
): void {
  const target = resolveTarget(filePath);
  const existing = readExisting(target);
  const currentMode = existing?.mode;
  const wantedMode = forceMode ? (mode ?? currentMode) : (currentMode ?? mode);

  if (existing?.contents === contents) {
    if (wantedMode !== undefined && wantedMode !== currentMode) chmodSync(target, wantedMode);
    return;
  }

  // A rename only needs a writable directory, so check the file itself: one the
  // user made read-only stays as it is.
  if (existing) accessSync(target, constants.W_OK);

  const tmpPath = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    // Created no wider than the final mode, so a token is never exposed; the
    // chmod then undoes whatever the umask took away.
    writeFileSync(tmpPath, contents, { flag: "wx", mode: wantedMode ?? 0o666 });
    if (wantedMode !== undefined) chmodSync(tmpPath, wantedMode);
    renameWithRetry(tmpPath, target);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // never created: nothing to clean up
    }
    throw err;
  }
}

import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  renameSync,
} from "node:fs";
import { replaceFile } from "./replace-file.js";

/** The file differs from the one the caller loaded; nothing was written. */
export class FileChangedError extends Error {
  constructor() {
    super("The file changed on disk since it was loaded");
    this.name = "FileChangedError";
  }
}

// link(2), unlike rename, never takes an existing file's name. A filesystem
// without hard links falls back to check-then-rename.
function publishNewFile(tmp: string, target: string): void {
  try {
    linkSync(tmp, target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new FileChangedError();
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EMLINK" && code !== "EXDEV") throw err;
    if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) throw new FileChangedError();
    renameSync(tmp, target);
  }
}

/**
 * Atomically replaces `filePath`'s content (replace-file.ts) without following
 * a symlink (ELOOP reaches the caller). `expectedMtimeMs` is what the caller
 * loaded: a number for that version of the file, `null` for "no file then",
 * `undefined` for no check. `verify` throws to abort before publishing.
 */
export function writeCheckedFile(
  filePath: string,
  content: string,
  expectedMtimeMs: number | null | undefined,
  verify?: () => void,
): void {
  const assertUnchanged = (mtimeMs: number | undefined) => {
    if (typeof expectedMtimeMs === "number" && mtimeMs !== expectedMtimeMs) {
      throw new FileChangedError();
    }
  };
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_WRONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    assertUnchanged(undefined); // Deleted since the caller loaded it.
  }
  try {
    if (fd !== undefined) {
      if (expectedMtimeMs === null) throw new FileChangedError(); // Created since.
      assertUnchanged(fstatSync(fd).mtimeMs);
    }
    replaceFile(filePath, content, {
      existingFd: fd,
      publish: expectedMtimeMs === null ? publishNewFile : undefined,
      verify: () => {
        verify?.();
        // Again by path: an edit made while the temp file was written must
        // not be renamed over.
        if (fd !== undefined && typeof expectedMtimeMs === "number") {
          assertUnchanged(lstatSync(filePath, { throwIfNoEntry: false })?.mtimeMs);
        }
      },
    });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

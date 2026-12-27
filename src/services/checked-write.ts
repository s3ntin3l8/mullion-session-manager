import { closeSync, constants, fstatSync, ftruncateSync, openSync, writeFileSync } from "node:fs";

/** The file differs from the one the caller loaded; nothing was written. */
export class FileChangedError extends Error {
  constructor() {
    super("The file changed on disk since it was loaded");
    this.name = "FileChangedError";
  }
}

/**
 * Replaces `filePath`'s content without following a symlink (ELOOP reaches the
 * caller). `expectedMtimeMs` is what the caller loaded: a number for that
 * version of the file, `null` for "no file then", `undefined` for no check.
 * The check runs on the descriptor that is written to, before truncating.
 */
export function writeCheckedFile(
  filePath: string,
  content: string,
  expectedMtimeMs: number | null | undefined,
): void {
  const onMissing =
    expectedMtimeMs === undefined
      ? constants.O_CREAT | constants.O_TRUNC
      : expectedMtimeMs === null
        ? constants.O_CREAT | constants.O_EXCL
        : 0;
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_WRONLY | constants.O_NOFOLLOW | onMissing);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Created (EEXIST) or deleted (ENOENT) since the caller loaded it.
    if (expectedMtimeMs !== undefined && (code === "EEXIST" || code === "ENOENT")) {
      throw new FileChangedError();
    }
    throw err;
  }
  try {
    if (typeof expectedMtimeMs === "number") {
      if (fstatSync(fd).mtimeMs !== expectedMtimeMs) throw new FileChangedError();
      ftruncateSync(fd, 0);
    }
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Atomic writer for the user's own project files: the content goes to a new
 * file beside the target, is flushed, and takes the target's name in one step,
 * so a failed write leaves the old content and a reader never sees half of one.
 *
 * Unlike hook-adapters/write-user-config.ts it never follows a symlink: the
 * caller has already resolved and vetted the path, and a link swapped in
 * afterwards is replaced, not written through.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { renameWithRetry } from "./hook-adapters/write-user-config.js";

export interface ReplaceFileOptions {
  /** The target's open, writable descriptor. Absent for a new file. */
  existingFd?: number;
  /** Mode of a new file, before the umask. An existing file keeps its own. */
  mode?: number;
  /** Throws to abort. Called on the temporary file before the content is
   * written to it, and again just before it is published. */
  verify?: (tmpFd: number) => void;
  /** How the temporary file takes the target's name. */
  publish?: (tmp: string, target: string) => void;
}

/**
 * Writes `content` to `target` and returns the written file's stats. Writes in
 * place through `existingFd` when a rename would lose something (more hard
 * links, an owner or group that can't be kept) or the directory takes no new
 * file.
 */
export function replaceFile(
  target: string,
  content: string,
  { existingFd, mode = 0o666, verify, publish = renameWithRetry }: ReplaceFileOptions = {},
): Stats {
  const before = existingFd === undefined ? undefined : fstatSync(existingFd);
  const writeInPlace = (fd: number): Stats => {
    ftruncateSync(fd, 0);
    writeFileSync(fd, content, "utf8");
    return fstatSync(fd);
  };
  if (existingFd !== undefined && before!.nlink > 1) return writeInPlace(existingFd);

  const tmp = path.join(path.dirname(target), `.mullion-part-${randomUUID()}`);
  let fd: number;
  try {
    fd = openSync(
      tmp,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      // Owner-only until it has the target's mode: the content may be a secret.
      before ? 0o600 : mode,
    );
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (existingFd !== undefined && (code === "EACCES" || code === "EPERM")) {
      return writeInPlace(existingFd);
    }
    throw err;
  }
  try {
    verify?.(fd);
    if (before) {
      const own = fstatSync(fd);
      if (own.uid !== before.uid || own.gid !== before.gid) {
        try {
          fchownSync(fd, before.uid, before.gid);
        } catch {
          return writeInPlace(existingFd!);
        }
      }
      // After the chown, which clears the set-id bits.
      fchmodSync(fd, before.mode & 0o7777);
    }
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    const after = fstatSync(fd);
    verify?.(fd);
    publish(tmp, target);
    return after;
  } finally {
    closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      // already renamed onto the target
    }
  }
}

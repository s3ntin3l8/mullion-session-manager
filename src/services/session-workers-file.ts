import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

// Issue #4346 — the number of test workers a background session's next command
// should use, handed to its shells as a file (shell-integration.ts's snippet
// reads it). A file, not a request to the server: it starts no process and
// still works while the server restarts.

export function sessionWorkersPath(sessionsDir: string, id: string): string {
  return path.join(sessionsDir, `${id}.workers`);
}

/** The file `writeSessionWorkersFile` renames into place. */
export function sessionWorkersTempPath(sessionsDir: string, id: string): string {
  return path.join(sessionsDir, `${id}.workers.new`);
}

/** Git Bash takes forward slashes; a backslash is an escape to it. */
export function shellPath(filePath: string): string {
  return process.platform === "win32" ? filePath.replaceAll("\\", "/") : filePath;
}

/**
 * The content of `filePath`, or undefined when there is no regular file to read.
 * Opened once and checked and read through that handle, so the file cannot change
 * between the two. No link is followed (Windows has no such flag, and there the
 * rename below still replaces a link rather than writing through it).
 */
export function readRegularFileSync(filePath: string): string | undefined {
  let fd: number;
  try {
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fsConstants;
    fd = openSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd, "utf8") : undefined;
  } finally {
    closeSync(fd);
  }
}

/** Writes the number, and nothing else, unless the file already holds it. */
export function writeSessionWorkersFile(sessionsDir: string, id: string, workers: number): void {
  const file = sessionWorkersPath(sessionsDir, id);
  const content = String(workers);
  if (readRegularFileSync(file) === content) return;
  const temp = sessionWorkersTempPath(sessionsDir, id);
  try {
    unlinkSync(temp);
  } catch {
    // Nothing left over.
  }
  // Exclusive: a link planted at this predictable name must not be followed.
  writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
  try {
    renameSync(temp, file);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // The sweep removes it.
    }
    throw err;
  }
}

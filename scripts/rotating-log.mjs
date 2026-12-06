// A size-rotating, never-throwing append-only log file, shared by the Windows
// launcher (scripts/windows-launcher.mjs, which supervises the server and logs
// its output) and the server itself (src/app.ts, when the macOS launchd
// launcher sets MULLION_LOG_FILE). Plain ESM, no dependencies: it ships in the
// release tarball's scripts/ and runs without a build step.
import { closeSync, mkdirSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import path from "node:path";

/** The log is rotated (to `<file>.1`, replacing it) once it reaches this size. */
export const LOG_MAX_BYTES = 10 * 1024 * 1024;

/**
 * An append-only log file that rotates itself by size: when a write would
 * take it past `maxBytes`, the current file becomes `<file>.1` (replacing an
 * older one) and a fresh file is started. One generation is kept — the log is
 * for finding out why the server stopped, not an archive.
 */
export class RotatingLog {
  /**
   * @param {string} file
   * @param {number} [maxBytes]
   */
  constructor(file, maxBytes = LOG_MAX_BYTES) {
    this.file = file;
    this.maxBytes = maxBytes;
    mkdirSync(path.dirname(file), { recursive: true });
    this.fd = -1;
    this.size = 0;
    this.open();
  }

  open() {
    this.fd = openSync(this.file, "a");
    this.size = statSync(this.file).size;
  }

  /**
   * Never throws. A log that cannot be written (a full disk, a file another
   * program has locked) loses that line; it must not take the supervisor
   * down with it — the writes happen inside stream handlers, where a throw
   * is an uncaught exception, and the launcher dying would leave the server
   * unsupervised.
   *
   * @param {Buffer | string} chunk
   */
  write(chunk) {
    try {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (this.fd < 0) this.open();
      if (this.size > 0 && this.size + data.length > this.maxBytes) this.rotate();
      writeSync(this.fd, data);
      this.size += data.length;
    } catch {
      // Dropped.
    }
  }

  rotate() {
    closeSync(this.fd);
    this.fd = -1;
    let renamed = true;
    try {
      renameSync(this.file, `${this.file}.1`);
    } catch {
      // The old generation cannot be replaced (something has it open): keep
      // appending to the current file rather than lose the server's output.
      renamed = false;
    }
    this.fd = openSync(this.file, "a");
    // After a failed rename the file is still the big one; counting from zero
    // again means the next attempt comes after another `maxBytes`, not on
    // every write.
    this.size = renamed ? statSync(this.file).size : 0;
  }

  close() {
    if (this.fd < 0) return;
    try {
      closeSync(this.fd);
    } catch {
      // Already closed.
    }
    this.fd = -1;
  }
}

import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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

/** Writes the number, and nothing else, unless the file already holds it. */
export function writeSessionWorkersFile(sessionsDir: string, id: string, workers: number): void {
  const file = sessionWorkersPath(sessionsDir, id);
  const content = String(workers);
  try {
    if (readFileSync(file, "utf8") === content) return;
  } catch {
    // Not there yet.
  }
  const temp = sessionWorkersTempPath(sessionsDir, id);
  writeFileSync(temp, content, { mode: 0o600 });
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

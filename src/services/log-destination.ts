// The server's log destination when the macOS launchd launcher asks for a
// rotated file (MULLION_LOG_FILE, set by scripts/run-with-env.sh).
//
// launchd only appends to StandardOutPath and never rotates it, and the job
// `exec`s node so node stays the process launchd tracks — there is no parent
// to rotate for us. So the server rotates its own log: pino writes to a
// `RotatingLog` (scripts/rotating-log.mjs, shared with the Windows launcher).
//
// The module is loaded by path at runtime: `scripts/` ships beside `dist/` in
// the release tarball but is outside tsc's rootDir, so it cannot be a static
// import. Anything that goes wrong here returns undefined — the logger then
// keeps writing to stdout (launchd's file), never a dead server.
import { writeSync } from "node:fs";
import path from "node:path";

export interface LogDestination {
  write(chunk: string | Buffer): void;
}

const ROTATING_LOG_MODULE = new URL("../../scripts/rotating-log.mjs", import.meta.url);

/** A size-rotating destination for `file`, or undefined to log to stdout. */
export async function openLogDestination(
  file: string | undefined,
  moduleUrl: URL | string = ROTATING_LOG_MODULE,
): Promise<LogDestination | undefined> {
  const target = file?.trim();
  if (!target) return undefined;
  try {
    const mod = (await import(String(moduleUrl))) as {
      RotatingLog: new (file: string) => LogDestination;
    };
    return new mod.RotatingLog(path.resolve(target));
  } catch (err) {
    // Say so once: falling back to stdout means launchd's unbounded file.
    // writeSync, not process.stderr.write: a failed stream write (full disk on
    // launchd's err.log) surfaces as an async uncaught 'error' event and would
    // end the boot this fallback exists to protect; writeSync throws here.
    try {
      writeSync(2, `mullion: logging to stdout, cannot open ${target}: ${String(err)}\n`);
    } catch {
      /* the diagnostic is best-effort */
    }
    return undefined;
  }
}

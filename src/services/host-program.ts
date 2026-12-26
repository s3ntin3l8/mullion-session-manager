import { Worker } from "node:worker_threads";

// Runs a short program for the overload rules (#4348) without ever creating the
// process on the server's thread: that blocks until the program has been
// loaded, which is the very thing that is slow on an overloaded host.

export interface ProgramResult {
  /** From just before the process was created until it was gone. */
  tookMs: number;
  /** Null when it failed or was killed. */
  stdout: string | null;
}

export interface StartedProgram {
  /** Settles once the process is gone, however it ended. */
  done: Promise<ProgramResult | void>;
  /** A launch still in progress is killed as soon as it completes. */
  kill(): void;
  /** Keeps the event loop alive until `done`, for a shutdown that awaits it. */
  hold?(): void;
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { execFile } = require("node:child_process");
const startedMs = performance.now();
const child = execFile(workerData.file, workerData.args, { windowsHide: true }, (err, stdout) => {
  parentPort.postMessage({ tookMs: performance.now() - startedMs, stdout: err ? null : stdout });
  parentPort.close();
});
// Delivered once the process exists, so a kill asked for earlier is not lost.
parentPort.on("message", () => child.kill("SIGKILL"));
`;

export function startProgram(file: string, args: string[]): StartedProgram {
  const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { file, args } });
  let result: ProgramResult | undefined;
  worker.on("message", (message: ProgramResult) => (result = message));
  const done = new Promise<ProgramResult | void>((resolve) => {
    worker.on("error", () => resolve());
    worker.on("exit", () => resolve(result));
  });
  worker.unref();
  return { done, kill: () => worker.postMessage("kill"), hold: () => worker.ref() };
}

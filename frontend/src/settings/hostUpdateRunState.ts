import type { HostUpdateRun } from "../api/index.js";

export function isHostUpdateRunFinished(run: HostUpdateRun): boolean {
  return run.phase === "done" || run.phase === "failed";
}

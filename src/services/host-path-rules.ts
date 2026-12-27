import path from "node:path";
import { isWindowsHostPath } from "../shared/host-path.js";

/** The path rules for another host's path, chosen by its shape, so they hold
 * whatever this process runs on and when the host's platform is unknown. */
export function pathRulesByShape(cwd: string): typeof path.posix {
  return isWindowsHostPath(cwd) ? path.win32 : path.posix;
}

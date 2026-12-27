/**
 * The clones with a git operation in flight, keyed by `<hostId>:<cwd>`.
 *
 * The resource is the CLONE, not the project. Two project rows can point at
 * the same directory, and the background auto-fetch sweep runs `git fetch` on
 * a timer for every auto-fetch project — while the repair runs its own
 * `git fetch origin --prune` and rewrites the index of every worktree of the
 * clone.
 *
 * So the two have to exclude each other: a sweep landing inside a repair's
 * fetch window would fail the ref update, and the repair would report
 * "not whole" for a clone that is perfectly fine.
 *
 * The key is the one the auto-fetch sweep already used, and both now go
 * through this registry — so neither keeps a set the other cannot see.
 *
 * The caller decides what a busy clone means: the sweep SKIPS it (there will
 * be another tick), and the repair REFUSES it (the user is told to try again
 * in a moment). Neither waits.
 */

import { randomBytes } from "node:crypto";
import path from "node:path";

const busy = new Set<string>();

/** The registry key for a clone on a host.
 *
 * The cwd is resolved, so `/x` and `/x/` are the same key — they are the same
 * clone, and two keys for one clone would defeat the whole registry.
 */
function cloneKey(hostId: string, cwd: string): string {
  return `${hostId}:${path.resolve(cwd)}`;
}

/** Whether a git operation on this clone is already running. */
export function isCloneBusy(hostId: string, cwd: string): boolean {
  return busy.has(cloneKey(hostId, cwd));
}

/** Claim a clone. The caller releases it in a `finally`. */
export function markCloneBusy(hostId: string, cwd: string): void {
  busy.add(cloneKey(hostId, cwd));
}

/** Release a clone. */
export function releaseClone(hostId: string, cwd: string): void {
  busy.delete(cloneKey(hostId, cwd));
}

// A clone runs in a temporary directory under the projects root and is renamed
// to its final name once git succeeded (issue #4421). The name is one only
// Mullion produces, and carries the owning process so a crash's leftover can be
// told from another instance's running clone.
const CLONE_TEMP_NAME = /^\.mullion-clone-(\d+)-[0-9a-f]{12}$/;

export function newCloneTempName(): string {
  return `.mullion-clone-${process.pid}-${randomBytes(6).toString("hex")}`;
}

/** The pid that created the temporary clone directory `name`, or `null` for any other name. */
export function cloneTempPid(name: string): number | null {
  const match = CLONE_TEMP_NAME.exec(name);
  return match ? Number(match[1]) : null;
}

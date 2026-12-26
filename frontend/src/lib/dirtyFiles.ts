import { useSyncExternalStore } from "react";
import { refKey, type CheckoutRef } from "../api/target.js";
import { joinAbs } from "./posixPath.js";

// Files that currently hold unsaved edits in an editor panel, across every
// open panel. A file tree in another panel (the sidebar's) uses it to refuse
// renaming, moving or deleting a file out from under a draft.

/** Where a tree (or an editor) is rooted: the host and the directory there. It
 * tells that two checkout refs (a session and a named host) reach one file. */
export interface TreeRoot {
  hostId: string | undefined;
  cwd: string | null | undefined;
}

// Ref key -> the file's host and absolute path, when the editor knew its root.
const dirty = new Map<string, string | undefined>();
const listeners = new Set<() => void>();
let version = 0;

const keyOf = (projectId: number, checkout: CheckoutRef, path: string) =>
  `${projectId}\0${refKey(checkout)}\0${path}`;

const locationOf = (projectId: number, root: TreeRoot | undefined, path: string) =>
  root?.hostId && root.cwd
    ? `${projectId}\0${root.hostId}\0${joinAbs(root.cwd.replaceAll("\\", "/"), path)}`
    : undefined;

export function setFileDirty(
  projectId: number,
  checkout: CheckoutRef,
  path: string,
  isDirty: boolean,
  root?: TreeRoot,
): void {
  const key = keyOf(projectId, checkout, path);
  if (isDirty) {
    // A root that is no longer known (the session left the list) keeps the last one.
    const location = locationOf(projectId, root, path) ?? dirty.get(key);
    if (dirty.has(key) && dirty.get(key) === location) return;
    dirty.set(key, location);
  } else if (!dirty.delete(key)) return;
  version++;
  for (const l of listeners) l();
}

/** Whether `path` — or, for a folder, any file under it — has unsaved edits,
 * made through this checkout ref or any other that reaches the same files. */
export function hasDirtyFileUnder(
  projectId: number,
  checkout: CheckoutRef,
  path: string,
  root?: TreeRoot,
): boolean {
  const exact = keyOf(projectId, checkout, path);
  // The tree's own root is not a path inside it.
  const location = path === "" ? undefined : locationOf(projectId, root, path);
  const covers = (target: string, key: string) => key === target || key.startsWith(`${target}/`);
  for (const [key, at] of dirty) {
    if (covers(exact, key)) return true;
    if (location !== undefined && at !== undefined && covers(location, at)) return true;
  }
  return false;
}

/** Re-renders the caller whenever the dirty set changes. */
export function useDirtyFilesVersion(): number {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => version,
  );
}

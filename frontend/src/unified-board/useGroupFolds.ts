// Which column groups this browser has folded or opened (#4495). One store for
// every column and lane, so a choice made in one shows in all of them.
import { useSyncExternalStore } from "react";
import { STORAGE_KEYS, readString, writeJSON } from "../lib/persistedState.js";
import type { TaskGroupDef, TaskGroupId } from "./taskGroups.js";

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

// The raw string: a snapshot has to be equal to itself between writes.
const snapshot = () => readString(STORAGE_KEYS.taskGroupFolds, "");

function parse(raw: string): Partial<Record<TaskGroupId, boolean>> {
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

export function useGroupFolds() {
  const saved = parse(useSyncExternalStore(subscribe, snapshot));
  return {
    isFolded: (def: TaskGroupDef) => saved[def.id] ?? def.startsFolded ?? false,
    setFolded: (id: TaskGroupId, folded: boolean) => {
      writeJSON(STORAGE_KEYS.taskGroupFolds, { ...parse(snapshot()), [id]: folded });
      listeners.forEach((listener) => listener());
    },
  };
}

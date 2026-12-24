import { useSyncExternalStore } from "react";
import type { ProjectFileContent } from "../../../src/shared/api-types/projects.js";
import { setFileDirty } from "./dirtyFiles.js";

// The unsaved text of the file editor, kept outside the component so it
// outlives the panel: a workspace switch unmounts every panel, and the editor
// restores from here when it mounts again. In memory only — while anything is
// held, `beforeunload` asks before the page goes and the app's own reloads
// wait (whenNoDrafts).

export interface FileDraft {
  projectId: number;
  sessionId: number | undefined;
  /** The file as loaded: `content` and `mtimeMs` are what the edits are based on. */
  file: ProjectFileContent;
  text: string;
  /** Ids of the editor panels that have shown this draft. */
  holders: Set<string>;
}

const drafts = new Map<string, FileDraft>();
const waiting = new Map<string, () => void>();

const keyOf = (projectId: number, sessionId: number | undefined, path: string) =>
  `${projectId}\0${sessionId ?? ""}\0${path}`;

function warnBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  // Older Chromium only prompts when returnValue is set.
  event.returnValue = true;
}

export function getDraft(
  projectId: number,
  sessionId: number | undefined,
  path: string,
): FileDraft | undefined {
  return drafts.get(keyOf(projectId, sessionId, path));
}

/** The draft a panel was showing, so it can come back to it. `root` limits the
 * search to one checkout; omitted, any root of the project. */
export function findPanelDraft(
  projectId: number,
  panelId: string,
  root?: { sessionId: number | undefined },
): FileDraft | undefined {
  for (const d of drafts.values()) {
    if (d.projectId !== projectId || !d.holders.has(panelId)) continue;
    if (!root || d.sessionId === root.sessionId) return d;
  }
  return undefined;
}

export function putDraft(
  projectId: number,
  sessionId: number | undefined,
  file: ProjectFileContent,
  text: string,
  panelId: string,
): void {
  const key = keyOf(projectId, sessionId, file.path);
  const holders = drafts.get(key)?.holders ?? new Set<string>();
  holders.add(panelId);
  const first = drafts.size === 0;
  drafts.set(key, { projectId, sessionId, file, text, holders });
  if (first) window.addEventListener("beforeunload", warnBeforeUnload);
  setFileDirty(projectId, sessionId, file.path, true);
}

/** Saved, discarded, or closed on purpose. */
export function deleteDraft(projectId: number, sessionId: number | undefined, path: string): void {
  if (!drafts.delete(keyOf(projectId, sessionId, path))) return;
  setFileDirty(projectId, sessionId, path, false);
  if (drafts.size > 0) return;
  window.removeEventListener("beforeunload", warnBeforeUnload);
  const run = [...waiting.values()];
  waiting.clear();
  for (const fn of run) fn();
}

/** A panel's text matches the file again. Only a panel that held the draft may
 * drop it — a second, untouched view of the same file must not. */
export function releaseCleanDraft(
  projectId: number,
  sessionId: number | undefined,
  path: string,
  panelId: string,
): void {
  if (getDraft(projectId, sessionId, path)?.holders.has(panelId)) {
    deleteDraft(projectId, sessionId, path);
  }
}

/** After a successful write of `saved`. Done here, not only in the component,
 * because the panel may have unmounted while the save was in flight. */
export function settleSavedDraft(
  projectId: number,
  sessionId: number | undefined,
  path: string,
  saved: string,
  written: { size: number; mtimeMs: number },
): void {
  const draft = getDraft(projectId, sessionId, path);
  if (!draft) return;
  if (draft.text === saved) deleteDraft(projectId, sessionId, path);
  else draft.file = { ...draft.file, content: saved, ...written };
}

/** A deleted project's drafts can never be saved, and would hold reloads forever. */
export function dropDraftsOutsideProjects(projectIds: readonly number[]): void {
  for (const d of [...drafts.values()]) {
    if (!projectIds.includes(d.projectId)) deleteDraft(d.projectId, d.sessionId, d.file.path);
  }
}

/** Runs `fn` now if nothing is unsaved, otherwise once the last draft is gone.
 * One pending call per `key`. */
export function whenNoDrafts(key: string, fn: () => void): void {
  if (drafts.size === 0) fn();
  else waiting.set(key, fn);
}

export function cancelWhenNoDrafts(key: string): void {
  waiting.delete(key);
}

// ---- closing a pane ----

export interface ClosablePanel {
  id: string;
  close(): void;
}

let pendingClose: ClosablePanel | null = null;
const closeListeners = new Set<() => void>();

function setPendingClose(next: ClosablePanel | null): void {
  pendingClose = next;
  for (const l of closeListeners) l();
}

/** Whether a panel has shown a draft that is still unsaved. */
export function panelHoldsDraft(panelId: string): boolean {
  return [...drafts.values()].some((d) => d.holders.has(panelId));
}

/** Every user route that closes a pane goes through here: it asks first when
 * closing would throw away unsaved edits. */
export function requestClosePanel(panel: ClosablePanel): void {
  const losesEdits = [...drafts.values()].some(
    (d) => d.holders.size === 1 && d.holders.has(panel.id),
  );
  if (losesEdits) {
    setPendingClose(panel);
    return;
  }
  for (const d of drafts.values()) d.holders.delete(panel.id);
  panel.close();
}

export function confirmClosePanel(): void {
  const panel = pendingClose;
  if (!panel) return;
  setPendingClose(null);
  panel.close();
  for (const d of [...drafts.values()]) {
    if (!d.holders.delete(panel.id) || d.holders.size > 0) continue;
    deleteDraft(d.projectId, d.sessionId, d.file.path);
  }
}

export function cancelClosePanel(): void {
  setPendingClose(null);
}

export function usePendingClose(): ClosablePanel | null {
  return useSyncExternalStore(
    (cb) => {
      closeListeners.add(cb);
      return () => closeListeners.delete(cb);
    },
    () => pendingClose,
  );
}

export function __resetFileDraftsForTests(): void {
  for (const d of drafts.values()) setFileDirty(d.projectId, d.sessionId, d.file.path, false);
  // The shared test setup also runs in node-environment suites (no window).
  if (drafts.size > 0) window.removeEventListener("beforeunload", warnBeforeUnload);
  drafts.clear();
  waiting.clear();
  setPendingClose(null);
}

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ApiError, AuthExpiredError } from "./api/index.js";
import { checkoutRef, refKey, refTarget, type CheckoutRef } from "./api/target.js";
import type { ProjectDirEntry, ProjectFileContent, ProjectSearchListing } from "./api/index.js";
import { CodeEditor } from "./components/CodeEditor.js";
import { NonTextFileView, type NonTextReason } from "./components/NonTextFileView.js";
import { refreshGitStatuses, useTreeGitDecorations } from "./hooks/useTreeGitDecorations.js";
import { useTreeUploads } from "./hooks/useTreeUploads.js";
import { useTreeDropTarget } from "./hooks/useTreeDropTarget.js";
import { useFileTreeMutations } from "./hooks/useFileTreeMutations.js";
import { hasDirtyFileUnder, useDirtyFilesVersion } from "./lib/dirtyFiles.js";
import {
  deleteDraft,
  findPanelDraft,
  getDraft,
  putDraft,
  releaseCleanDraft,
  settleSavedDraft,
} from "./lib/fileDrafts.js";
import { emitFilePathGone } from "./lib/filePathEvents.js";
import { endFileDrag, startFileDrag, type FileDragPayload } from "./lib/fileDrag.js";
import { GitBadge } from "./ui/GitBadge.js";
import { TreeUploadInputs } from "./ui/TreeUploadInputs.js";
import { UploadStatus } from "./ui/UploadStatus.js";
import {
  DownloadIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  FolderIcon,
  RenameIcon,
  SaveIcon,
  TrashIcon,
  UndoIcon,
} from "./ui/icons.js";
import { isMacPlatform } from "./browserKeyMap.js";
import { ConfirmButton } from "./ui/ConfirmButton.js";
import { EmptyStateNote } from "./ui/EmptyState.js";
import { fileHostName, hasOwnCheckout, sessionHostId } from "./lib/checkoutContext.js";
import { useDashboardStore } from "./store/index.js";
import { Dropdown, TextInput } from "./ui/primitives.js";

export interface FileEditorPanelParams {
  projectId: number;
  /** Project-relative file to open on mount. */
  path?: string;
  /** Roots the editor at this session's cwd (e.g. its worktree) instead of
   * the project's. */
  sessionId?: number;
  /** Roots the editor at the project's checkout on this host. Absent (with no
   * `sessionId`) = the project's own checkout. */
  hostId?: string;
  /** Bumped by whoever re-targets an already-open panel, so the same `path`
   * is reopened even if the user navigated away from it. */
  rev?: number;
  /** 1-based line to scroll to once `path` is open (terminal `file:line` links). */
  line?: number;
  /** "editor" renders just the editor — no file tree beside it (opened from
   * the right sidebar, whose own Files view is already the browser). */
  mode?: "editor";
}

interface DirState {
  entries: ProjectDirEntry[];
  truncated: boolean;
}

// The editor binds Mod-s: Cmd+S on macOS, Ctrl+S elsewhere.
const SAVE_SHORTCUT = isMacPlatform() ? "⌘S" : "Ctrl+S";

// How often an open file is checked for a change on disk (also on focus).
const CHANGE_POLL_MS = 10_000;

// Highlight key for the tree-wide drop target (uploads into the selected folder).
const ROOT_DROP_KEY = "\0root";

function joinPath(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

function parentDir(filePath: string): string {
  const i = filePath.lastIndexOf("/");
  return i === -1 ? "" : filePath.slice(0, i);
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

// A dockview panel for editing plain-text project files (a gitignored .env,
// a config, ...): a lazily-loaded file tree on the left, a CodeMirror editor
// on the right. Reads/writes go through routes/project-files.ts, which
// contains every path to the project root and serves remote-hosted projects
// via their own host. The tree lists a directory only when it's expanded
// (dotfiles and gitignored files included — that's the point), and an edit
// is guarded two ways: rows for other files are disabled while the draft is
// dirty (same posture as AgentRulesPanel), and a save sends the mtime the
// file was loaded with so a concurrent on-disk change surfaces as a conflict
// instead of being silently overwritten.
function FileEditorBody({
  params,
  panelId,
  onDirtyChange,
}: {
  params: FileEditorPanelParams;
  panelId: string;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { projectId, sessionId, hostId } = params;
  // Everything this body reads and writes goes to this one checkout.
  const checkout = checkoutRef(sessionId, hostId);
  useDirtyFilesVersion(); // re-render when any panel's file gains/loses unsaved edits
  const rootCwd = useDashboardStore((st) => {
    if (sessionId !== undefined) return st.sessions.find((x) => x.id === sessionId)?.cwd;
    const project = st.projects.find((p) => p.id === projectId);
    return hostId === undefined ? project?.cwd : project?.hostCwds?.[hostId];
  });
  // The host the files are on: what a dragged row carries, and what a message
  // names when the project is on several.
  const treeHostId = useDashboardStore((st) => {
    const project = st.projects.find((p) => p.id === projectId);
    const session = st.sessions.find((x) => x.id === sessionId);
    return hostId ?? (session && project ? sessionHostId(session, project) : project?.hostId);
  });
  const hostName = useDashboardStore((st) => fileHostName(st, projectId, checkout));
  const onHost = hostName ? ` on ${hostName}` : "";
  const decorate = useTreeGitDecorations(projectId, checkout);
  const editorOnly = params.mode === "editor";
  const [dirs, setDirs] = useState<Record<string, DirState>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([""]));
  const [rootError, setRootError] = useState<string | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  // Unsaved text left behind by an earlier mount (a workspace switch): what
  // this panel was showing, else one for the file it is asked to open.
  const [restored] = useState(
    () =>
      findPanelDraft(projectId, panelId, { checkout }) ??
      (params.path ? getDraft(projectId, checkout, params.path) : undefined),
  );
  const [file, setFile] = useState<ProjectFileContent | null>(restored?.file ?? null);
  const [draft, setDraft] = useState(restored?.text ?? "");
  // A restored draft's file may have changed on disk meanwhile: stat it at once.
  const checkNow = useRef(restored !== undefined);
  // A file we can't show as text (too large / binary) or failed to open.
  const [fileNote, setFileNote] = useState<string | null>(null);
  // A file that exists but isn't editable as text: shown with a Download (and
  // an inline preview for an image) instead of an error.
  const [nonText, setNonText] = useState<{ path: string; reason: NonTextReason } | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // The folder New file / New folder create in: the last folder clicked, or
  // the open file's folder.
  const [selectedDir, setSelectedDir] = useState("");
  const [newEntry, setNewEntry] = useState<{ kind: "file" | "dir"; name: string } | null>(null);
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(null);
  const [treeOpen, setTreeOpen] = useState(false);
  // Quick-open: while `query` is non-empty the tree is replaced by ranked
  // filename matches.
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<ProjectSearchListing | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const searchSeq = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openSeq = useRef(0);
  const draftRef = useRef(draft);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  const dirty = file !== null && draft !== file.content;
  // Scroll target for a terminal `file:line` link — only for the file that
  // link named (params.path), so browsing elsewhere never jumps.
  const revealLine = useMemo(
    () =>
      params.line && file?.path === params.path
        ? { line: params.line, token: params.rev ?? 0 }
        : undefined,
    [params.line, params.rev, params.path, file?.path],
  );
  const dirtyRef = useRef(dirty);
  useEffect(() => {
    dirtyRef.current = dirty;
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  // Keep unsaved text outside the component. This also marks the file dirty, so
  // the trees (the sidebar's too) refuse to rename/move/delete it — including
  // while no panel is mounted on it, hence no cleanup.
  const openPath = file?.path;
  useEffect(() => {
    if (!file) return;
    const root = { hostId: treeHostId, cwd: rootCwd };
    if (dirty) putDraft(projectId, checkout, file, draft, panelId, root);
    else releaseCleanDraft(projectId, checkout, file.path, panelId);
  }, [projectId, checkout, file, draft, dirty, panelId, treeHostId, rootCwd]);
  const hasDraftUnder = (path: string) =>
    hasDirtyFileUnder(projectId, checkout, path, { hostId: treeHostId, cwd: rootCwd });

  const loadDir = useCallback(
    async (dirPath: string): Promise<boolean> => {
      try {
        const listing = await api.listProjectFiles(projectId, dirPath, refTarget(checkout));
        setDirs((prev) => ({
          ...prev,
          [dirPath]: { entries: listing.entries, truncated: listing.truncated },
        }));
        return true;
      } catch (err) {
        const message = errorMessage(err, "Couldn't list files");
        if (dirPath === "") setRootError(message);
        else setTreeError(message);
        return false;
      }
    },
    [projectId, checkout],
  );

  const openFile = useCallback(
    // `onlyIfClean` is a background reload of the open file; `discard` replaces
    // unsaved text on purpose. Anything else is a navigation.
    async (filePath: string, opts: { onlyIfClean?: boolean; discard?: boolean } = {}) => {
      const seq = ++openSeq.current;
      setActionError(null);
      setConflict(false);
      // An unsaved draft of this file wins over the copy on disk.
      const held = getDraft(projectId, checkout, filePath);
      if (held) {
        checkNow.current = true;
        setFile(held.file);
        setDraft(held.text);
        setFileNote(null);
        setNonText(null);
        setTreeOpen(false);
        return;
      }
      try {
        const loaded = await api.readProjectFile(projectId, filePath, refTarget(checkout));
        if (seq !== openSeq.current) return;
        // The user may have typed while the read was in flight. Never replace
        // that: a reload surfaces the change as a conflict instead.
        if (!opts.discard && dirtyRef.current) {
          if (opts.onlyIfClean) setConflict(true);
          else setActionError(`${filePath} was not opened because of unsaved changes.`);
          return;
        }
        setFile(loaded);
        setDraft(loaded.content);
        setFileNote(null);
        setNonText(null);
        setTreeOpen(false);
      } catch (err) {
        if (seq !== openSeq.current) return;
        const code = err instanceof ApiError ? err.code : undefined;
        const nonTextCode = code === "too_large" || code === "binary" ? code : undefined;
        // A failed reload says nothing about the copy on screen: keep it. A file
        // that turned binary or too large may still replace a clean one.
        if (opts.onlyIfClean && (!nonTextCode || dirtyRef.current)) {
          setActionError(errorMessage(err, `Couldn't reload ${filePath}`));
          return;
        }
        if (!opts.discard && dirtyRef.current) {
          setActionError(`${filePath} was not opened because of unsaved changes.`);
          return;
        }
        setFile(null);
        setDraft("");
        if (nonTextCode) {
          setFileNote(null);
          setNonText({ path: filePath, reason: nonTextCode });
        } else {
          setNonText(null);
          setFileNote(errorMessage(err, `Couldn't open ${filePath}`));
        }
        setTreeOpen(false);
      }
    },
    [projectId, checkout],
  );

  // Loads and expands every ancestor folder of `filePath`, so the tree shows
  // where it lives.
  const revealFile = useCallback(
    async (filePath: string) => {
      const parts = parentDir(filePath).split("/").filter(Boolean);
      const ancestors = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
      for (const dir of ancestors) await loadDir(dir);
      setExpanded((prev) => new Set([...prev, ...ancestors]));
      setSelectedDir(parentDir(filePath));
    },
    [loadDir],
  );

  // Initial load: the root listing, plus `params.path` if given.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (editorOnly) {
        if (params.path && !dirtyRef.current) await openFile(params.path);
        return;
      }
      const ok = await loadDir("");
      const target = restored?.file.path ?? params.path;
      if (!ok || cancelled || !target) return;
      await revealFile(target);
      if (cancelled) return;
      // Never replace an unsaved draft because the panel was re-targeted.
      if (!dirtyRef.current && params.path) await openFile(params.path);
    })();
    return () => {
      cancelled = true;
    };
  }, [editorOnly, loadDir, openFile, revealFile, params.path, params.rev, restored]);

  // Debounced search; a stale response (older keystroke) is dropped.
  useEffect(() => {
    const q = query.trim();
    if (!q) return;
    const seq = ++searchSeq.current;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const found = await api.searchProjectFiles(projectId, q, refTarget(checkout));
          if (seq !== searchSeq.current) return;
          setSearch(found);
          setSearchError(null);
          setActiveIdx(0);
        } catch (err) {
          if (seq !== searchSeq.current) return;
          setSearchError(errorMessage(err, "Search failed"));
        }
      })();
    }, 200);
    return () => clearTimeout(timer);
  }, [query, projectId, checkout]);

  const clearSearch = useCallback(() => {
    searchSeq.current++;
    setQuery("");
    setSearch(null);
    setSearchError(null);
  }, []);

  const openSearchResult = useCallback(
    async (filePath: string) => {
      clearSearch();
      await revealFile(filePath);
      await openFile(filePath);
    },
    [clearSearch, revealFile, openFile],
  );

  const toggleDir = useCallback(
    async (dirPath: string) => {
      setTreeError(null);
      if (expanded.has(dirPath)) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
        return;
      }
      if (!dirs[dirPath]) {
        if (!(await loadDir(dirPath))) return;
      }
      setExpanded((prev) => new Set(prev).add(dirPath));
    },
    [expanded, dirs, loadDir],
  );

  const handleSave = useCallback(
    async (overwrite = false) => {
      if (!file) return;
      const saved = draftRef.current;
      setSaving(true);
      setActionError(null);
      try {
        const res = await api.writeProjectFile(
          projectId,
          file.path,
          saved,
          overwrite ? {} : { expectedMtimeMs: file.mtimeMs },
          refTarget(checkout),
        );
        settleSavedDraft(projectId, checkout, file.path, saved, {
          size: res.size,
          mtimeMs: res.mtimeMs,
        });
        setFile((prev) =>
          prev ? { ...prev, content: saved, size: res.size, mtimeMs: res.mtimeMs } : prev,
        );
        setConflict(false);
        refreshGitStatuses(checkout);
      } catch (err) {
        if (err instanceof ApiError && err.code === "conflict") setConflict(true);
        // The reload that would sign in again waits for this draft.
        else if (err instanceof AuthExpiredError)
          setActionError("Signed out. Sign in again in another tab, then save.");
        else setActionError(errorMessage(err, "Failed to save"));
      } finally {
        setSaving(false);
      }
    },
    [file, projectId, checkout],
  );

  const handleSaveClick = useCallback(() => void handleSave(false), [handleSave]);

  const handleDiscard = useCallback(() => {
    if (!file) return;
    deleteDraft(projectId, checkout, file.path);
    setDraft(file.content);
    setActionError(null);
    setConflict(false);
    // The base was stale: show what is on disk now.
    if (conflict) void openFile(file.path, { onlyIfClean: true });
  }, [file, conflict, projectId, checkout, openFile]);

  const handleReload = useCallback(() => {
    if (!file) return;
    deleteDraft(projectId, checkout, file.path);
    void openFile(file.path, { discard: true });
  }, [file, projectId, checkout, openFile]);

  // The open file can change under us — an agent in a terminal edits it. While
  // it is open, look at its mtime now and then (a cheap stat, not a re-read),
  // and whenever the window or tab comes back. With no unsaved edits the new
  // content simply loads (the cursor stays put: CodeEditor applies only what
  // differs); with unsaved edits the existing "changed on disk" banner offers
  // Reload or Overwrite, so a draft is never silently replaced.
  const loadedMtime = file?.mtimeMs;
  const loadedSize = file?.size;
  useEffect(() => {
    if (!openPath || loadedMtime === undefined || loadedSize === undefined) return;
    let stopped = false;
    let inFlight = false;
    const check = async () => {
      if (inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const st = await api.statProjectFile(projectId, openPath, refTarget(checkout));
        if (!stopped) checkNow.current = false;
        // Size too: a write that keeps the mtime (a coarse-grained filesystem, a
        // tool restoring timestamps) would otherwise go unnoticed.
        if (stopped || (st.mtimeMs === loadedMtime && st.size === loadedSize)) return;
        if (dirtyRef.current) setConflict(true);
        else void openFile(openPath, { onlyIfClean: true });
      } catch (err) {
        if (stopped) return;
        // Gone from disk: keep what is on screen (it may be the only copy) and say so.
        if (err instanceof ApiError && err.code === "not_found") {
          setActionError(`${openPath} was deleted on disk${onHost}. Saving will recreate it.`);
        }
        // anything else (a network blip, rate limit): the next tick tries again
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => void check(), CHANGE_POLL_MS);
    const onVisible = () => void check();
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    if (checkNow.current) void check();
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [projectId, checkout, openPath, loadedMtime, loadedSize, openFile, onHost]);

  const handleCreate = useCallback(async () => {
    const name = (newEntry?.name ?? "").trim();
    if (!newEntry || !name) return;
    // A bare name only: the backend never creates parent directories, and the
    // tree only refreshes the immediate parent, so a nested path would land
    // on disk without showing up.
    if (name.includes("/")) {
      setTreeError("Enter a name, not a path — new items are created in the selected folder.");
      return;
    }
    const target = joinPath(selectedDir, name);
    setActionError(null);
    setTreeError(null);
    try {
      if (newEntry.kind === "dir") {
        await api.mkdirProjectDir(projectId, target, refTarget(checkout));
      } else {
        await api.writeProjectFile(projectId, target, "", { create: true }, refTarget(checkout));
      }
      setNewEntry(null);
      await loadDir(selectedDir);
      refreshGitStatuses(checkout);
      setExpanded((prev) => new Set(prev).add(selectedDir));
      if (newEntry.kind === "file") await openFile(target);
    } catch (err) {
      setTreeError(errorMessage(err, "Failed to create"));
    }
  }, [newEntry, selectedDir, projectId, checkout, loadDir, openFile]);

  // Forget cached listings / expansion for `entryPath` and everything below.
  const forgetSubtree = useCallback((entryPath: string) => {
    const under = (k: string) => k === entryPath || k.startsWith(`${entryPath}/`);
    setDirs((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => !under(k))));
    setExpanded((prev) => new Set([...prev].filter((k) => !under(k))));
  }, []);

  const expandedRef = useRef(expanded);
  useEffect(() => {
    expandedRef.current = expanded;
  });

  // Folders whose contents changed: re-list the open ones, and drop the cached
  // listing of a closed one so expanding it later doesn't show stale rows.
  const relist = useCallback(
    (changed: string[]) => {
      refreshGitStatuses(checkout); // a rename/move/delete changed the working tree
      for (const dirPath of changed) {
        if (dirPath === "" || expandedRef.current.has(dirPath)) void loadDir(dirPath);
        else
          setDirs((prev) => {
            const { [dirPath]: _gone, ...rest } = prev;
            return rest;
          });
      }
    },
    [loadDir, checkout],
  );
  const mutations = useFileTreeMutations({ projectId, sessionId, hostId, onChanged: relist });

  // `path` is no longer there (deleted, or renamed/moved away): other editor
  // panels that were open on it close, and this one reopens the file if it
  // followed the move.
  const pathGone = useCallback(
    (path: string) => {
      forgetSubtree(path);
      emitFilePathGone({ projectId, sessionId, hostId, path });
    },
    [projectId, sessionId, hostId, forgetSubtree],
  );
  // The open file (text or not) if it is `path` or lies under it.
  const openFileUnder = useCallback(
    (path: string): string | null => {
      const open = file?.path ?? nonText?.path;
      return open && (open === path || open.startsWith(`${path}/`)) ? open : null;
    },
    [file, nonText],
  );

  const handleDelete = useCallback(
    async (entryPath: string) => {
      setTreeError(null);
      const res = await mutations.remove(entryPath);
      if (!res.ok) {
        setTreeError(res.error);
        return;
      }
      pathGone(entryPath);
      if (file?.path === entryPath || nonText?.path === entryPath) {
        setFile(null);
        setDraft("");
        setNonText(null);
        setFileNote(`${entryPath} was deleted${onHost}.`);
      }
    },
    [mutations, pathGone, file, nonText, onHost],
  );

  const handleRename = useCallback(async () => {
    if (!renaming) return;
    const from = renaming.path;
    setTreeError(null);
    const res = await mutations.rename(from, renaming.value);
    if (!res.ok) {
      // An empty/unchanged name just closes the editor; anything else keeps it open.
      if (res.error) setTreeError(res.error);
      else setRenaming(null);
      return;
    }
    setRenaming(null);
    pathGone(from);
    // The open file moved with it (itself, or a folder above it): reopen.
    const open = openFileUnder(from);
    if (open) await openFile(res.to + open.slice(from.length));
  }, [renaming, mutations, pathGone, openFile, openFileUnder]);

  // A row dragged onto a folder (or the tree background, = the root) moves.
  const moveInto = useCallback(
    async (drag: FileDragPayload, toDir: string) => {
      setTreeError(null);
      const res = await mutations.move(drag.path, toDir);
      if (!res.ok) {
        setTreeError(res.error);
        return;
      }
      pathGone(drag.path);
      setExpanded((prev) => new Set(prev).add(toDir));
      const open = openFileUnder(drag.path);
      if (open) await openFile(res.to + open.slice(drag.path.length));
      else void loadDir(toDir);
    },
    [mutations, pathGone, openFile, loadDir, openFileUnder],
  );

  const expandDir = useCallback(
    (dirPath: string) => {
      setExpanded((prev) => new Set(prev).add(dirPath));
      void loadDir(dirPath);
    },
    [loadDir],
  );
  const tree = useTreeUploads({
    projectId,
    sessionId,
    hostId,
    dirs,
    expanded,
    selectedDir,
    expandDir,
    loadDir,
    onTruncated: () =>
      setTreeError("That folder is too large to upload in one go — some files were left out"),
    onBatchDone: () => refreshGitStatuses(checkout),
  });
  const { dropKey, dropProps } = useTreeDropTarget({
    onUpload: tree.onUpload,
    onTruncated: tree.onTruncated,
    move: {
      tree: { projectId, sessionId: sessionId ?? null, hostId: treeHostId },
      canMove: (drag) => !hasDraftUnder(drag.path),
      onMove: (drag, toDir) => void moveInto(drag, toDir),
    },
    // A drag resting on a closed folder opens it so the target can be reached.
    onHoverFolder: (dir) => {
      if (!expandedRef.current.has(dir)) expandDir(dir);
    },
  });
  const renderDir = (dirPath: string, depth: number): ReactNode => {
    const dir = dirs[dirPath];
    if (!dir) return null;
    return (
      <>
        {dir.entries.map((entry) => {
          const entryPath = joinPath(dirPath, entry.name);
          const isDir =
            entry.kind === "dir" || (entry.kind === "symlink" && entry.targetKind === "dir");
          const unopenable = entry.kind === "symlink" && entry.targetKind === "outside";
          const indent = { paddingLeft: 6 + depth * 14 };
          // Renaming/deleting the open file (or a folder above it) while it
          // has unsaved edits would orphan the draft.
          const affectsDirtyFile = hasDraftUnder(entryPath);
          const isRenaming = renaming?.path === entryPath;
          const mainRow = isRenaming ? (
            <TextInput
              small
              className="file-editor-new-input"
              style={indent}
              autoFocus
              value={renaming.value}
              aria-label={`Rename ${entry.name}`}
              onChange={(e) => setRenaming({ path: entryPath, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleRename();
                if (e.key === "Escape") setRenaming(null);
              }}
              onBlur={() => setRenaming((r) => (r?.path === entryPath ? null : r))}
            />
          ) : isDir ? (
            <button
              className={`agent-rules-panel-row file-editor-row${dropKey === entryPath ? " file-drop-target" : ""}`}
              style={indent}
              onClick={() => {
                setSelectedDir(entryPath);
                void toggleDir(entryPath);
              }}
              aria-expanded={expanded.has(entryPath)}
            >
              {expanded.has(entryPath) ? (
                <ChevronDownIcon size={12} />
              ) : (
                <ChevronRightIcon size={12} />
              )}
              <FolderIcon size={13} />
              <span className="agent-rules-panel-row-name">{entry.name}</span>
              <GitBadge decoration={decorate(entryPath, true)} />
            </button>
          ) : (
            <button
              className={`agent-rules-panel-row file-editor-row${entryPath === file?.path ? " selected" : ""}${unopenable ? " file-editor-row-muted" : ""}`}
              style={indent}
              onClick={() => {
                setSelectedDir(dirPath);
                void openFile(entryPath);
              }}
              disabled={unopenable || (dirty && entryPath !== file?.path)}
              title={
                unopenable
                  ? "Symlink to outside the project — can't be edited"
                  : dirty && entryPath !== file?.path
                    ? "Save or discard your changes first"
                    : undefined
              }
            >
              <FileTextIcon size={13} />
              <span className="agent-rules-panel-row-name">{entry.name}</span>
              {entry.kind === "symlink" && <span className="agent-rules-panel-row-meta">link</span>}
              <GitBadge decoration={decorate(entryPath, false)} />
            </button>
          );
          return (
            <div key={entryPath}>
              <div
                className="file-editor-rowwrap"
                // The drag source is the row wrapper, not the button inside it:
                // Firefox won't drag a <button>.
                draggable={!isRenaming && !unopenable && rootCwd != null}
                onDragStart={(e) =>
                  rootCwd != null &&
                  startFileDrag(e.dataTransfer, {
                    projectId,
                    sessionId: sessionId ?? null,
                    hostId: treeHostId,
                    path: entryPath,
                    kind: isDir ? "dir" : "file",
                    rootCwd,
                  })
                }
                onDragEnd={endFileDrag}
                {...(isDir ? dropProps(entryPath, { folder: true }) : dropProps(dirPath))}
              >
                {mainRow}
                {!isRenaming && (
                  <span className="file-editor-row-actions">
                    {!isDir && !unopenable && (
                      <a
                        className="git-panel-toggle-reset"
                        href={api.projectFileDownloadUrl(projectId, entryPath, refTarget(checkout))}
                        download
                        aria-label={`Download ${entry.name}`}
                        title="Download"
                      >
                        <DownloadIcon size={12} />
                      </a>
                    )}
                    <button
                      className="git-panel-toggle-reset"
                      aria-label={`Rename ${entry.name}`}
                      title={affectsDirtyFile ? "Save or discard your changes first" : "Rename"}
                      disabled={affectsDirtyFile}
                      onClick={() => setRenaming({ path: entryPath, value: entry.name })}
                    >
                      <RenameIcon size={12} />
                    </button>
                    {affectsDirtyFile ? (
                      <button
                        className="git-panel-toggle-reset"
                        aria-label={`Delete ${entry.name}`}
                        title="Save or discard your changes first"
                        disabled
                      >
                        <TrashIcon size={12} />
                      </button>
                    ) : (
                      <ConfirmButton
                        title={`Delete ${entry.name}? ${isDir ? "Only empty folders can be deleted." : "This can't be undone."}`}
                        onConfirm={() => void handleDelete(entryPath)}
                      >
                        <TrashIcon size={12} />
                      </ConfirmButton>
                    )}
                  </span>
                )}
              </div>
              {isDir && expanded.has(entryPath) && renderDir(entryPath, depth + 1)}
            </div>
          );
        })}
        {dir.truncated && (
          <div className="agent-rules-panel-row-meta" style={{ paddingLeft: 6 + depth * 14 }}>
            …list truncated
          </div>
        )}
      </>
    );
  };

  if (!editorOnly && !dirs[""]) {
    if (rootError) {
      return (
        <EmptyStateNote>
          <div>{rootError}</div>
          <button
            className="git-panel-fetch-btn"
            onClick={() => {
              setRootError(null);
              void loadDir("");
            }}
          >
            Retry
          </button>
        </EmptyStateNote>
      );
    }
    return <EmptyStateNote>Loading…</EmptyStateNote>;
  }

  return (
    <div
      className={`agent-rules-panel file-editor-panel${treeOpen ? " tree-open" : ""}`}
      onKeyDown={(e) => {
        if (!editorOnly && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "p") {
          e.preventDefault();
          setTreeOpen(true);
          searchInputRef.current?.focus();
        }
      }}
    >
      {!editorOnly && (
        <div
          className={`agent-rules-panel-list file-editor-tree cmux-scroll${dropKey === ROOT_DROP_KEY ? " file-drop-target" : ""}`}
          // uploads go into the selected folder; a dragged row moves to the root
          {...dropProps(selectedDir, { key: ROOT_DROP_KEY, moveDir: "" })}
        >
          <TreeUploadInputs
            fileRef={tree.fileInputRef}
            folderRef={tree.folderInputRef}
            onPick={tree.pickFiles}
          />
          <div className="file-editor-tree-actions">
            <button
              className="git-panel-fetch-btn"
              onClick={() => {
                setTreeError(null);
                void Promise.all([...expanded].map((d) => loadDir(d)));
              }}
            >
              Refresh
            </button>
            <button
              className="git-panel-fetch-btn"
              onClick={() => setNewEntry({ kind: "file", name: "" })}
              disabled={dirty}
              title={dirty ? "Save or discard your changes first" : undefined}
            >
              New file
            </button>
            <button
              className="git-panel-fetch-btn"
              onClick={() => setNewEntry({ kind: "dir", name: "" })}
            >
              New folder
            </button>
            <button
              className="git-panel-fetch-btn"
              onClick={() => tree.fileInputRef.current?.click()}
              title={`Upload files to ${selectedDir || "the project root"}`}
            >
              Upload
            </button>
            <button
              className="git-panel-fetch-btn"
              onClick={() => tree.folderInputRef.current?.click()}
              title={`Upload a folder to ${selectedDir || "the project root"}`}
            >
              Upload folder
            </button>
          </div>
          <UploadStatus
            progress={tree.uploads.progress}
            errors={tree.uploads.errors}
            onCancel={tree.uploads.cancel}
            onDismiss={tree.uploads.dismissErrors}
          />
          <TextInput
            small
            ref={searchInputRef}
            className="file-editor-new-input file-editor-search"
            value={query}
            placeholder="Search files (Ctrl+P)"
            aria-label="Search files"
            onChange={(e) => {
              setQuery(e.target.value);
              if (!e.target.value.trim()) clearSearch();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                clearSearch();
              } else if (e.key === "ArrowDown" && search) {
                e.preventDefault();
                setActiveIdx((i) => Math.min(i + 1, search.results.length - 1));
              } else if (e.key === "ArrowUp" && search) {
                e.preventDefault();
                setActiveIdx((i) => Math.max(i - 1, 0));
              } else if (e.key === "Enter" && search?.results[activeIdx] && !dirty) {
                void openSearchResult(search.results[activeIdx].path);
              }
            }}
          />
          {newEntry !== null && (
            <div className="file-editor-new">
              <TextInput
                small
                className="file-editor-new-input"
                autoFocus
                value={newEntry.name}
                placeholder={`${newEntry.kind === "dir" ? "folder" : "file"} name in ${selectedDir || "project root"}`}
                aria-label={newEntry.kind === "dir" ? "New folder name" : "New file name"}
                onChange={(e) => setNewEntry({ ...newEntry, name: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleCreate();
                  if (e.key === "Escape") setNewEntry(null);
                }}
              />
            </div>
          )}
          {treeError && <div className="agent-rules-panel-notice error">{treeError}</div>}
          {query.trim() ? (
            <div className="file-editor-results" role="listbox" aria-label="Search results">
              {searchError && <div className="agent-rules-panel-notice error">{searchError}</div>}
              {search && search.results.length === 0 && !searchError && (
                <div className="agent-rules-panel-row-meta">No matching files</div>
              )}
              {search?.results.map((r, i) => (
                <button
                  key={r.path}
                  role="option"
                  aria-selected={i === activeIdx}
                  className={`agent-rules-panel-row file-editor-row${i === activeIdx ? " selected" : ""}`}
                  disabled={dirty}
                  title={dirty ? "Save or discard your changes first" : r.path}
                  onClick={() => void openSearchResult(r.path)}
                >
                  <FileTextIcon size={13} />
                  <span className="agent-rules-panel-row-name">{r.path.split("/").pop()}</span>
                  {r.path.includes("/") && (
                    <span className="agent-rules-panel-row-meta">{parentDir(r.path)}</span>
                  )}
                </button>
              ))}
              {search?.truncated && (
                <div className="agent-rules-panel-row-meta">
                  Search stopped early — a very large project; narrow the query.
                </div>
              )}
            </div>
          ) : (
            renderDir("", 0)
          )}
        </div>
      )}

      <div className="agent-rules-panel-editor file-editor-main">
        {!editorOnly && (
          <button
            className="git-panel-fetch-btn file-editor-tree-toggle"
            onClick={() => setTreeOpen((v) => !v)}
          >
            Files
          </button>
        )}
        {!file && nonText ? (
          <NonTextFileView
            key={nonText.path}
            projectId={projectId}
            checkout={checkout}
            path={nonText.path}
            reason={nonText.reason}
          />
        ) : !file ? (
          <EmptyStateNote>
            <FileTextIcon size={20} />
            <div>{fileNote ?? "Select a file to view or edit it."}</div>
          </EmptyStateNote>
        ) : (
          <>
            <div className="agent-rules-panel-editor-header">
              <div className="agent-rules-panel-editor-title">
                <FileTextIcon size={14} />
                {file.path}
                {file.symlinkTarget && (
                  <span className="agent-rules-panel-row-meta">→ {file.symlinkTarget}</span>
                )}
                {dirty && (
                  <span className="agent-rules-panel-row-meta" aria-label="Unsaved changes">
                    ●
                  </span>
                )}
              </div>
              <div className="agent-rules-panel-editor-actions">
                <a
                  className="file-editor-icon-btn"
                  href={api.projectFileDownloadUrl(projectId, file.path, refTarget(checkout))}
                  download
                  aria-label="Download file"
                  title="Download"
                >
                  <DownloadIcon size={15} />
                </a>
                {dirty && (
                  <button
                    className="file-editor-icon-btn"
                    aria-label="Discard changes"
                    title="Discard changes"
                    onClick={handleDiscard}
                    disabled={saving}
                  >
                    <UndoIcon size={15} />
                  </button>
                )}
                <button
                  className="file-editor-icon-btn"
                  aria-label="Save"
                  aria-busy={saving}
                  title={saving ? "Saving…" : `Save (${SAVE_SHORTCUT})`}
                  onClick={handleSaveClick}
                  disabled={!dirty || saving}
                >
                  <SaveIcon size={15} />
                </button>
              </div>
            </div>
            {conflict && (
              <div className="agent-rules-panel-notice warning">
                {file.path} changed on disk since you opened it.{" "}
                <button className="git-panel-fetch-btn" onClick={handleReload}>
                  Reload from disk
                </button>{" "}
                <button className="git-panel-fetch-btn" onClick={() => void handleSave(true)}>
                  Overwrite
                </button>
              </div>
            )}
            {actionError && <div className="agent-rules-panel-notice error">{actionError}</div>}
            <CodeEditor
              key={file.path}
              value={draft}
              onChange={setDraft}
              fileName={file.path}
              revealLine={revealLine}
              onSave={handleSaveClick}
              ariaLabel={`Editing ${file.path}`}
            />
          </>
        )}
      </div>
    </div>
  );
}

// The panel proper: a root picker (the project, or one of its sessions that
// runs in a different directory — typically a git worktree, whose gitignored
// .env is its own) above the editor body. Switching root remounts the body
// (via `key`) so the tree, open file and draft never leak across roots, and
// the picker is disabled while the body reports unsaved edits.
export function FileEditorPanel({
  params,
  panelId = "",
}: {
  params: FileEditorPanelParams;
  /** The dockview panel id: which drafts are this pane's. */
  panelId?: string;
}) {
  // A draft left on a root picked by hand brings that root back.
  const [checkout, setCheckout] = useState<CheckoutRef>(() => {
    const held = findPanelDraft(params.projectId, panelId);
    return held ? held.checkout : checkoutRef(params.sessionId, params.hostId);
  });
  const [dirty, setDirty] = useState(false);
  const project = useDashboardStore((s) => s.projects.find((p) => p.id === params.projectId));
  const hosts = useDashboardStore((s) => s.hosts);
  const allSessions = useDashboardStore((s) => s.sessions);

  // A re-target from outside (git row "Edit", a terminal path link) bumps
  // `rev` and names the session or host to root at (or neither = the project). Follow it
  // whenever the target changed — including back to the project after the user
  // picked a worktree by hand — but never over unsaved edits. A manual picker
  // choice survives plain re-renders because only a changed rev/sessionId
  // param triggers this.
  const dirtyRef = useRef(dirty);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);
  const targetRef = checkoutRef(params.sessionId, params.hostId);
  const lastTarget = useRef({ rev: params.rev, checkout: targetRef });
  useEffect(() => {
    if (lastTarget.current.rev === params.rev && lastTarget.current.checkout === targetRef) {
      return;
    }
    lastTarget.current = { rev: params.rev, checkout: targetRef };
    if (!dirtyRef.current) setCheckout(targetRef);
  }, [params.rev, targetRef]);

  const roots = useMemo(() => {
    // One root per checkout: the same path on two hosts is two roots.
    const seen = new Set<string>();
    const list: Array<{ sessionId: number; label: string }> = [];
    if (!project) return list;
    for (const s of allSessions) {
      if (s.projectId !== params.projectId || s.status !== "active" || !s.cwd) continue;
      if (!hasOwnCheckout(s, project)) continue;
      const hostId = sessionHostId(s, project);
      const checkoutKey = `${hostId}\0${s.cwd}`;
      if (seen.has(checkoutKey)) continue;
      seen.add(checkoutKey);
      const dir = s.cwd.split("/").filter(Boolean).pop() ?? s.cwd;
      list.push({
        sessionId: s.id,
        label:
          hostId === project.hostId
            ? dir
            : `${dir} on ${hosts.find((h) => h.id === hostId)?.name ?? hostId}`,
      });
    }
    return list;
  }, [allSessions, params.projectId, project, hosts]);

  const sessionId = typeof checkout === "number" ? checkout : undefined;
  const hostId = typeof checkout === "string" ? checkout : undefined;

  return (
    <div className="file-editor-shell">
      {params.mode !== "editor" && (roots.length > 0 || checkout !== undefined) && (
        <div className="file-editor-rootbar">
          <label>
            <span className="agent-rules-panel-row-meta">Root</span>{" "}
            <Dropdown
              small
              ariaLabel="Root"
              disabled={dirty}
              value={checkout === undefined ? "" : String(checkout)}
              title={dirty ? "Save or discard your changes first" : undefined}
              onChange={(v) =>
                setCheckout(v === "" ? undefined : v === hostId ? hostId : Number(v))
              }
              options={[
                { value: "", label: "Project" },
                ...roots.map((r) => ({
                  value: String(r.sessionId),
                  label: `Worktree: ${r.label}`,
                })),
                ...(sessionId !== undefined && !roots.some((r) => r.sessionId === sessionId)
                  ? [{ value: String(sessionId), label: `Session ${sessionId}` }]
                  : []),
                ...(hostId !== undefined
                  ? [{ value: hostId, label: hosts.find((h) => h.id === hostId)?.name ?? hostId }]
                  : []),
              ]}
            />
          </label>
        </div>
      )}
      <FileEditorBody
        key={refKey(checkout) || "project"}
        params={{ ...params, sessionId, hostId }}
        panelId={panelId}
        onDirtyChange={setDirty}
      />
    </div>
  );
}

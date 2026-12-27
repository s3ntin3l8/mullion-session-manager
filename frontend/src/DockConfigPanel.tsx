import { useBusyAction } from "./hooks/useBusyAction.js";
import { PreviewTargetsEditor } from "./PreviewTargetsEditor.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "./api/index.js";
import type { DockControlInput } from "./api/index.js";
import { PlusIcon, CloseIcon, DockIcon } from "./ui/icons.js";
import { ConfirmButton } from "./ui/ConfirmButton.js";
import { Row, TextInput } from "./ui/primitives.js";
import { EmptyStateNote } from "./ui/EmptyState.js";
import { useDashboardStore } from "./store/index.js";

// package.json scripts worth offering as monitors, in suggestion order.
const SUGGESTED_SCRIPTS = ["dev", "start", "serve", "preview", "watch"];

// `dev` and monorepo-style variants (`dev:web`, `start:prod`).
function scriptRank(name: string): number {
  return SUGGESTED_SCRIPTS.findIndex((s) => name === s || name.startsWith(`${s}:`));
}
const isSuggestedScript = (name: string) => scriptRank(name) >= 0;

export interface DockConfigPanelParams {
  projectId: number;
  view?: "previews";
  rev?: number;
}

// U4 (finding U4, .claude/plans/can-we-do-a-moonlit-treasure.md) — a
// dockview panel (opened from the CommandPalette's Integrations section,
// same "open-or-focus-by-stable-id" pattern as AgentRulesPanel/
// SkillsPanel) editing a project's own `.crs/dock.json` — the monitor list
// docs/dock.md documents as hand-edited-on-the-host today. Structured
// (add/remove/edit monitor entries with labeled fields) rather than a raw
// JSON textarea: unlike agent-rules.ts's target files (hand-authored prose,
// where a parse-and-reserialize round trip risks mangling formatting),
// dock.json is genuinely structured data with a small, fixed shape
// (DockControl), so a form is both safer (can't produce malformed JSON at
// all) and not meaningfully lossier than editing the file directly.
//
// Fetched once on open, never polled — same "these files change rarely"
// reasoning AgentRulesPanel/SkillsPanel already use for their own project
// config reads. Whole-document save (not a per-control PATCH): the backend
// route replaces `.crs/dock.json` wholesale on every PUT, same "send the
// full already-edited list" contract agent-rules.ts's PUT has for a single
// target's content.
export function DockConfigPanel({
  params,
  onDirtyChange,
}: {
  params: DockConfigPanelParams;
  // Whether either editor (monitors or previews) holds unsaved edits, so the
  // Project settings dialog can ask before closing over them (#3406).
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [dirtyParts, setDirtyParts] = useState({ previews: false, monitors: false });
  const reportPreviews = useCallback(
    (dirty: boolean) =>
      setDirtyParts((p) => (p.previews === dirty ? p : { ...p, previews: dirty })),
    [],
  );
  const reportMonitors = useCallback(
    (dirty: boolean) =>
      setDirtyParts((p) => (p.monitors === dirty ? p : { ...p, monitors: dirty })),
    [],
  );
  const anyDirty = dirtyParts.previews || dirtyParts.monitors;
  useEffect(() => {
    onDirtyChange?.(anyDirty);
  }, [anyDirty, onDirtyChange]);
  const [showPreviews, setShowPreviews] = useState(params.view === "previews");
  const [mounted, setMounted] = useState({ previews: showPreviews, monitors: !showPreviews });
  if (showPreviews && !mounted.previews) setMounted({ ...mounted, previews: true });
  if (!showPreviews && !mounted.monitors) setMounted({ ...mounted, monitors: true });
  const [lastRev, setLastRev] = useState(params.rev);
  if (lastRev !== params.rev) {
    setLastRev(params.rev);
    if (params.view === "previews") setShowPreviews(true);
  }
  return (
    <div className="dock-config-panel">
      <div className="preview-config-tabs" role="tablist" aria-label="Dock configuration">
        <button role="tab" aria-selected={!showPreviews} onClick={() => setShowPreviews(false)}>
          Monitors
        </button>
        <button role="tab" aria-selected={showPreviews} onClick={() => setShowPreviews(true)}>
          Previews
        </button>
      </div>
      <div className="dock-settings-view" hidden={!showPreviews}>
        {mounted.previews && (
          <PreviewTargetsEditor projectId={params.projectId} onDirtyChange={reportPreviews} />
        )}
      </div>
      <div className="dock-settings-view" hidden={showPreviews}>
        {mounted.monitors && <MonitorsEditor params={params} onDirtyChange={reportMonitors} />}
      </div>
    </div>
  );
}

function MonitorsEditor({
  params,
  onDirtyChange,
}: {
  params: DockConfigPanelParams;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [invalid, setInvalid] = useState<{ reason: string | null } | null>(null);
  // Hermes fresh-review nit on PR #586 — this panel otherwise mirrors
  // AgentRulesPanel closely, but its read side had no isSymlink equivalent:
  // a symlinked dock.json used to load as a normal, editable config, and
  // Save would only then hard-400 via DockConfigSymlinkError. Tracked
  // separately from `controls` (unlike AgentRulesPanel's per-target model,
  // this panel's Save is document-level — see the header comment above —
  // so "is THIS document a symlink" is a single flag, not a per-row one).
  const [isSymlink, setIsSymlink] = useState(false);
  const [controls, setControls] = useState<DockControlInput[] | undefined>(undefined);
  const [loadError, setLoadError] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // The mtime of the file the draft started from, and whether a save was
  // refused because it has changed since.
  const [baseMtime, setBaseMtime] = useState<number | null | undefined>(undefined);
  const [conflict, setConflict] = useState(false);
  // Same "read the LIVE value after an await, not the one closed over at
  // call time" reasoning as AgentRulesPanel's own draftRef — handleSave
  // needs to know whether the user kept editing during a (potentially
  // multi-second, for a remote-hosted project) round trip before deciding
  // whether to clear `dirty`.
  const controlsRef = useRef(controls);
  // npm-script launchers for this project; only ever offered as one-click
  // additions, never written without the user saving.
  const [scriptCommands, setScriptCommands] = useState<{ name: string; command: string }[]>([]);
  useEffect(() => {
    controlsRef.current = controls;
  }, [controls]);

  const fetchConfig = useCallback(
    async (cancelledRef?: { current: boolean }) => {
      try {
        const result = await api.getProjectDockConfig(params.projectId);
        if (cancelledRef?.current) return;
        setControls(result.controls);
        setInvalid(result.invalid ? { reason: result.reason } : null);
        setIsSymlink(result.isSymlink);
        setBaseMtime(result.mtimeMs);
        setConflict(false);
        setActionError(null);
        setLoadError(false);
        setDirty(false);
        setSelectedIndex(null);
      } catch (err) {
        if (cancelledRef?.current) return;
        console.debug("[DockConfigPanel] getProjectDockConfig failed", err);
        setLoadError(true);
        // With a draft already shown, the load-error screen is not.
        if (controlsRef.current) setActionError("Failed to reload from disk");
      }
    },
    [params.projectId],
  );

  useEffect(() => {
    const cancelledRef = { current: false };
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchConfig(cancelledRef);
    return () => {
      cancelledRef.current = true;
    };
  }, [fetchConfig]);
  const { run: retryLoad, busy: retrying } = useBusyAction(() => fetchConfig());

  useEffect(() => {
    let cancelled = false;
    api
      .listProjectActions(params.projectId)
      .then((launchers) => {
        if (cancelled) return;
        setScriptCommands(
          launchers
            .filter((l) => l.kind === "npm-script" && isSuggestedScript(l.title))
            .sort((a, b) => scriptRank(a.title) - scriptRank(b.title))
            .map((l) => ({ name: l.title, command: l.command })),
        );
      })
      .catch((err) => {
        // Suggestions are a convenience; failing to load them isn't an error.
        console.debug("[DockConfigPanel] listProjectActions failed", err);
      });
    return () => {
      cancelled = true;
    };
  }, [params.projectId]);

  const suggestions = useMemo(
    () => scriptCommands.filter((s) => !(controls ?? []).some((c) => c.command === s.command)),
    [scriptCommands, controls],
  );

  const addSuggestion = useCallback(
    (suggestion: { name: string; command: string }) => {
      setControls((prev) => {
        const existing = prev ?? [];
        let id = suggestion.name;
        for (let n = 2; existing.some((c) => c.id === id); n++) id = `${suggestion.name}-${n}`;
        return [...existing, { id, title: suggestion.name, command: suggestion.command }];
      });
      // Outside the updater (it can run twice under StrictMode); same
      // stale-safe reasoning as addMonitor.
      setSelectedIndex((controls ?? []).length);
      setDirty(true);
      setActionError(null);
    },
    [controls],
  );

  const updateControl = useCallback((index: number, patch: Partial<DockControlInput>) => {
    setControls((prev) => {
      if (!prev) return prev;
      const next = [...prev];
      next[index] = { ...next[index], ...patch };
      return next;
    });
    setDirty(true);
  }, []);

  const addMonitor = useCallback(() => {
    setControls((prev) => [...(prev ?? []), { id: "", title: "", command: "" }]);
    // Selecting the new row is a separate effect from the state update
    // above, not folded into that updater — setControls' updater function
    // can run more than once (React StrictMode, a rebased update), and a
    // side effect like "select the new index" belongs outside it. `prev`
    // here is stale-safe: addMonitor is only ever wired to a plain
    // onClick, so there's no concurrent call that could race it.
    setSelectedIndex((controls ?? []).length);
    setDirty(true);
    setActionError(null);
  }, [controls]);

  const removeMonitor = useCallback((index: number) => {
    setControls((prev) => {
      if (!prev) return prev;
      return prev.filter((_, i) => i !== index);
    });
    setSelectedIndex((current) => (current === index ? null : current));
    setDirty(true);
  }, []);

  const handleDiscard = useCallback(() => {
    void fetchConfig();
  }, [fetchConfig]);

  const handleSave = useCallback(
    async (overwrite = false) => {
      if (!controls) return;
      setSaving(true);
      setActionError(null);
      // `savedControls` (the exact `controls` reference at the moment Save
      // was clicked) is what the "did the user keep editing during the round
      // trip" guard below compares against — it must stay the SAME reference
      // `controls` itself, not a derived/filtered copy, or that comparison
      // would never match. `payload` (below) is the separate, filtered value
      // actually sent to the server.
      const savedControls = controls;
      // Hermes review, PR #586 — an env row with an empty KEY (e.g. one just
      // added via "Add variable" and not yet typed into) would otherwise save
      // as `{"": "value"}`: harmless server-side (validateDockConfig only
      // checks env VALUES are strings) but meaningless as an env var. Dropped
      // here, at save time, rather than in setEnvEntries itself (called on
      // every keystroke) — filtering there would delete a freshly-added blank
      // row the instant its value changes but before its key is typed,
      // making it impossible to ever fill one in.
      const payload = savedControls.map((control) => {
        if (!control.env) return control;
        const entries = Object.entries(control.env).filter(([key]) => key.length > 0);
        if (entries.length === Object.keys(control.env).length) return control;
        const { env: _unused, ...rest } = control;
        return entries.length > 0 ? { ...rest, env: Object.fromEntries(entries) } : rest;
      });
      try {
        const result = await api.writeProjectDockConfig(
          params.projectId,
          payload,
          overwrite ? undefined : baseMtime,
        );
        setBaseMtime(result.mtimeMs);
        setConflict(false);
        // Same "only clear dirty if the draft is still exactly what got
        // saved" guard as AgentRulesPanel's handleSave — a remote-hosted
        // project's round trip can take seconds, long enough for more edits
        // to land, which shouldn't get silently marked "saved" when they
        // weren't.
        if (controlsRef.current === savedControls) {
          setControls(result.controls);
          setInvalid(result.invalid ? { reason: result.reason } : null);
          setIsSymlink(result.isSymlink);
          setDirty(false);
        }
        // The Dock's own bottom-panel columns (Dock.tsx) only re-fetch
        // GET .../dock (the MERGED view) on a ~15s poll otherwise — see
        // docs/dock.md's own troubleshooting note. Bumping this shared
        // counter makes a save take effect immediately, without a page
        // reload or waiting out the poll.
        useDashboardStore.getState().bumpDockConfigRefreshTrigger();
      } catch (err) {
        if (err instanceof ApiError && err.statusCode === 409) setConflict(true);
        else setActionError(err instanceof ApiError ? err.message : "Failed to save");
      } finally {
        setSaving(false);
      }
    },
    [controls, baseMtime, params.projectId],
  );

  const selected = useMemo(
    () => (selectedIndex !== null ? (controls?.[selectedIndex] ?? null) : null),
    [controls, selectedIndex],
  );

  const envEntries = useMemo(() => Object.entries(selected?.env ?? {}), [selected]);

  const setEnvEntries = useCallback(
    (entries: [string, string][]) => {
      if (selectedIndex === null) return;
      updateControl(selectedIndex, {
        env: entries.length > 0 ? Object.fromEntries(entries) : undefined,
      });
    },
    [selectedIndex, updateControl],
  );

  if (controls === undefined) {
    if (loadError) {
      return (
        <EmptyStateNote>
          <div>Couldn't load dock.json.</div>
          <button
            className="git-panel-fetch-btn"
            disabled={retrying}
            aria-busy={retrying || undefined}
            onClick={retryLoad}
          >
            {retrying ? "Retrying…" : "Retry"}
          </button>
        </EmptyStateNote>
      );
    }
    return <EmptyStateNote>Loading…</EmptyStateNote>;
  }

  return (
    <div className="dock-config-panel">
      {/* Save/Discard are document-level actions (the PUT always replaces
          the whole `controls` array — see this component's own header
          comment), so they live in a toolbar OUTSIDE the per-monitor
          `selected` branch below. Keeping them inside it (an earlier
          version of this panel did) meant removing the only monitor, or
          the currently-selected one, unmounted the whole header along
          with Save — dirty with literally no way to persist it. */}
      <div className="agent-rules-panel-editor-header dock-config-panel-toolbar">
        <div className="agent-rules-panel-editor-title">
          <DockIcon size={14} />
          Dock config
        </div>
        <div className="agent-rules-panel-editor-actions">
          {dirty && (
            <button className="git-panel-fetch-btn" onClick={handleDiscard} disabled={saving}>
              Discard
            </button>
          )}
          <button
            className="git-panel-fetch-btn"
            onClick={() => void handleSave()}
            disabled={!dirty || saving || isSymlink}
            title={
              isSymlink ? "Refusing to save through a symlink — see the notice below" : undefined
            }
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
      {isSymlink && (
        <div className="agent-rules-panel-notice dock-config-panel-toolbar-notice">
          .crs/dock.json is a symlink — shown read-only here; saving through it is refused.
        </div>
      )}
      {invalid && (
        <div className="agent-rules-panel-notice error dock-config-panel-toolbar-notice">
          The existing dock.json is invalid{invalid.reason ? `: ${invalid.reason}` : ""} — saving
          below replaces it with a fresh, valid config.
        </div>
      )}
      {conflict && (
        <div className="agent-rules-panel-notice warning dock-config-panel-toolbar-notice">
          .crs/dock.json changed on disk since you opened it.{" "}
          <button className="git-panel-fetch-btn" onClick={handleDiscard} disabled={saving}>
            Reload from disk
          </button>{" "}
          <button
            className="git-panel-fetch-btn"
            onClick={() => void handleSave(true)}
            disabled={saving}
          >
            Overwrite
          </button>
        </div>
      )}
      {actionError && (
        <div className="agent-rules-panel-notice error dock-config-panel-toolbar-notice">
          {actionError}
        </div>
      )}

      <div className="agent-rules-panel">
        <div className="agent-rules-panel-list cmux-scroll">
          {(controls ?? []).length === 0 && (
            <div className="dock-config-panel-empty-hint">No monitors configured yet.</div>
          )}
          {(controls ?? []).map((control, index) => (
            <button
              key={index}
              className={`agent-rules-panel-row${index === selectedIndex ? " selected" : ""}`}
              onClick={() => setSelectedIndex(index)}
            >
              <DockIcon size={13} style={{ color: "var(--muted)", flexShrink: 0 }} />
              <span className="agent-rules-panel-row-name">
                {control.title || control.id || "Untitled monitor"}
              </span>
            </button>
          ))}
          <button className="git-panel-fetch-btn dock-config-panel-add" onClick={addMonitor}>
            <PlusIcon size={12} /> Add monitor
          </button>
          {suggestions.length > 0 && (
            <div className="dock-config-panel-suggestions">
              <div className="dock-config-panel-empty-hint">Suggested from package.json</div>
              {suggestions.map((suggestion) => (
                <button
                  key={suggestion.name}
                  className="git-panel-fetch-btn dock-config-panel-add"
                  title={suggestion.command}
                  onClick={() => addSuggestion(suggestion)}
                >
                  <PlusIcon size={12} /> {suggestion.command}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="agent-rules-panel-editor">
          {!selected ? (
            <EmptyStateNote>
              <DockIcon size={20} />
              <div>Select a monitor to edit it, or add a new one.</div>
            </EmptyStateNote>
          ) : (
            <>
              <div className="dock-config-panel-monitor-header">
                <span>{controlTitle(selected)}</span>
                <ConfirmButton
                  title={`Remove ${controlTitle(selected)}? This can't be undone once saved.`}
                  onConfirm={() => selectedIndex !== null && removeMonitor(selectedIndex)}
                >
                  Remove
                </ConfirmButton>
              </div>

              <div className="dock-config-panel-form cmux-scroll">
                <Row label="ID" desc="A stable, unique identifier for this monitor.">
                  <input
                    type="text"
                    placeholder="dev-server"
                    value={selected.id}
                    onChange={(e) =>
                      selectedIndex !== null && updateControl(selectedIndex, { id: e.target.value })
                    }
                  />
                </Row>
                <Row label="Title" desc="Display name shown in the Dock's column header.">
                  <input
                    type="text"
                    placeholder="Dev server"
                    value={selected.title}
                    onChange={(e) =>
                      selectedIndex !== null &&
                      updateControl(selectedIndex, { title: e.target.value })
                    }
                  />
                </Row>
                <Row label="Command" desc="Shell command to run when this monitor is toggled on.">
                  <input
                    type="text"
                    placeholder="npm run dev"
                    value={selected.command}
                    onChange={(e) =>
                      selectedIndex !== null &&
                      updateControl(selectedIndex, { command: e.target.value })
                    }
                  />
                </Row>
                <Row label="Working directory" desc="Optional — defaults to the project root.">
                  <input
                    type="text"
                    placeholder="packages/frontend"
                    value={selected.cwd ?? ""}
                    onChange={(e) =>
                      selectedIndex !== null &&
                      updateControl(selectedIndex, { cwd: e.target.value || undefined })
                    }
                  />
                </Row>
                <Row label="Height" desc="Optional — initial terminal height in pixels.">
                  <div className="settings-numberfield" style={{ width: 100 }}>
                    <input
                      type="number"
                      min={1}
                      value={selected.height ?? ""}
                      onChange={(e) => {
                        if (selectedIndex === null) return;
                        const raw = e.target.value;
                        updateControl(selectedIndex, {
                          height: raw === "" ? undefined : Number(raw),
                        });
                      }}
                    />
                  </div>
                </Row>
                <Row
                  label="Sync worktree on commit"
                  desc="Periodically reset a preview worktree to the branch's local tip (HMR dev servers only)."
                >
                  <input
                    type="checkbox"
                    checked={selected.worktreeRefresh ?? false}
                    onChange={(e) =>
                      selectedIndex !== null &&
                      updateControl(selectedIndex, { worktreeRefresh: e.target.checked })
                    }
                  />
                </Row>
                <Row
                  label="Serves branch previews"
                  desc="Run this control in a branch's worktree to preview it. It must listen on $PORT."
                >
                  <input
                    type="checkbox"
                    aria-label="Serves branch previews"
                    checked={selected.preview ?? false}
                    onChange={(e) =>
                      selectedIndex !== null &&
                      updateControl(selectedIndex, { preview: e.target.checked })
                    }
                  />
                </Row>

                <div className="dock-config-panel-env">
                  <div className="settings-row-label">Environment variables</div>
                  {envEntries.map(([key, value], i) => (
                    <div className="dock-config-env-row" key={i}>
                      <TextInput
                        placeholder="KEY"
                        className="ui-input-fill"
                        value={key}
                        onChange={(e) => {
                          const next = [...envEntries];
                          next[i] = [e.target.value, value];
                          setEnvEntries(next);
                        }}
                      />
                      <TextInput
                        placeholder="value"
                        className="ui-input-fill"
                        value={value}
                        onChange={(e) => {
                          const next = [...envEntries];
                          next[i] = [key, e.target.value];
                          setEnvEntries(next);
                        }}
                      />
                      <button
                        className="dock-config-env-remove"
                        title="Remove"
                        onClick={() => setEnvEntries(envEntries.filter((_, j) => j !== i))}
                      >
                        <CloseIcon size={12} />
                      </button>
                    </div>
                  ))}
                  <button
                    className="git-panel-fetch-btn dock-config-panel-add"
                    onClick={() => setEnvEntries([...envEntries, ["", ""]])}
                  >
                    <PlusIcon size={12} /> Add variable
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function controlTitle(control: DockControlInput): string {
  return control.title || control.id || "Untitled monitor";
}

import { useCallback, useEffect, useRef } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { DockviewApi, SerializedDockview } from "dockview-react";
import { closeKilledSessionPanel } from "../lib/closeKilledSessionPanel.js";
import { useDashboardStore } from "../store/index.js";
import type { Workspace } from "../api/index.js";
import {
  serializeForPersist,
  stripEmptyHiddenGroups,
  applyLayoutPresentation,
  closeLegacyPanels,
  reseedSessionPanelTitles,
} from "../panelUtils.js";
import { sameArrangement, toRatios } from "../lib/layoutArrangement.js";
import { resolveLayoutPresentation } from "../lib/layoutTier.js";
import type { LayoutTier } from "../lib/layoutTier.js";

const AUTOSAVE_DEBOUNCE_MS = 800;

// Issue #1426 — phone shouldn't mutate the workspace layouts desktop shares.
// A LIVE, synchronous check (not the `layoutTier` prop below) on purpose:
// App.tsx's own `layoutTier` state starts at the literal "desktop" default
// and is only corrected by useLayoutPresentation's breakpoint effect, which
// (by that hook's own ordering comment) runs AFTER this hook's restore
// effect on the very first commit — so a page loaded at phone width would
// otherwise still see `layoutTier === "desktop"` for the restore (and its
// own prune-save) that runs on that exact commit. Resolving straight from
// `resolveLayoutTier` (a bare matchMedia read) sidesteps that render-timing
// race entirely: it's accurate the instant it's called, every time, never
// stale for even one commit. Also covers a forced `settings.layoutMode:
// "phone"` override, which is server-global — see AppearanceSection.tsx's
// own hint text for that consequence.
// Issue #1426, extended by #3010 — the phone (one pane) and the two halves
// between 800 and 1099px (one pane per half) are device-local views of the
// workspace, not edits of it: maximizing a group, hiding headers and adding a
// pane to show it on a half must never reach the layout desktop shares. Named
// for the phone, where it started.
function isPhoneTierNow(): boolean {
  return resolveLayoutPresentation(useDashboardStore.getState().settings.layoutMode) !== "grid";
}

interface PendingSave {
  // Captured at *schedule* time, not read live at fire time — the load-
  // bearing property that keeps a fast A->B workspace switch from writing
  // A's (or a half-formed) layout into B's row, or vice versa. See the
  // flush call in the restore effect below.
  workspaceId: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface UseWorkspacePersistenceParams {
  dockviewApi: DockviewApi | null;
  activeWorkspaceId: number | null;
  workspaces: Workspace[];
  layoutTier: LayoutTier;
  // App.tsx owns this state (it's also bumped/read by unrelated effects and
  // rendering elsewhere in that component) — passed in rather than owned
  // here so there's still exactly one `panelsVersion` in the tree. Must be
  // the raw `useState` setter (stable identity forever) — an inline wrapper
  // (e.g. `(v) => setPanelsVersion(v)`) would get a fresh identity every
  // render and, being read in BOTH this hook's own dependency arrays —
  // the autosave effect's (re-subscribing `onDidLayoutChange` on every
  // render) and the restore effect's own (re-running the whole restore on
  // every render, which its `restoredWorkspaceIdRef` guard would no-op but
  // still needlessly re-check) — would trigger that on every render.
  setPanelsVersion: Dispatch<SetStateAction<number>>;
  // #3748 — told each time a workspace's saved layout has been applied, so
  // App can keep a state copy of "a layout has been restored" (a render must
  // not read restoredWorkspaceIdRef). Same identity rule as setPanelsVersion.
  onLayoutRestored?: () => void;
}

export interface UseWorkspacePersistenceResult {
  // True only while a programmatic fromJSON() restore is in flight, so the
  // onDidLayoutChange events it fires aren't mistaken for a real edit and
  // echoed back into an autosave. Read by other effects that must not act
  // while a restore is still settling: the auto-open-child-panel effect and
  // the push-message effect (both still in App.tsx), plus useSessionDeepLink
  // (hooks/useSessionDeepLink.ts, PR 34g of the hook-extraction series —
  // extracted OUT of App.tsx, but still threaded this exact ref through as a
  // param) — returned here (rather than kept private) so those consumers can
  // keep sharing the exact same ref this hook's own restore effect writes to.
  restoringRef: MutableRefObject<boolean>;
  // Which workspace id the grid currently reflects a restore for. Lets the
  // restore effect safely list `workspaces` as a dependency (needed so it
  // retries once the initial fetch resolves, if dockviewApi became ready
  // first and saw an empty list) without re-restoring — and blowing away
  // in-progress edits — every time `workspaces` changes for an unrelated
  // reason (e.g. renaming some other workspace). Also read by the same set
  // of consumers listed above, to gate on "the CURRENT workspace's saved
  // layout has actually been applied" before acting.
  restoredWorkspaceIdRef: MutableRefObject<number | null>;
  // Lifts the issue #1426 phone taint from the ACTIVE workspace, so saving
  // resumes. Called by useLayoutPresentation once a live phone -> non-phone
  // crossing (unfolding) has settled: that flip doesn't re-run the restore
  // effect, so nothing else would clear the mark and every pane change made
  // after unfolding would be dropped until a reload or workspace switch.
  liftPhoneTaint: () => void;
  // #3033 — true while a layout change made now would not be saved for the
  // active workspace: the live presentation is not the grid (the phone, or
  // the halves, by isPhoneTierNow's live matchMedia read; the `layoutTier`
  // prop is not consulted), or the phone taint that outlives unfolding until
  // liftPhoneTaint. A pane added for a pending
  // open in that window would never reach the saved layout, so
  // useApplyPendingOpens waits for this to read false.
  isSaveSuspended: () => boolean;
}

// Extracted from App.tsx (PR 34a of the hook-extraction series) — restores
// the active workspace's saved dockview layout on mount/workspace-switch,
// and autosaves layout changes back as they happen. Issue #1426: phone
// tier is a read-only view of a workspace layout, not a peer editor of it —
// opening/closing panes on phone stays purely local (isPhoneTierNow and
// phoneTouchedRef, below), since the layout is shared, server-side state
// desktop reads too, and a phone edit re-tiling/re-maximizing to fit its own
// single-pane model would otherwise skew desktop's own split ratios on
// every save. A reload rebuilds from whatever the server still has; the
// universal phone session picker lists every session regardless of what's
// actually open, so nothing phone-specific is lost by not persisting it.
// Effect ordering here is load-bearing: App.tsx calls this hook at the
// exact same point in its render body that these two effects previously
// occupied, so their
// execution order relative to every other effect in App.tsx (in particular,
// the auto-open-child-panel/push-message effects further down in App.tsx,
// and useSessionDeepLink's own effect — hooks/useSessionDeepLink.ts, PR 34g,
// called from App.tsx after this hook — all of which read
// `restoringRef`/`restoredWorkspaceIdRef` and must observe a restore that
// has already run) is unchanged. See those consumers' own comments for why
// they depend on this ordering.
export function useWorkspacePersistence({
  dockviewApi,
  activeWorkspaceId,
  workspaces,
  layoutTier,
  setPanelsVersion,
  onLayoutRestored,
}: UseWorkspacePersistenceParams): UseWorkspacePersistenceResult {
  const restoringRef = useRef(false);
  const pendingSaveRef = useRef<PendingSave | null>(null);
  const restoredWorkspaceIdRef = useRef<number | null>(null);
  // The deferred half of the restore effect's device-panel prune: when
  // restore ran before GET /api/devices resolved (`devicesLoaded` false),
  // the device panels it couldn't classify are parked here instead of being
  // dropped, because the restore itself won't run again for this workspace
  // (restoredWorkspaceIdRef) and App.tsx's own sweep only closes MISSING
  // rows — a STOPPED device's panel would otherwise survive the reload,
  // which is the one thing the restore prune exists to prevent. One-shot:
  // a later restore for any workspace clears it first (those panel ids
  // belong to a layout that is being replaced), so by the time the effect
  // below reads it, it always describes the layout currently on screen.
  const pendingDevicePruneRef = useRef<Array<{ panelId: string; deviceId: number }> | null>(null);
  // #4806 — the arrangement the grid was restored to, then the last one sent:
  // only a layout that differs from it is saved. Null saves the next one.
  const baselineRef = useRef<SerializedDockview | null>(null);
  // Issue #1426 — a workspace whose layout was touched (restored into, or
  // edited) while phone tier stays save-suspended until its NEXT restore at
  // a non-phone tier (a reload or workspace switch), even if the device
  // later rotates into tablet width without leaving this workspace — a live
  // tier flip doesn't re-run the restore effect (restoredWorkspaceIdRef
  // guards that), so nothing else would ever clear the taint. Checked (and
  // set) inside persistIfChanged below, at the moment each save actually
  // fires, not when it's scheduled — an autosave debounces 800ms and the
  // post-restore prune-save defers a tick, so the tier can genuinely differ
  // by the time either one runs.
  const phoneTouchedRef = useRef<Set<number>>(new Set());

  const persistIfChanged = useCallback((workspaceId: number, api: DockviewApi) => {
    if (isPhoneTierNow()) {
      phoneTouchedRef.current.add(workspaceId);
      return;
    }
    if (phoneTouchedRef.current.has(workspaceId)) return;
    // Issue #1426 — serializeForPersist runs dockview's own maximize/exit
    // cycle (see its own header comment on the pane-skew fix this
    // interacts with), which is exactly what can skew a DESKTOP layout's
    // split ratios when it runs at phone width. Called only after both
    // suppression checks above, not before — unlike the pre-#1426 shape,
    // which serialized unconditionally and only decided whether to PATCH
    // the result afterward.
    const serialized = serializeForPersist(api);
    if (sameArrangement(baselineRef.current, serialized)) return;
    // Set before the request resolves: saveWorkspaceLayout never rejects, and
    // keeps a refused layout itself (layoutConflicts).
    baselineRef.current = serialized;
    void useDashboardStore
      .getState()
      .saveWorkspaceLayout(workspaceId, serialized as unknown as Record<string, unknown>);
  }, []);

  const flushPendingSave = useCallback(
    (api: DockviewApi) => {
      const pending = pendingSaveRef.current;
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingSaveRef.current = null;
      // Read *before* the caller clears/replaces the grid — this is still
      // the outgoing workspace's own layout at this point.
      persistIfChanged(pending.workspaceId, api);
    },
    [persistIfChanged],
  );

  const scheduleSave = useCallback(
    (api: DockviewApi, workspaceId: number) => {
      if (pendingSaveRef.current) clearTimeout(pendingSaveRef.current.timer);
      const timer = setTimeout(() => {
        pendingSaveRef.current = null;
        persistIfChanged(workspaceId, api);
      }, AUTOSAVE_DEBOUNCE_MS);
      pendingSaveRef.current = { workspaceId, timer };
    },
    [persistIfChanged],
  );

  // #4427 — "load that version" / "keep mine" restore the same workspace again.
  const layoutReload = useDashboardStore((s) => s.layoutReload);
  const seenReloadRef = useRef(layoutReload);

  // Restore the active workspace's saved layout whenever it changes
  // (including the first time dockview itself becomes ready). `workspaces`
  // is deliberately in the dependency array — dockviewApi frequently becomes
  // ready before the initial refreshWorkspaces() fetch resolves, and without
  // it this effect would see an empty list, bail out once, and never get a
  // second chance to run once the real data arrived. The
  // restoredWorkspaceIdRef guard is what keeps that from also re-restoring
  // (and fighting in-progress edits) on every unrelated `workspaces` refetch,
  // e.g. after renaming some other workspace.
  useEffect(() => {
    if (!dockviewApi || activeWorkspaceId === null) return;
    if (seenReloadRef.current !== layoutReload) {
      seenReloadRef.current = layoutReload;
      if (layoutReload?.id === activeWorkspaceId) {
        // The pending save is of the layout the user just chose to replace.
        clearTimeout(pendingSaveRef.current?.timer);
        pendingSaveRef.current = null;
        restoredWorkspaceIdRef.current = null;
      }
    }
    if (restoredWorkspaceIdRef.current === activeWorkspaceId) return;
    const workspace = workspaces.find((w) => w.id === activeWorkspaceId);
    if (!workspace) return;

    useDashboardStore.getState().adoptLayoutRevision(workspace);
    // #4427 — a refused save stays on screen until the user picks a version.
    const layout =
      useDashboardStore.getState().layoutConflicts[activeWorkspaceId] ?? workspace.layout;

    // Issue #1426 — a restore is the only thing that can clear an earlier
    // phone taint (see phoneTouchedRef's own comment): mark this incoming
    // workspace touched right away if it's being restored at phone tier, so
    // even a save that fires later (the prune-save below defers a tick, an
    // autosave debounces 800ms) after an in-between tier flip still treats
    // it as phone-tainted. Untouch it on a genuine non-phone restore, the
    // only path that's supposed to lift the taint.
    if (isPhoneTierNow()) {
      phoneTouchedRef.current.add(activeWorkspaceId);
    } else {
      phoneTouchedRef.current.delete(activeWorkspaceId);
    }

    // Flush the OUTGOING workspace's pending autosave synchronously before
    // tearing down its layout below.
    flushPendingSave(dockviewApi);

    restoringRef.current = true;
    // A newer restore supersedes whatever the previous one parked: those
    // panel ids belong to a layout that is about to be replaced.
    pendingDevicePruneRef.current = null;
    // "killed" covers sessions AND the pruned device panels above — one
    // flag for "the restored blob pointed at something dead" either way.
    let closedKilledPanels = false;
    let closedLegacyPanels = false;
    try {
      dockviewApi.clear();
      if (layout) {
        dockviewApi.fromJSON(stripEmptyHiddenGroups(layout as unknown as SerializedDockview));
      }
      // Remove any panels that reference killed sessions — the restored
      // layout may have been saved before those sessions were killed.  This
      // catches stale layouts; the reactive `useEffect` below (commented
      // "Close any dockview panel whose session has been killed") catches
      // the case where sessions haven't loaded yet at this point.
      //
      // Device panels get the same treatment here (and this is the ONLY
      // place a STOPPED device's panel is ever auto-closed): a device row
      // is stopped or gone, restoring its panel would either show a dead
      // overlay or point at nothing, and the alternative — auto-starting it
      // to make the restore come up happy — would reboot an emulator as a
      // side effect of a page load. Reopening from the sidebar (which lists
      // stopped rows) starts it deliberately instead. Gated on
      // devicesLoaded because `devices` starts [] and an unloaded list
      // would otherwise prune every device panel on a layout that's fine.
      // When the list hasn't arrived yet the ids are NOT dropped: they go
      // into pendingDevicePruneRef and the effect below finishes the sweep
      // the first time devicesLoaded flips true — this restore effect has
      // deliberately run only once per workspace (restoredWorkspaceIdRef),
      // so without that second pass a restore that won the race against
      // GET /api/devices would leave a stopped device's panel alive
      // forever, contradicting the rule this comment exists for.
      const {
        sessions: currentSessions,
        devices: currentDevices,
        devicesLoaded: devicesReady,
      } = useDashboardStore.getState();
      const stalePanelIds: string[] = [];
      const deferredDevicePanels: Array<{ panelId: string; deviceId: number }> = [];
      for (const panel of dockviewApi.panels) {
        let deviceId = (panel.params as { deviceId?: number } | undefined)?.deviceId;
        if (deviceId == null && panel.id.startsWith("device-")) {
          const match = panel.id.match(/^device-(\d+)$/);
          if (match) deviceId = parseInt(match[1], 10);
        }
        if (deviceId != null) {
          if (!devicesReady) deferredDevicePanels.push({ panelId: panel.id, deviceId });
          else {
            const device = currentDevices.find((d) => d.id === deviceId);
            if (!device || device.status === "killed") stalePanelIds.push(panel.id);
          }
          continue;
        }
        let sessionId = (panel.params as { sessionId?: number } | undefined)?.sessionId;
        if (sessionId == null) {
          const match = panel.id.match(/^(?:timeline|browserPane)-(\d+)$/);
          if (match) sessionId = parseInt(match[1], 10);
        }
        if (sessionId != null) {
          const session = currentSessions.find((s) => s.id === sessionId);
          if (panel.id.startsWith("session-")) {
            if (session?.status === "killed") {
              stalePanelIds.push(panel.id);
            }
          } else if (panel.id.startsWith("timeline-")) {
            if (!session || session.status === "killed" || session.status === "exited") {
              stalePanelIds.push(panel.id);
            }
          } else if (panel.id.startsWith("browserPane-")) {
            // A Browser pane with a project switches itself to Preview
            // (BrowserPaneHost.tsx, #3371); only one without is pruned.
            const projectId =
              session?.projectId ?? (panel.params as { projectId?: number } | undefined)?.projectId;
            if (
              (!session || session.status === "killed" || session.status === "exited") &&
              projectId == null
            ) {
              stalePanelIds.push(panel.id);
            }
          }
        }
      }
      // Park whatever the devicesLoaded gate skipped — picked up by the
      // effect directly below the restore effect.
      if (deferredDevicePanels.length > 0) {
        pendingDevicePruneRef.current = deferredDevicePanels;
      }
      if (stalePanelIds.length > 0) {
        closedKilledPanels = true;
        for (const id of stalePanelIds) {
          closeKilledSessionPanel(dockviewApi, id, currentSessions);
        }
      }
      // Self-heals a restored "tasks" panel away (see TasksPanelRedirect.tsx
      // and panelUtils.ts's own doc comments) — kept as its own flag rather
      // than folded into closedKilledPanels above since the two sweeps close
      // panels for unrelated reasons.
      // A swept retired `git` panel opens its project's Source Control view
      // (once — several stale panels would just fight over the drawer).
      // The retired `github` grid panel does the same for the GitHub view.
      // The retired Project panel kinds open nothing: a dialog popping up on a
      // workspace switch would be a surprise (#3406).
      // A restored legacy `task-detail-<id>` opens that task in the sidebar
      // (#2963). Several share one slot: the active panel wins, otherwise
      // the first. Opened after the kind callback so it still wins when a
      // retired git or github panel was swept in the same layout. Not
      // persisted: this must not overwrite the saved sidebar view. A
      // `task-popout` panel is a live pop-out and is not swept.
      // No liveness check against the task list: tasks are not loaded at
      // restore (same reason useOpenTaskRequest has no tasksLoaded gate),
      // so a missing row here would skip a task that exists. A deleted one
      // lands on the sidebar's own "no longer exists" state.
      const openedViews = new Set<string>();
      let restoredTaskId: number | null = null;
      let restoredTaskActive = false;
      closedLegacyPanels = closeLegacyPanels(
        dockviewApi,
        (kind, projectId) => {
          if ((kind !== "git" && kind !== "github") || projectId == null) return;
          if (openedViews.has(kind)) return;
          openedViews.add(kind);
          useDashboardStore.getState().openRightSidebarView(kind, projectId);
        },
        (taskId, active) => {
          if (restoredTaskId === null || (active && !restoredTaskActive)) {
            restoredTaskId = taskId;
            restoredTaskActive = active;
          }
        },
      );
      if (restoredTaskId !== null) {
        useDashboardStore.getState().openRightSidebarTask(restoredTaskId, undefined, {
          persist: false,
        });
      }
      // Terminal panel titles are deliberately excluded from the persisted
      // blob (panelUtils.ts's stripSessionPanelTitles, part of the
      // workspace-autosave rate-limit-storm fix) — re-derive them here the
      // same way a freshly-opened panel gets its title. Still inside
      // restoringRef's true window, so this call's own onDidLayoutChange
      // echo (setTitle feeds it too) is suppressed the same as every other
      // mutation in this block.
      reseedSessionPanelTitles(dockviewApi, currentSessions, useDashboardStore.getState().projects);
    } catch (err) {
      // A corrupt or version-incompatible layout blob must never brick the
      // whole dashboard — this runs outside any panel's own ErrorBoundary,
      // since it's not inside a panel at all. Fall back to an empty grid.
      console.error("[workspace] failed to restore layout, resetting to empty grid", err);
      dockviewApi.clear();
    } finally {
      // fromJSON can fire onDidLayoutChange asynchronously for some panel
      // mount events — give it a tick before re-arming autosave so the
      // restore itself is never echoed back as a save.  If the post-restore
      // cleanup above closed any killed panels, persist the cleaned layout
      // explicitly (the close events were suppressed by restoringRef being
      // true, so the killed panels would otherwise stay in the blob).
      setTimeout(() => {
        restoringRef.current = false;
        if (closedKilledPanels || closedLegacyPanels) {
          scheduleSave(dockviewApi, activeWorkspaceId);
        }
      }, 0);
    }
    // Issue #85 — a layout restored from a blob saved on a different
    // breakpoint (desktop -> mobile, or a stale pre-#85 blob that still
    // carries a persisted maximizedNode) must present per the CURRENT
    // breakpoint, not whatever the blob implies. Deliberately OUTSIDE the
    // try/catch above: if this ever threw, landing in the catch would
    // dockviewApi.clear() and wipe a layout that had just restored
    // successfully. Placed here it's also safe on the error path — clear()
    // leaves an empty grid, and applyLayoutPresentation no-ops on that.
    // Safe regardless of whether restoringRef suppresses this call's own
    // onDidLayoutChange echo, since serializeForPersist strips
    // maximizedNode unconditionally on every future save.
    // #3010 — the halves (800-1099px) are a one-pane presentation inside
    // the tablet tier; their own effect (useFoldHalves) then shows the left
    // half's remembered pane.
    const presentation = resolveLayoutPresentation(
      useDashboardStore.getState().settings.layoutMode,
    );
    applyLayoutPresentation(dockviewApi, presentation === "halves" ? "halves" : layoutTier);
    // Read back from dockview, so sizes it squeezed to fit this screen are not
    // a change. Pruned panels are: that save is scheduled above.
    baselineRef.current =
      closedKilledPanels || closedLegacyPanels || phoneTouchedRef.current.has(activeWorkspaceId)
        ? null
        : serializeForPersist(dockviewApi);
    restoredWorkspaceIdRef.current = activeWorkspaceId;
    onLayoutRestored?.();
    // Bumped directly here rather than relying on the onDidLayoutChange
    // effect below to notice this restore — it structurally can't, because
    // dockview's onDidLayoutChange is an AsapEvent whose subscribers gate on
    // a fire-count captured at subscribe time. See App.tsx's own
    // workspaceProjectIds memo comment for the full mechanism.
    setPanelsVersion((v) => v + 1);
  }, [
    dockviewApi,
    activeWorkspaceId,
    workspaces,
    flushPendingSave,
    layoutReload,
    layoutTier,
    setPanelsVersion,
    onLayoutRestored,
  ]);

  // Second half of the device prune the restore effect above couldn't finish
  // (see pendingDevicePruneRef): it parked its device panels because
  // GET /api/devices hadn't resolved yet, and this effect closes them the
  // first time devicesLoaded flips true — re-classifying against the list as
  // it actually is by then, so an active device's panel is left alone. Runs
  // long after restoringRef cleared, so the closes are picked up by the
  // onDidLayoutChange autosave below exactly like any other real edit; no
  // explicit save needed here.
  const devicesLoaded = useDashboardStore((s) => s.devicesLoaded);
  useEffect(() => {
    if (!dockviewApi || !devicesLoaded) return;
    const pending = pendingDevicePruneRef.current;
    if (!pending) return;
    pendingDevicePruneRef.current = null;
    const currentDevices = useDashboardStore.getState().devices;
    for (const { panelId, deviceId } of pending) {
      const device = currentDevices.find((d) => d.id === deviceId);
      if (!device || device.status === "killed") {
        dockviewApi.getPanel(panelId)?.api.close();
      }
    }
  }, [devicesLoaded, dockviewApi]);

  // Any real layout change (add/remove/move panel, or a splitter-drag
  // resize) schedules a debounced autosave, unless it's the restore
  // effect's own echo. Also bumps panelsVersion so the toolbar pane count and
  // phone session list re-render (dockview's own panel list isn't otherwise
  // reactive from React's perspective).
  //
  // Issue #1618 — subscribes whenever dockviewApi exists, even with no
  // active workspace yet: only the save is workspace-scoped. Gating the whole
  // subscription on activeWorkspaceId left panelsVersion frozen on a fresh
  // install, so App.tsx's tiledPaneCount stayed 0 and the "Nothing tiled
  // here yet" overlay sat on top of the first tiled session.
  useEffect(() => {
    if (!dockviewApi) return;
    const workspaceId = activeWorkspaceId;
    const disposable = dockviewApi.onDidLayoutChange(({ reasons }) => {
      setPanelsVersion((v) => v + 1);
      if (restoringRef.current || workspaceId === null) return;
      // A title or a focus change is not an edit, and after a window resize
      // (which fires nothing) it must not save the sizes this screen clamped.
      if ([...reasons].every((r) => r === "panelTitle" || r === "activePanel")) return;
      scheduleSave(dockviewApi, workspaceId);
    });
    return () => disposable.dispose();
  }, [dockviewApi, activeWorkspaceId, scheduleSave, setPanelsVersion]);

  // #4806 — a screen with nothing of its own to save picks up what another one
  // saved, when the user comes back to it.
  useEffect(() => {
    const pickUp = async () => {
      const id = restoredWorkspaceIdRef.current;
      const busy = () =>
        restoredWorkspaceIdRef.current !== id ||
        pendingSaveRef.current !== null ||
        useDashboardStore.getState().layoutConflicts[id!] !== undefined;
      // A phone or a fold keeps local panes a restore would drop.
      if (document.visibilityState !== "visible" || id === null || busy()) return;
      if (isPhoneTierNow() || phoneTouchedRef.current.has(id)) return;
      const fresh = await useDashboardStore.getState().fetchNewerLayout(id);
      if (!fresh?.layout || busy()) return;
      const theirs = toRatios(fresh.layout as unknown as SerializedDockview);
      // The same arrangement: restoring would reopen every terminal for nothing.
      if (sameArrangement(baselineRef.current, theirs)) {
        useDashboardStore.getState().adoptLayoutRevision(fresh);
      } else {
        useDashboardStore.getState().reloadLayout(id);
      }
    };
    // One return can fire both events; check once.
    let checking = false;
    const onReturn = () => {
      if (checking) return;
      checking = true;
      void pickUp().finally(() => (checking = false));
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, []);

  const liftPhoneTaint = useCallback(() => {
    if (activeWorkspaceId !== null) phoneTouchedRef.current.delete(activeWorkspaceId);
  }, [activeWorkspaceId]);

  const isSaveSuspended = useCallback(
    () =>
      isPhoneTierNow() ||
      (activeWorkspaceId !== null && phoneTouchedRef.current.has(activeWorkspaceId)),
    [activeWorkspaceId],
  );

  return {
    restoringRef,
    restoredWorkspaceIdRef,
    liftPhoneTaint,
    isSaveSuspended,
  };
}

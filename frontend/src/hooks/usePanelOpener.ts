import { useCallback, useEffect } from "react";
import type { DockviewApi } from "dockview-react";
import type { Device, Project, Session, Task, Workspace } from "../api/index.js";
import { useDashboardStore } from "../store/index.js";
import { selectSessionTitleContexts } from "../lib/sessionDisplay.js";
import { randomPanelId } from "../random-id.js";
import {
  findSessionWorkspaces,
  focusPanelForTier,
  presentNewPanel,
  isTiledPanel,
  openExternalFilePanel,
  openFileOnlyPanel,
  closeFilePanelsUnder,
  openDevicePanel,
  openOrFocusProjectPanel,
  openSessionPanel,
  openTaskDetailPanel,
  openTimelinePanel,
  openBrowserPanePanel,
  focusOpenBrowserPane,
} from "../panelUtils.js";
import type { ProjectPanelKindConfig } from "../panelUtils.js";
import { subscribeFilePathGone } from "../lib/filePathEvents.js";
import { checkoutRef, type CheckoutRef } from "../api/target.js";
import { fileHostName } from "../lib/checkoutContext.js";
import type { LayoutContext } from "../lib/layoutTier.js";
import { BROWSER_PREVIEW_TITLE, browserPreviewTitle } from "../lib/browserTitles.js";
import { previewOpensInRail } from "../right-sidebar/viewBands.js";
import { previewResetPatch } from "../lib/browserHandoff.js";
import { deviceOpenTarget } from "../lib/deviceScreen.js";
import {
  deviceHasPane,
  leaveDeviceScreen,
  showDeviceScreen,
  startIfStopped,
} from "../devicePanels.js";

// The near-identical project-scoped panel kinds (Agent
// Rules, Dock Config, Skills, Browser) — see openOrFocusProjectPanel's own
// header comment in panelUtils.ts for the shared open-or-focus shape these
// configs drive. Module-level (not created per-render) so each is a stable
// object identity, same as any other constant App.tsx or its hooks close
// over — this is what lets onOpenGitHub/onOpenGit/etc. below list only the
// values that can actually change (dockviewApi/projects/layout) in their own useCallback dependency arrays, with no need
// to also list the config object itself.
const FILE_EDITOR_CONFIG: ProjectPanelKindConfig = {
  kind: "file-editor",
  titleLabel: "Files",
  applyDesktopPositioning: true,
};
// applyDesktopPositioning: false — App.tsx's pre-existing onOpenBrowser never
// applied the float-if-tiled-else-dock desktop positioning the other five
// project panel kinds get; a real, pre-existing asymmetry (issue #28), not
// an oversight introduced by this generalization. See
// ProjectPanelKindConfig's own doc comment in panelUtils.ts and the
// regression test guarding this ("applyDesktopPositioning: false omits both
// floating and position...") in panelUtils.test.ts. This flag governs
// desktop/tablet only, though — on phone, openOrFocusProjectPanel always
// applies phonePositioning's float-avoidance fix (issue #1452), so a Browser
// pane opened on phone can't bare-add into a stranded floating group the way
// it could before.
const BROWSER_CONFIG: ProjectPanelKindConfig = {
  kind: "browser",
  titleLabel: BROWSER_PREVIEW_TITLE,
  applyDesktopPositioning: false,
};

export interface UsePanelOpenerParams {
  dockviewApi: DockviewApi | null;
  layout: LayoutContext;
  projects: Project[];
  // Only onOpenSession's cross-workspace branch reads this (findSessionWorkspaces) —
  // every other opener below is workspace-agnostic (it only ever acts within
  // whichever workspace's dockview instance is currently live).
  workspaces: Workspace[];
  activeWorkspaceId: number | null;
  // Deliberately NOT a param here: `sessions`. onOpenSession takes the
  // session it should open as its own call-time argument, so it never needs
  // the full list — and not accepting one at all is what keeps its identity
  // (and therefore this whole hook's returned object) immune to the 4s
  // sessions poll tick, which replaces `sessions` with a fresh array
  // identity every tick regardless of content. useSessionDeepLink's own
  // effect dependency array relies on exactly this (see its own doc comment
  // on `onOpenSession`) — adding `sessions` here to "look something up"
  // would silently break that.
}

export interface UsePanelOpenerResult {
  // Opens (or focuses, with a cross-workspace switch + highlight when the
  // session's panel lives in a different workspace's saved layout) a
  // session's terminal panel. Identity matters: useSessionDeepLink
  // (hooks/useSessionDeepLink.ts) lists this in its own effect's dependency
  // array, App.tsx's handleLaunched lists it in its useCallback dependency
  // array, and App.tsx's onOpenSessionRef mirrors it into a ref on every
  // change — all three rely on this only changing identity when
  // dockviewApi/layout/projects/workspaces/activeWorkspaceId actually
  // change (see this hook's own onOpenSession dependency array), not on
  // every render.
  onOpenSession: (session: Session) => void;
  // Sidebar kebab "Open as new window" — always opens as float in the
  // current workspace regardless of which workspace the session belongs to.
  onOpenSessionAsFloat: (session: Session) => void;
  // Issue #270 — notification-row click opens the timeline instead of the
  // terminal.
  onOpenTimeline: (session: Session) => void;
  // The command palette's "Open browser" (#3215): the same pane the
  // pane menu's item opens, the session's server-side browser.
  onOpenAgentBrowser: (session: Session) => void;
  // Opens the GitHub view in the right sidebar for a project (the grid panel
  // it used to open is retired — see GitHubPanelRedirect.tsx).
  onOpenGitHub: (projectId: number) => void;
  // Opens the Source Control view in the right sidebar for a project (the
  // dock Git panel it used to open is retired — see GitPanelRedirect.tsx).
  onOpenGit: (projectId: number) => void;
  // Agent Rules, Briefing, Scaffold and Dock open the project's Project
  // settings dialog on that section; Skills opens the sidebar's Project view
  // on its Skills drill-in (#3406).
  // The agent-rules editor (issue #431).
  onOpenAgentRules: (projectId: number) => void;
  // Opens (or focuses) a project's file editor (tree + CodeMirror).
  onOpenFileEditor: (projectId: number) => void;
  onOpenExternalFile: (projectId: number) => void;
  // Opens a specific file (project-relative path) in the project's file
  // editor — the right sidebar's Files view.
  onOpenFile: (projectId: number, path: string, checkout?: CheckoutRef) => void;
  // The DB-backed Mullion briefing editor.
  onOpenProjectBriefing: (projectId: number) => void;
  // PR-6 — the "scaffold Mullion integration as a PR" wizard.
  onOpenProjectSetup: (projectId: number) => void;
  // U4 — the dock-config editor, optionally on its Previews list.
  onOpenDockConfig: (projectId: number, view?: "previews") => void;
  // The skills list (issue #432).
  onOpenSkills: (projectId: number) => void;
  // Opens (or focuses) a project's dev-server browser preview pane (issue
  // #28). See BROWSER_CONFIG's own comment above for the one respect in
  // which this differs from onOpenGitHub/onOpenGit/onOpenAgentRules/
  // onOpenDockConfig/onOpenSkills.
  onOpenBrowser: (projectId: number) => void;
  // The task board is the unified Kanban view (UnifiedBoard.tsx), not a
  // dockview panel — this just switches `viewMode`.
  onOpenTasks: () => void;
  // Issue #1891 — opens (or focuses) one task's detail panel. The board's
  // blocked toggle is unchanged; this is how a blocked row outside the
  // board reaches the task it names.
  onOpenTask: (task: Task) => void;
  // Issue #109 — opens a browser pane pre-filled with a specific favorited
  // URL. Always creates a fresh panel (random id suffix); never
  // open-or-focus, unlike every panel kind above.
  onOpenBrowserUrl: (projectId: number, url: string, label: string) => void;
  // Issue #28's general-purpose blank browser tile (CommandPalette's "New
  // browser tab"). Always creates a fresh panel, same as onOpenBrowserUrl.
  onOpenBlankBrowser: () => void;
  onOpenPreviewTargets: (projectId: number) => void;
  // Issues #2016/#2018 — opens (or focuses) the browser pane for one
  // registered preview, keyed by its slug, so a second click on the same
  // branch's preview lands on the pane already showing it.
  onOpenPreview: (
    projectId: number,
    slug: string,
    branch: string | null,
    targetName?: string,
  ) => void;
  // Issue #1326 — opens (or focuses) an Android device's video/input panel
  // (SidebarDevices.tsx). Host-global like onOpenBlankBrowser above (no
  // projectId), but open-or-focus-by-id like onOpenSession/onOpenGitHub/etc
  // rather than always-fresh — see openDevicePanel's own comment in
  // panelUtils.ts. Also starts a stopped device on the way in; see the
  // implementation below.
  onOpenDevice: (device: Device) => void;
  onPopOutDevice: (device: Device) => void;
  // #3403 — the right rail's Browser icon from 1100px. See the implementation.
  onOpenRailBrowser: (projectId: number, session: Session | null) => void;
}

// Extracted from App.tsx (PR 34h of the hook-extraction series, the final PR
// of the 35-PR roadmap) — collapses the 12 `onOpen*` panel-opening callbacks
// App.tsx used to declare inline into this one hook. (The roadmap entry for
// this PR estimated "16 near-identical `onOpen*` callbacks"; the actual
// count in App.tsx is 12 — see this PR's own description for where that
// estimate likely came from and why the other three `open*`-prefixed
// callbacks in App.tsx, `openSettings`/`openGlobalLauncher`/
// `openProjectLauncher`, were deliberately left out: none of them open a
// dockview panel — they set modal/palette state instead.)
//
// Unlike every other hook in this extraction series (34a-34g), this one
// registers no effects at all — every value it returns is a `useCallback`.
// That means its call-site position in App.tsx is NOT constrained by effect
// ordering the way useWorkspacePersistence/useLayoutPresentation/useSessionDeepLink
// are. It IS constrained by closure order, though: `onOpenSession` must be
// defined before useSessionDeepLink's own call and before the
// onOpenSessionRef mirroring effect both read it — so App.tsx calls this
// hook at the exact position `onOpenSession`'s own declaration used to
// occupy, before both of those.
//
// Four of the twelve (onOpenAgentRules/onOpenDockConfig/onOpenSkills/
// onOpenBrowser) share one truly identical
// shape (open-or-focus-by-`<kind>-<projectId>`, float-if-tiled-else-dock,
// project-derived title) and are built from one shared pure helper,
// openOrFocusProjectPanel (panelUtils.ts), parameterized by the config
// table above — same "pure function in panelUtils.ts, wrapped in a
// useCallback here" split as openSessionPanel/openTimelinePanel already
// use. The other eight (onOpenGitHub, onOpenGit, onOpenSession, onOpenSessionAsFloat, onOpenTimeline,
// onOpenTasks, onOpenBrowserUrl, onOpenBlankBrowser) each have genuinely
// distinct logic — see their own doc comments below — and stay as
// individually-written callbacks rather than being forced through a shared
// helper that doesn't actually fit their shape.
export function usePanelOpener({
  dockviewApi,
  layout,
  projects,
  workspaces,
  activeWorkspaceId,
}: UsePanelOpenerParams): UsePanelOpenerResult {
  // Issue: opening any dockview panel while the Tasks board (UnifiedBoard,
  // a z-index 100 overlay on top of the dockview grid — see App.tsx's own
  // `viewMode === "kanban"` render site) is up used to activate/focus the
  // panel behind that overlay, invisibly — the panel really did open, there
  // was just no way to see it short of the Toolbar's "Back" chevron. Every
  // opener below calls this first (after its own `!dockviewApi` guard, so a
  // no-op call — nothing to open — doesn't still kick the user out of
  // Tasks). `onOpenTasks` is the one deliberate exception: it's the
  // opposite transition, into Tasks. UnifiedBoard.tsx's own former
  // `openSession` wrapper enforced exactly this one-off, for exactly this
  // reason, for the single call path that went through it — this closes
  // every other path the same way instead of leaving them all still broken.
  const leaveTaskView = useCallback(() => {
    useDashboardStore.getState().setViewMode("list");
  }, []);

  const onOpenSession = useCallback(
    (session: Session) => {
      if (!dockviewApi) return;
      leaveTaskView();
      const panelId = `session-${session.id}`;
      const existing = dockviewApi.getPanel(panelId);
      // Phone can only show a tiled group (maximizeIfTiled skips a float), so
      // a leftover float from a desktop layout that shrank to phone would be
      // setActive()d off-screen while the maximized view never changes. Drop
      // it and reopen in place; closing only detaches the view, the session
      // keeps running.
      const strandedFloat = existing && layout.tier === "phone" && !isTiledPanel(existing);
      if (strandedFloat) {
        // #1440 (e) — this used to fall through to the `else` branch below,
        // which re-derives the session's workspace from the *server*
        // layout blobs (findSessionWorkspaces). `existing` was only found by
        // asking the live grid for `panelId` in the first place, so the
        // session already has a panel in whichever workspace is currently
        // active — there's nothing to look up, and doing so anyway could
        // switch workspace instead of just re-tiling the float that was
        // just closed.
        existing.api.close();
        openSessionPanel(dockviewApi, session, layout, projects);
      } else if (existing) {
        focusPanelForTier(dockviewApi, existing, layout.tier);
        useDashboardStore.getState().triggerPanelHighlight(panelId);
      } else {
        // Issue #1883 — a session can be tiled into more than one workspace's
        // saved layout, so there is no single "the" workspace it is in. The
        // old lookup returned the FIRST match, which meant two things the
        // user could not predict or influence: the answer depended on the
        // server's row order, and the branch switched away from the
        // workspace the user was sitting in whenever another workspace's
        // (possibly stale) saved layout also mentioned the session.
        //
        // The rule now: switch only when the answer is unique AND it is not
        // the workspace the user is already in. Otherwise open it here — the
        // panel the user asked for, in the grid they are looking at. A
        // session may legitimately be open in several workspaces at once
        // (that is the premise of this issue), so opening it here is not a
        // workaround, it is the honest answer to an ambiguous question.
        const claims = findSessionWorkspaces(session.id, workspaces);
        const onlyClaim = claims.length === 1 ? claims[0] : null;
        if (onlyClaim !== null && onlyClaim !== activeWorkspaceId) {
          useDashboardStore.getState().triggerPanelHighlight(panelId);
          useDashboardStore.getState().setActiveWorkspaceId(onlyClaim);
        } else {
          openSessionPanel(dockviewApi, session, layout, projects);
        }
      }
    },
    [dockviewApi, layout, projects, workspaces, activeWorkspaceId, leaveTaskView],
  );

  const onOpenSessionAsFloat = useCallback(
    (session: Session) => {
      if (!dockviewApi) return;
      leaveTaskView();
      openSessionPanel(dockviewApi, session, layout, projects);
    },
    [dockviewApi, layout, projects, leaveTaskView],
  );

  const onOpenTimeline = useCallback(
    (session: Session) => {
      if (!dockviewApi) return;
      leaveTaskView();
      openTimelinePanel(
        dockviewApi,
        session,
        layout,
        selectSessionTitleContexts(useDashboardStore.getState()).get(session.id),
      );
    },
    [dockviewApi, layout, leaveTaskView],
  );

  const onOpenAgentBrowser = useCallback(
    (session: Session) => {
      if (!dockviewApi) return;
      leaveTaskView();
      openBrowserPanePanel(
        dockviewApi,
        session,
        layout,
        selectSessionTitleContexts(useDashboardStore.getState()).get(session.id),
      );
    },
    [dockviewApi, layout, leaveTaskView],
  );

  const onOpenGitHub = useCallback(
    (projectId: number) => {
      // A right-sidebar view, not a dock panel: no dockviewApi to wait for.
      leaveTaskView();
      useDashboardStore.getState().openRightSidebarView("github", projectId);
    },
    [leaveTaskView],
  );

  const onOpenGit = useCallback(
    (projectId: number) => {
      // Source Control is a right-sidebar view, not a dock panel, so there is
      // no dockviewApi to wait for.
      leaveTaskView();
      useDashboardStore.getState().openRightSidebarView("git", projectId);
    },
    [leaveTaskView],
  );

  // #3406 — the four editors are sections of the Project settings dialog and
  // Skills a drill-in of the sidebar's Project view: none needs dockview or
  // leaves Tasks mode, so they work from every mode and tier.
  const onOpenAgentRules = useCallback(
    (projectId: number) =>
      useDashboardStore.getState().openProjectSettings(projectId, "agent-rules"),
    [],
  );
  const onOpenProjectBriefing = useCallback(
    (projectId: number) => useDashboardStore.getState().openProjectSettings(projectId, "briefing"),
    [],
  );
  const onOpenProjectSetup = useCallback(
    (projectId: number) => useDashboardStore.getState().openProjectSettings(projectId, "scaffold"),
    [],
  );
  const onOpenDockConfig = useCallback(
    (projectId: number, view?: "previews") =>
      useDashboardStore.getState().openProjectSettings(projectId, "dock", view),
    [],
  );
  const onOpenSkills = useCallback(
    (projectId: number) => useDashboardStore.getState().openProjectSkills(projectId),
    [],
  );

  const onOpenFileEditor = useCallback(
    (projectId: number) => {
      if (!dockviewApi) return;
      leaveTaskView();
      openOrFocusProjectPanel(dockviewApi, projectId, projects, layout, FILE_EDITOR_CONFIG);
    },
    [dockviewApi, projects, layout, leaveTaskView],
  );

  const onOpenExternalFile = useCallback(
    (projectId: number) => {
      if (!dockviewApi) return;
      leaveTaskView();
      openExternalFilePanel(dockviewApi, projectId, projects, layout, {});
    },
    [dockviewApi, projects, layout, leaveTaskView],
  );

  const onOpenFile = useCallback(
    (projectId: number, path: string, checkout?: CheckoutRef) => {
      if (!dockviewApi) return;
      leaveTaskView();
      const hostName = fileHostName(
        { ...useDashboardStore.getState(), projects },
        projectId,
        checkout,
      );
      openFileOnlyPanel(dockviewApi, projectId, projects, layout, path, checkout, hostName);
    },
    [dockviewApi, projects, layout, leaveTaskView],
  );

  // A file or folder was renamed, moved or deleted from a file tree: close the
  // editor-only panels that were open on it (they only fail on their next save).
  useEffect(() => {
    if (!dockviewApi) return;
    return subscribeFilePathGone((e) =>
      closeFilePanelsUnder(dockviewApi, e.projectId, e.path, checkoutRef(e.sessionId, e.hostId)),
    );
  }, [dockviewApi]);

  const onOpenBrowser = useCallback(
    (projectId: number) => {
      // Below 1100px every preview opens in the rail's Browser view, never a
      // pane (#3372): the left half stays a session.
      if (previewOpensInRail()) {
        leaveTaskView();
        useDashboardStore.getState().openRailBrowserPreview(null, projectId);
        return;
      }
      if (!dockviewApi) return;
      leaveTaskView();
      openOrFocusProjectPanel(dockviewApi, projectId, projects, layout, BROWSER_CONFIG);
      // An open project pane may show Agent's browser by now (#3371); the
      // preview was asked for. And ⇄ may have opened another address in it
      // (#3373): the project's own preview was asked for.
      const panel = dockviewApi.getPanel(`browser-${projectId}`);
      const reset = previewResetPatch(panel?.api.getParameters?.(), { projectId });
      panel?.api.updateParameters({ ...reset, mode: "preview" });
    },
    [dockviewApi, projects, layout, leaveTaskView],
  );

  const onOpenTasks = useCallback(() => {
    useDashboardStore.getState().setViewMode("kanban");
    // Tasks mode is the board over the grid on every tier.
  }, []);

  const onOpenTask = useCallback(
    (task: Task) => {
      if (!dockviewApi) return;
      // The detail panel lives in the grid, not under the Tasks overlay.
      // Same leave-the-board step every other opener takes.
      leaveTaskView();
      openTaskDetailPanel(dockviewApi, task, layout);
    },
    [dockviewApi, layout, leaveTaskView],
  );

  const onOpenBrowserUrl = useCallback(
    (projectId: number, url: string, label: string) => {
      if (previewOpensInRail()) {
        leaveTaskView();
        useDashboardStore
          .getState()
          .openRailBrowserPreview({ kind: "external", url, projectId }, projectId);
        return;
      }
      if (!dockviewApi) return;
      leaveTaskView();
      const panel = dockviewApi.addPanel({
        id: `browser-url-${projectId}-${randomPanelId()}`,
        component: "browser",
        title: browserPreviewTitle(label),
        params: { kind: "external", url, projectId },
      });
      // Bug fix (independent review) — no explicit position/floating option
      // is passed here, so a fresh panel joins `activeGroup` (verified in
      // dockview-core's `_doAddPanel`) — which can itself be floating (e.g.
      // a workspace with no tiled panels), making a bare `maximizeGroup`
      // throw the same way applyMobilePresentation's own fix (panelUtils.ts)
      // prevents elsewhere.
      presentNewPanel(dockviewApi, panel, layout.tier);
    },
    [dockviewApi, layout, leaveTaskView],
  );

  const onOpenPreviewTargets = useCallback((projectId: number) => {
    useDashboardStore.getState().requestPreviewPicker(projectId);
  }, []);

  // The rail's Browser icon from 1100px (#3403): one entry point, so it
  // never stacks a second Browser pane. An open pane is focused; else the
  // followed session's agent browser, as the pane kebab opens it; else the
  // project's preview, as the palette's "Open browser: preview…" does.
  const onOpenRailBrowser = useCallback(
    (projectId: number, session: Session | null) => {
      // The followed session's pane, or one of this project's, before any
      // other project's.
      const sessions = useDashboardStore.getState().sessions;
      const prefer = (params: Record<string, unknown>) => {
        if (session && params.sessionId === session.id) return true;
        if (params.projectId === projectId) return true;
        const owner = sessions.find((s) => s.id === params.sessionId);
        return owner?.projectId === projectId;
      };
      if (dockviewApi && focusOpenBrowserPane(dockviewApi, layout, prefer)) {
        leaveTaskView();
        return;
      }
      if (session) onOpenAgentBrowser(session);
      else onOpenPreviewTargets(projectId);
    },
    [dockviewApi, layout, leaveTaskView, onOpenAgentBrowser, onOpenPreviewTargets],
  );

  const onOpenBlankBrowser = useCallback(() => {
    if (previewOpensInRail()) {
      // An empty address, on whatever project the rail follows.
      leaveTaskView();
      useDashboardStore.getState().openRailBrowserPreview({ kind: "external" });
      return;
    }
    if (!dockviewApi) return;
    leaveTaskView();
    const panel = dockviewApi.addPanel({
      id: `browser-ext-${randomPanelId()}`,
      component: "browser",
      title: BROWSER_PREVIEW_TITLE,
      params: { kind: "external" },
    });
    // Same guard as onOpenBrowserUrl above — see its own comment.
    presentNewPanel(dockviewApi, panel, layout.tier);
  }, [dockviewApi, layout, leaveTaskView]);

  const onOpenPreview = useCallback(
    (projectId: number, slug: string, branch: string | null, targetName?: string) => {
      if (previewOpensInRail()) {
        leaveTaskView();
        useDashboardStore
          .getState()
          .openRailBrowserPreview({ projectId, previewSlug: slug, targetName }, projectId);
        return;
      }
      if (!dockviewApi) return;
      leaveTaskView();
      const id = `browser-preview-${slug}`;
      const existing = dockviewApi.getPanel(id);
      if (existing) {
        if (targetName)
          existing.api.updateParameters({
            ...existing.api.getParameters?.(),
            projectId,
            previewSlug: slug,
            targetName,
            targetRev: Date.now(),
          });
        // The pane may show Agent's browser by now (#3371), or another
        // address ⇄ opened in it (#3373).
        const reset = previewResetPatch(existing.api.getParameters?.(), {
          projectId,
          previewSlug: slug,
          targetName,
        });
        existing.api.updateParameters({ ...reset, mode: "preview" });
        focusPanelForTier(dockviewApi, existing, layout.tier);
      } else {
        const panel = dockviewApi.addPanel({
          id,
          component: "browser",
          title: browserPreviewTitle(targetName ?? branch),
          params: { projectId, previewSlug: slug, targetName },
        });
        // Same guard as onOpenBrowserUrl above — see its own comment.
        presentNewPanel(dockviewApi, panel, layout.tier);
      }
    },
    [dockviewApi, layout, leaveTaskView],
  );

  // #3748 — a portrait device (or one never seen yet) shows its screen in the
  // right sidebar's Devices view; a landscape one, or one that already has a
  // pane, opens (or focuses) its grid pane. The phone's navigator always shows
  // the screen. deviceOpenTarget is the rule; see it for why.
  const onOpenDevice = useCallback(
    (device: Device) => {
      const target = deviceOpenTarget({
        tier: layout.tier,
        orientation: useDashboardStore.getState().deviceOrientations[device.id],
        inPane: deviceHasPane(dockviewApi, device.id),
      });
      // Before the dockview guard: the view needs no grid.
      if (target === "view") {
        showDeviceScreen(device);
        return;
      }
      if (!dockviewApi) return;
      leaveTaskView();
      // On the phone the Devices view covers the grid, and phoneActions does
      // not close it for this action (the screen shows in it): close it here,
      // or the focused pane would sit behind it.
      if (layout.tier === "phone") useDashboardStore.getState().closeRightSidebar();
      // No surprise start on layout restore: useWorkspacePersistence's prune
      // closes a persisted pane for a stopped device instead of booting it.
      startIfStopped(device);
      openDevicePanel(dockviewApi, device, layout);
    },
    [dockviewApi, layout, leaveTaskView],
  );

  // The Devices view's "Pop out to a pane" (#3748): the view goes back to its
  // list first, so its stream is closed before the pane opens its own.
  const onPopOutDevice = useCallback(
    (device: Device) => {
      if (!dockviewApi) return;
      leaveTaskView();
      leaveDeviceScreen(device.id);
      startIfStopped(device);
      openDevicePanel(dockviewApi, device, layout);
    },
    [dockviewApi, layout, leaveTaskView],
  );

  return {
    onOpenSession,
    onOpenSessionAsFloat,
    onOpenTimeline,
    onOpenAgentBrowser,
    onOpenGitHub,
    onOpenGit,
    onOpenAgentRules,
    onOpenFileEditor,
    onOpenExternalFile,
    onOpenFile,
    onOpenProjectBriefing,
    onOpenProjectSetup,
    onOpenDockConfig,
    onOpenSkills,
    onOpenBrowser,
    onOpenTasks,
    onOpenTask,
    onOpenBrowserUrl,
    onOpenBlankBrowser,
    onOpenPreviewTargets,
    onOpenPreview,
    onOpenDevice,
    onPopOutDevice,
    onOpenRailBrowser,
  };
}

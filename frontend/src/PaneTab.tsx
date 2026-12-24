import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { SetupBadge, SetupBadgeLabel } from "./ui/SetupBadge.js";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import type { TerminalPaneParams } from "./TerminalPane.js";
import { useDashboardStore } from "./store/index.js";
import { resolveAgentLogo } from "./cliLogos.js";
import { formatBranchLabel } from "./paneTitle.js";
import { BellIcon, CheckIcon, CloseIcon, HostsIcon, MessageIcon } from "./ui/icons.js";
import { unreadEventSummary } from "./eventDescriptions.js";
import { formatStatusLabel, STATUS_PRESENTATION } from "./sessionStatus.js";
import { LOCAL_HOST_ID } from "../../src/shared/constants.js";
import { describeHostBadge, projectSpansHosts, selectRemoteHost } from "./lib/hostBadge.js";
import { HostStatusLabel } from "./HostStatusLabel.js";
import { PaneActionsMenu } from "./PaneActionsMenu.js";
import { useQueuedPromptCount } from "./lib/queuedPromptCounts.js";
import { panelSessionId } from "./panelUtils.js";
import { describeError } from "./lib/describeError.js";
import { sameCwd } from "./lib/sameCwd.js";
import { TextInput } from "./ui/primitives.js";
import { requestClosePanel } from "./lib/fileDrafts.js";

// Below this tab width the status badge ("Working"/"Idle"/"Attention") no
// longer fits alongside the dot, name, and the two action buttons, and would
// spill into the neighboring tab (.pane-tab has no overflow:hidden — see
// issue #103). The status dot alone still conveys the same state, so hiding
// the badge here loses little. Calibrated against the widest badge,
// "Attention" (~90px of content width): at 190px total, the fixed-width
// items (dot + gaps + two buttons, ~87px) leave ~13px for the name once the
// badge is showing — comfortably above the badge's own width, so it's the
// badge that gives way first, not the name.
const NARROW_TAB_BADGE_THRESHOLD_PX = 190;

// Issue: narrow headers overflow — below this, drop the agent logo (14px)
// and collapse the unread badge (`.pane-tab-unread-badge`, min-width 15px —
// unlike the status badge/branch label above, it isn't gated by `narrow` at
// all today) down to a bare dot, on top of everything NARROW_TAB_BADGE_
// THRESHOLD_PX already hides. Calibrated against the worst case that can
// still be showing at this width — dot(~10px) + name + close(24px) +
// kebab(24px) + 3 gaps(8px each) = ~82px fixed, plus the collapsed unread
// dot(~15px) + one more gap(8px) when present = ~105px — leaving a little
// headroom above that for the name to still show a character or two rather
// than being squeezed to nothing the instant this mode kicks in.
const TIGHT_TAB_THRESHOLD_PX = 150;

// How long the stronger "just fired" burst (issue #98 item 6) plays before
// settling into the steady-state cmuxRingHeader pulse — long enough to catch
// the eye on an unwatched dashboard, short enough not to nag once it has.
const JUST_FIRED_ATTENTION_MS = 1800;

export function PaneTab(props: IDockviewPanelHeaderProps<TerminalPaneParams>) {
  const sessionId = props.params.sessionId;
  const session = useDashboardStore((s) => s.sessions.find((sess) => sess.id === sessionId));
  const renameSession = useDashboardStore((s) => s.renameSession);
  const theme = useDashboardStore((s) => s.theme);
  const agentLogo = session ? resolveAgentLogo(session.command, theme) : null;
  // Issue #168's unread badge — this session's buffered events plus the
  // client half of the 1.1 read cursor (store.ts's lastSeenSeq). Re-derived
  // on every events/lastSeenSeq change; markEventSeen (called below, on
  // focus) is what advances the cursor.
  const events = useDashboardStore((s) => s.events[sessionId]);
  const lastSeenSeq = useDashboardStore((s) => s.lastSeenSeq[sessionId] ?? 0);
  // Issue #169 — an event dismissed from the notification panel shouldn't
  // keep inflating this tab's own badge; without this a dismissed event
  // would vanish from the panel yet still count here, which is exactly the
  // "don't break tab-badge/panel agreement" case #169 has to avoid.
  const dismissedEventKeys = useDashboardStore((s) => s.dismissedEventKeys);
  // #719 — a muted session shows no unread tab badge (the disturbance is
  // silenced); the events still surface in the timeline/feed when opened.
  const muted = useDashboardStore((s) => s.mutedSessionIds.includes(sessionId));
  // Full session list (not just this tab's own `session` above) — needed to
  // check sibling panels' attention state for the #98 group-accent
  // underline below, since that's a property of *other* sessions this tab
  // doesn't otherwise subscribe to.
  const sessions = useDashboardStore((s) => s.sessions);
  const highlightedPanelId = useDashboardStore((s) => s.highlightedPanelId);
  const highlightFlash = highlightedPanelId === `session-${sessionId}`;
  // #3122 — a pane a fold or phone open added here in the background
  // (useApplyPendingOpens) is "new" until it is first shown on this device.
  // Not the session's attention state: it says "added while you were away",
  // and it neither sets attention nor notifies.
  const panelId = props.api.id;
  const isNew = useDashboardStore((s) => s.newPanelIds.includes(panelId));
  // Branch sub-label (issue #96) — the session's best-known branch; see the
  // displayBranch precedence comment below. Dirty marker from the
  // separately-polled gitStatuses.
  const project = useDashboardStore((s) =>
    session ? s.projects.find((p) => p.id === session.projectId) : undefined,
  );
  const sessionGitStatus = useDashboardStore((s) =>
    session ? s.sessionGitStatuses[session.id] : null,
  );
  const gitStatus = useDashboardStore((s) => (session ? s.gitStatuses[session.projectId] : null));
  // For sessions in a worktree, prefer the per-session git status over
  // hook-reported liveBranch: opencode's vcs.branch.updated always reports
  // the main checkout's branch, while git status correctly resolves against
  // the worktree cwd via resolveSessionCwdTargets + OSC 7 liveCwd tracking.
  const effectiveCwd = session?.liveCwd ?? session?.cwd ?? project?.cwd;
  const inWorktree = !sameCwd(effectiveCwd, project?.cwd) && project?.cwd !== undefined;
  const displayBranch = inWorktree
    ? (sessionGitStatus?.branch ?? session?.liveBranch ?? project?.currentBranch ?? null)
    : (session?.liveBranch ?? sessionGitStatus?.branch ?? project?.currentBranch ?? null);
  const branchLabel =
    displayBranch !== null
      ? formatBranchLabel(displayBranch, gitStatus ? !gitStatus.isClean : false)
      : null;

  // Unread notification-worthy events (issue #168) — shared with the phone
  // session switcher (MobileSessionBar.tsx) via eventDescriptions.ts's unreadEventSummary (Hermes
  // review, PR #613), which is where the "bell wins over check when both are
  // present" note now lives.
  // #719 — when muted, suppress the tab's unread badge entirely (mirrors the
  // toolbar bell's own muted skip in NotificationBell.tsx's countUnread).
  const { count: rawUnreadCount, kind: unreadIconKind } = unreadEventSummary(
    sessionId,
    events,
    lastSeenSeq,
    dismissedEventKeys,
  );
  const unreadCount = muted ? 0 : rawUnreadCount;
  const canQueuePrompts = Boolean(session?.canQueuePrompts);
  const queuedCount = useQueuedPromptCount(sessionId, canQueuePrompts);

  // #98 item 1 — tab-group underline accent. dockview 7.0.2's own
  // `tabGroupAccent`/`--dv-tab-group-color` (what the issue's proposed code
  // sample assumed) turned out, on inspection of the installed package, to
  // be a different feature entirely: an opt-in "cluster tabs with a
  // labelled chip" mechanism (createTabGroup/addPanelToTabGroup, a whole
  // browser-tab-groups-style UI with its own context-menu color picker) —
  // adopting it just for a color cue would be a much larger, mismatched
  // surface change. This instead reads `props.api.group.panels` (a
  // documented, typed part of DockviewPanelApi) directly: every panel in
  // this tab's own dockview *group* (split region) that resolves to a
  // session with `attention` true. Since dockview always renders every
  // panel's tab header in a group's strip (only the *content* of a
  // background tab is hidden, not its header), giving every tab in the
  // group this treatment — not just the attention one — is what actually
  // makes it "visible even when the flagged tab isn't the active one":
  // whichever tab in that group you're looking at gets the cue. Rich
  // statuses (issue: extend surfaced session statuses) — reads
  // `sessionStatusAttentionRequired`, the broadened derived flag, not the
  // old byte-heuristic `attention` boolean alone.
  const groupHasAttention = props.api.group.panels.some((panel) => {
    const sid = panelSessionId(panel);
    return (
      sid !== undefined && sessions.some((s) => s.id === sid && s.sessionStatusAttentionRequired)
    );
  });

  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(props.api.title ?? "");
  const [narrow, setNarrow] = useState(false);
  // Issue: narrow headers overflow — see TIGHT_TAB_THRESHOLD_PX's own
  // comment. A second, tighter threshold off the exact same measurement
  // `narrow` already uses, not a second ResizeObserver.
  const [tight, setTight] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const tabRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (renaming) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renaming]);

  // Tracks the tab's own rendered width (not the group's) so the badge hides
  // exactly when it would otherwise overflow — dockview resizes .dv-tab via
  // flex, not a prop this component receives, so a ResizeObserver is the only
  // way to see it.
  useEffect(() => {
    const el = tabRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width !== undefined) {
        setNarrow(width < NARROW_TAB_BADGE_THRESHOLD_PX);
        setTight(width < TIGHT_TAB_THRESHOLD_PX);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // The callback-ref form (rather than plain useRef + a mount effect) runs
  // during React's commit phase, before the browser paints — measuring here
  // and calling setNarrow/setTight synchronously avoids a one-frame flash of
  // the badge/logo on tabs that mount already narrower than either
  // threshold. The ResizeObserver above still owns every resize after mount.
  // Wrapped in useCallback (rather than a plain inline function) so React
  // doesn't treat it as a new ref on every re-render — session status
  // updates re-render this component frequently, and an unmemoized ref
  // callback would detach/reattach (and re-measure) on each one.
  const setTabRef = useCallback((el: HTMLDivElement | null) => {
    tabRef.current = el;
    if (!el) return;
    const width = el.getBoundingClientRect().width;
    if (width < NARROW_TAB_BADGE_THRESHOLD_PX) setNarrow(true);
    if (width < TIGHT_TAB_THRESHOLD_PX) setTight(true);
  }, []);

  // Sync the dockview tab title when the store's session name changes
  // (e.g. from a sidebar rename). The tab's own commitRename (below) calls
  // setTitle() before renameSession(), so by the time this effect fires the
  // titles already match and the guard below is a no-op for the tab-rename
  // path — only external renames (sidebar, API) trigger the actual sync.
  useEffect(() => {
    if (session?.nameLocked && session?.name && props.api.title !== session.name) {
      props.api.setTitle(session.name);
    }
  }, [session?.name, session?.nameLocked, props.api]);

  // Issue #168 — tracks whether this tab is dockview's currently active one.
  // The `useState(props.api.isActive)` initializer (only ever read on this
  // component's very first render) is what makes an already-active tab at
  // mount — e.g. the default tab on first load — read correctly without
  // waiting for a transition; the effect below only needs to subscribe for
  // *changes* after that, not re-assert the mount-time value (doing so
  // synchronously in the effect body is a redundant, lint-flagged extra
  // render). Deliberately its own effect/state (not folded into the
  // mark-seen effect below): this subscription must NOT depend on `events`
  // (it would re-subscribe on every new event), but marking seen DOES need
  // to re-run on every new event while active — see that effect's own
  // comment.
  const [isActive, setIsActive] = useState(props.api.isActive);
  useEffect(() => {
    const disposable = props.api.onDidActiveChange((e) => setIsActive(e.isActive));
    return () => disposable.dispose();
  }, [sessionId, props.api]);

  // #3122 — the "new" mark clears the first time the pane is shown: when it
  // becomes the active panel and stays it (a click on its tab, keyboard
  // navigation, the first focus of a split pane, which is visible at once)
  // or when a background tab becomes its group's visible one (dockview
  // showing it because the tab in front of it closed). Only a pane that was
  // hidden behind another tab counts: dockview also hides and re-shows a
  // group's front panel with the group itself (another group maximized,
  // then restored), and that re-show is not a first look at a split pane.
  useEffect(() => {
    if (!isNew) return;
    const clear = () => useDashboardStore.getState().clearPanelNew(panelId);
    if (isActive) {
      // Checked again on the next frame: a click on another tab in this
      // group activates the group, and with it this (its current) panel, on
      // pointerdown, but dockview opens the clicked tab only in a
      // requestAnimationFrame it schedules then (_activateOnPointerDown).
      // This frame callback is scheduled after that one, so it runs after the
      // switch. A momentary activation is not this pane being shown, so it
      // must not clear the mark.
      const frame = requestAnimationFrame(() => {
        if (props.api.isActive) clear();
      });
      return () => cancelAnimationFrame(frame);
    }
    let hiddenBehindTab = !props.api.isVisible;
    const disposable = props.api.onDidVisibilityChange((e) => {
      if (!e.isVisible) {
        // Its group still visible: another tab of the group is in front.
        hiddenBehindTab = props.api.group.api.isVisible;
        return;
      }
      if (hiddenBehindTab) clear();
    });
    return () => disposable.dispose();
  }, [isNew, isActive, panelId, props.api]);

  // #3106 — the tab's accessible name is what it shows. dockview names its
  // tab element (.dv-tab, this component's host) with an aria-label of the
  // bare title, but the tab also shows the branch, the status badge, the
  // host and the unread count, so that label left visible words out of the
  // name (axe's label-content-name-mismatch). aria-labelledby, which wins
  // over aria-label, points the name at the tab's visible content instead:
  // `.pane-tab-leading`, not the whole tab, so the close and actions
  // buttons' names do not run into it. #3122's ", new" is a visually hidden
  // word in that content, so it follows the mark without touching the label
  // dockview rewrites on every title change.
  //
  // The close, actions, and setup badge buttons are portaled out of dockview's
  // role="tab" and role="tablist" into .dv-tabs-and-actions-container below so
  // they no longer trigger axe's nested-interactive while preserving
  // role="tablist" / role="tab" ownership and the exact visual layout.
  //
  // dockview builds a new .dv-tab when the panel moves to another group (or
  // floats) and moves this component's element into it without remounting
  // it, so the attribute is applied again whenever the group or location
  // changes, a frame later, once the new tab holds this content.
  const nameId = useId();
  const { api, containerApi } = props;
  // Portal the close/actions cluster and SetupBadge button into
  // .dv-tabs-and-actions-container (a sibling outside role="tablist" and
  // role="tab"), overlaid on matching spacers inside .pane-tab. Falls back to
  // inline rendering when there is no header-row ancestor (e.g. standalone
  // unit tests).
  const actionsSlotRef = useRef<HTMLDivElement>(null);
  const portalActionsRef = useRef<HTMLDivElement>(null);
  const setupSlotRef = useRef<HTMLSpanElement>(null);
  const portalSetupRef = useRef<HTMLDivElement>(null);
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);

  useEffect(() => {
    let labelled: Element | null = null;
    const apply = () => {
      const tab = tabRef.current?.closest(".dv-tab") ?? null;
      if (tab !== labelled) {
        labelled?.removeAttribute("aria-labelledby");
        tab?.setAttribute("aria-labelledby", nameId);
        labelled = tab;
      }
      const nextHost =
        tabRef.current?.closest<HTMLElement>(".dv-tabs-and-actions-container") ?? null;
      setPortalHost((prev) => (prev === nextHost ? prev : nextHost));
    };
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(apply);
    };
    apply();
    // Mounted before dockview put this content in its .dv-tab: try once more
    // a frame later rather than leave the tab unnamed or actions unportaled.
    if (!labelled || !tabRef.current?.closest(".dv-tabs-and-actions-container")) later();
    const moved = [api.onDidGroupChange(later), api.onDidLocationChange(later)];
    return () => {
      cancelAnimationFrame(frame);
      for (const d of moved) d.dispose();
      labelled?.removeAttribute("aria-labelledby");
    };
  }, [api, nameId]);

  const setupStatus = session?.setupStatus ?? null;

  useEffect(() => {
    if (!portalHost) return;
    const positionOverlay = (
      slot: HTMLElement | null,
      node: HTMLElement | null,
      clipToLeading = false,
    ) => {
      if (!slot || !node) return;
      const hostRect = portalHost.getBoundingClientRect();
      const slotRect = slot.getBoundingClientRect();
      const listRect = slot.closest<HTMLElement>(".dv-tabs-container")?.getBoundingClientRect();
      const leadingRect = clipToLeading
        ? slot.closest<HTMLElement>(".pane-tab-leading")?.getBoundingClientRect()
        : undefined;
      const clipped =
        slotRect.width === 0 ||
        slotRect.height === 0 ||
        (listRect !== undefined &&
          (slotRect.left < listRect.left - 1 || slotRect.right > listRect.right + 1)) ||
        (leadingRect !== undefined &&
          (slotRect.left < leadingRect.left - 1 || slotRect.left >= leadingRect.right - 1));
      if (clipped) {
        node.style.visibility = "hidden";
        node.style.pointerEvents = "none";
        return;
      }
      const width =
        leadingRect !== undefined
          ? Math.max(0, Math.min(slotRect.right, leadingRect.right) - slotRect.left)
          : slotRect.width;
      if (width === 0) {
        node.style.visibility = "hidden";
        node.style.pointerEvents = "none";
        return;
      }
      node.style.visibility = "";
      node.style.pointerEvents = "";
      node.style.left = `${slotRect.left - hostRect.left}px`;
      node.style.top = `${slotRect.top - hostRect.top}px`;
      node.style.width = `${width}px`;
      node.style.height = `${slotRect.height}px`;
    };
    const position = () => {
      positionOverlay(actionsSlotRef.current, portalActionsRef.current);
      positionOverlay(setupSlotRef.current, portalSetupRef.current, true);
    };
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(position);
    };
    position();
    const observer = new ResizeObserver(schedule);
    observer.observe(portalHost);
    const tabsList = tabRef.current?.closest<HTMLElement>(".dv-tabs-container");
    const observedTabs = new Set<Element>();
    let listMutationObserver: MutationObserver | null = null;
    if (tabsList) {
      observer.observe(tabsList);
      tabsList.addEventListener("scroll", schedule, { passive: true });
      // Sibling tabs shifting inside a fixed-width .dv-tabs-container (e.g.
      // desktop scrollbars="custom") do not resize this tab or the strip, so
      // observe every .dv-tab in the strip and re-sync when tabs change.
      const syncObservedTabs = () => {
        const currentTabs = new Set(tabsList.querySelectorAll(".dv-tab"));
        for (const tab of observedTabs) {
          if (!currentTabs.has(tab)) {
            observer.unobserve(tab);
            observedTabs.delete(tab);
          }
        }
        for (const tab of currentTabs) {
          if (!observedTabs.has(tab)) {
            observer.observe(tab);
            observedTabs.add(tab);
          }
        }
      };
      syncObservedTabs();
      if (typeof MutationObserver === "function") {
        listMutationObserver = new MutationObserver(() => {
          syncObservedTabs();
          schedule();
        });
        listMutationObserver.observe(tabsList, { childList: true, subtree: true });
      }
    }
    if (tabRef.current) observer.observe(tabRef.current);
    const disposables = [api.onDidActiveChange(schedule)];
    if (typeof containerApi?.onDidLayoutChange === "function") {
      disposables.push(containerApi.onDidLayoutChange(schedule));
    }
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      listMutationObserver?.disconnect();
      tabsList?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      for (const d of disposables) d.dispose();
    };
  }, [portalHost, api, containerApi, narrow, setupStatus]);

  // Clears the unread badge by advancing the read cursor (store.ts's
  // markEventSeen, which updates the local lastSeenSeq and sends the "seen"
  // WS message) whenever this tab is active — re-runs on every new `events`
  // arrival too, not just the activation transition above, so a
  // notification that arrives *while* the tab is already the one on screen
  // doesn't linger on it until the user clicks away and back.
  useEffect(() => {
    if (!isActive) return;
    if (!events || events.length === 0) return;
    // addEvent (store.ts) keeps each session's list sorted ascending by seq,
    // so the last entry is always the highest.
    const maxSeq = events[events.length - 1].seq;
    useDashboardStore.getState().markEventSeen(sessionId, maxSeq);
  }, [isActive, events, sessionId]);

  // #98 item 6 — a brief stronger "just fired" burst on the false->true
  // attention transition (see JUST_FIRED_ATTENTION_MS), settling into the
  // steady-state cmuxRingHeader pulse. Tracked via a ref (not derived from
  // `session.sessionStatusAttentionRequired` directly) so a session that's
  // *already* attention-requiring on mount/reload doesn't replay the burst —
  // only a real transition this component observes does. Rich statuses
  // (issue: extend surfaced session statuses) — tracks the broader
  // `sessionStatusAttentionRequired` derived flag, not the old byte-
  // heuristic `attention` boolean alone, so the burst plays for every
  // status this tab now rings for (permission/plan/error/finished/etc.),
  // not just the ones the old boolean covered.
  // Lazily seeded from whatever it already is at mount (not hardcoded
  // false) — a session that's already attention-requiring on first render
  // (e.g. reopening the dashboard) must read as "no transition observed",
  // not a false->true one.
  const wasAttentionRef = useRef(session?.sessionStatusAttentionRequired === true);
  const [justFired, setJustFired] = useState(false);
  const justFiredTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const isAttention = session?.sessionStatusAttentionRequired === true;
    if (isAttention && !wasAttentionRef.current) {
      setJustFired(true);
      if (justFiredTimer.current) clearTimeout(justFiredTimer.current);
      justFiredTimer.current = setTimeout(() => setJustFired(false), JUST_FIRED_ATTENTION_MS);
    }
    wasAttentionRef.current = isAttention;
  }, [session?.sessionStatusAttentionRequired]);
  useEffect(
    () => () => {
      if (justFiredTimer.current) clearTimeout(justFiredTimer.current);
    },
    [],
  );

  const commitRename = () => {
    const value = draftName.trim();
    setRenaming(false);
    if (!value || !session) return;
    // The tab title is set optimistically, before the server has accepted
    // the rename — so a rejected rename has to put it back. The STORE's
    // own rollback restores the session's name in the list, but the
    // dockview tab title is this component's, and the title-sync effect
    // above only fires for a nameLocked session, which a rolled-back
    // rename is not.
    const previousTitle = props.api.title ?? "";
    props.api.setTitle(value);
    void renameSession(session.id, value).catch((err) => {
      props.api.setTitle(previousTitle);
      useDashboardStore.getState().reportError("Could not rename the session.", describeError(err));
    });
  };

  // Both the tab title's double-click and PaneActionsMenu's "Rename" item
  // trigger this identical inline-swap — see PaneActionsMenu's own comment
  // on why the actual rename UI stays here rather than moving with the menu.
  const beginRename = () => {
    setDraftName(props.api.title ?? "");
    setRenaming(true);
  };

  // Status badge — rich statuses (issue: extend surfaced session statuses):
  // one lookup into the shared presentation table (sessionStatus.ts) instead
  // of a re-implemented precedence chain — see that file's own header
  // comment. `killed` is the one case that stays a raw-field check: it's a
  // DB-intent distinction (explicit user kill vs. the program exiting on its
  // own) sessionStatus's derivation deliberately collapses into one
  // "exited" status (see session-status.ts's own doc comment for why), but
  // this tab still wants killed's own red-X treatment, same as before. A
  // session this process hasn't tracked yet (e.g. right after a fresh page
  // load, before the first live-refresh tick) just shows no dot rather than
  // guessing.
  let dot = null;
  let badge = null;
  let ringClass = "";
  if (session) {
    if (session.status === "killed") {
      dot = <CloseIcon size={10} className="pane-tab-dot-exited" style={{ color: "var(--r)" }} />;
    } else {
      const presentation = STATUS_PRESENTATION[session.sessionStatus];
      // Issue #1227 — "compact": no `title` fallback exists on this badge
      // (see formatStatusLabel's own comment), so a long gatePrompt/
      // promoteSummary detail must never land here.
      const label = formatStatusLabel(presentation, session.sessionStatusDetail, "compact");
      if (session.sessionStatus === "exited") {
        dot = <CloseIcon size={10} className="pane-tab-dot-exited" />;
        badge = <span className="pane-tab-badge exited">{label}</span>;
      } else if (session.sessionStatusAttentionRequired) {
        dot = (
          <span
            className="pane-tab-dot-working"
            style={{ background: `var(${presentation.colorToken})` }}
          />
        );
        badge = <span className={`pane-tab-badge ${presentation.tone}`}>{label}</span>;
        // attention-just-fired (see the effect above) briefly overrides
        // attention-ring's own `animation`, so both classes are applied
        // together and the CSS itself decides which animation plays.
        ringClass = ` attention-ring${justFired ? " attention-just-fired" : ""}`;
      } else if (presentation.tone === "working") {
        dot = <span className="pane-tab-dot-working" />;
        badge = <span className="pane-tab-badge working">{label}</span>;
      } else {
        dot = <span className="pane-tab-dot-idle" />;
        badge = <span className="pane-tab-badge idle">{label}</span>;
      }
    }
  }

  // Issue #1727 / roadmap 8.13 — the host this session runs on. Quiet by
  // design, and not shown for a local session (the common case): it exists
  // for the case that matters, one project's sessions on DIFFERENT hosts.
  // The host's NAME is read non-reactively (getState). A local tab's
  // selector stays null, so a fleet refresh does not re-render it. A remote
  // tab subscribes to its own host so the derived status follows the
  // heartbeat.
  // Issue #1852 — the host badge AND its tooltip (the placement
  // decision's own words) are computed together, in one place, so the two
  // surfaces cannot disagree: see lib/hostBadge.ts.
  // Issue #2238 — a local tab also gets one when its project spans hosts.
  // The same predicate and session list as the sidebar. A boolean selector
  // (and null work for a remote tab) so the badge appears as soon as a
  // second host does, yet the tab only re-renders when the answer flips.
  const spansHosts = useDashboardStore((s) =>
    session?.resolvedHostId === LOCAL_HOST_ID ? projectSpansHosts(project, s.sessions) : false,
  );
  const hostBadge = describeHostBadge(session, () => useDashboardStore.getState().hosts ?? [], {
    spansHosts,
  });
  // Issue #1892 — same split as the sidebar row: the name is non-reactive,
  // the derived status has to follow the heartbeat.
  const remoteHost = useDashboardStore((s) => selectRemoteHost(s.hosts, session?.resolvedHostId));

  const actionButtons = (
    <>
      <button
        className="pane-tab-btn"
        title="Close pane — detaches your view, session keeps running"
        aria-label="Close pane"
        onClick={() => requestClosePanel(props.api)}
      >
        <CloseIcon size={14} />
      </button>
      <PaneActionsMenu
        api={props.api}
        params={props.params}
        containerApi={props.containerApi}
        onRename={beginRename}
        triggerClassName="pane-tab-btn"
      />
    </>
  );

  return (
    <div
      ref={setTabRef}
      className={`pane-tab${ringClass}${groupHasAttention ? " pane-tab-group-attention" : ""}${highlightFlash ? " highlight-flash" : ""}`}
    >
      {/* #3122 — drawn in the tab's left padding, out of the flow, so it
          neither widens the tab nor moves the close buttons when it clears. */}
      {isNew && <span className="pane-tab-new-dot" aria-hidden="true" />}
      <div className="pane-tab-leading" id={nameId}>
        {dot}
        {!tight && agentLogo && (
          <img src={agentLogo} alt="" width={14} height={14} className="pane-tab-agent-logo" />
        )}
        {renaming ? (
          <TextInput
            small
            ref={renameInputRef}
            className="pane-tab-rename-input"
            // Hermes review, PR #1366, line 117 — `size={1}` was added in
            // PR #1366 alongside a `width: 100%` CSS declaration, both
            // intended to fix a "rename input stuck at small size" bug.
            // Both turned out to be inert (`flex: 1` + `min-width: 0` on
            // the CSS already covers what they were trying to add, and the
            // repro couldn't be captured). Reverting the JSX pin too —
            // see terminal.css's own comment on the matching CSS revert.
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitRename();
              else if (e.key === "Escape") setRenaming(false);
            }}
            onBlur={commitRename}
          />
        ) : (
          <span
            className="pane-tab-name"
            title={
              props.api.title
                ? `${props.api.title} — double-click to rename`
                : "Double-click to rename"
            }
            onDoubleClick={beginRename}
          >
            {props.api.title}
          </span>
        )}
        {!narrow && branchLabel && (
          <span className="pane-tab-branch" title={branchLabel}>
            {branchLabel}
          </span>
        )}
        {!narrow && badge}
        {!narrow &&
          session &&
          (portalHost && setupStatus ? (
            <>
              <span
                ref={setupSlotRef}
                className={`setup-badge setup-badge-${setupStatus} pane-tab-setup-slot`}
              >
                <SetupBadgeLabel status={setupStatus} />
              </span>
              {createPortal(
                <div ref={portalSetupRef} className="pane-tab-setup-portal">
                  <SetupBadge sessionId={session.id} status={setupStatus} />
                </div>,
                portalHost,
              )}
            </>
          ) : (
            <SetupBadge sessionId={session.id} status={setupStatus} />
          ))}
        {!narrow && hostBadge && (
          <span className="pane-tab-host-badge" title={hostBadge.title}>
            <HostsIcon size={9} />
            <span className="pane-tab-host-badge-name">{hostBadge.name}</span>
          </span>
        )}
        {!narrow && remoteHost && <HostStatusLabel host={remoteHost} />}
        {unreadCount > 0 && unreadIconKind && (
          <span
            className={`pane-tab-unread-badge ${unreadIconKind}${tight ? " compact" : ""}`}
            title={`${unreadCount} unread ${unreadIconKind === "attention" ? "attention " : ""}notification${unreadCount === 1 ? "" : "s"}`}
          >
            {unreadIconKind === "attention" ? <BellIcon size={9} /> : <CheckIcon size={9} />}
            {/* Issue: narrow headers overflow — this badge (unlike the branch
                label/status badge above) was never gated by `narrow` at all,
                so it stayed at full pill width (icon + count digits) all the
                way down to .dv-tab's own min-width. Below TIGHT_TAB_
                THRESHOLD_PX, drop the count text and let the `.compact`
                modifier (terminal.css) shrink the pill to a bare dot around
                the icon — the tooltip above still carries the actual count. */}
            {!tight && unreadCount}
          </span>
        )}
        {queuedCount > 0 && (
          <span
            className={`pane-tab-unread-badge pane-tab-queue-badge${tight ? " compact" : ""}`}
            title={`${queuedCount} queued prompt${queuedCount === 1 ? "" : "s"}`}
          >
            <MessageIcon size={9} />
            {!tight && queuedCount}
          </span>
        )}
        {/* #3122 — the dot above says "new" to the eye; this says it to a
            screen reader, at the end of the tab's name (see nameId). */}
        {isNew && <span className="visually-hidden">, new</span>}
      </div>
      {portalHost ? (
        <>
          <div ref={actionsSlotRef} className="pane-tab-actions-slot" aria-hidden="true" />
          {createPortal(
            <div ref={portalActionsRef} className="pane-tab-actions pane-tab-actions-portal">
              {actionButtons}
            </div>,
            portalHost,
          )}
        </>
      ) : (
        <div className="pane-tab-actions">{actionButtons}</div>
      )}
    </div>
  );
}

import { useEffect, useRef } from "react";
import type { RefObject, KeyboardEvent as ReactKeyboardEvent } from "react";

// P11 — shared focus-management primitive for modals/popovers/menus,
// extracted from the Unified Board's task-detail drawer (the one place in the
// app that got this right before this PR; the drawer itself was retired in
// #2843, when the Tasks sidebar became the one task detail), restated here in
// reusable form:
//  - focus moves into the container the moment it becomes active
//    (`initialFocusRef` if given, else the first focusable descendant)
//  - Tab/Shift+Tab wraps at the container's boundary instead of escaping
//    into the page behind it
//  - focus is restored to whatever was focused right before the container
//    became active, captured inside this hook's own effect. The board's old
//    drawer captured at the click site instead, specifically because its task
//    id could go directly from one non-null value to a different one without
//    unmounting in between (switching tasks), which would make an
//    effect-time capture read focus the OUTGOING effect's own cleanup just
//    moved to. None of this hook's four call sites (Settings,
//    CommandPalette — fresh mount per open; NotificationBell's popover,
//    PaneTab's menu — a plain boolean toggle) have that shape, so capturing
//    here, at activation, is equivalent and keeps every call site from
//    having to plumb its own "capture before opening" wiring.
//
// Escape is deliberately NOT handled here. The board's old drawer scoped
// Escape to itself via onKeyDown specifically so a window-level listener
// doesn't also catch a keypress meant for some OTHER overlay sitting above
// it — and this repo's four call sites already have three different Escape
// owners (Settings/CommandPalette close via App.tsx's `handleGlobalEscape`;
// PaneTab's menu and NotificationBell's popover own it locally, wired
// alongside this hook's own `onKeyDown` at each call site). Folding one
// Escape policy into this hook would fight whichever of those a given
// caller already has.
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// jsdom (this repo's test environment) always reports 0 for offsetWidth/
// Height and an empty DOMRect from getClientRects(), so neither can be used
// to filter hidden elements without breaking every test that exercises this
// hook. `aria-hidden` ancestry is jsdom-safe AND is exactly how
// CommandPalette.tsx already marks its own conditionally-hidden
// skip-permissions block (`visibility: hidden` + `aria-hidden` on the same
// wrapper). `visibility` is checked on its own too (see `isVisibilityHidden`)
// so a node that is only `visibility: hidden` — the left sidebar hidden in
// Tasks mode, which deliberately does not use `display: none` — is the same
// kind of focus black hole.
function isAriaHidden(el: Element): boolean {
  return el.closest('[aria-hidden="true"]') !== null;
}

// Hermes review, PR #621 round 3 — a CSS-`display: none` ancestor (not just
// `aria-hidden`) also needs filtering out: Settings.tsx's mobile drill-down
// keeps both its nav and content panes mounted at all times, toggling which
// one is `display: none` purely via CSS class (no unmount), same for its
// back button outside the mobile breakpoint. Without this, `getFocusable()`
// could return a hidden element as `focusable[0]`/`focusable[last]` — Tab's
// wrap-around check (`document.activeElement === first/last`, below) can
// never match a hidden element (a browser refuses to actually focus one), so
// the trap silently stops wrapping and focus leaks out of the dialog instead
// — a real bug, but not `offsetWidth`/`getClientRects`-detectable (see the
// note above), so `getComputedStyle` instead, walking ancestors the same way
// `isAriaHidden` walks for `aria-hidden` — a `display: none` ancestor hides
// this element just as much as one on the element itself. jsdom's
// `getComputedStyle` reads inline styles and its own default per-tag UA
// stylesheet correctly (it just can't do real *layout*, which is what
// `offsetWidth` needs) — jsdom-safe, unlike the layout-dependent checks.
function isDisplayNone(el: Element): boolean {
  let node: Element | null = el;
  while (node) {
    if (window.getComputedStyle(node).display === "none") return true;
    node = node.parentElement;
  }
  return false;
}

// `visibility` inherits, unlike `display`. Walking every ancestor and treating
// a hidden one as fatal would hide a descendant that opted back in with
// `visibility: visible`. Computed style is that walk already: jsdom resolves
// the inherited value and the override, so the element itself is enough.
// `collapse` is the table-row equivalent of hidden — same "cannot land here".
function isVisibilityHidden(el: Element): boolean {
  let node: Element | null = el;
  while (node) {
    const visibility = window.getComputedStyle(node).visibility;
    if (visibility === "hidden" || visibility === "collapse") return true;
    // A resolved `visible` (own or inherited) means this node is shown.
    // Stop, so a `visibility: visible` child of a hidden parent stays
    // focusable — the parent's computed value is not this element's.
    if (visibility === "visible") return false;
    node = node.parentElement;
  }
  return false;
}

// Shared with CommandPalette's workspace-switch fallback. The two used to
// each walk "is this node something we can focus?" and the palette's copy
// was not `visibility`-aware — keep a single predicate so they cannot drift.
export function isVisible(el: HTMLElement): boolean {
  return !isAriaHidden(el) && !isDisplayNone(el) && !isVisibilityHidden(el);
}

function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) =>
    isVisible(el),
  );
}

export function useFocusTrap({
  active,
  containerRef,
  initialFocusRef,
  keepFocusInside = false,
}: {
  active: boolean;
  containerRef: RefObject<HTMLElement | null>;
  // Defaults to the first focusable descendant of the container — pass this
  // when the caller wants something more specific (e.g. CommandPalette's
  // search input, which already anchors typing/arrow-key navigation).
  initialFocusRef?: RefObject<HTMLElement | null>;
  // For a frame that turns modal and back while it stays open (Settings, as a
  // foldable opens): focus that is already inside it does not move.
  keepFocusInside?: boolean;
}) {
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  // Set by a call-site action that closes the overlay by ALSO moving focus
  // somewhere else on purpose (e.g. CommandPalette launching a session and
  // focusing its new pane's terminal, or NotificationBell's EventRow opening
  // a session/timeline). Without this, the restore-on-close cleanup below
  // would win the race and snap focus back to the trigger button right after
  // whatever was just opened asked for it — exactly the bug PR13's terminal-
  // focus fix (U7) exists to prevent. Callers call `suppressRestore()`
  // (returned below) immediately before the state change that closes them.
  const suppressRestoreRef = useRef(false);

  useEffect(() => {
    if (!active) return;
    const inside = () =>
      keepFocusInside && containerRef.current?.contains(document.activeElement) === true;
    if (inside()) return;
    lastFocusedRef.current = document.activeElement as HTMLElement | null;
    suppressRestoreRef.current = false;
    const toFocus =
      initialFocusRef?.current ?? (containerRef.current && getFocusable(containerRef.current)[0]);
    toFocus?.focus();
    const container = containerRef.current;
    return () => {
      if (suppressRestoreRef.current || inside()) return;
      const target = lastFocusedRef.current;
      // Never back into the container itself (#3015): an overlay that plays
      // an exit is still mounted when its trap deactivates, and an element
      // that grabbed focus as it mounted (an autoFocus search field) would
      // otherwise take focus back into the overlay that is leaving.
      if (target?.isConnected && !container?.contains(target)) {
        target.focus();
      }
    };
    // Deliberately only [active] — re-running this on every render (e.g. a
    // re-created initialFocusRef object) would re-focus the container on
    // every unrelated re-render while it's already open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key !== "Tab" || !containerRef.current) return;
    const focusable = getFocusable(containerRef.current);
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    // Independent code review — a caller can point `initialFocusRef` at a
    // non-tabbable container (CommandPalette.tsx's own coarse-pointer path
    // does this, `tabIndex={-1}` on its dialog root, to anchor initial focus
    // somewhere that doesn't raise the on-screen keyboard). `getFocusable`'s
    // own selector excludes `[tabindex="-1"]`, so the container itself is
    // never `first` or `last` and neither wrap-around branch below can ever
    // match it — Shift+Tab from there fell through to the browser's own
    // native default, which escapes the trap entirely (moves to whatever
    // precedes the container in the WHOLE document, not just this dialog).
    // Handled explicitly here, for both directions, rather than leaning on
    // native forward-Tab's happening to land on `first` by DOM-order
    // coincidence — that's not a contract, just an incidental default.
    if (document.activeElement === containerRef.current) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
      return;
    }
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return {
    onKeyDown,
    suppressRestore: () => {
      suppressRestoreRef.current = true;
    },
    // The node this trap will return focus to. A caller about to destroy
    // that node (a workspace switch replaces the grid the opener often
    // lives in) can aim somewhere else instead of restoring into an element
    // that's about to unmount and drop focus on <body>.
    restoreTarget: () => lastFocusedRef.current,
  };
}

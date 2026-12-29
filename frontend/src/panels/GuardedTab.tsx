import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { DockviewDefaultTab, type IDockviewPanelHeaderProps } from "dockview-react";
import { panelHoldsDraft, requestClosePanel } from "../lib/fileDrafts.js";
import { positionOverlay, useTabOverlay, useTabPortalHost } from "../PaneTab.portal.js";

// dockview's default tab, with its close routes sent through
// requestClosePanel: the ✕ and middle-click (closeActionOverride), and
// Delete/Backspace on a focused tab, which dockview handles itself by calling
// api.close() with no hook to replace it. The tooltip keeps a title readable
// once the tab is too narrow for it and cuts it to an ellipsis (xterm.css).
//
// The ✕ is our own button, portaled out of role="tab" (PaneTab.portal.ts).
// It looks and shows as dockview's does (terminal.css). In the tab overflow
// menu there is no header row, and dockview's own inline ✕ is used.
export function GuardedTab(props: IDockviewPanelHeaderProps) {
  const { api } = props;
  const title = useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        const disposable = api.onDidTitleChange(onChange);
        return () => disposable.dispose();
      },
      [api],
    ),
    () => api.title,
  );
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      const tab = event.target;
      if (!(tab instanceof HTMLElement) || !tab.classList.contains("dv-tab")) return;
      const own = tab.querySelector<HTMLElement>("[data-guarded-tab]");
      // With nothing unsaved, dockview's own handler also moves tab focus.
      if (own?.dataset.guardedTab !== api.id || !panelHoldsDraft(api.id)) return;
      event.preventDefault();
      // Capture phase, so dockview's listener on the tab list never runs.
      event.stopPropagation();
      // The same neighbour dockview would focus, taken while the tab is still
      // there: after a Discard it is what keeps focus on the tab list.
      const tabs = [...(tab.parentElement?.querySelectorAll<HTMLElement>(".dv-tab") ?? [])];
      const at = tabs.indexOf(tab);
      const neighbour = tabs[at + 1] ?? tabs[at - 1];
      requestClosePanel({
        id: api.id,
        close: () => {
          api.close();
          if (!neighbour?.isConnected) return;
          neighbour.tabIndex = 0;
          neighbour.focus();
        },
      });
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [api]);
  const anchorRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLSpanElement>(null);
  const closeRef = useRef<HTMLDivElement>(null);
  const middleDown = useRef(false);
  const [hovered, setHovered] = useState(false);
  const portalHost = useTabPortalHost(anchorRef, api);
  const position = useCallback(() => {
    const node = closeRef.current;
    positionOverlay(slotRef.current, node);
    const active = anchorRef.current?.closest(".dv-tab")?.classList.contains("dv-active-tab");
    node?.toggleAttribute("data-active", active === true);
  }, []);
  useTabOverlay(portalHost, anchorRef, api, props.containerApi, position);
  const close = () => requestClosePanel(api);
  return (
    // The handlers sit on the wrapper, not on dockview's tab, so that they
    // cover the close button's slot too.
    <div
      ref={anchorRef}
      className="guarded-tab"
      // hideClose also turns off dockview's middle-click close.
      onPointerDown={(e) => {
        middleDown.current = e.button === 1;
      }}
      onPointerUp={(e) => {
        if (portalHost && middleDown.current && e.button === 1) close();
        middleDown.current = false;
      }}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => {
        middleDown.current = false;
        setHovered(false);
      }}
    >
      <DockviewDefaultTab
        {...props}
        title={title}
        data-guarded-tab={api.id}
        hideClose={portalHost !== null}
        closeActionOverride={close}
      />
      {portalHost && (
        <>
          <span ref={slotRef} className="guarded-tab-slot" aria-hidden="true" />
          {createPortal(
            <div ref={closeRef} className="guarded-tab-close" data-hover={hovered || undefined}>
              <button
                type="button"
                aria-label="Close tab"
                // As dockview's own: keeps the press from moving focus.
                onPointerDown={(e) => e.preventDefault()}
                onClick={close}
              >
                {/* dockview's own ✕, which it does not export for React. */}
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 28 28"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path d="M2.1 27.3L0 25.2L11.55 13.65L0 2.1L2.1 0L13.65 11.55L25.2 0L27.3 2.1L15.75 13.65L27.3 25.2L25.2 27.3L13.65 15.75L2.1 27.3Z" />
                </svg>
              </button>
            </div>,
            portalHost,
          )}
        </>
      )}
    </div>
  );
}

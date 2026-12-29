// A custom dockview tab's buttons, kept out of dockview's role="tab" and
// role="tablist" (axe's nested-interactive): the tab portals them into
// .dv-tabs-and-actions-container, a sibling of the tab list, and overlays each
// on an empty spacer it leaves in the tab. Shared by PaneTab and GuardedTab.
import { useEffect, useState, type RefObject } from "react";
import type { IDockviewPanelHeaderProps } from "dockview-react";

type HeaderApi = IDockviewPanelHeaderProps["api"];
type ContainerApi = IDockviewPanelHeaderProps["containerApi"];

// The header row to portal into, or null when there is none (the tab overflow
// menu, a tab rendered on its own). With `nameId`, also points the .dv-tab's
// accessible name at that element.
export function useTabPortalHost(
  anchorRef: RefObject<HTMLElement | null>,
  api: HeaderApi,
  nameId?: string,
): HTMLElement | null {
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);

  useEffect(() => {
    let labelled: Element | null = null;
    const apply = () => {
      const tab = anchorRef.current?.closest(".dv-tab") ?? null;
      if (tab !== labelled) {
        if (nameId) labelled?.removeAttribute("aria-labelledby");
        if (nameId) tab?.setAttribute("aria-labelledby", nameId);
        labelled = tab;
      }
      const nextHost =
        anchorRef.current?.closest<HTMLElement>(".dv-tabs-and-actions-container") ?? null;
      setPortalHost((prev) => (prev === nextHost ? prev : nextHost));
    };
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(apply);
    };
    apply();
    // Mounted before dockview put this content in its .dv-tab: try once more
    // a frame later rather than leave the tab unnamed or its buttons unportaled.
    if (!labelled || !anchorRef.current?.closest(".dv-tabs-and-actions-container")) later();
    const moved = [api.onDidGroupChange(later), api.onDidLocationChange(later)];
    return () => {
      cancelAnimationFrame(frame);
      for (const d of moved) d.dispose();
      if (nameId) labelled?.removeAttribute("aria-labelledby");
    };
  }, [anchorRef, api, nameId]);

  return portalHost;
}

// Lays `node` (a child of the portal host) over `slot`, hiding it when the slot
// is scrolled out of the tab strip or cut by its `clipSelector` ancestor.
export function positionOverlay(
  slot: HTMLElement | null,
  node: HTMLElement | null,
  clipSelector?: string,
): void {
  const portalHost = node?.parentElement;
  if (!slot || !node || !portalHost) return;
  const hostRect = portalHost.getBoundingClientRect();
  const slotRect = slot.getBoundingClientRect();
  const listRect = slot.closest<HTMLElement>(".dv-tabs-container")?.getBoundingClientRect();
  const leadingRect = clipSelector
    ? slot.closest<HTMLElement>(clipSelector)?.getBoundingClientRect()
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
}

// Runs `position` now and whenever the tab may have moved or changed. A new
// `layoutKey` (something that mounts or unmounts a slot) runs it again.
export function useTabOverlay(
  portalHost: HTMLElement | null,
  anchorRef: RefObject<HTMLElement | null>,
  api: HeaderApi,
  containerApi: ContainerApi | undefined,
  position: () => void,
  layoutKey?: string,
): void {
  useEffect(() => {
    if (!portalHost) return;
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(position);
    };
    position();
    const observer = new ResizeObserver(schedule);
    observer.observe(portalHost);
    const tabsList = anchorRef.current?.closest<HTMLElement>(".dv-tabs-container");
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
        listMutationObserver.observe(tabsList, {
          childList: true,
          subtree: true,
          // dv-active-tab moving between tabs is only a class change.
          attributeFilter: ["class"],
        });
      }
    }
    if (anchorRef.current) observer.observe(anchorRef.current);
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
  }, [portalHost, anchorRef, api, containerApi, position, layoutKey]);
}

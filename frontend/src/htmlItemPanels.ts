import type { DockviewApi } from "dockview-react";
import { openOrFocusPanel } from "./panelUtils.js";
import type { LayoutContext } from "./lib/layoutTier.js";

/** The grid panel id of one `show_html` item. Neither `session-<n>` nor
 * `device-<n>`, so no session or device sweep ever closes it. */
export const htmlItemPanelId = (sessionId: number, itemId: number): string =>
  `html-${sessionId}-${itemId}`;

/** Opens (or focuses) one `show_html` item in its own pane. Only a user action
 * calls this: an item arriving never opens or focuses anything. */
export function openHtmlItemPanel(
  api: DockviewApi,
  item: { sessionId: number; itemId: number; title: string },
  layout: LayoutContext,
): void {
  openOrFocusPanel(
    api,
    htmlItemPanelId(item.sessionId, item.itemId),
    {
      component: "html-item",
      title: item.title,
      params: { sessionId: item.sessionId, itemId: item.itemId },
    },
    layout,
  );
}

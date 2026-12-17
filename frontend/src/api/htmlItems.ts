import { request } from "./client.js";
import type { HtmlItem, HtmlItemsSummary } from "../../../src/shared/types.js";
export type { HtmlItem, HtmlItemsSummary } from "../../../src/shared/types.js";

// The read side of an agent's `show_html` items (src/routes/session-html-items.ts).
// Mirrors src/services/session-html-items.ts's HtmlItem / HtmlItemsSummary.

export const htmlItemsApi = {
  /** One row per session that has items. */
  summary: () => request<HtmlItemsSummary[]>("/api/html-items"),
  /** One item with its body; rejects with a 404 ApiError once it is gone. */
  get: (sessionId: number, itemId: number) =>
    request<HtmlItem>(`/api/sessions/${sessionId}/html-items/${itemId}`),
};

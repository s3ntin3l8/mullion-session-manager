import type { HtmlItemsSummary } from "./api/htmlItems.js";

/** Per session, the id of the newest item the user has not opened or dismissed. */
export type UnseenItems = Map<number, HtmlItemsSummary>;

/** The rows whose newest item the user has not opened or dismissed yet. `seen`
 * holds, per session, the newest item id already acknowledged. */
export function foldSummary(seen: Map<number, number>, rows: HtmlItemsSummary[]): UnseenItems {
  const unseen: UnseenItems = new Map();
  for (const row of rows) {
    if (row.latestId > (seen.get(row.sessionId) ?? 0)) unseen.set(row.sessionId, row);
  }
  return unseen;
}

const SEEN_KEY = "mullion.htmlItemsSeen";

export function loadSeen(): Map<number, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") as Record<string, unknown>;
    return new Map(
      Object.entries(raw).flatMap(([k, v]) => (typeof v === "number" ? [[Number(k), v]] : [])),
    );
  } catch {
    return new Map();
  }
}

export function saveSeen(seen: Map<number, number>): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(Object.fromEntries(seen)));
  } catch {
    // Private mode or a full quota: the chip just comes back after a reload.
  }
}

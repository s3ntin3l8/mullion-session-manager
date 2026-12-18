import { useCallback, useEffect, useState } from "react";
import type { DockviewApi } from "dockview-react";
import { htmlItemsApi } from "./api/htmlItems.js";
import type { HtmlItemsSummary } from "./api/htmlItems.js";
import { openHtmlItemPanel } from "./htmlItemPanels.js";
import { foldSummary, loadSeen, saveSeen, type UnseenItems } from "./htmlItemsSeen.js";
import type { LayoutContext } from "./lib/layoutTier.js";
import { sessionDisplayTitle, selectSessionTitleContexts } from "./lib/sessionDisplay.js";
import { useDashboardStore } from "./store/index.js";

const POLL_MS = 5000;

// Tells the user an agent showed something (`show_html`) without interrupting
// them: a chip, never a focus change, never an opened pane. The chip stays
// until it is clicked (which opens the item) or dismissed.
export function HtmlItemsHost({
  dockviewApi,
  layout,
}: {
  dockviewApi: DockviewApi | null;
  layout: LayoutContext;
}) {
  const [seen] = useState(loadSeen);
  const [unseen, setUnseen] = useState<UnseenItems>(new Map());
  const sessions = useDashboardStore((s) => s.sessions);
  const titleContexts = useDashboardStore(selectSessionTitleContexts);

  useEffect(() => {
    let stopped = false;
    const poll = () => {
      htmlItemsApi
        .summary()
        .then((rows) => {
          if (stopped) return;
          setUnseen(foldSummary(seen, rows));
        })
        .catch(() => {
          // A failed poll is a lost tick: the next one tries again.
        });
    };
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [seen]);

  const acknowledge = useCallback(
    (row: HtmlItemsSummary) => {
      seen.set(row.sessionId, row.latestId);
      saveSeen(seen);
      setUnseen((prev) => {
        const next = new Map(prev);
        next.delete(row.sessionId);
        return next;
      });
    },
    [seen],
  );

  if (unseen.size === 0) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="html-items-host"
      style={{
        position: "fixed",
        left: 12,
        // The phone tier's bottom mode bar is the app's last flex child; sit above it
        // (the var already includes the safe-area inset) so it keeps its taps.
        bottom: layout.tier === "phone" ? "calc(var(--phone-mode-bar-h, 61px) + 12px)" : 12,
        zIndex: 40,
        display: "flex",
        flexDirection: "column",
        gap: 6,
        maxWidth: "calc(100vw - 24px)",
      }}
    >
      {[...unseen.values()].map((row) => {
        const session = sessions.find((s) => s.id === row.sessionId);
        const label = session
          ? sessionDisplayTitle(session, titleContexts.get(session.id))
          : `Session ${row.sessionId}`;
        return (
          <div key={row.sessionId} className="html-item-chip" style={chipStyle}>
            <button
              type="button"
              style={{ ...buttonStyle, flex: 1, textAlign: "left", overflow: "hidden" }}
              onClick={() => {
                acknowledge(row);
                if (dockviewApi) {
                  openHtmlItemPanel(
                    dockviewApi,
                    { sessionId: row.sessionId, itemId: row.latestId, title: row.latestTitle },
                    layout,
                  );
                }
              }}
            >
              <strong>{row.latestTitle}</strong>
              <span style={{ opacity: 0.7 }}> · from {label}</span>
            </button>
            <button
              type="button"
              aria-label={`Dismiss ${row.latestTitle}`}
              style={buttonStyle}
              onClick={() => acknowledge(row)}
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}

const chipStyle = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  padding: "6px 10px",
  borderRadius: 8,
  border: "1px solid var(--border)",
  background: "var(--surface)",
  color: "var(--fg)",
  boxShadow: "0 2px 8px rgba(0,0,0,.35)",
  fontSize: "0.8125rem",
} as const;

const buttonStyle = {
  background: "none",
  border: 0,
  color: "inherit",
  font: "inherit",
  cursor: "pointer",
  whiteSpace: "nowrap",
  textOverflow: "ellipsis",
  minHeight: 24,
  padding: "0 4px",
} as const;

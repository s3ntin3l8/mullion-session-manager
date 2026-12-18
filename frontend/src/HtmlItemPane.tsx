import { useEffect, useState } from "react";
import { ApiError } from "./api/index.js";
import { htmlItemsApi } from "./api/htmlItems.js";
import type { HtmlItem } from "./api/htmlItems.js";
import { EmptyStateNote } from "./ui/EmptyState.js";

export interface HtmlItemPaneParams {
  sessionId: number;
  itemId: number;
}

type Loaded = { item: HtmlItem } | { error: "gone" | "failed" };

// Renders one `show_html` item an agent made. The HTML is agent-authored and
// untrusted, so it only ever goes into an iframe with an EMPTY sandbox
// attribute: no scripts, no same-origin access (so no reach into the
// dashboard's cookies, storage or DOM), no forms, no top navigation, no popups.
// Static HTML, CSS and inline SVG only — never add a token to `sandbox`.
export function HtmlItemPane({ params }: { params: HtmlItemPaneParams }) {
  const { sessionId, itemId } = params;
  const [state, setState] = useState<{ key: string; loaded: Loaded } | null>(null);
  const key = `${sessionId}/${itemId}`;

  useEffect(() => {
    let cancelled = false;
    htmlItemsApi
      .get(sessionId, itemId)
      .then((item) => !cancelled && setState({ key, loaded: { item } }))
      .catch((err: unknown) => {
        if (cancelled) return;
        const gone = err instanceof ApiError && err.statusCode === 404;
        setState({ key, loaded: { error: gone ? "gone" : "failed" } });
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, itemId, key]);

  const loaded = state?.key === key ? state.loaded : null;
  if (loaded === null) return <EmptyStateNote>Loading…</EmptyStateNote>;
  if ("error" in loaded) {
    return (
      <EmptyStateNote>
        {loaded.error === "gone"
          ? "This item is no longer available — it was replaced by newer ones or its session ended."
          : "Couldn't load this item."}
      </EmptyStateNote>
    );
  }
  return (
    <iframe
      title={loaded.item.title}
      sandbox=""
      srcDoc={SEAL + loaded.item.html}
      referrerPolicy="no-referrer"
      style={{
        display: "block",
        width: "100%",
        height: "100%",
        border: 0,
        // Agent pages usually assume a light canvas and set no background.
        background: "#fff",
      }}
    />
  );
}

// The srcdoc frame inherits the dashboard's CSP, which lets stylesheets and
// fonts load from any https origin. This meta policy (first in the document, so
// it covers everything after it) seals the frame to inline styles and data:
// images/fonts. The doctype keeps the prepended meta from forcing quirks mode.
const SEAL =
  '<!doctype html><meta http-equiv="Content-Security-Policy" ' +
  "content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:\">";

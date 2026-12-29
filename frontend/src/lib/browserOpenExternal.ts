import { api } from "../api/index.js";
import type { ServerInfo } from "../api/index.js";
import { isHttpAddress, isLoopbackAddress } from "./browserHandoff.js";
import type { PreviewSource } from "./browserHandoff.js";
import { buildPreviewSrc, mintPreviewTokenIfRequired } from "./previewSrc.js";

// What the Browser pane's "Open in your browser" button would open in each
// mode, and why it cannot when it cannot (#4836). The button is
// BrowserOpenExternal.tsx.

export const OPEN_NO_PAGE = "There is no page to open";
export const OPEN_NOT_HTTP = "Only http and https addresses can open in your browser";
export const OPEN_LOOPBACK = "This localhost page is on the session's host, not on your machine";
export const OPEN_PREVIEWS_OFF = "Previews are not enabled on this server";

/** `address` is asked for at each click: a preview's sign-in token is only
 * valid for a short while, so it is never kept. */
export type ExternalTarget =
  { ok: true; address: () => string | Promise<string> } | { ok: false; reason: string };

function direct(url: string): ExternalTarget {
  return isHttpAddress(url)
    ? { ok: true, address: () => url }
    : { ok: false, reason: OPEN_NOT_HTTP };
}

export function previewExternalTarget(
  source: PreviewSource | null,
  project: { id?: number; devServerUrl?: string | null },
  serverInfo: ServerInfo | null,
): ExternalTarget {
  if (source == null) return { ok: false, reason: OPEN_NO_PAGE };
  if (source.kind === "address") return direct(source.url);
  const { slug, path } = source;
  // Without the preview proxy the pane embeds the dev server's own address.
  if (serverInfo && !(serverInfo.previewsEnabled && serverInfo.previewBaseHost)) {
    if (slug) return { ok: false, reason: OPEN_PREVIEWS_OFF };
    return direct(project.devServerUrl ?? "");
  }
  return {
    ok: true,
    address: async () => {
      const info = await api.getServerInfo();
      if (!info.previewsEnabled || !info.previewBaseHost) throw new Error(OPEN_PREVIEWS_OFF);
      const previewSlug = slug ?? (await api.createProjectPreview(project.id!)).slug;
      const token = await mintPreviewTokenIfRequired(info, previewSlug);
      return buildPreviewSrc(
        window.location.protocol,
        previewSlug,
        info.previewBaseHost,
        token,
        path,
      );
    },
  };
}

export function agentExternalTarget(url: string | null): ExternalTarget {
  if (!url || url === "about:blank") return { ok: false, reason: OPEN_NO_PAGE };
  // The agent's localhost is the session's host. It is this machine's too
  // only when the dashboard itself was opened that way.
  if (isLoopbackAddress(url) && !isLoopbackAddress(window.location.href)) {
    return { ok: false, reason: OPEN_LOOPBACK };
  }
  return direct(url);
}

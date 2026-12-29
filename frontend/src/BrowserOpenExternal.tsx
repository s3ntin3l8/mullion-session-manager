import type { ExternalTarget } from "./lib/browserOpenExternal.js";
import { describeError } from "./lib/describeError.js";
import { useDashboardStore } from "./store/index.js";
import { ExternalLinkIcon } from "./ui/icons.js";

const FAILED = "Could not open the page";

async function openInNewTab(address: () => string | Promise<string>): Promise<void> {
  const { reportError } = useDashboardStore.getState();
  // Opened inside the click, before any await, so popup blockers allow it.
  // Not with `noopener`, which would return no handle to give the address to.
  const tab = window.open("", "_blank");
  if (!tab) {
    reportError(FAILED, "Your browser blocked the new tab.");
    return;
  }
  tab.opener = null;
  try {
    tab.location.replace(await address());
  } catch (err) {
    tab.close();
    reportError(FAILED, describeError(err));
  }
}

export function OpenExternalButton({ target }: { target: ExternalTarget }) {
  // aria-disabled, like ⇄: a disabled button shows no tooltip.
  return (
    <button
      type="button"
      className="browser-panel-reload browser-open-external"
      aria-label="Open in your browser"
      aria-disabled={!target.ok || undefined}
      title={target.ok ? "Open in your browser" : target.reason}
      onClick={() => {
        if (target.ok) void openInNewTab(target.address);
      }}
    >
      <ExternalLinkIcon size={13} />
    </button>
  );
}

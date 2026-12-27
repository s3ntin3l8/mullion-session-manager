import { useEffect } from "react";
import { useDashboardStore } from "../store/index.js";
import { loadWithRetry } from "../lib/loadWithRetry.js";

// Extracted from App.tsx (issue #2407). The hook is called at the effect's
// original position so its order among App's other effects is unchanged.
// The OS color-scheme watch is useThemeWatch, called immediately after this
// hook.

export function useHydrateSettings(): void {
  // Fetches the server-persisted Settings blob on mount (store.ts seeds sane
  // defaults synchronously so nothing blocks on this). A failed load is retried
  // (#4424) until this, or watchSettings' own refetch, has loaded them. The
  // Settings screens' Retry button bumps the nonce to start over.
  const nonce = useDashboardStore((s) => s.settingsLoadNonce);
  useEffect(
    () =>
      loadWithRetry({
        load: async () => useDashboardStore.getState().hydrateSettings(),
        isDone: () => useDashboardStore.getState().settingsLoaded,
        onGiveUp: (err) => {
          console.error("[settings] failed to load settings, giving up", err);
          useDashboardStore.setState({ settingsLoadFailed: true });
        },
      }),
    [nonce],
  );
}

import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import type { ResolvedTaskMasterConfig } from "../../../src/shared/types.js";
import { useDashboardStore } from "../store/index.js";
import { resolveTaskMaster } from "../taskConfig.js";

/** Null while Task Master is off or its settings have not loaded. */
export function useSlotsConfig(): ResolvedTaskMasterConfig | null {
  const { enabled, settings, env } = useDashboardStore(
    useShallow((s) => ({
      enabled: s.taskMasterEnabled,
      settings: s.settings.taskMaster,
      env: s.taskMasterEnv,
    })),
  );
  return useMemo(
    () => (enabled && settings && env ? resolveTaskMaster(settings, env) : null),
    [enabled, settings, env],
  );
}

import { useDashboardStore } from "../store/index.js";
import type { SlotConfig } from "./taskSlots.js";

/** Null while Task Master is off or its settings have not loaded. */
export function useSlotsConfig(): SlotConfig | null {
  return useDashboardStore((s) => (s.taskMasterEnabled ? s.settings.taskMaster : null));
}

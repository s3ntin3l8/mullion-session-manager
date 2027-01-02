// The frontend-only patch helpers (the defaults and deepMerge are shared:
// src/shared/settings-defaults.ts). Kept apart from store.ts so they import
// without its module-level side effects.
//
// isPlainObject is the shared copy (#3693), re-exported for this module's
// importers.
import { isPlainObject } from "../../src/shared/is-plain-object.js";

export { isPlainObject };

const FORBIDDEN_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// Merges two PARTIAL patches together — used only to accumulate rapid
// updateSettings() calls into one pending PATCH body before the debounced
// flush (see pendingPatch in store.ts). Unlike deepMerge, there's no
// authoritative full-shape "base" to iterate here (both sides are
// arbitrary partial patches, and a later patch must be able to introduce a
// top-level key the earlier one didn't have), so this walks the incoming
// patch's own keys instead, guarding only against prototype-polluting key
// names.
export function mergePartialPatch<T>(base: T, patch: T): T {
  const baseObj = base as Record<string, unknown>;
  const patchObj = patch as Record<string, unknown>;
  const result: Record<string, unknown> = { ...baseObj };
  for (const [key, value] of Object.entries(patchObj)) {
    if (FORBIDDEN_PATCH_KEYS.has(key)) continue;
    const baseValue = baseObj[key];
    result[key] =
      isPlainObject(baseValue) && isPlainObject(value)
        ? mergePartialPatch(baseValue, value)
        : value;
  }
  return result as T;
}

// `runway.providerMap` is the one settings field whose KEYS are data
// (operator-chosen Runway provider ids), not schema. deepMerge only carries
// keys the base already has, and mergePartialPatch unions two patches' keys,
// so either would turn a whole-map edit into a partial one: an added entry
// vanishes, a removed one survives. The settings form always commits the
// WHOLE map, so when the patch carries one it replaces the merged value
// (mirrors withRawProviderMap in the backend's services/settings.ts).
export function withWholeProviderMap<T>(merged: T, patch: unknown): T {
  const map = (patch as { runway?: { providerMap?: unknown } } | null)?.runway?.providerMap;
  if (!isPlainObject(map)) return merged;
  const runway = (merged as { runway?: unknown }).runway;
  if (!isPlainObject(runway)) return merged;
  return { ...merged, runway: { ...runway, providerMap: { ...map } } };
}

// Same whole-map replacement rule for `mcpServers` (keyed by user-chosen server names).
export function withWholeMcpServers<T>(merged: T, patch: unknown): T {
  const map = (patch as { mcpServers?: unknown } | null)?.mcpServers;
  if (!isPlainObject(map)) return merged;
  return { ...merged, mcpServers: { ...map } };
}

import type { DetectedAgent } from "../../src/shared/api-types/agents.js";

/** A host's detection result holding these agent CLIs, all available. */
export function detectedClis(
  bins: readonly string[],
  versions: Record<string, string> = {},
): DetectedAgent[] {
  return bins.map((bin) => ({
    id: `agent:${bin}`,
    title: bin,
    command: bin,
    kind: "agent",
    available: true,
    path: `/usr/bin/${bin}`,
    ...(versions[bin] ? { version: versions[bin] } : {}),
    emits: [],
  }));
}

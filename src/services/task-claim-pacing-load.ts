// Issue #4159 — the primary's own load reading for claimPacing. A module of its
// own so test/setup.ts can pin it: a suite that auto-claims must not depend on
// how busy the machine running it happens to be.

import type { FastifyInstance } from "fastify";
import { measureHostCapacity } from "./host-capacity.js";

/** Null when the core count is unknown, so there is nothing to compare with. */
export function primaryLoad(
  app: FastifyInstance,
): { loadPerCore: number; loadSource?: "loadavg" | "busy-cores" } | null {
  const { loadAverage1m, logicalCores, loadSource } = measureHostCapacity(app);
  return logicalCores > 0 ? { loadPerCore: loadAverage1m / logicalCores, loadSource } : null;
}

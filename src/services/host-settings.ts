// `hosts.settings`: what the UI sets per host, `local` included. One reader and
// one writer, which keeps the keys it is not asked to change.

import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { hosts } from "../db/schema.js";
import type { HostSettings } from "../shared/types.js";
import { getHostRow } from "./host-registry.js";

export function readHostSettings(app: FastifyInstance, hostId: string): HostSettings {
  try {
    return JSON.parse(getHostRow(app, hostId)?.settings ?? "{}") as HostSettings;
  } catch {
    return {};
  }
}

export function writeHostSettings(
  app: FastifyInstance,
  hostId: string,
  change: Partial<HostSettings>,
): void {
  const settings = JSON.stringify({ ...readHostSettings(app, hostId), ...change });
  app.db.update(hosts).set({ settings }).where(eq(hosts.id, hostId)).run();
}
